import assert from "node:assert/strict";
import test from "node:test";
import {
  computeOccurrencesInWindow,
  parseNaturalSchedule,
} from "@agents-clock/core";
import { ScheduleSpec } from "@agents-clock/extension-sdk";
import { createTestCore } from "../helpers.js";

test("Schedule math handles IANA zones, DST spring-forward/fall-back, cron, RRULE, and explicit list", () => {
  // 1. America/New_York Spring Forward (2026-03-08 02:30 doesn't exist -> 03:30-04:00 = 07:30Z)
  const rruleSpring: ScheduleSpec = {
    kind: "rrule",
    rrule: "FREQ=DAILY",
    dtstart: "2026-03-07T02:30:00",
    timezone: "America/New_York",
  };
  const springOccs = computeOccurrencesInWindow(
    rruleSpring,
    Date.parse("2026-03-07T00:00:00Z"),
    Date.parse("2026-03-09T12:00:00Z")
  );
  assert.deepEqual(
    springOccs.map((ms) => new Date(ms).toISOString()),
    [
      "2026-03-07T07:30:00.000Z", // 02:30 EST (-05:00)
      "2026-03-08T07:30:00.000Z", // 03:30 EDT (-04:00, spring-forward compatible)
      "2026-03-09T06:30:00.000Z", // 02:30 EDT (-04:00)
    ]
  );

  // 2. America/New_York Fall Back (2026-11-01 01:30 occurs twice -> compatible picks earlier -04:00 = 05:30Z)
  const rruleFall: ScheduleSpec = {
    kind: "rrule",
    rrule: "FREQ=DAILY",
    dtstart: "2026-10-31T01:30:00",
    timezone: "America/New_York",
  };
  const fallOccs = computeOccurrencesInWindow(
    rruleFall,
    Date.parse("2026-10-31T00:00:00Z"),
    Date.parse("2026-11-02T12:00:00Z")
  );
  assert.deepEqual(
    fallOccs.map((ms) => new Date(ms).toISOString()),
    [
      "2026-10-31T05:30:00.000Z", // 01:30 EDT (-04:00)
      "2026-11-01T05:30:00.000Z", // 01:30 EDT (-04:00)
      "2026-11-02T06:30:00.000Z", // 01:30 EST (-05:00)
    ]
  );

  // 3. Cron in Asia/Kolkata (+05:30)
  const cronKolkata: ScheduleSpec = {
    kind: "cron",
    expr: "30 9 * * *",
    timezone: "Asia/Kolkata",
  };
  const istOccs = computeOccurrencesInWindow(
    cronKolkata,
    Date.parse("2026-12-07T00:00:00Z"),
    Date.parse("2026-12-07T12:00:00Z")
  );
  assert.deepEqual(
    istOccs.map((ms) => new Date(ms).toISOString()),
    ["2026-12-07T04:00:00.000Z"] // 09:30 IST = 04:00 UTC
  );

  // 4. Explicit list
  const explicit: ScheduleSpec = {
    kind: "explicit_list",
    times: ["2026-12-07T10:00:00", "2026-12-07T11:15:00"],
    timezone: "UTC",
  };
  const expOccs = computeOccurrencesInWindow(
    explicit,
    Date.parse("2026-12-07T09:00:00Z"),
    Date.parse("2026-12-07T11:00:00Z")
  );
  assert.deepEqual(expOccs, [Date.parse("2026-12-07T10:00:00Z")]);
});

