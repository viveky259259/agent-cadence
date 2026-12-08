import crypto from "node:crypto";
import {
  BUILTIN_TOOL_NAMES,
  Options as ClaudeSdkOptions,
  createSdkMcpServer,
  query,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  ActionContribution,
  ContextBundleView,
  ProposedActionInput,
  Severity,
  StepResult,
} from "@agents-clock/extension-sdk";
import { Clock } from "../clock.js";
import { ExtensionHost } from "../extensions/extension-host.js";
import { SchemaRegistry } from "../extensions/schema-registry.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb } from "../storage/db.js";
import { SecretRedactor } from "../storage/secrets.js";

export const DEFAULT_AI_MODEL = "claude-opus-5-5";
export const ROUTINE_AI_MODEL = "claude-sonnet-5-5";

export class AiBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiBudgetExceededError";
  }
}

export interface ExposedAiTool {
  fullName: string;
  extensionId: string;
  action: ActionContribution;
  invoke: (input: Record<string, unknown>) => Promise<StepResult>;
}

export interface AiBackendRequest {
  taskId: string;
  runId: string;
  stepId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  bundle: ContextBundleView;
  earlierStepResults: StepResult[];
  nowIso: string;
  timezone: string;
  maxTokens: number;
  maxWallClockMs: number;
  outputSchema: Record<string, unknown>;
  exposedTools: ExposedAiTool[];
}

export interface AiBackendResponse {
  structuredOutput: Record<string, unknown>;
  messages: unknown[];
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface AiAgentBackend {
  run(request: AiBackendRequest): Promise<AiBackendResponse>;
}

export const DEFAULT_AI_RESULT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    severity: { type: "string", enum: ["info", "warn", "critical"] },
    analysis: { type: "string" },
    proposedActions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          actionId: { type: "string" },
          title: { type: "string" },
          reason: { type: "string" },
          preview: {
            type: "object",
            properties: {
              summary: { type: "string" },
              target: { type: "string" },
              diffOrPayload: { type: "object" },
            },
            required: ["summary", "diffOrPayload"],
          },
          input: { type: "object" },
          idempotencyKey: { type: "string" },
        },
        required: ["actionId", "title", "reason", "preview", "input"],
      },
    },
  },
  required: ["summary", "severity"],
};

function jsonSchemaToZodShape(
  schema: Record<string, unknown>
): Record<string, z.ZodTypeAny> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(
    Array.isArray(schema.required) ? (schema.required as string[]) : []
  );
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(props)) {
    let field: z.ZodTypeAny;
    switch (prop.type) {
      case "number":
      case "integer":
        field = z.number();
        break;
      case "boolean":
        field = z.boolean();
        break;
      case "array":
        field = z.array(z.unknown());
        break;
      case "object":
        field = z.record(z.string(), z.unknown());
        break;
      default:
        field = z.string();
    }
    if (typeof prop.description === "string") {
      field = field.describe(prop.description);
    }
    shape[key] = required.has(key) ? field : field.optional();
  }
  return shape;
}

/**
 * Production backend backed by `@anthropic-ai/claude-agent-sdk`.
 * Built-in mutating tools are explicitly disallowed and only read-only
 * extension actions are exposed via an in-process SDK MCP server.
 */
