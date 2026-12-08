import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { QueueFullError } from "@agents-clock/core";
import { createTestCore } from "../helpers.js";

function writeSlowWorkerExt(dir: string, logFile: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      id: "test.slow",
      name: "Slow Queue Test Ext",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Sleeps briefly for queue concurrency testing",
      entrypoint: "./index.mjs",
      capabilities: {
        filesystem: { read: [logFile], write: [logFile] },
      },
      contributions: {
        actions: [
          {
            id: "slow.work",
            name: "Slow Work",
            description: "Sleeps for delayMs",
            hasOutsideEffects: false,
            inputSchema: { type: "object" },
          },
        ],
      },
    })
  );
  fs.writeFileSync(
    path.join(dir, "index.mjs"),
    `import fs from "node:fs";
import { defineExtension } from "@agents-clock/extension-sdk";
const manifest = JSON.parse(fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export default defineExtension({
  manifest,
  actions: {
    "slow.work": async ({ runId, taskId, input }) => {
      const delay = Number(input.delayMs ?? 120);
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "start", runId, taskId, ts: Date.now() }) + "\\n");
      await new Promise((r) => setTimeout(r, delay));
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "end", runId, taskId, ts: Date.now() }) + "\\n");
      return {
        summary: "completed " + String(input.label ?? runId),
        details: { delay },
        severity: "info",
      };
    }
  }
});`
  );
}

test("Queue enforces maxConcurrentRuns & per-task maxConcurrency, reports queue snapshots, self-drains, and supports wait modes", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z", { maxConcurrentRuns: 2 });
  const extDir = path.join(h.tempDir, "slow-ext");
  const logFile = path.join(h.tempDir, "work.jsonl");

  try {
    writeSlowWorkerExt(extDir, logFile);
    await h.core.installExtension(extDir, { grantAllRequested: true });
    // Pre-warm worker so startup doesn't skew short timing assertions
    await h.core.extensionHost.pingWorker("test.slow");

    const t1 = h.core.createTask({
      title: "Task 1",
      maxConcurrency: 1,
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 120 } }],
    });
    const t2 = h.core.createTask({
      title: "Task 2",
      maxConcurrency: 1,
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 120 } }],
    });
    const t3 = h.core.createTask({
      title: "Task 3",
      maxConcurrency: 1,
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 120 } }],
    });

    // Launch 5 runs asynchronously (wait: false)
    const r1 = await h.core.runNow(t1.id, { wait: false });
    const r1b = await h.core.runNow(t1.id, { wait: false });
    const r2 = await h.core.runNow(t2.id, { wait: false });
    const r3 = await h.core.runNow(t3.id, { wait: false });
    const r2b = await h.core.runNow(t2.id, { wait: false });
    assert.ok(r1 && r1b && r2 && r3 && r2b);

    // Wait 20ms so atomic claim has launched first 2 eligible slots (r1 on t1, r2 on t2!)
    await new Promise((r) => setTimeout(r, 20));
    const snap = h.core.getQueueSnapshot();
    assert.ok(snap.activeCount <= 2, `Expected activeCount <= 2, got ${snap.activeCount}`);
    assert.ok(snap.queuedCount >= 3, `Expected queuedCount >= 3, got ${snap.queuedCount}`);
    assert.deepEqual(
      snap.queuedRuns.map((q) => q.queuePosition),
      snap.queuedRuns.map((_q, i) => i + 1)
    );

    // Wait with short timeout -> returns timedOut state (still queued/running), then wait until complete!
    const shortWait = await h.core.runNow(t3.id, { wait: true, waitTimeoutMs: 30 });
    assert.ok(shortWait);
    const finalStatus = await h.core.getRunStatus(shortWait.id, { waitMs: 5000 });
    assert.equal(finalStatus.run.status, "succeeded");
    assert.equal(finalStatus.queuePosition, null);

    // Confirm all 6 runs self-drained cleanly without ever calling tick()!
    for (const r of [r1, r1b, r2, r3, r2b]) {
      const done = await h.core.getRunStatus(r.id, { waitMs: 5000 });
      assert.equal(done.run.status, "succeeded");
    }

    // Verify global concurrency never exceeded 2 at any instant in logFile
    const events = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; runId: string; taskId: string });
    let active = 0;
    let peak = 0;
    for (const ev of events) {
      if (ev.event === "start") {
        active += 1;
        peak = Math.max(peak, active);
      } else {
        active -= 1;
      }
    }
    assert.ok(peak <= 2, `Peak concurrent execution was ${peak}, expected <= 2`);
  } finally {
    await h.cleanup();
  }
});