test("Natural-language schedules parse into typed ScheduleSpecs", () => {
  const base = Date.parse("2026-12-07T10:00:00Z");

  const s1 = parseNaturalSchedule("in 15 minutes", base, "UTC");
  assert.equal(s1.kind, "one_off");
  assert.equal(Date.parse((s1 as Extract<ScheduleSpec, { kind: "one_off" }>).at), base + 15 * 60_000);

  const s2 = parseNaturalSchedule("every 10 minutes", base, "UTC");
  assert.deepEqual(s2, { kind: "cron", expr: "*/10 * * * *", timezone: "UTC" });

  const s3 = parseNaturalSchedule("every weekday at 09:30 America/New_York", base, "UTC");
  assert.deepEqual(s3, {
    kind: "cron",
    expr: "30 9 * * 1-5",
    timezone: "America/New_York",
  });

  const s4 = parseNaturalSchedule("30 minutes after task task-a", base, "UTC");
  assert.deepEqual(s4, {
    kind: "relative",
    afterTaskId: "task-a",
    offsetMs: 30 * 60_000,
    onOutcome: "done",
  });
});

test("Simulated sleep triggers per-task catch-up policies (skip, run_once, run_all, within_window)", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  try {
    const tSkip = h.core.createTask({
      title: "Skip task",
      schedules: [
        {
          id: "cron-skip",
          kind: "cron",
          expr: "0 * * * *",
          timezone: "UTC",
          catchUp: { mode: "skip" },
        },
      ],
    });
    const tOnce = h.core.createTask({
      title: "Coalesce once task",
      schedules: [
        {
          id: "cron-once",
          kind: "cron",
          expr: "0 * * * *",
          timezone: "UTC",
          catchUp: { mode: "run_once" },
        },
      ],
    });
    const tAll = h.core.createTask({
      title: "Catch up all task",
      schedules: [
        {
          id: "cron-all",
          kind: "cron",
          expr: "0 * * * *",
          timezone: "UTC",
          catchUp: { mode: "run_all", maxCatchUpRuns: 3 },
        },
      ],
    });
    const tWindowExpired = h.core.createTask({
      title: "Within window expired",
      schedules: [
        {
          id: "oneoff-exp",
          kind: "one_off",
          at: "2026-12-07T10:30:00Z",
          timezone: "UTC",
          catchUp: { mode: "within_window", maxAgeMs: 30 * 60_000 },
        },
      ],
    });

    // Simulate machine sleeping 3 hours 10 minutes (misses 10:30, 11:00, 12:00, 13:00)
    h.clock.simulateSleepMs(3 * 3_600_000 + 10 * 60_000);
    await h.core.tick();

    assert.equal(h.core.getTaskLogs(tSkip.id).runs.length, 0);
    assert.equal(h.core.getTaskLogs(tOnce.id).runs.length, 1);
    assert.equal(h.core.getTaskLogs(tOnce.id).runs[0].triggerReason, "catchup:run_once");
    assert.equal(h.core.getTaskLogs(tAll.id).runs.length, 3);
    assert.equal(h.core.getTaskLogs(tWindowExpired.id).runs.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("Relative schedules fire N minutes after prerequisite task finishes", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  try {
    const taskA = h.core.createTask({
      id: "task-alpha",
      title: "Alpha",
      schedules: [{ kind: "one_off", at: "2026-12-07T10:01:00Z", timezone: "UTC" }],
    });
    const taskB = h.core.createTask({
      id: "task-beta",
      title: "Beta after Alpha",
      schedules: [{ kind: "relative", afterTaskId: taskA.id, offsetMs: 10 * 60_000 }],
    });

    h.clock.advanceByMs(60_000); // 10:01 -> taskA runs & finishes
    await h.core.tick();
    assert.equal(h.core.getTask(taskA.id)?.state, "done");
    assert.equal(h.core.getTaskLogs(taskB.id).runs.length, 0);

    h.clock.advanceByMs(5 * 60_000); // 10:06 -> still too early
    await h.core.tick();
    assert.equal(h.core.getTaskLogs(taskB.id).runs.length, 0);

    h.clock.advanceByMs(5 * 60_000); // 10:11 -> due!
    await h.core.tick();
    assert.equal(h.core.getTaskLogs(taskB.id).runs.length, 1);
    assert.equal(h.core.getTask(taskB.id)?.state, "done");
  } finally {
    await h.cleanup();
  }
});
