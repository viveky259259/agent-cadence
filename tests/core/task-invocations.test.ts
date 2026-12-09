import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpApiServer } from "agent-cadence-core";
import { createAgentsClockMcpServer } from "agent-cadence-mcp";
import { createTestCore } from "../helpers.js";

function startLocalServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        handler(req, Buffer.concat(chunks).toString("utf8"), res);
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Failed to bind local test server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test("Core lists inbuilt invocation options and validates missing issuer details", () => {
  const h = createTestCore();
  try {
    const options = h.core.listBuiltinInvocations();
    const kinds = new Set(options.map((o) => o.kind));
    assert.ok(kinds.has("agentic"));
    assert.ok(kinds.has("http"));
    assert.ok(kinds.has("shell"));
    assert.ok(kinds.has("notify"));
    assert.ok(kinds.has("extension"));
    assert.ok(kinds.has("pipeline"));

    const agenticRunners = new Set(
      options.filter((o) => o.kind === "agentic").map((o) => o.runner)
    );
    for (const r of ["claude-sdk", "claude-cli", "codex-cli", "gemini-cli", "http-agent", "custom-cli"]) {
      assert.ok(agenticRunners.has(r as never), `Missing inbuilt agentic runner ${r}`);
    }

    assert.throws(
      () =>
        h.core.createTask({
          title: "Missing prompt",
          invocation: { kind: "agentic", runner: "claude-sdk", prompt: "" },
        }),
      /prompt/i
    );
    assert.throws(
      () =>
        h.core.createTask({
          title: "Missing http-agent url",
          invocation: { kind: "agentic", runner: "http-agent", prompt: "hi" },
        }),
      /url/i
    );
    assert.throws(
      () =>
        h.core.createTask({
          title: "Missing custom-cli command",
          invocation: { kind: "agentic", runner: "custom-cli", prompt: "hi" },
        }),
      /command/i
    );
    assert.throws(
      () =>
        h.core.createTask({
          title: "Missing http url",
          invocation: { kind: "http", url: "" },
        }),
      /url/i
    );
    assert.throws(
      () =>
        h.core.createTask({
          title: "Missing shell command",
          invocation: { kind: "shell", command: "" },
        }),
      /command/i
    );
  } finally {
    void h.cleanup();
  }
});

test("Agentic invocation supports claude-sdk, custom-cli with secretEnv redaction, and http-agent", async () => {
  const h = createTestCore();
  const secretToken = "SUPER_SECRET_AGENT_TOKEN_994411";
  h.core.setSecret("agent_api_key", secretToken);

  let receivedAuthHeader = "";
  const receivedAgentBodies: Array<Record<string, unknown>> = [];
  const server = await startLocalServer((req, body, res) => {
    receivedAuthHeader = String(req.headers.authorization ?? "");
    const parsedBody = JSON.parse(body) as Record<string, unknown>;
    receivedAgentBodies.push(parsedBody);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        summary: `HTTP agent handled: ${String(parsedBody.prompt)}`,
        severity: "info",
        factsProduced: { "agent.endpoint": "local-mock" },
      })
    );
  });

  try {
    // 1. claude-sdk
    const sdkTask = h.core.createTask({
      title: "SDK agentic task",
      invocation: {
        kind: "agentic",
        runner: "claude-sdk",
        prompt: "Inspect status",
        model: "claude-sonnet-5-5",
      },
    });
    assert.equal(sdkTask.taskType, "agentic");
    const sdkRun = await h.core.runNow(sdkTask.id);
    assert.equal(sdkRun?.status, "succeeded");

    // 2. custom-cli with Keychain secretEnv + redaction + structured JSON output
    const cliScript =
      'const p = process.argv[1]; const tok = process.env.MY_AGENT_KEY || ""; console.log(JSON.stringify({ summary: "CLI agent ran: " + p + " leak=" + tok, severity: "warn", factsProduced: { "cli.seenPrompt": p, "cli.hadKey": tok.length > 0 } }));';
    const cliTask = h.core.createTask({
      title: "Custom CLI agentic task",
      invocation: {
        kind: "agentic",
        runner: "custom-cli",
        command: process.execPath,
        args: ["-e", cliScript, "{{prompt}}"],
        prompt: "Audit repo",
        secretEnv: { MY_AGENT_KEY: "agent_api_key" },
        permissionMode: "read-only",
      },
    });
    const cliRun = await h.core.runNow(cliTask.id);
    assert.equal(cliRun?.status, "succeeded");
    assert.equal(cliRun?.severity, "warn");
    assert.ok(cliRun?.summary?.includes("CLI agent ran: Audit repo"));
    assert.equal(cliRun?.summary?.includes(secretToken), false, "Secret must be redacted from summary");
    const cliBundle = h.core.getLatestBundle(cliTask.id);
    assert.equal(cliBundle?.facts["cli.hadKey"], true);
    assert.equal(cliBundle?.facts["cli.seenPrompt"], "Audit repo");

    // 3. http-agent with Keychain authSecret
    const httpAgentTask = h.core.createTask({
      title: "HTTP agentic task",
      invocation: {
        kind: "agentic",
        runner: "http-agent",
        url: `${server.url}/invoke`,
        model: "local-agent-v1",
        prompt: "Triage queue",
        authSecret: { secretName: "agent_api_key" },
      },
    });
    const httpAgentRun = await h.core.runNow(httpAgentTask.id);
    assert.equal(httpAgentRun?.status, "succeeded");
    assert.equal(receivedAuthHeader, `Bearer ${secretToken}`);
    assert.equal(receivedAgentBodies[0]?.prompt, "Triage queue");
    assert.equal(receivedAgentBodies[0]?.model, "local-agent-v1");
    assert.equal(
      h.core.getLatestBundle(httpAgentTask.id)?.facts["agent.endpoint"],
      "local-mock"
    );
  } finally {
    await server.close();
    await h.cleanup();
  }
});

