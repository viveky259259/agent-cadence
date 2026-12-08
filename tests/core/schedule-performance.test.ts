import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  computeNextOccurrenceAfter,
  computeOccurrencesInWindow,
  parseNaturalSchedule,
} from "@agents-clock/core";
import { ScheduleSpec } from "@agents-clock/extension-sdk";
import { createTestCore } from "../helpers.js";

const ZONES = [
  "UTC",
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "America/Los_Angeles",
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function waitForQueueIdle(
  core: ReturnType<typeof createTestCore>["core"],
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = core.getQueueSnapshot();
    if (snap.activeCount === 0 && snap.queuedCount === 0) return;
    await core.runEngine.drainQueue();
    await new Promise((r) => setTimeout(r, 5));
  }
  const snap = core.getQueueSnapshot();
  assert.equal(snap.activeCount + snap.queuedCount, 0, "Expected queue to drain completely");
}

test("Pure schedule math throughput and DST accuracy across schedule kinds", () => {
  const baseMs = Date.parse("2026-12-08T10:00:00Z");

  const oneOffSpecs: ScheduleSpec[] = ZONES.map((tz) => ({
    kind: "one_off",
    at: "2026-12-25T15:30:00",
    timezone: tz,
  }));
  const explicitSpecs: ScheduleSpec[] = ZONES.map((tz) => ({
    kind: "explicit_list",
    times: [
      "2026-12-10T09:00:00",
      "2026-12-15T12:30:00",
      "2026-12-20T18:45:00",
    ],
    timezone: tz,
  }));
  const cronSpecs: ScheduleSpec[] = ZONES.map((tz, idx) => ({
    kind: "cron",
    expr: `${(idx * 10) % 60} 8-18 * * 1-5`,
    timezone: tz,
  }));
  const rruleSpecs: ScheduleSpec[] = [
    {
      kind: "rrule",
      dtstart: "2026-01-01T09:30:00",
      rrule: "FREQ=DAILY;INTERVAL=1",
      timezone: "America/New_York",
    },
    {
      kind: "rrule",
      dtstart: "2026-01-05T14:00:00",
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
      timezone: "Europe/London",
    },
    {
      kind: "rrule",
      dtstart: "2026-01-01T08:15:00",
      rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
      timezone: "Asia/Tokyo",
    },
  ];
  const naturalInputs = [
    "in 15 minutes",
    "every 10 minutes",
    "every weekday at 09:30 America/New_York",
    "30 minutes after task task-a",
  ];

  // Verify DST spring-forward / fall-back correctness with cached RRule + progressive horizon
  const nySpring: ScheduleSpec = {
    kind: "rrule",
    dtstart: "2026-03-07T02:30:00",
    rrule: "FREQ=DAILY",
    timezone: "America/New_York",
  };
  const springOccs = computeOccurrencesInWindow(
    nySpring,
    Date.parse("2026-03-07T00:00:00Z"),
    Date.parse("2026-03-09T12:00:00Z")
  );
  assert.deepEqual(
    springOccs.map((ms) => new Date(ms).toISOString()),
    [
      "2026-03-07T07:30:00.000Z",
      "2026-03-08T07:30:00.000Z",
      "2026-03-09T06:30:00.000Z",
    ]
  );

  const nyFall: ScheduleSpec = {
    kind: "rrule",
    dtstart: "2026-10-31T01:30:00",
    rrule: "FREQ=DAILY",
    timezone: "America/New_York",
  };
  const fallNext = computeNextOccurrenceAfter(
    nyFall,
    Date.parse("2026-11-01T00:00:00Z")
  );
  assert.equal(new Date(fallNext!).toISOString(), "2026-11-01T05:30:00.000Z");

  // Throughput sweep
  const t0 = performance.now();

  for (let i = 0; i < 2000; i++) {
    const next = computeNextOccurrenceAfter(oneOffSpecs[i % oneOffSpecs.length], baseMs);
    assert.ok(next !== null && next > baseMs);
  }
  for (let i = 0; i < 2000; i++) {
    const next = computeNextOccurrenceAfter(explicitSpecs[i % explicitSpecs.length], baseMs);
    assert.ok(next !== null && next > baseMs);
  }
  for (let i = 0; i < 2000; i++) {
    const next = computeNextOccurrenceAfter(
      cronSpecs[i % cronSpecs.length],
      baseMs + (i % 120) * 1000
    );
    assert.ok(next !== null && next > baseMs);
  }
  for (let i = 0; i < 2000; i++) {
    const next = computeNextOccurrenceAfter(
      rruleSpecs[i % rruleSpecs.length],
      baseMs + (i % 120) * 1000
    );
    assert.ok(next !== null && next > baseMs);
  }
  for (let i = 0; i < 500; i++) {
    const parsed = parseNaturalSchedule(
      naturalInputs[i % naturalInputs.length],
      baseMs,
      "UTC"
    );
    assert.ok(parsed.kind.length > 0);
  }

  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 1500,
    `Expected pure math batch (8,500 calls) < 1500ms, got ${elapsedMs.toFixed(1)}ms`
  );
});

