import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DaemonAlreadyRunningError,
  DaemonSupervisor,
} from "@agents-clock/core";
import { createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("Daemon exclusive lock prevents split-brain startup and cleans up stale PID locks after crash", async () => {
  const h1 = createTestCore("2026-12-07T10:00:00Z");
  const sup1 = new DaemonSupervisor(h1.core, { port: 0, tickIntervalMs: 500 });

  try {
    const info1 = await sup1.start();
    assert.ok(info1.port > 0);

    // Starting a second daemon against the SAME dataDir MUST throw DaemonAlreadyRunningError
    const h2 = createTestCore("2026-12-07T10:00:00Z", { dataDir: h1.tempDir });
    const sup2 = new DaemonSupervisor(h2.core, { port: 0, tickIntervalMs: 500 });
    await assert.rejects(
      () => sup2.start(),
      (err) => err instanceof DaemonAlreadyRunningError && err.existingPid === process.pid
    );
    await h2.core.close();

    await sup1.stop();

    // Simulate SIGKILL leaving stale daemon.json + daemon.lock with a non-existent PID
    fs.mkdirSync(h1.core.corePrivateDir, { recursive: true });
    fs.writeFileSync(
      path.join(h1.core.corePrivateDir, "daemon.json"),
      JSON.stringify({
        pid: 999999,
        instanceId: "dead-instance",
        host: "127.0.0.1",
        port: 59999,
        baseUrl: "http://127.0.0.1:59999",
        startedAt: "2026-12-07T09:00:00Z",
      })
    );
    fs.writeFileSync(
      path.join(h1.core.corePrivateDir, "daemon.lock"),
      JSON.stringify({ pid: 999999, instanceId: "dead-instance" })
    );

    const h3 = createTestCore("2026-12-07T10:00:00Z", { dataDir: h1.tempDir });
    const sup3 = new DaemonSupervisor(h3.core, { port: 0, tickIntervalMs: 500 });
    const info3 = await sup3.start();
    assert.equal(info3.pid, process.pid);
    const staleAudits = h3.core.queryAudit({ action: "daemon.recovered_stale_lock" });
    assert.equal(staleAudits.length, 1);
    await sup3.stop();
  } finally {
    fs.rmSync(h1.tempDir, { recursive: true, force: true });
  }
});

test("Crash recovery handles idempotent step skip, poison-pill abortion, orphaned task state, and interrupted approved proposals", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const countFile = path.join(h.tempDir, "steps.txt");
  const mutFile = path.join(h.tempDir, "outside-effect.txt");
  const extDir = path.join(h.tempDir, "rec-ext");

  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "manifest.json"),
    JSON.stringify({
      id: "test.rec",
      name: "Recovery Test Ext",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Counts invocations for restart recovery tests",
      entrypoint: "./index.mjs",
      capabilities: {
        outsideEffects: true,
        filesystem: {
          read: [countFile, mutFile],
          write: [countFile, mutFile],
        },
      },
      contributions: {
        actions: [
          {
            id: "rec.step",
            name: "Idempotent Step",
            description: "Appends step label",
            hasOutsideEffects: false,
            inputSchema: { type: "object" },
          },
          {
            id: "rec.mutate",
            name: "Outside Mutator",
            description: "Writes outside-effect file",
            hasOutsideEffects: true,
            exposeAsAiTool: false,
            inputSchema: { type: "object" },
          },
        ],
      },
    })
  );
  fs.writeFileSync(
    path.join(extDir, "index.mjs"),
    `import fs from "node:fs";
import { defineExtension } from "@agents-clock/extension-sdk";
const manifest = JSON.parse(fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export default defineExtension({
  manifest,
  actions: {
    "rec.step": async ({ input }) => {
      fs.appendFileSync(${JSON.stringify(countFile)}, String(input.label) + "\\n");
      return { summary: "did " + String(input.label), details: {}, severity: "info" };
    },
    "rec.mutate": async ({ input }) => {
      fs.appendFileSync(${JSON.stringify(mutFile)}, String(input.msg) + "\\n");
      return { summary: "mutated", details: {}, severity: "info" };
    }
  }
});`
  );

  try {
    await h.core.installExtension(extDir, { grantAllRequested: true });

    // 1. Mid-pipeline crash: Step 1 already saved in idempotency_ledger, run left 'running'
    const tMid = h.core.createTask({
      title: "Mid-crash task",
      pipeline: [
        { id: "s1", kind: "action", refId: "rec.step", input: { label: "S1" }, idempotencyKey: "k-s1" },
        { id: "s2", kind: "action", refId: "rec.step", input: { label: "S2" }, idempotencyKey: "k-s2" },
      ],
    });
    h.core.database.db
      .prepare(
        "INSERT INTO idempotency_ledger (scope, idem_key, outcome_json, created_at_ms) VALUES (?, ?, ?, ?)"
      )
      .run(
        `step:${tMid.id}:s1`,
        "k-s1",
        JSON.stringify({ summary: "did S1", details: {}, severity: "info" }),
        h.clock.nowMs()
      );
    h.core.runsRepo.insertRun({
      id: "mid-crash-run",
      taskId: tMid.id,
      triggerReason: "manual",
      status: "running",
      contextVersion: 1,
      queuedAtMs: h.clock.nowMs(),
      startedAtMs: h.clock.nowMs(),
      recoveryCount: 0,
    });

    // 2. Poison-pill run with recovery_count = 3 (maxCrashRecoveries = 3)
    const tPoison = h.core.createTask({ title: "Poison Pill Task" });
    h.core.runsRepo.insertRun({
      id: "poison-run",
      taskId: tPoison.id,
      triggerReason: "manual",
      status: "running",
      contextVersion: 1,
      queuedAtMs: h.clock.nowMs(),
      startedAtMs: h.clock.nowMs(),
      recoveryCount: 3,
    });

    // 3. Task orphaned in state='running' with no active runs
    const tOrphan = h.core.createTask({ title: "Orphaned Running Task" });
    h.core.tasksRepo.updateState(tOrphan.id, "running", h.clock.nowMs(), null);

    // 4. Proposal left in status='approved' mid-crash
    const tProp = h.core.createTask({ title: "Interrupted Proposal Task" });
    h.core.runsRepo.insertRun({
      id: "prop-run",
      taskId: tProp.id,
      triggerReason: "manual",
      status: "succeeded",
      contextVersion: 1,
      queuedAtMs: h.clock.nowMs(),
    });
    const prop = h.core.approvals.createProposal(tProp.id, "prop-run", {
      actionId: "rec.mutate",
      title: "Mutate",
      reason: "Crash test",
      preview: { summary: "Write file", diffOrPayload: { msg: "x" } },
      input: { msg: "x" },
    });
    h.core.database.db
      .prepare(
        "INSERT INTO approvals (id, proposal_id, approver, decision, note, input_sha256, decided_at_ms, consumed_at_ms) VALUES (?, ?, 'human', 'approved', NULL, ?, ?, NULL)"
      )
      .run("app-crash-1", prop.id, prop.inputSha256, h.clock.nowMs());
    h.core.database.db
      .prepare("UPDATE proposed_actions SET status = 'approved' WHERE id = ?")
      .run(prop.id);

    const rec = await h.core.recoverAndTick();
    assert.equal(rec.requeuedInterrupted, 1);
    assert.equal(rec.poisonPillAborted, 1);
    assert.ok(rec.reconciledTasks >= 1);
    assert.equal(rec.interruptedProposals, 1);

    // Verify S1 skipped, S2 ran once
    assert.equal(h.core.runsRepo.getRun("mid-crash-run")?.status, "succeeded");
    assert.deepEqual(fs.readFileSync(countFile, "utf8").trim().split("\n"), ["S2"]);

    // Verify poison-pill failed cleanly
    assert.equal(h.core.runsRepo.getRun("poison-run")?.status, "failed");
    assert.equal(h.core.getTask(tPoison.id)?.state, "failed");

    // Verify orphaned task reconciled
    assert.equal(h.core.getTask(tOrphan.id)?.state, "done");

    // Verify interrupted proposal NEVER auto-replayed outside effect and was marked failed
    assert.equal(fs.existsSync(mutFile), false);
    const updatedProp = h.core.approvals.getProposal(prop.id)!;
    assert.equal(updatedProp.status, "failed");
    assert.equal(updatedProp.executionResult?.details.interruptedByRestart, true);
    assert.equal(updatedProp.executionResult?.details.dispatchedBeforeCrash, false);
  } finally {
    await h.cleanup();
  }
});