test("Outside-effect gating enforces human approval for allow-writes agentic, mutating HTTP, and default shell tasks", async () => {
  const h = createTestCore();
  let postHits = 0;
  let getHits = 0;
  const server = await startLocalServer((req, _body, res) => {
    if (req.method === "GET") {
      getHits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: getHits }));
    } else {
      postHits++;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ created: true, hits: postHits }));
    }
  });

  try {
    // Read-only HTTP GET runs immediately
    const getTask = h.core.createTask({
      title: "Health ping",
      invocation: { kind: "http", method: "GET", url: `${server.url}/health` },
    });
    const getRun = await h.core.runNow(getTask.id);
    assert.equal(getRun?.status, "succeeded");
    assert.equal(getHits, 1);
    assert.equal(h.core.getLatestBundle(getTask.id)?.facts["http.status"], 200);

    // Mutating HTTP POST requires human approval
    const postTask = h.core.createTask({
      title: "Webhook mutation",
      invocation: {
        kind: "http",
        method: "POST",
        url: `${server.url}/mutate`,
        body: { action: "deploy" },
      },
    });
    const postRun = await h.core.runNow(postTask.id);
    assert.equal(postRun?.status, "succeeded");
    assert.equal(postHits, 0, "POST must not execute before human approval");
    const postProposals = h.core.listProposals({ taskId: postTask.id, status: "pending" });
    assert.equal(postProposals.length, 1);
    assert.equal(postProposals[0].extensionId, "core");
    assert.equal(postProposals[0].actionId, "core.http_request");

    await h.core.approveProposal(postProposals[0].id, "human-reviewer");
    assert.equal(postHits, 1, "POST must execute after human approval");

    // Default shell invocation requires human approval
    const shellTask = h.core.createTask({
      title: "Run local script",
      invocation: {
        kind: "shell",
        command: process.execPath,
        args: ["-e", 'console.log("SHELL_EXECUTED_OK")'],
      },
    });
    await h.core.runNow(shellTask.id);
    const shellProps = h.core.listProposals({ taskId: shellTask.id, status: "pending" });
    assert.equal(shellProps.length, 1);
    assert.equal(shellProps[0].actionId, "core.shell_exec");

    const approvedShell = await h.core.approveProposal(shellProps[0].id, "human-reviewer");
    assert.equal(approvedShell.proposal.status, "executed");
    assert.ok(approvedShell.executionResult.summary.includes("SHELL_EXECUTED_OK"));

    // Explicitly read-only shell runs immediately
    const roShellTask = h.core.createTask({
      title: "Read-only command",
      invocation: {
        kind: "shell",
        command: process.execPath,
        args: ["-e", 'console.log("READONLY_OK")'],
        hasOutsideEffects: false,
      },
    });
    const roRun = await h.core.runNow(roShellTask.id);
    assert.equal(roRun?.status, "succeeded");
    assert.equal(h.core.getLatestBundle(roShellTask.id)?.facts["shell.stdout"], "READONLY_OK");

    // Agentic task with allow-writes requires human approval
    const writeAgentTask = h.core.createTask({
      title: "Write-capable agent",
      invocation: {
        kind: "agentic",
        runner: "custom-cli",
        command: process.execPath,
        args: ["-e", 'console.log(JSON.stringify({ summary: "Applied edits", severity: "info" }))'],
        prompt: "Fix bug",
        permissionMode: "allow-writes",
      },
    });
    await h.core.runNow(writeAgentTask.id);
    const agentProps = h.core.listProposals({ taskId: writeAgentTask.id, status: "pending" });
    assert.equal(agentProps.length, 1);
    assert.equal(agentProps[0].actionId, "core.agent_invoke");
    const approvedAgent = await h.core.approveProposal(agentProps[0].id, "human-reviewer");
    assert.equal(approvedAgent.proposal.status, "executed");
    assert.equal(approvedAgent.executionResult.summary, "Applied edits");
  } finally {
    await server.close();
    await h.cleanup();
  }
});

