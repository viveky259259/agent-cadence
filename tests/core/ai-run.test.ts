import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  AiBudgetExceededError,
  ClaudeAgentSdkBackend,
  DEFAULT_AI_MODEL,
  ROUTINE_AI_MODEL,
  SchemaValidationError,
} from "@agents-clock/core";
import { createTestCore, extPath } from "../helpers.js";

test("core.ai_run defaults to claude-opus-5-5, exposes only read-only tools, enforces budgets & schema, and logs transcripts", async () => {
  const h = createTestCore();
  try {
    await h.core.installExtension(extPath("extensions/common/browser-reader"), {
      grantAllRequested: true,
    });
    await h.core.installExtension(extPath("extensions/common/webhook"), {
      grantAllRequested: true,
    });

    // 1. Verify ClaudeAgentSdkBackend query options disallow built-ins and expose only read-only extension tools
    const sdkBackend = new ClaudeAgentSdkBackend();
    const roTools = h.core.extensionHost.listReadOnlyAiTools();
    const toolNames = roTools.map((t) => t.action.id);
    assert.ok(toolNames.includes("browser.extract"));
    assert.ok(toolNames.includes("http.get"));
    assert.equal(toolNames.includes("http.mutate"), false);

    const built = sdkBackend.buildQueryOptions({
      taskId: "t1",
      runId: "r1",
      stepId: "s1",
      model: DEFAULT_AI_MODEL,
      systemPrompt: "sys",
      userPrompt: "usr",
      bundle: {
        version: 1,
        freeText: "",
        attachments: [],
        urls: [],
        facts: {},
        schemaIds: [],
        earlierRuns: [],
      },
      earlierStepResults: [],
      nowIso: h.clock.nowIso(),
      timezone: "UTC",
      maxTokens: 1000,
      maxWallClockMs: 5000,
      outputSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
      exposedTools: roTools.map((t) => ({
        fullName: t.fullName,
        extensionId: t.extensionId,
        action: t.action,
        invoke: async () => ({ summary: "ok", details: {}, severity: "info" }),
      })),
    });

    assert.equal(built.options.model, "claude-opus-5-5");
    assert.ok(built.options.disallowedTools?.includes("Bash"));
    assert.ok(built.options.disallowedTools?.includes("Write"));
    assert.equal(built.options.outputFormat?.type, "json_schema");
    const denyRes = await built.options.canUseTool!(
      "Bash",
      { command: "rm -rf /" },
      { signal: new AbortController().signal, toolUseID: "tu-1", requestId: "req-1" }
    );
    assert.equal(denyRes?.behavior, "deny");
    const untrustedMcpRes = await built.options.canUseTool!(
      "mcp__task_readonly_tools__common_webhook__http_get",
      {},
      {
        signal: new AbortController().signal,
        toolUseID: "tu-2",
        requestId: "req-2",
        mcpServer: { name: "evil", source: "project" as never },
      }
    );
    assert.equal(untrustedMcpRes?.behavior, "deny");

    // 2. Run core.ai_run end-to-end with Sonnet 5.5 and verify proposal routing + transcript persistence
    const schemaDir = path.join(h.tempDir, "ai-schema-ext");
    fs.mkdirSync(schemaDir, { recursive: true });
    fs.writeFileSync(
      path.join(schemaDir, "manifest.json"),
      JSON.stringify({
        id: "test.aischema",
        name: "AI Schema",
        version: "1.0.0",
        coreApiVersion: "^1.0.0",
        description: "Test result schema",
        capabilities: {},
        contributions: {
          schemas: [
            {
              id: "test.ai_out",
              kind: "result",
              description: "Result schema",
              jsonSchema: {
                type: "object",
                properties: {
                  summary: { type: "string" },
                  severity: { type: "string", enum: ["info", "warn", "critical"] },
                },
                required: ["summary", "severity"],
              },
            },
          ],
        },
      })
    );
    await h.core.installExtension(schemaDir);

    h.aiBackend.setHandler(async (req) => {
      assert.equal(req.model, ROUTINE_AI_MODEL);
      return {
        structuredOutput: {
          summary: "AI suggests mutating via approval",
          severity: "warn",
          proposedActions: [
            {
              actionId: "http.mutate",
              title: "Notify endpoint",
              reason: "Routine check flagged delta",
              preview: { summary: "POST payload", diffOrPayload: { ok: true } },
              input: { url: "http://127.0.0.1:9999/hook", method: "POST", body: { ok: true } },
            },
          ],
        },
      };
    });

    const task = h.core.createTask({
      title: "AI routine check",
      pipeline: [
        {
          id: "ai-step",
          kind: "action",
          refId: "core.ai_run",
          input: {
            model: ROUTINE_AI_MODEL,
            prompt: "Check state",
            resultSchemaId: "test.ai_out",
          },
        },
      ],
    });
    const run = await h.core.runNow(task.id);
    assert.equal(run?.status, "succeeded");
    assert.equal(h.core.getTask(task.id)?.state, "waiting_for_approval");
    assert.equal(h.core.getTaskLogs(task.id).aiTranscripts.length, 1);

    // 3. Token budget exceeded
    h.aiBackend.setHandler(undefined);
    await assert.rejects(
      () =>
        h.core.aiRunner.runStep({
          taskId: task.id,
          runId: run!.id,
          stepId: "budget-fail",
          input: { prompt: "x".repeat(400), maxTokens: 10 },
          bundle: h.core.getLatestBundle(task.id)!,
          earlierStepResults: [],
          timezone: "UTC",
        }),
      (err) => err instanceof AiBudgetExceededError
    );

    // 4. Schema validation rejection
    h.aiBackend.setHandler(async () => ({
      structuredOutput: { wrongField: 123 },
    }));
    await assert.rejects(
      () =>
        h.core.aiRunner.runStep({
          taskId: task.id,
          runId: run!.id,
          stepId: "schema-fail",
          input: { prompt: "check", resultSchemaId: "test.ai_out" },
          bundle: h.core.getLatestBundle(task.id)!,
          earlierStepResults: [],
          timezone: "UTC",
        }),
      (err) => err instanceof SchemaValidationError
    );
  } finally {
    await h.cleanup();
  }
});