export class ClaudeAgentSdkBackend implements AiAgentBackend {
  buildQueryOptions(request: AiBackendRequest): {
    options: ClaudeSdkOptions;
    allowedToolNames: Set<string>;
  } {
    const allowedToolNames = new Set<string>();
    const sdkTools = request.exposedTools.map((t) => {
      const mcpToolName = `mcp__task_readonly_tools__${t.fullName}`;
      allowedToolNames.add(mcpToolName);
      allowedToolNames.add(t.fullName);
      return tool(
        t.fullName,
        t.action.description,
        jsonSchemaToZodShape(t.action.inputSchema),
        async (args) => {
          const stepRes = await t.invoke(args as Record<string, unknown>);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(stepRes),
              },
            ],
          };
        },
        {
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
          },
        }
      );
    });

    const sdkServer =
      sdkTools.length > 0
        ? createSdkMcpServer({
            name: "task_readonly_tools",
            version: "1.0.0",
            tools: sdkTools,
          })
        : undefined;

    const options: ClaudeSdkOptions = {
      model: request.model,
      systemPrompt: request.systemPrompt,
      tools: [],
      disallowedTools: [...BUILTIN_TOOL_NAMES],
      mcpServers: sdkServer ? { task_readonly_tools: sdkServer } : undefined,
      permissionMode: "dontAsk",
      maxTurns: 4,
      outputFormat: {
        type: "json_schema",
        schema: request.outputSchema,
      },
      canUseTool: async (toolName, input, opts) => {
        if (opts.mcpServer && opts.mcpServer.source !== "sdk") {
          return {
            behavior: "deny",
            message: `Untrusted non-SDK MCP server "${opts.mcpServer.name}" denied`,
          };
        }
        if (!allowedToolNames.has(toolName)) {
          return {
            behavior: "deny",
            message: `Tool "${toolName}" is not an allowed read-only extension tool`,
          };
        }
        return {
          behavior: "allow",
          updatedInput: input,
        };
      },
    };

    return { options, allowedToolNames };
  }

  async run(request: AiBackendRequest): Promise<AiBackendResponse> {
    const startMs = Date.now();
    const abortController = new AbortController();
    const wallTimer = setTimeout(() => {
      abortController.abort(
        new AiBudgetExceededError(
          `AI run exceeded wall-clock budget of ${request.maxWallClockMs}ms`
        )
      );
    }, request.maxWallClockMs);

    const { options } = this.buildQueryOptions(request);
    options.abortController = abortController;

    const messages: unknown[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let structuredOutput: Record<string, unknown> | undefined;

    try {
      const stream = query({
        prompt: request.userPrompt,
        options,
      });

      for await (const frame of stream) {
        messages.push(frame);
        const rec = frame as unknown as Record<string, unknown>;
        if (rec.type === "assistant") {
          const msg = rec.message as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined;
          if (msg?.usage) {
            inputTokens += Number(msg.usage.input_tokens ?? 0);
            outputTokens += Number(msg.usage.output_tokens ?? 0);
            if (inputTokens + outputTokens > request.maxTokens) {
              abortController.abort(
                new AiBudgetExceededError(
                  `AI run exceeded token budget (${inputTokens + outputTokens} > ${request.maxTokens})`
                )
              );
              throw new AiBudgetExceededError(
                `AI run exceeded token budget (${inputTokens + outputTokens} > ${request.maxTokens})`
              );
            }
          }
        }
        if (rec.type === "result") {
          if (rec.is_error) {
            throw new Error(`Claude Agent SDK error (${String(rec.subtype)})`);
          }
          if (rec.structured_output && typeof rec.structured_output === "object") {
            structuredOutput = rec.structured_output as Record<string, unknown>;
          }
        }
      }
    } finally {
      clearTimeout(wallTimer);
    }

    if (!structuredOutput) {
      throw new Error("Claude Agent SDK did not produce structured_output");
    }

    return {
      structuredOutput,
      messages,
      inputTokens,
      outputTokens,
      durationMs: Date.now() - startMs,
    };
  }
}

export type LocalAiResponder = (
  request: AiBackendRequest
) => Promise<Partial<AiBackendResponse> & { structuredOutput: Record<string, unknown> }> | (Partial<AiBackendResponse> & { structuredOutput: Record<string, unknown> });

/**
 * Deterministic local AI backend for offline verification & unit/E2E testing.
 * Enforces token/wall-clock budgets and supports task-specific test handlers
 * or generic schema-driven synthesis from the bundle + earlier step results.
 */
export class DeterministicLocalAiBackend implements AiAgentBackend {
  private handler?: LocalAiResponder;

  constructor(handler?: LocalAiResponder) {
    this.handler = handler;
  }

  setHandler(handler?: LocalAiResponder): void {
    this.handler = handler;
  }

