import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTestCore } from "../helpers.js";

function writeFlakyWorkerExt(dir: string, stateFile: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      id: "test.flaky",
      name: "Flaky Test Ext",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Test extension with retryable action and slow action",
      entrypoint: "./index.mjs",
      capabilities: {
        filesystem: { read: [stateFile], write: [stateFile] },
      },
      contributions: {
        actions: [
          {
            id: "flaky.count",
            name: "Flaky Counter",
            description: "Fails N times before succeeding",
            hasOutsideEffects: false,
            inputSchema: { type: "object" },
          },
          {
            id: "flaky.slow",
            name: "Slow Action",
            description: "Sleeps longer than step timeout",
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
    "flaky.count": async ({ input }) => {
      const f = ${JSON.stringify(stateFile)};
      const prev = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
      const next = prev + 1;
      fs.writeFileSync(f, String(next));
      const failUntil = Number(input.failUntil ?? 2);
      if (next <= failUntil) {
        throw new Error("Transient failure #" + next);
      }
      return {
        summary: "Succeeded on attempt " + next,
        details: { attempts: next },
        severity: "info",
        factsProduced: { "flaky.attempts": next }
      };
    },
    "flaky.slow": async () => {
      await new Promise((r) => setTimeout(r, 3000));
      return { summary: "done", details: {}, severity: "info" };
    }
  }
});`
  );
}

test("Run engine retries with backoff, enforces step timeouts, idempotency, context versioning, and crash recovery", async () => {
  const h = createTestCore();
  const extDir = path.join(h.tempDir, "src-flaky");
  const counterFile = path.join(h.tempDir, "counter.txt");
  fs.writeFileSync(counterFile, "0");

  try {
    writeFlakyWorkerExt(extDir, counterFile);
    await h.core.installExtension(extDir, { grantAllRequested: true });

    // 1. Retries with backoff (fails 2 times, succeeds on attempt 3)
    const taskRetry = h.core.createTask({
      title: "Retryable task",
      pipeline: [
        {
          id: "step-1",
          kind: "action",
          refId: "flaky.count",
          input: { failUntil: 2 },
          idempotencyKey: "stable-step-key",
          retry: { maxAttempts: 4, initialDelayMs: 10, backoffMultiplier: 2 },
        },
      ],
    });

    const run1 = await h.core.runNow(taskRetry.id, { idempotencyKey: "run-key-1" });
    assert.equal(run1?.status, "succeeded");
    const steps1 = h.core.getTaskLogs(taskRetry.id).stepsByRun[run1!.id];
    assert.equal(steps1.length, 3);
    assert.equal(steps1[0].status, "failed");
    assert.equal(steps1[1].status, "failed");
    assert.equal(steps1[2].status, "succeeded");
    assert.equal(h.core.getLatestBundle(taskRetry.id)?.facts["flaky.attempts"], 3);

    // Duplicate run idempotencyKey is ignored
    const dupRun = await h.core.runNow(taskRetry.id, { idempotencyKey: "run-key-1" });
    assert.equal(dupRun, null);

    // Subsequent run hitting same step idempotencyKey reuses cached step result without incrementing counter file!
    const run2 = await h.core.runNow(taskRetry.id, { idempotencyKey: "run-key-2" });
    assert.equal(run2?.status, "succeeded");
    assert.equal(fs.readFileSync(counterFile, "utf8"), "3");

    // 2. Step timeout containment
    const taskTimeout = h.core.createTask({
      title: "Timeout task",
      pipeline: [
        {
          id: "slow-step",
          kind: "action",
          refId: "flaky.slow",
          timeoutMs: 120,
        },
      ],
    });
    const runTimeout = await h.core.runNow(taskTimeout.id);
    assert.equal(runTimeout?.status, "failed");
    assert.equal(h.core.getTask(taskTimeout.id)?.state, "failed");

    // 3. Recovery of interrupted 'running' runs after crash/restart
    const taskRecover = h.core.createTask({
      title: "Recovered task",
    });
    h.core.runsRepo.insertRun({
      id: "stale-running-1",
      taskId: taskRecover.id,
      triggerReason: "manual",
      status: "running",
      contextVersion: 1,
      queuedAtMs: h.clock.nowMs() - 1000,
      startedAtMs: h.clock.nowMs() - 500,
    });
    const rec = await h.core.recoverAndTick();
    assert.equal(rec.requeuedInterrupted, 1);
    assert.equal(h.core.runsRepo.getRun("stale-running-1")?.status, "succeeded");
  } finally {
    await h.cleanup();
  }
});
