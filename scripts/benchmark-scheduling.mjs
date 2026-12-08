import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  CoreService,
  DeterministicLocalAiBackend,
  EncryptedVaultSecretStore,
  ManualSimulatedClock,
  SecretRedactor,
  computeNextOccurrenceAfter,
  parseNaturalSchedule,
} from "../packages/core/dist/index.js";

const ZONES = [
  "UTC",
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "America/Los_Angeles",
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function benchMath(label, iterations, fn) {
  // Warmup
  for (let i = 0; i < Math.min(200, iterations); i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) fn(i);
  const elapsedMs = performance.now() - t0;
  const opsPerSec = Math.round((iterations / elapsedMs) * 1000);
  const usPerOp = (elapsedMs * 1000) / iterations;
  return {
    Operation: label,
    Iterations: iterations,
    "Total (ms)": elapsedMs.toFixed(2),
    "µs/op": usPerOp.toFixed(2),
    "ops/sec": opsPerSec.toLocaleString("en-US"),
  };
}

async function main() {
  process.env.AGENTS_CLOCK_KEYCHAIN_MODE = "vault";
  process.env.AGENTS_CLOCK_AI_BACKEND = "mock";
  process.env.AGENTS_CLOCK_TEST_MODE = "1";

  const baseMs = Date.parse("2026-12-08T01:00:15Z");

  // 1. Pure schedule math throughput
  const oneOffSpec = { kind: "one_off", at: "2026-12-25T15:30:00", timezone: "Asia/Tokyo" };
  const explicitSpec = {
    kind: "explicit_list",
    times: ["2026-12-10T09:00:00", "2026-12-15T12:30:00", "2026-12-20T18:45:00"],
    timezone: "Europe/London",
  };
  const cronSpecs = ZONES.map((tz, i) => ({
    kind: "cron",
    expr: `${(i * 10) % 60} 8-18 * * 1-5`,
    timezone: tz,
  }));
  const rruleSpecs = [
    { kind: "rrule", dtstart: "2026-01-01T09:30:00", rrule: "FREQ=DAILY;INTERVAL=1", timezone: "America/New_York" },
    { kind: "rrule", dtstart: "2026-01-05T14:00:00", rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR", timezone: "Europe/London" },
    { kind: "rrule", dtstart: "2026-01-01T08:15:00", rrule: "FREQ=MONTHLY;BYMONTHDAY=1", timezone: "Asia/Tokyo" },
  ];
  const naturalInputs = [
    "in 15 minutes",
    "every 10 minutes",
    "every weekday at 09:30 America/New_York",
    "30 minutes after task task-a",
  ];

  console.log("\n=== Pure Schedule Math Throughput ===");
  console.table([
    benchMath("one_off next()", 10_000, (i) =>
      computeNextOccurrenceAfter(oneOffSpec, baseMs + i)
    ),
    benchMath("explicit_list next()", 10_000, (i) =>
      computeNextOccurrenceAfter(explicitSpec, baseMs + i)
    ),
    benchMath("cron next() (6 IANA zones)", 5_000, (i) =>
      computeNextOccurrenceAfter(cronSpecs[i % cronSpecs.length], baseMs + (i % 60) * 1000)
    ),
    benchMath("rrule next() (daily/weekly/monthly+DST)", 2_000, (i) =>
      computeNextOccurrenceAfter(rruleSpecs[i % rruleSpecs.length], baseMs + (i % 60) * 1000)
    ),
    benchMath("parseNaturalSchedule()", 2_000, (i) =>
      parseNaturalSchedule(naturalInputs[i % naturalInputs.length], baseMs, "UTC")
    ),
  ]);

  // 2. End-to-end CoreService & ScheduleEngine scaling
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-clock-bench-"));
  const scalingRows = [];

  try {
    for (const N of [100, 500, 1000, 2500, 5000]) {
      const dataDir = path.join(tmpDir, `scale-${N}`);
      const heapBefore = process.memoryUsage().heapUsed;
      const clock = new ManualSimulatedClock("2026-12-08T01:00:15Z");
      const redactor = new SecretRedactor();
      const core = new CoreService({
        dataDir,
        clock,
        redactor,
        secretStore: new EncryptedVaultSecretStore(
          path.join(dataDir, "core-private"),
          redactor,
          "bench-vault-passphrase"
        ),
        aiBackend: new DeterministicLocalAiBackend(),
      });

      const tCreate0 = performance.now();
      for (let i = 0; i < N; i++) {
        const tz = ZONES[i % ZONES.length];
        const mod = i % 4;
        const sched =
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
        core.createTask({ title: `Task ${i}`, schedules: [sched] });
      }
      const createMs = performance.now() - tCreate0;
      const createRate = Math.round((N / createMs) * 1000);

      // Warm up 1 tick
      clock.advanceByMs(1000);
      await core.tick();

      const evalSamples = [];
      const tickSamples = [];
      for (let k = 0; k < 30; k++) {
        clock.advanceByMs(1000);
        const tE0 = performance.now();
        const tasks = core.listTasks();
        core.scheduleEngine.evaluateDue(tasks, clock.nowMs());
        evalSamples.push(performance.now() - tE0);

        clock.advanceByMs(1000);
        const tT0 = performance.now();
        await core.tick();
        tickSamples.push(performance.now() - tT0);
      }
      evalSamples.sort((a, b) => a - b);
      tickSamples.sort((a, b) => a - b);

      const tTl0 = performance.now();
      core.getTimeline();
      const timelineMs = performance.now() - tTl0;

      // 48h sleep catch-up evaluation across all N tasks (50% cron/rrule become due)
      clock.simulateSleepMs(48 * 3_600_000);
      const tCatch0 = performance.now();
      const catchDue = core.scheduleEngine.evaluateDue(core.listTasks(), clock.nowMs());
      const catchUpMs = performance.now() - tCatch0;
      const duePerSec =
        catchUpMs > 0 ? Math.round((catchDue.length / catchUpMs) * 1000) : 0;

      // 200-task dependency + relative cascade evaluation
      const tDep0 = performance.now();
      const depPrereq = core.createTask({
        title: "Cascade Root",
        schedules: [{ id: "root", kind: "one_off", at: "2026-12-25T00:00:00Z", timezone: "UTC" }],
      });
      const cascadeTasks = [];
      for (let j = 0; j < 200; j++) {
        cascadeTasks.push(
          core.createTask({
            title: `Cascade Child ${j}`,
            dependencies: [{ taskId: depPrereq.id, mode: "after_completion" }],
            schedules: [
              {
                id: "rel",
                kind: "relative",
                afterTaskId: depPrereq.id,
                offsetMs: 60_000,
              },
            ],
          })
        );
      }
      const finMs = clock.nowMs();
      core.scheduleEngine.onTaskFinished(depPrereq.id, "done", finMs);
      clock.advanceByMs(60_000);
      core.scheduleEngine.evaluateDue(cascadeTasks, clock.nowMs());
      const cascadeMs = performance.now() - tDep0;

      const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

      scalingRows.push({
        Tasks: N,
        "Create (/s)": createRate.toLocaleString("en-US"),
        "evalDue p50/p95/p99 (ms)": `${percentile(evalSamples, 0.5).toFixed(2)} / ${percentile(evalSamples, 0.95).toFixed(2)} / ${percentile(evalSamples, 0.99).toFixed(2)}`,
        "tick() p50/p95 (ms)": `${percentile(tickSamples, 0.5).toFixed(2)} / ${percentile(tickSamples, 0.95).toFixed(2)}`,
        "Timeline (ms)": timelineMs.toFixed(2),
        "48h CatchUp (ms | due/s)": `${catchUpMs.toFixed(1)} | ${duePerSec.toLocaleString("en-US")}`,
        "200-Cascade (ms)": cascadeMs.toFixed(1),
        "Heap Δ (MB)": heapDeltaMb.toFixed(1),
      });

      await core.close();
    }

    console.log("\n=== CoreService & ScheduleEngine Scaling ===");
    console.table(scalingRows);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