test("High-scale scheduler tick latency (1,000 and 2,500 tasks) and dependency/relative fan-out", async () => {
  // Start away from any 08:xx-19:xx minute boundary so idle ticks see zero due tasks
  const h = createTestCore("2026-12-08T01:00:15Z");
  try {
    for (let i = 0; i < 1000; i++) {
      const tz = ZONES[i % ZONES.length];
      const mod = i % 4;
      const sched: ScheduleSpec =
        mod === 0
          ? { id: "s0", kind: "cron", expr: "30 22 * * *", timezone: tz }
          : mod === 1
            ? {
                id: "s0",
                kind: "rrule",
                dtstart: "2026-01-01T21:15:00",
                rrule: "FREQ=DAILY;INTERVAL=1",
                timezone: tz,
              }
            : mod === 2
              ? { id: "s0", kind: "one_off", at: "2026-12-20T12:00:00", timezone: tz }
              : {
                  id: "s0",
                  kind: "explicit_list",
                  times: ["2026-12-15T10:00:00", "2026-12-22T10:00:00"],
                  timezone: tz,
                };
      h.core.createTask({ title: `Scale Task ${i}`, schedules: [sched] });
    }

    // Add 100 dependency + relative-trigger tasks (50 prerequisites due at 01:05:00Z + 50 relative dependents)
    const prereqIds: string[] = [];
    const relativeDependentIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const prereq = h.core.createTask({
        title: `Prereq ${i}`,
        schedules: [
          {
            id: "once",
            kind: "one_off",
            at: "2026-12-08T01:05:00Z",
            timezone: "UTC",
          },
        ],
      });
      prereqIds.push(prereq.id);

      const dep = h.core.createTask({
        title: `Dependent ${i}`,
        dependencies: [{ taskId: prereq.id, mode: "after_completion" }],
        schedules: [
          {
            id: "rel",
            kind: "relative",
            afterTaskId: prereq.id,
            offsetMs: 60_000,
            onOutcome: "done",
          },
        ],
      });
      relativeDependentIds.push(dep.id);
    }

    const evalLatencies: number[] = [];
    const tickLatencies: number[] = [];

    // Warm-up 1 tick + measure 20 consecutive idle ticks (+1s each)
    h.clock.advanceByMs(1000);
    await h.core.tick();

    for (let t = 0; t < 20; t++) {
      h.clock.advanceByMs(1000);
      const tEval0 = performance.now();
      const tasks = h.core.listTasks();
      const due = h.core.scheduleEngine.evaluateDue(tasks, h.clock.nowMs());
      evalLatencies.push(performance.now() - tEval0);
      assert.equal(due.length, 0);

      h.clock.advanceByMs(1000);
      const tTick0 = performance.now();
      const res = await h.core.tick();
      tickLatencies.push(performance.now() - tTick0);
      assert.equal(res.enqueued, 0);
    }

    evalLatencies.sort((a, b) => a - b);
    tickLatencies.sort((a, b) => a - b);
    const evalP95 = percentile(evalLatencies, 0.95);
    const tickP95 = percentile(tickLatencies, 0.95);

    assert.ok(
      evalP95 < 50,
      `Expected p95 idle evaluateDue at 1,100 tasks < 50ms, got ${evalP95.toFixed(2)}ms`
    );
    assert.ok(
      tickP95 < 80,
      `Expected p95 idle full tick at 1,100 tasks < 80ms, got ${tickP95.toFixed(2)}ms`
    );

    // Expand to 2,500 total baseline tasks (+1,400 more) and check idle evaluateDue latency
    for (let i = 1000; i < 2400; i++) {
      const tz = ZONES[i % ZONES.length];
      h.core.createTask({
        title: `Scale Extra ${i}`,
        schedules: [
          i % 2 === 0
            ? { id: "s0", kind: "cron", expr: "30 22 * * *", timezone: tz }
            : { id: "s0", kind: "one_off", at: "2026-12-21T12:00:00", timezone: tz },
        ],
      });
    }

    h.clock.advanceByMs(1000);
    const all2500Tasks = h.core.listTasks();
    assert.equal(all2500Tasks.length, 2500);
    // Prime one tick so new tasks compute cached next_due_at_ms cleanly, then time steady-state idle eval
    h.core.scheduleEngine.evaluateDue(all2500Tasks, h.clock.nowMs());
    h.clock.advanceByMs(1000);
    const t2500 = performance.now();
    const due2500 = h.core.scheduleEngine.evaluateDue(all2500Tasks, h.clock.nowMs());
    const eval2500Ms = performance.now() - t2500;
    assert.equal(due2500.length, 0);
    assert.ok(
      eval2500Ms < 120,
      `Expected steady-state idle evaluateDue at 2,500 tasks < 120ms, got ${eval2500Ms.toFixed(2)}ms`
    );

    // Fire the 50 prerequisites at 01:05:00Z -> check relative dependents fire 60s later with 0 duplicates
    h.clock.setNowMs("2026-12-08T01:05:00Z");
    const prereqTick = await h.core.tick();
    assert.equal(prereqTick.enqueued, 50);
    await waitForQueueIdle(h.core);
    for (const id of prereqIds) {
      assert.equal(h.core.getTask(id)?.state, "done");
    }

    h.clock.advanceByMs(60_000); // 01:06:00Z
    const relTick = await h.core.tick();
    assert.equal(relTick.enqueued, 50);
    await waitForQueueIdle(h.core);
    for (const id of relativeDependentIds) {
      assert.equal(h.core.getTaskLogs(id).runs.length, 1);
    }

    // Re-tick 1s later -> zero duplicates
    h.clock.advanceByMs(1000);
    const dupTick = await h.core.tick();
    assert.equal(dupTick.enqueued, 0);
  } finally {
    await h.cleanup();
  }
});

