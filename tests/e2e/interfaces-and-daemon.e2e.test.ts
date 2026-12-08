import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  DaemonSupervisor,
  generateLaunchdPlist,
} from "agent-cadence-core";
import { createAgentsClockMcpServer } from "agent-cadence-mcp";
import { getUiAssetsDir } from "agent-cadence-ui";
import { REPO_ROOT, createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("CLI, Local Web UI, MCP server, and launchd plist work end-to-end", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const cliBin = path.join(REPO_ROOT, "packages/cli/dist/index.js");

  try {
    // 1. Verify launchd plist passes macOS plutil -lint
    const plistXml = generateLaunchdPlist({
      cliScriptPath: cliBin,
      dataDir: h.tempDir,
      port: 4999,
    });
    const plistFile = path.join(h.tempDir, "com.agentsclock.daemon.plist");
    fs.writeFileSync(plistFile, plistXml);
    execFileSync("/usr/bin/plutil", ["-lint", plistFile], { stdio: "pipe" });

    // 2. Verify CLI against temp --data-dir (vault mode)
    const cliEnv = {
      ...process.env,
      AGENTS_CLOCK_KEYCHAIN_MODE: "vault",
      AGENTS_CLOCK_VAULT_KEY: "test-suite-vault-passphrase",
      AGENTS_CLOCK_AI_BACKEND: "mock",
    };
    const runCli = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliBin, "--data-dir", h.tempDir, "--json", ...args], {
          env: cliEnv,
          encoding: "utf8",
        })
      );

    await h.core.close(); // release DB lock before CLI short-lived commands

    const extInstallOut = runCli(["ext", "install", extPath("examples/ext-hello"), "--grant-requested"]);
    assert.equal(extInstallOut.id, "example.hello");

    const tplListOut = runCli(["templates", "list"]);
    assert.ok(tplListOut.some((t: { id: string }) => t.id === "hello.daily_ping"));

    const addedTask = runCli([
      "tasks",
      "add",
      "--title",
      "CLI Created Hello Task",
      "--template",
      "hello.daily_ping",
      "--schedule",
      "every 5 minutes",
    ]);
    assert.ok(addedTask.id);

    const runRes = runCli(["tasks", "run-now", addedTask.id]);
    assert.equal(runRes.run.status, "succeeded");

    const auditVerify = runCli(["audit", "verify"]);
    assert.equal(auditVerify.valid, true);

    // 3. Re-open CoreService & test MCP Server + HTTP/Web UI
    const h2 = createTestCore("2026-12-07T10:00:00Z");
    try {
      await installCommonExtensions(h2.core);
      await h2.core.installExtension(extPath("examples/ext-hello"), {
        grantAllRequested: true,
      });

      const mcpServer = createAgentsClockMcpServer(h2.core);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-coding-agent", version: "1.0.0" });
      await Promise.all([
        mcpServer.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      assert.ok(toolNames.includes("create_task_from_template"));
      assert.ok(toolNames.includes("attach_task_context"));
      assert.ok(toolNames.includes("query_task_results"));
      assert.equal(toolNames.includes("approve_proposal"), false);

      const createdRes = await client.callTool({
        name: "create_task_from_template",
        arguments: {
          templateId: "hello.daily_ping",
          title: "MCP Hello Task",
        },
      });
      const createdJson = JSON.parse(
        (createdRes.content as Array<{ text: string }>)[0].text
      );
      assert.ok(createdJson.taskId);

      await client.callTool({
        name: "attach_task_context",
        arguments: {
          taskId: createdJson.taskId,
          appendFreeText: "Added mid-conversation",
          facts: { note: "from-mcp" },
        },
      });
      await client.callTool({
        name: "trigger_task_run",
        arguments: { taskId: createdJson.taskId },
      });
      const queryRes = await client.callTool({
        name: "query_task_results",
        arguments: { taskId: createdJson.taskId },
      });
      const queried = JSON.parse(
        (queryRes.content as Array<{ text: string }>)[0].text
      );
      assert.equal(queried.runs.length, 1);
      assert.equal(queried.bundle.facts["hello.lastGreeting"], "Hello, world!");

      // Start HTTP Server with Web UI
      const sup = new DaemonSupervisor(h2.core, {
        port: 0,
        tickIntervalMs: 5000,
        uiAssetsDir: getUiAssetsDir(),
      });
      const info = await sup.start();
      const html = await fetch(info.baseUrl + "/").then((r) => r.text());
      assert.ok(html.includes("Agent Cadence"));
      const timeline = await fetch(info.baseUrl + "/api/v1/timeline").then((r) =>
        r.json() as Promise<{ upcoming: unknown[] }>
      );
      assert.ok(timeline.upcoming.length >= 1);
      await sup.stop();
      await client.close();
      await mcpServer.close();
    } finally {
      fs.rmSync(h2.tempDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(h.tempDir, { recursive: true, force: true });
  }
});

test("Real daemon subprocess restart catches up a scheduled run missed while offline", async () => {
  const dataDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ac-daemon-restart-"))
  );
  const cliBin = path.join(REPO_ROOT, "packages/cli/dist/index.js");
  const env = {
    ...process.env,
    AGENTS_CLOCK_KEYCHAIN_MODE: "vault",
    AGENTS_CLOCK_AI_BACKEND: "mock",
  };

  const spawnDaemon = () =>
    spawn(
      process.execPath,
      [cliBin, "--data-dir", dataDir, "daemon", "start", "--port", "0", "--tick-ms", "100"],
      { env, stdio: ["ignore", "pipe", "pipe"] }
    );

  const waitForDaemonJson = async (): Promise<{ baseUrl: string; pid: number }> => {
    const infoPath = path.join(dataDir, "core-private", "daemon.json");
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(infoPath)) {
        try {
          const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
          const res = await fetch(`${info.baseUrl}/api/v1/health`);
          if (res.ok) return info;
        } catch {
          // Wait
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error("Daemon did not become healthy in time");
  };

  try {
    // Boot daemon #1
    const d1 = spawnDaemon();
    const info1 = await waitForDaemonJson();

    // Schedule a one-off task 700ms in the future
    const targetIso = new Date(Date.now() + 700).toISOString();
    const created = (await fetch(`${info1.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Survive Restart & Sleep Task",
        schedules: [
          {
            id: "one-shot",
            kind: "one_off",
            at: targetIso,
            timezone: "UTC",
            catchUp: { mode: "run_once" },
          },
        ],
      }),
    }).then((r) => r.json())) as { id: string };

    // Stop daemon #1 BEFORE 700ms elapses
    d1.kill("SIGTERM");
    await new Promise<void>((r) => d1.once("exit", () => r()));

    // Wait while daemon is offline so scheduled time passes completely
    await new Promise((r) => setTimeout(r, 950));

    // Boot daemon #2 -> recoverAndTick catches up the missed one-off task!
    const d2 = spawnDaemon();
    try {
      const info2 = await waitForDaemonJson();
      let logs: { runs: Array<{ status: string; triggerReason: string }> } = { runs: [] };
      for (let i = 0; i < 30; i++) {
        logs = (await fetch(`${info2.baseUrl}/api/v1/tasks/${created.id}/logs`).then((r) =>
          r.json()
        )) as typeof logs;
        if (logs.runs.length >= 1 && logs.runs[0].status === "succeeded") break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(logs.runs.length, 1);
      assert.equal(logs.runs[0].status, "succeeded");
    } finally {
      d2.kill("SIGTERM");
      await new Promise<void>((r) => d2.once("exit", () => r()));
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