test("Notify invocation delivers reminder and supports acknowledgement workflow", async () => {
  const h = createTestCore();
  try {
    const task = h.core.createTask({
      title: "Daily standup",
      invocation: {
        kind: "notify",
        message: "Join standup room",
        severity: "warn",
        requireAcknowledgement: true,
      },
    });
    assert.equal(task.taskType, "notify");
    const run = await h.core.runNow(task.id);
    assert.equal(run?.status, "succeeded");
    assert.equal(h.core.getTask(task.id)?.state, "waiting_for_acknowledgement");

    const acked = h.core.acknowledgeTask(task.id, "owner");
    assert.equal(acked, 1);
    assert.equal(h.core.getTask(task.id)?.state, "done");
  } finally {
    await h.cleanup();
  }
});

test("HTTP API and MCP expose list_invocation_options and typed invocation task creation", async () => {
  const h = createTestCore();
  const api = new HttpApiServer(h.core, { port: 0, host: "127.0.0.1" });
  const { host, port } = await api.start();
  const baseUrl = `http://${host}:${port}`;

  const mcpServer = createAgentsClockMcpServer(h.core);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: "invocation-test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    // HTTP GET /api/v1/invocations
    const httpRes = await fetch(`${baseUrl}/api/v1/invocations`);
    assert.equal(httpRes.status, 200);
    const httpList = (await httpRes.json()) as Array<{ kind: string }>;
    assert.ok(httpList.some((o) => o.kind === "agentic"));

    // MCP list_invocation_options
    const mcpListRes = await client.callTool({
      name: "list_invocation_options",
      arguments: {},
    });
    assert.ok(!mcpListRes.isError);
    const mcpListText = (mcpListRes.content as Array<{ text: string }>)[0].text;
    const mcpList = JSON.parse(mcpListText) as Array<{ kind: string; runner?: string }>;
    assert.ok(mcpList.some((o) => o.kind === "agentic" && o.runner === "claude-cli"));

    // MCP create_task with agentic invocation
    const createRes = await client.callTool({
      name: "create_task",
      arguments: {
        title: "MCP Agentic Check",
        naturalSchedule: "in 10 minutes",
        invocation: {
          kind: "agentic",
          runner: "claude-sdk",
          prompt: "Check pending PRs",
          model: "claude-sonnet-5-5",
        },
      },
    });
    assert.ok(!createRes.isError);
    const created = JSON.parse((createRes.content as Array<{ text: string }>)[0].text) as {
      taskId: string;
      taskType: string;
      invocation: { kind: string; runner: string };
    };
    assert.equal(created.taskType, "agentic");
    assert.equal(created.invocation.kind, "agentic");
    assert.equal(created.invocation.runner, "claude-sdk");
  } finally {
    await client.close();
    await mcpServer.close();
    await api.stop();
    await h.cleanup();
  }
});