test("48-hour simulated sleep catch-up burst and getTimeline latency at 1,000 tasks", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  try {
    const bucketSkipIds = new Set<string>();
    const bucketOnceIds = new Set<string>();
    const bucketAllIds = new Set<string>();
    const bucketWindowExpiredIds = new Set<string>();
    const bucketWindowFreshIds = new Set<string>();

    for (let i = 0; i < 1000; i++) {
      const bucket = i % 4;
      if (bucket === 0) {
        const t = h.core.createTask({
          title: `Skip ${i}`,
          schedules: [
            {
              id: "c",
              kind: "cron",
              expr: "0 * * * *",
              timezone: "UTC",
              catchUp: { mode: "skip" },
            },
          ],
        });
        bucketSkipIds.add(t.id);
      } else if (bucket === 1) {
        const t = h.core.createTask({
          title: `Once ${i}`,
          schedules: [
            {
              id: "c",
              kind: "cron",
              expr: "0 * * * *",
              timezone: "UTC",
              catchUp: { mode: "run_once" },
            },
          ],
        });
        bucketOnceIds.add(t.id);
      } else if (bucket === 2) {
        const t = h.core.createTask({
          title: `All ${i}`,
          schedules: [
            {
              id: "c",
              kind: "cron",
              expr: "0 * * * *",
              timezone: "UTC",
              catchUp: { mode: "run_all", maxCatchUpRuns: 3 },
            },
          ],
        });
        bucketAllIds.add(t.id);
      } else if (i % 8 === 3) {
        // 125 expired within_window one_off tasks (46h stale at wakeup > 2h maxAgeMs)
        const t = h.core.createTask({
          title: `WinExpired ${i}`,
          schedules: [
            {
              id: "o",
              kind: "one_off",
              at: "2026-12-07T12:00:00Z",
              timezone: "UTC",
              catchUp: { mode: "within_window", maxAgeMs: 2 * 3_600_000 },
            },
          ],
        });
        bucketWindowExpiredIds.add(t.id);
      } else {
        // 125 fresh within_window cron tasks (latest missed 10:00Z is 0ms old <= 2h maxAgeMs)
        const t = h.core.createTask({
          title: `WinFresh ${i}`,
          schedules: [
            {
              id: "c",
              kind: "cron",
              expr: "0 * * * *",
              timezone: "UTC",
              catchUp: { mode: "within_window", maxAgeMs: 2 * 3_600_000 },
            },
          ],
        });
        bucketWindowFreshIds.add(t.id);
      }
    }

    // Simulate 48 hours of sleep -> wake at 2026-12-09T10:00:00Z
    h.clock.simulateSleepMs(48 * 3_600_000);
    const tasks = h.core.listTasks();

    const tCatch0 = performance.now();
    const due = h.core.scheduleEngine.evaluateDue(tasks, h.clock.nowMs());
    const catchUpMs = performance.now() - tCatch0;

    let skipCount = 0;
    let onceCount = 0;
    let allCount = 0;
    let winExpiredCount = 0;
    let winFreshCount = 0;
    for (const d of due) {
      if (bucketSkipIds.has(d.taskId)) skipCount += 1;
      else if (bucketOnceIds.has(d.taskId)) onceCount += 1;
      else if (bucketAllIds.has(d.taskId)) allCount += 1;
      else if (bucketWindowExpiredIds.has(d.taskId)) winExpiredCount += 1;
      else if (bucketWindowFreshIds.has(d.taskId)) winFreshCount += 1;
    }

    assert.equal(skipCount, 0);
    assert.equal(onceCount, 250);
    assert.equal(allCount, 750);
    assert.equal(winExpiredCount, 0);
    assert.equal(winFreshCount, 125);
    assert.equal(due.length, 1125);
    assert.ok(
      catchUpMs < 1500,
      `Expected 48h catch-up across 1,000 tasks < 1500ms, got ${catchUpMs.toFixed(1)}ms`
    );

    const tTl0 = performance.now();
    const timeline = h.core.getTimeline();
    const timelineMs = performance.now() - tTl0;
    assert.equal(timeline.upcoming.length, 1000);
    assert.ok(
      timelineMs < 60,
      `Expected getTimeline across 1,000 tasks < 60ms, got ${timelineMs.toFixed(2)}ms`
    );
  } finally {
    await h.cleanup();
  }
});