  async run(request: AiBackendRequest): Promise<AiBackendResponse> {
    const startMs = Date.now();
    const estimatedInputTokens = Math.max(32, Math.ceil(request.userPrompt.length / 4));
    if (estimatedInputTokens > request.maxTokens) {
      throw new AiBudgetExceededError(
        `AI run input (${estimatedInputTokens} tokens) exceeds token budget (${request.maxTokens})`
      );
    }

    const work = async (): Promise<AiBackendResponse> => {
      if (this.handler) {
        const res = await this.handler(request);
        const outTokens =
          res.outputTokens ??
          Math.max(16, Math.ceil(JSON.stringify(res.structuredOutput).length / 4));
        const inTokens = res.inputTokens ?? estimatedInputTokens;
        if (inTokens + outTokens > request.maxTokens) {
          throw new AiBudgetExceededError(
            `AI run total tokens (${inTokens + outTokens}) exceeded budget (${request.maxTokens})`
          );
        }
        return {
          structuredOutput: res.structuredOutput,
          messages: res.messages ?? [
            { role: "user", content: request.userPrompt },
            { role: "assistant", content: res.structuredOutput },
          ],
          inputTokens: inTokens,
          outputTokens: outTokens,
          durationMs: Date.now() - startMs,
        };
      }

      // Generic schema-compliant synthesis using only generic bundle & step metadata
      const highestSeverity = request.earlierStepResults.reduce<Severity>(
        (acc, r) => {
          const rank = { info: 0, warn: 1, critical: 2 };
          return rank[r.severity] > rank[acc] ? r.severity : acc;
        },
        "info"
      );

      const stepSummaries = request.earlierStepResults
        .map((r) => r.summary)
        .filter(Boolean)
        .join(" | ");

      const proposedFromFacts: ProposedActionInput[] = [];
      const templateProposal = request.bundle.facts["ai.proposedActionTemplate"];
      if (
        templateProposal &&
        typeof templateProposal === "object" &&
        !Array.isArray(templateProposal)
      ) {
        const tp = templateProposal as ProposedActionInput;
        if (
          typeof tp.actionId === "string" &&
          typeof tp.title === "string" &&
          typeof tp.reason === "string"
        ) {
          proposedFromFacts.push(tp);
        }
      }

      const synthesized: Record<string, unknown> = {
        summary: stepSummaries
          ? `AI review (${request.model}): ${stepSummaries}`
          : `AI review (${request.model}) completed at ${request.nowIso}`,
        severity: highestSeverity,
        analysis: `Evaluated ${Object.keys(request.bundle.facts).length} facts and ${request.earlierStepResults.length} prior step results in ${request.timezone}.`,
        recommendedMove:
          highestSeverity === "critical"
            ? "Immediate review required; inspect proposed actions."
            : highestSeverity === "warn"
              ? "Monitor upcoming changes and review context."
              : "No anomalies detected.",
        rationale: stepSummaries || "Routine context evaluation.",
        proposedActions: proposedFromFacts,
      };

      // Filter keys if schema sets additionalProperties: false
      const props = request.outputSchema.properties as
        | Record<string, unknown>
        | undefined;
      const output: Record<string, unknown> = {};
      if (props) {
        for (const key of Object.keys(props)) {
          if (key in synthesized) {
            output[key] = synthesized[key];
          }
        }
        // Preserve required fields with defaults
        const reqFields = Array.isArray(request.outputSchema.required)
          ? (request.outputSchema.required as string[])
          : [];
        for (const reqKey of reqFields) {
          if (!(reqKey in output)) {
            output[reqKey] = synthesized[reqKey] ?? "";
          }
        }
      } else {
        Object.assign(output, synthesized);
      }

      const outTokens = Math.max(24, Math.ceil(JSON.stringify(output).length / 4));
      if (estimatedInputTokens + outTokens > request.maxTokens) {
        throw new AiBudgetExceededError(
          `AI run exceeded token budget (${estimatedInputTokens + outTokens} > ${request.maxTokens})`
        );
      }

      return {
        structuredOutput: output,
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt },
          { role: "assistant", content: output },
        ],
        inputTokens: estimatedInputTokens,
        outputTokens: outTokens,
        durationMs: Date.now() - startMs,
      };
    };

    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new AiBudgetExceededError(
              `AI run exceeded wall-clock budget of ${request.maxWallClockMs}ms`
            )
          );
        }, request.maxWallClockMs);
        timer.unref();
      }),
    ]);
  }
}