test("Worker crash restarts active file.watch triggers and backward NTP clock skew prevents double firing", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const watchDir = path.join(h.tempDir, "watched");
  fs.mkdirSync(watchDir, { recursive: true });

  try {
    await installCommonExtensions(h.core);
    await h.core.grantCapabilities("common.file-watch", {
      filesystem: { read: [watchDir] },
    });

    const watchTask = h.core.createTask({
      title: "Watcher Task",
      schedules: [{ id: "fw", kind: "event", triggerId: "file.watch" }],
      facts: { watchPath: watchDir },
    });
    h.core.attachContext(watchTask.id, { facts: { watchPath: watchDir } });
    await h.core.syncEventTriggers();

    fs.writeFileSync(path.join(watchDir, "a.json"), JSON.stringify({ seq: 1 }));
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(h.core.getTaskLogs(watchTask.id).runs.length, 1);

    // Stop worker (simulating worker crash / capability restart) -> core auto-restarts trigger watcher!
    await h.core.extensionHost.stopWorker("common.file-watch");
    await new Promise((r) => setTimeout(r, 300));

    fs.writeFileSync(path.join(watchDir, "b.json"), JSON.stringify({ seq: 2 }));
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(h.core.getTaskLogs(watchTask.id).runs.length >= 2);

    // Backward NTP clock skew test
    const cronTask = h.core.createTask({
      title: "NTP Skew Cron",
      schedules: [{ id: "every-min", kind: "cron", expr: "* * * * *", timezone: "UTC" }],
    });
    h.clock.setNowMs("2026-12-07T10:05:00Z");
    await h.core.tick();
    assert.equal(h.core.getTaskLogs(cronTask.id).runs.length, 1);

    // Jump clock backward 3 minutes (NTP skew) -> must audit skew and NOT regress watermark or double fire
    h.clock.setNowMs("2026-12-07T10:02:00Z");
    await h.core.tick();
    assert.equal(
      h.core.queryAudit({ taskId: cronTask.id, action: "clock.backward_skew_detected" }).length,
      1
    );

    // Jump back to 10:05:10Z -> 10:05 already fired, must still have only 1 run!
    h.clock.setNowMs("2026-12-07T10:05:10Z");
    await h.core.tick();
    assert.equal(h.core.getTaskLogs(cronTask.id).runs.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("Graceful DaemonSupervisor.stop drains in-flight slow run and preserves queued runs across restart", async () => {
  const h1 = createTestCore("2026-12-07T10:00:00Z", { maxConcurrentRuns: 1 });
  const extDir = path.join(h1.tempDir, "drain-ext");
  const logFile = path.join(h1.tempDir, "drain.jsonl");

  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "manifest.json"),
    JSON.stringify({
      id: "test.drain",
      name: "Drain Test",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Sleeps briefly during graceful shutdown test",
      entrypoint: "./index.mjs",
      capabilities: { filesystem: { read: [logFile], write: [logFile] } },
      contributions: {
        actions: [
          { id: "drain.step", name: "Drain Step", description: "Work", hasOutsideEffects: false, inputSchema: { type: "object" } },
        ],
      },
    })
  );
  fs.writeFileSync(
    path.join(extDir, "index.mjs"),
    `import fs from "node:fs";
import { defineExtension } from "@agents-clock/extension-sdk";
const manifest = JSON.parse(fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export default defineExtension({
  manifest,
  actions: {
    "drain.step": async ({ input }) => {
      await new Promise((r) => setTimeout(r, Number(input.delayMs ?? 180)));
      fs.appendFileSync(${JSON.stringify(logFile)}, String(input.tag) + "\\n");
      return { summary: String(input.tag), details: {}, severity: "info" };
    }
  }
});`
  );

  try {
    await h1.core.installExtension(extDir, { grantAllRequested: true });
    await h1.core.extensionHost.pingWorker("test.drain");

    const sup1 = new DaemonSupervisor(h1.core, { port: 0, tickIntervalMs: 5000 });
    await sup1.start();

    const task = h1.core.createTask({
      title: "Graceful Drain Task",
      maxConcurrency: 1,
      pipeline: [{ id: "d", kind: "action", refId: "drain.step", input: { delayMs: 200, tag: "run" } }],
    });

    const r1 = (await h1.core.runNow(task.id, { wait: false }))!;
    const r2 = (await h1.core.runNow(task.id, { wait: false }))!;
    await new Promise((r) => setTimeout(r, 25));

    // Stop sup1 while r1 is running and r2 is queued -> r1 drains cleanly, r2 preserved as queued
    await sup1.stop({ drainTimeoutMs: 3000 });

    // Reopen fresh CoreService on same dataDir -> verify r1 succeeded and r2 recovers & runs!
    const h2 = createTestCore("2026-12-07T10:00:00Z", {
      dataDir: h1.tempDir,
      maxConcurrentRuns: 1,
    });
    assert.equal(h2.core.runsRepo.getRun(r1.id)?.status, "succeeded");
    assert.equal(h2.core.runsRepo.getRun(r2.id)?.status, "queued");

    const sup2 = new DaemonSupervisor(h2.core, { port: 0, tickIntervalMs: 5000 });
    await sup2.start();
    const r2Done = await h2.core.getRunStatus(r2.id, { waitMs: 3000 });
    assert.equal(r2Done.run.status, "succeeded");
    await sup2.stop();
  } finally {
    fs.rmSync(h1.tempDir, { recursive: true, force: true });
  }
});
