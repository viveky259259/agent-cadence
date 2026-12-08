import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CoreService,
  DaemonSupervisor,
  DeterministicLocalAiBackend,
  EncryptedVaultSecretStore,
  SecretRedactor,
} from "agent-cadence-core";
import { AutoRoutingMcpBackend, createAgentsClockMcpServer } from "agent-cadence-mcp";
import { REPO_ROOT, extPath, installCommonExtensions } from "../helpers.js";

test("MCP AutoRoutingMcpBackend works offline, switches to live daemon, handles HMAC webhooks, resilient file/maildir watchers, restart recovery, and human-only approvals", async () => {
  const dataDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ac-mcp-prod-"))
  );
  const maildir = path.join(dataDir, "maildir");
  const ledgerPath = path.join(dataDir, "ledger.jsonl");
  fs.mkdirSync(maildir, { recursive: true });

  // Mock CI server for deploy-watch rerun verification
  let rerunHits = 0;
  const mockCi = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/ci/rerun") {
      rerunHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, rerunHits }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mockCi.listen(0, "127.0.0.1", r));
  const ciPort = (mockCi.address() as { port: number }).port;

  // Match default vault passphrase so AutoRoutingMcpBackend & CoreService share identical secret store
  const prevVaultEnv = process.env.AGENTS_CLOCK_VAULT_KEY;
  process.env.AGENTS_CLOCK_VAULT_KEY = "test-suite-vault-passphrase";

  const makeLiveCore = () => {
    const redactor = new SecretRedactor();
    const secretStore = new EncryptedVaultSecretStore(
      path.join(dataDir, "core-private"),
      redactor,
      "test-suite-vault-passphrase"
    );
    return new CoreService({
      dataDir,
      redactor,
      secretStore,
      aiBackend: new DeterministicLocalAiBackend(),
    });
  };

  // Pre-install extensions & HMAC secret once before connecting MCP
  {
    const setupCore = makeLiveCore();
    await installCommonExtensions(setupCore);
    setupCore.setSecret("ci_hmac", "super_hmac_secret_value", "setup");
    await setupCore.grantCapabilities("common.webhook", {
      network: [`127.0.0.1:${ciPort}`],
      secrets: ["ci_hmac"],
      outsideEffects: true,
    });
    await setupCore.grantCapabilities("common.email-trigger", {
      filesystem: { read: [maildir] },
    });
    await setupCore.installExtension(extPath("extensions/packs/deploy-watch"), {
      grants: { network: [`127.0.0.1:${ciPort}`], outsideEffects: true },
    });
    await setupCore.installExtension(extPath("extensions/packs/bill-renewal"), {
      grants: {
        filesystem: { read: [ledgerPath], write: [ledgerPath] },
        outsideEffects: true,
      },
    });
    await setupCore.close();
  }

  const backend = new AutoRoutingMcpBackend(dataDir);
  const mcpServer = createAgentsClockMcpServer(backend);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "prod-coding-agent", version: "1.0.0" });

  let sup1: DaemonSupervisor | null = null;
  let sup2: DaemonSupervisor | null = null;

  const callJson = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0].text;
    return { isError: Boolean(res.isError), body: JSON.parse(text) as Record<string, unknown> };
  };

  try {
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // Verify zero approval tools exposed to MCP
    const toolsList = await client.listTools();
    const names = toolsList.tools.map((t) => t.name);
    assert.ok(names.includes("create_task"));
    assert.ok(names.includes("get_run_status"));
    assert.ok(names.includes("get_attention_queue"));
    assert.ok(names.includes("emit_trigger"));
    assert.equal(names.includes("approve_proposal"), false);
    assert.equal(names.includes("reject_proposal"), false);

    // Phase A: MCP Offline Mode (no daemon running yet)
    const adhoc = await callJson("create_task", {
      title: "Offline Ad-Hoc AI Check",
      naturalSchedule: "every weekday at 09:00 America/New_York",
      aiPrompt: "Check system context",
      aiModel: "claude-sonnet-5-5",
      queueOverflowPolicy: "coalesce",
    });
    assert.equal(adhoc.isError, false);
    assert.equal(backend.getActiveMode(), "local");
    const adhocTaskId = String(adhoc.body.taskId);

    const trigAdhoc = await callJson("trigger_task_run", {
      taskId: adhocTaskId,
      wait: true,
    });
    assert.equal((trigAdhoc.body.run as { status: string }).status, "succeeded");

    // Verify resources & prompts offline
    const timelineRes = await client.readResource({ uri: "clock://timeline" });
    const timelineFirst = timelineRes.contents[0];
    assert.ok(timelineFirst && "text" in timelineFirst && timelineFirst.text);
    const taskRes = await client.readResource({ uri: `clock://tasks/${adhocTaskId}` });
    const taskFirst = taskRes.contents[0];
    assert.ok(taskFirst && "text" in taskFirst && String(taskFirst.text).includes(adhocTaskId));
    const promptRes = await client.getPrompt({ name: "triage_attention_queue" });
    assert.equal(promptRes.messages.length, 1);

    // Verify invalid task query returns clean MCP isError=true
    const missing = await callJson("query_task_results", { taskId: "nonexistent-id" });
    assert.equal(missing.isError, true);

    // Phase B: Boot Live Daemon mid-session -> MCP seamlessly switches to HTTP routing!
    const core1 = makeLiveCore();
    sup1 = new DaemonSupervisor(core1, { port: 0, tickIntervalMs: 80 });
    await sup1.start();

    const extsOverDaemon = await callJson("list_extensions");
    assert.equal(extsOverDaemon.isError, false);
    assert.equal(backend.getActiveMode(), "http");

    // 1. Deploy-watch HMAC-signed webhook test via MCP emit_trigger
    const ciTaskRes = await callJson("create_task_from_template", {
      templateId: "ops.deploy_watch",
      title: "MCP Deploy Watch",
      params: { source: "ci" },
    });
    const ciTaskId = String(ciTaskRes.body.taskId);

    const ciPayload = {
      source: "ci",
      deliveryId: "mcp-ci-001",
      service: "billing-api",
      pipelineId: "p-77",
      status: "failed",
      logSnippet: "Connection refused to redis",
      rerunUrl: `http://127.0.0.1:${ciPort}/ci/rerun`,
    };
    const badSig = await callJson("emit_trigger", {
      triggerId: "webhook.inbound",
      payload: ciPayload,
      headers: {
        "x-webhook-secret-handle": "ci_hmac",
        "x-hub-signature-256": "sha256=deadbeef",
      },
    });
    assert.equal(badSig.body.matched, false);

    const validSig =
      "sha256=" +
      crypto
        .createHmac("sha256", "super_hmac_secret_value")
        .update(JSON.stringify(ciPayload))
        .digest("hex");
    const goodSig = await callJson("emit_trigger", {
      triggerId: "webhook.inbound",
      payload: ciPayload,
      headers: {
        "x-webhook-secret-handle": "ci_hmac",
        "x-hub-signature-256": validSig,
      },
    });
    assert.equal(goodSig.body.matched, true);
    assert.ok((goodSig.body.triggeredTasks as string[]).includes(ciTaskId));

    const attn = await callJson("get_attention_queue");
    assert.ok((attn.body.incidents as unknown[]).length >= 1);
    assert.ok((attn.body.proposals as unknown[]).length >= 1);
    assert.equal(rerunHits, 0);

    // Snooze & Acknowledge via MCP
    await callJson("snooze_task", { taskId: ciTaskId, durationOrIso: "10m" });
    await callJson("acknowledge_task", { taskId: ciTaskId, note: "Triaged by MCP" });

    // 2. Live background maildir watcher resilience (ignores hidden/tmp/corrupt, triggers valid EML)
    const billTaskRes = await callJson("create_task_from_template", {
      templateId: "billing.bill_due",
      title: "MCP Maildir Bill",
      params: {
        maildirPath: maildir,
        "bill.ledgerPath": ledgerPath,
        "bill.remindDaysBefore": 5,
      },
    });
    const billTaskId = String(billTaskRes.body.taskId);

    // Wait a tick so daemon's syncEventTriggers starts email.inbound_rule watcher
    await new Promise((r) => setTimeout(r, 200));

    fs.writeFileSync(path.join(maildir, ".DS_Store"), "junk");
    fs.writeFileSync(path.join(maildir, "draft.eml.tmp"), "partial");
    fs.writeFileSync(path.join(maildir, "broken.json"), "{not-valid-json");
    fs.writeFileSync(
      path.join(maildir, "invoice.eml"),
      [
        "Message-ID: mail-mcp-999",
        "From: billing@example.local",
        "Subject: Monthly Invoice",
        "  Folded Continuation",
        "",
        "Vendor: AcmeCloud",
        "Amount: $299.00",
        "Due Date: 2026-12-08",
      ].join("\n")
    );

    let billLogs: { runs?: unknown[]; bundle?: { facts?: Record<string, unknown> } } = {};
    for (let i = 0; i < 30; i++) {
      const q = await callJson("query_task_results", { taskId: billTaskId });
      billLogs = q.body as typeof billLogs;
      if ((billLogs.runs?.length ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(billLogs.runs?.length, 1);
    assert.equal(billLogs.bundle?.facts?.["bill.vendor"], "AcmeCloud");
    assert.equal(billLogs.bundle?.facts?.["bill.amount"], 299);

    // 3. Daemon restart mid-MCP-session -> MCP seamlessly switches across restart!
    await sup1.stop();
    sup1 = null;

    // While daemon is temporarily down, MCP still resolves via local fallback
    const midOffline = await callJson("get_timeline_and_queue");
    assert.equal(midOffline.isError, false);
    assert.equal(backend.getActiveMode(), "local");

    // Start new daemon sup2 -> MCP routes back to sup2 seamlessly
    const core2 = makeLiveCore();
    sup2 = new DaemonSupervisor(core2, { port: 0, tickIntervalMs: 80 });
    await sup2.start();

    const backOnline = await callJson("query_task_results", { taskId: ciTaskId });
    assert.equal(backOnline.isError, false);
    assert.equal(backend.getActiveMode(), "http");

    // 4. Verify `agent-cadence mcp-config` CLI outputs valid MCP config JSON
    const cliBin = path.join(REPO_ROOT, "packages/cli/dist/index.js");
    const mcpCfgOut = JSON.parse(
      execFileSync(process.execPath, [cliBin, "--data-dir", dataDir, "mcp-config"], {
        encoding: "utf8",
      })
    ) as { mcpServers: { "agent-cadence": { command: string; args: string[]; env: Record<string, string> } } };
    assert.equal(mcpCfgOut.mcpServers["agent-cadence"].env.AGENT_CADENCE_DATA_DIR, dataDir);
    assert.equal(mcpCfgOut.mcpServers["agent-cadence"].env.AGENTS_CLOCK_DATA_DIR, dataDir);
    assert.ok(mcpCfgOut.mcpServers["agent-cadence"].args[0].endsWith("mcp/dist/index.js"));
  } finally {
    if (prevVaultEnv === undefined) delete process.env.AGENTS_CLOCK_VAULT_KEY;
    else process.env.AGENTS_CLOCK_VAULT_KEY = prevVaultEnv;
    await client.close();
    await mcpServer.close();
    await backend.close();
    if (sup1) await sup1.stop();
    if (sup2) await sup2.stop();
    await new Promise<void>((r) => mockCi.close(() => r()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
