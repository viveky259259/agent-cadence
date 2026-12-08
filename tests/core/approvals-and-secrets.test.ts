import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ApprovalRequiredError,
  MacOSKeychainSecretStore,
  SecretRedactor,
} from "@agents-clock/core";
import { createTestCore } from "../helpers.js";

test("Outside-effect actions never run without logged human approval and input hash verification", async () => {
  const h = createTestCore();
  const extDir = path.join(h.tempDir, "outside-ext");
  const markerFile = path.join(h.tempDir, "mutated.txt");
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "manifest.json"),
    JSON.stringify({
      id: "test.mutator",
      name: "Mutator",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Outside effect test extension",
      entrypoint: "./index.mjs",
      capabilities: {
        outsideEffects: true,
        filesystem: { write: [markerFile], read: [markerFile] },
      },
      contributions: {
        actions: [
          {
            id: "mutator.write",
            name: "Mutator Write",
            description: "Writes marker file",
            hasOutsideEffects: true,
            exposeAsAiTool: false,
            inputSchema: { type: "object", properties: { msg: { type: "string" } } },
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
    "mutator.write": async ({ input }) => {
      fs.appendFileSync(${JSON.stringify(markerFile)}, String(input.msg) + "\\n");
      return { summary: "Wrote marker", details: {}, severity: "info" };
    }
  }
});`
  );

  try {
    await h.core.installExtension(extDir, { grantAllRequested: true });

    // 1. Direct invoke without approvalProof MUST throw ApprovalRequiredError
    await assert.rejects(
      () =>
        h.core.extensionHost.invokeAction("mutator.write", {
          taskId: "t0",
          runId: "r0",
          input: { msg: "unapproved" },
          bundle: {
            version: 1,
            freeText: "",
            attachments: [],
            urls: [],
            facts: {},
            schemaIds: [],
            earlierRuns: [],
          },
          nowIso: h.clock.nowIso(),
          timezone: "UTC",
        }),
      (err) => err instanceof ApprovalRequiredError
    );
    assert.equal(fs.existsSync(markerFile), false);

    // 2. Putting an outside-effect action directly in a pipeline converts to proposal instead of executing
    const task = h.core.createTask({
      title: "Gated pipeline task",
      pipeline: [
        {
          id: "step-mut",
          kind: "action",
          refId: "mutator.write",
          input: { msg: "approved-payload" },
        },
      ],
    });
    await h.core.runNow(task.id);
    assert.equal(fs.existsSync(markerFile), false);
    assert.equal(h.core.getTask(task.id)?.state, "waiting_for_approval");

    const proposals = h.core.listProposals({ taskId: task.id, status: "pending" });
    assert.equal(proposals.length, 1);

    // Approve & execute -> marker file written once, replay rejected
    await h.core.approveProposal(proposals[0].id, "human-reviewer", "LGTM");
    assert.equal(fs.readFileSync(markerFile, "utf8").trim(), "approved-payload");
    assert.equal(h.core.getTask(task.id)?.state, "done");

    await assert.rejects(() => h.core.approveProposal(proposals[0].id, "human-reviewer"));
    assert.equal(
      h.core.queryAudit({ proposalId: proposals[0].id, action: "approval.granted" }).length,
      1
    );
  } finally {
    await h.cleanup();
  }
});

test("Secrets return handles, scrub raw values from logs/bundles/audit, and Keychain store invokes security CLI safely", async () => {
  const h = createTestCore();
  try {
    const rawSecret = "SUPER_SECRET_TOKEN_XYZ_9876";
    const handle = h.core.setSecret("api_token", rawSecret, "cli");
    assert.equal(handle.name, "api_token");
    assert.equal(JSON.stringify(handle).includes(rawSecret), false);

    const task = h.core.createTask({
      title: `Task containing ${rawSecret}`,
      facts: { leaky: `Bearer ${rawSecret}` },
    });

    const bundle = h.core.getLatestBundle(task.id);
    assert.equal(bundle?.facts.leaky, "Bearer [REDACTED:api_token]");

    const audits = h.core.queryAudit({ taskId: task.id });
    assert.equal(JSON.stringify(audits).includes(rawSecret), false);

    // Unit-check MacOSKeychainSecretStore exact CLI args
    const calls: string[][] = [];
    const redactor = new SecretRedactor();
    const store = new MacOSKeychainSecretStore(
      "com.agentsclock.test",
      path.join(h.tempDir, "kc-meta"),
      redactor,
      {
        execSecurity(args: string[]) {
          calls.push(args);
          if (args[0] === "find-generic-password") return "kc-val-123\n";
          return "";
        },
      }
    );
    const kh = store.setSecret("webhook_hmac", "kc-val-123");
    assert.equal(kh.name, "webhook_hmac");
    assert.equal(store.getSecret("webhook_hmac"), "kc-val-123");
    assert.deepEqual(calls[0], [
      "add-generic-password",
      "-U",
      "-s",
      "com.agentsclock.test",
      "-a",
      "webhook_hmac",
      "-w",
      "kc-val-123",
    ]);
    assert.deepEqual(calls[1], [
      "find-generic-password",
      "-s",
      "com.agentsclock.test",
      "-a",
      "webhook_hmac",
      "-w",
    ]);
  } finally {
    await h.cleanup();
  }
});