test("Queue overflow policies (coalesce, drop_oldest, reject) handle burst traffic deterministically", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z", { maxConcurrentRuns: 4 });
  const extDir = path.join(h.tempDir, "burst-ext");
  const logFile = path.join(h.tempDir, "burst.jsonl");

  try {
    writeSlowWorkerExt(extDir, logFile);
    await h.core.installExtension(extDir, { grantAllRequested: true });
    await h.core.extensionHost.pingWorker("test.slow");

    // 1. Coalesce policy: burst triggers merge into a single queued run
    const tCoalesce = h.core.createTask({
      title: "Coalesce Task",
      maxConcurrency: 1,
      maxQueued: 2,
      queueOverflowPolicy: "coalesce",
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 120 } }],
    });
    const first = await h.core.runNow(tCoalesce.id, { wait: false, triggerReason: "initial" });
    assert.ok(first);
    const c1 = h.core.runEngine.enqueueRun({
      taskId: tCoalesce.id,
      triggerReason: "burst-1",
      triggerPayload: { seq: 1 },
    });
    const c2 = h.core.runEngine.enqueueRun({
      taskId: tCoalesce.id,
      triggerReason: "burst-2",
      triggerPayload: { seq: 2 },
    });
    const c3 = h.core.runEngine.enqueueRun({
      taskId: tCoalesce.id,
      triggerReason: "burst-3",
      triggerPayload: { seq: 3 },
    });
    assert.equal(c1?.id, c2?.id);
    assert.equal(c2?.id, c3?.id);
    assert.equal(c3?.triggerReason, "burst-3");
    assert.equal(h.core.runsRepo.countQueuedForTask(tCoalesce.id), 1);

    // 2. drop_oldest policy: caps queued depth to maxQueued=2 by cancelling oldest queued run
    const tDrop = h.core.createTask({
      title: "Drop Oldest Task",
      maxConcurrency: 1,
      maxQueued: 2,
      queueOverflowPolicy: "drop_oldest",
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 100 } }],
    });
    await h.core.runNow(tDrop.id, { wait: false, triggerReason: "active" });
    const d1 = h.core.runEngine.enqueueRun({ taskId: tDrop.id, triggerReason: "q1" })!;
    const d2 = h.core.runEngine.enqueueRun({ taskId: tDrop.id, triggerReason: "q2" })!;
    const d3 = h.core.runEngine.enqueueRun({ taskId: tDrop.id, triggerReason: "q3" })!;
    assert.equal(h.core.runsRepo.getRun(d1.id)?.status, "cancelled");
    assert.equal(h.core.runsRepo.countQueuedForTask(tDrop.id), 2);

    // 3. reject policy: throws QueueFullError when queued runs hit maxQueued=1
    const tReject = h.core.createTask({
      title: "Reject Overflow Task",
      maxConcurrency: 1,
      maxQueued: 1,
      queueOverflowPolicy: "reject",
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 100 } }],
    });
    await h.core.runNow(tReject.id, { wait: false, triggerReason: "active" });
    h.core.runEngine.enqueueRun({ taskId: tReject.id, triggerReason: "q1" });
    assert.throws(
      () => h.core.runEngine.enqueueRun({ taskId: tReject.id, triggerReason: "q2" }),
      (err) => err instanceof QueueFullError
    );

    // Wait for remaining queued work on d2/d3/c3 to settle cleanly
    await h.core.getRunStatus(d2.id, { waitMs: 5000 });
    await h.core.getRunStatus(d3.id, { waitMs: 5000 });
    await h.core.getRunStatus(c3!.id, { waitMs: 5000 });
  } finally {
    await h.cleanup();
  }
});

test("Snoozing holds queued runs safely and cancelRun unblocks concurrencyGroup slots", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z", { maxConcurrentRuns: 4 });
  const extDir = path.join(h.tempDir, "grp-ext");
  const logFile = path.join(h.tempDir, "grp.jsonl");

  try {
    writeSlowWorkerExt(extDir, logFile);
    await h.core.installExtension(extDir, { grantAllRequested: true });
    await h.core.extensionHost.pingWorker("test.slow");

    // 1. Snooze holds queued runs without losing snoozedUntilMs
    const tSnooze = h.core.createTask({
      title: "Snoozable Queue Task",
      maxConcurrency: 1,
      pipeline: [{ id: "s", kind: "action", refId: "slow.work", input: { delayMs: 80 } }],
    });
    const activeRun = await h.core.runNow(tSnooze.id, { wait: false });
    const queuedRun = h.core.runEngine.enqueueRun({
      taskId: tSnooze.id,
      triggerReason: "waiting_behind_snooze",
    })!;
    h.core.snoozeTask(tSnooze.id, "5 minutes", "user");

    const snapWhileSnoozed = h.core.getQueueSnapshot();
    const qItem = snapWhileSnoozed.queuedRuns.find((q) => q.run.id === queuedRun.id);
    assert.equal(qItem?.heldReason, "task_snoozed");

    // Wait for activeRun to finish; snoozed task MUST remain snoozed and queuedRun must stay queued
    await h.core.getRunStatus(activeRun!.id, { waitMs: 3000 });
    assert.equal(h.core.getTask(tSnooze.id)?.state, "snoozed");
    assert.equal(h.core.runsRepo.getRun(queuedRun.id)?.status, "queued");

    // Advance past snooze and tick -> wakes and drains queuedRun!
    h.clock.advanceByMs(6 * 60_000);
    await h.core.tick();
    const afterWake = await h.core.getRunStatus(queuedRun.id, { waitMs: 3000 });
    assert.equal(afterWake.run.status, "succeeded");

    // 2. Cancelling a run waiting on concurrencyGroup cancels immediately without waiting for holder
    const tHolder = h.core.createTask({
      title: "Group Holder",
      pipeline: [
        {
          id: "s",
          kind: "action",
          refId: "slow.work",
          input: { delayMs: 250 },
          concurrencyGroup: "mutex-a",
        },
      ],
    });
    const tWaiter = h.core.createTask({
      title: "Group Waiter",
      pipeline: [
        {
          id: "s",
          kind: "action",
          refId: "slow.work",
          input: { delayMs: 50 },
          concurrencyGroup: "mutex-a",
        },
      ],
    });
    const rHolder = (await h.core.runNow(tHolder.id, { wait: false }))!;
    await new Promise((r) => setTimeout(r, 20));
    const rWaiter = (await h.core.runNow(tWaiter.id, { wait: false }))!;
    await new Promise((r) => setTimeout(r, 20));

    h.core.cancelRun(rWaiter.id, "test");
    const waiterRes = await h.core.getRunStatus(rWaiter.id, { waitMs: 2000 });
    assert.equal(waiterRes.run.status, "cancelled");
    const holderRes = await h.core.getRunStatus(rHolder.id, { waitMs: 3000 });
    assert.equal(holderRes.run.status, "succeeded");
  } finally {
    await h.cleanup();
  }
});