export class AiRunner {
  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly redactor: SecretRedactor,
    private readonly schemas: SchemaRegistry,
    private readonly extensionHost: ExtensionHost,
    private readonly backend: AiAgentBackend
  ) {}

  async runStep(params: {
    taskId: string;
    runId: string;
    stepId: string;
    input: Record<string, unknown>;
    bundle: ContextBundleView;
    earlierStepResults: StepResult[];
    timezone: string;
    defaultResultSchemaId?: string;
    allowedExtensionIds?: string[];
  }): Promise<StepResult> {
    const model =
      typeof params.input.model === "string" && params.input.model.trim()
        ? params.input.model.trim()
        : DEFAULT_AI_MODEL;
    const maxTokens =
      typeof params.input.maxTokens === "number" ? params.input.maxTokens : 4096;
    const maxWallClockMs =
      typeof params.input.maxWallClockMs === "number"
        ? params.input.maxWallClockMs
        : 30_000;

    const schemaId =
      typeof params.input.resultSchemaId === "string"
        ? params.input.resultSchemaId
        : params.defaultResultSchemaId;

    let outputSchema: Record<string, unknown> = DEFAULT_AI_RESULT_SCHEMA;
    if (schemaId) {
      const registered = this.schemas.get(schemaId);
      if (!registered) {
        throw new Error(`Referenced AI resultSchemaId "${schemaId}" is not registered`);
      }
      outputSchema = registered.jsonSchema;
    } else if (
      params.input.resultSchema &&
      typeof params.input.resultSchema === "object"
    ) {
      outputSchema = params.input.resultSchema as Record<string, unknown>;
    }

    const allowedReadOnlyTools = this.extensionHost.listReadOnlyAiTools(
      Array.isArray(params.input.allowedExtensionIds)
        ? (params.input.allowedExtensionIds as string[])
        : params.allowedExtensionIds
    );

    const nowIso = this.clock.nowIso();
    const exposedTools: ExposedAiTool[] = allowedReadOnlyTools.map((t) => ({
      fullName: t.fullName,
      extensionId: t.extensionId,
      action: t.action,
      invoke: async (toolInput) =>
        await this.extensionHost.invokeAction(t.action.id, {
          taskId: params.taskId,
          runId: params.runId,
          input: toolInput,
          bundle: params.bundle,
          nowIso,
          timezone: params.timezone,
        }),
    }));

    const systemPrompt =
      typeof params.input.systemPrompt === "string"
        ? params.input.systemPrompt
        : [
            "You are a read-only reasoning step inside a task-and-timing engine.",
            "You MUST NEVER attempt to perform mutating outside effects directly.",
            "If an action with outside effects is warranted, return it in `proposedActions` for human approval.",
            `Current time: ${nowIso} (${params.timezone}).`,
          ].join(" ");

    const userPrompt = [
      typeof params.input.prompt === "string"
        ? params.input.prompt
        : "Analyze the task context bundle and earlier step results and produce structured guidance.",
      "",
      `Time: ${nowIso} (${params.timezone})`,
      `Context Bundle (v${params.bundle.version}): ${JSON.stringify({
        freeText: params.bundle.freeText,
        facts: params.bundle.facts,
        urls: params.bundle.urls,
        attachments: params.bundle.attachments,
        earlierRuns: params.bundle.earlierRuns.slice(0, 5),
      })}`,
      `Current Run Earlier Step Results: ${JSON.stringify(params.earlierStepResults)}`,
    ].join("\n");

    const response = await this.backend.run({
      taskId: params.taskId,
      runId: params.runId,
      stepId: params.stepId,
      model,
      systemPrompt,
      userPrompt,
      bundle: params.bundle,
      earlierStepResults: params.earlierStepResults,
      nowIso,
      timezone: params.timezone,
      maxTokens,
      maxWallClockMs,
      outputSchema,
      exposedTools,
    });

    if (schemaId) {
      this.schemas.validate(schemaId, response.structuredOutput);
    } else {
      this.schemas.validateAdHoc("ai_run_output", outputSchema, response.structuredOutput);
    }

    const sanitizedOutput = this.redactor.redactValue(response.structuredOutput);
    const sanitizedMessages = this.redactor.redactValue(response.messages);
    const sanitizedSys = this.redactor.redactString(systemPrompt);
    const sanitizedUser = this.redactor.redactString(userPrompt);

    const transcriptId = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO ai_transcripts (
          id, task_id, run_id, step_id, model, system_prompt, user_prompt,
          exposed_tools_json, messages_json, structured_output_json,
          input_tokens, output_tokens, duration_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        transcriptId,
        params.taskId,
        params.runId,
        params.stepId,
        model,
        sanitizedSys,
        sanitizedUser,
        JSON.stringify(exposedTools.map((t) => t.action.id)),
        JSON.stringify(sanitizedMessages),
        JSON.stringify(sanitizedOutput),
        response.inputTokens,
        response.outputTokens,
        response.durationMs,
        this.clock.nowMs()
      );

    this.audit.append({
      category: "ai",
      action: "ai.run_completed",
      actor: "core.ai_run",
      taskId: params.taskId,
      runId: params.runId,
      details: {
        transcriptId,
        stepId: params.stepId,
        model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        exposedTools: exposedTools.map((t) => t.action.id),
      },
    });

    const severity = (
      sanitizedOutput.severity === "critical" ||
      sanitizedOutput.severity === "warn" ||
      sanitizedOutput.severity === "info"
        ? sanitizedOutput.severity
        : "info"
    ) as Severity;

    const proposedActions = Array.isArray(sanitizedOutput.proposedActions)
      ? (sanitizedOutput.proposedActions as ProposedActionInput[])
      : undefined;

    return {
      summary: String(sanitizedOutput.summary ?? `AI step (${model}) completed`),
      details: {
        transcriptId,
        model,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        structuredOutput: sanitizedOutput,
      },
      severity,
      factsProduced: {
        "ai.lastSummary": sanitizedOutput.summary,
        "ai.lastModel": model,
        ...(sanitizedOutput.recommendedMove !== undefined
          ? { "ai.recommendedMove": sanitizedOutput.recommendedMove }
          : {}),
      },
      proposedActions,
    };
  }
}

export function createDefaultAiBackend(): AiAgentBackend {
  if (
    process.env.AGENTS_CLOCK_AI_BACKEND === "mock" ||
    process.env.AGENTS_CLOCK_TEST_MODE === "1" ||
    !process.env.ANTHROPIC_API_KEY
  ) {
    return new DeterministicLocalAiBackend();
  }
  return new ClaudeAgentSdkBackend();
}
