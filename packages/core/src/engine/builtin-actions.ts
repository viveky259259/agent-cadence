import { execFile, spawn } from "node:child_process";
import {
  AgenticInvocationSpec,
  AgenticRunnerKind,
  BuiltinInvocationOption,
  ContextBundleView,
  EscalationPolicySpec,
  HttpAuthSecretSpec,
  HttpInvocationSpec,
  NotifyInvocationSpec,
  PipelineStepSpec,
  ProposedActionInput,
  Severity,
  ShellInvocationSpec,
  StepResult,
  TaskInvocationSpec,
  TaskType,
} from "agent-cadence-sdk";
import { AiRunner, DEFAULT_AI_MODEL } from "../ai/ai-runner.js";
import { Clock } from "../clock.js";
import { ExtensionHost } from "../extensions/extension-host.js";
import { AuditLog } from "../storage/audit.js";
import { SecretRedactor, SecretStore } from "../storage/secrets.js";
import { interpolateValue } from "../utils.js";

export const BUILTIN_ACTION_IDS = {
  AI_RUN: "core.ai_run",
  AGENT_INVOKE: "core.agent_invoke",
  HTTP_REQUEST: "core.http_request",
  SHELL_EXEC: "core.shell_exec",
  NOTIFY: "core.notify",
} as const;

const BUILTIN_ACTION_SET = new Set<string>(Object.values(BUILTIN_ACTION_IDS));
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD"]);
const MAX_CAPTURE_BYTES = 64 * 1024;

export const BUILTIN_INVOCATION_OPTIONS: BuiltinInvocationOption[] = [
  {
    kind: "agentic",
    runner: "claude-sdk",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (Claude Agent SDK)",
    description:
      "Invoke the built-in Claude Agent SDK runner with structured output, read-only extension tools, and human-gated proposals.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "prompt"],
    optionalFields: [
      "systemPrompt",
      "model",
      "maxTokens",
      "maxWallClockMs",
      "resultSchemaId",
      "resultSchema",
      "allowedExtensionIds",
      "permissionMode",
    ],
    example: {
      kind: "agentic",
      runner: "claude-sdk",
      prompt: "Review the latest task context and propose next steps.",
      model: DEFAULT_AI_MODEL,
      permissionMode: "propose-only",
    },
  },
  {
    kind: "agentic",
    runner: "claude-cli",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (Claude Code CLI)",
    description:
      "Invoke the local `claude` CLI in non-interactive print mode with prompt, model, cwd, allowed tools, and secret env handles.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "prompt"],
    optionalFields: [
      "systemPrompt",
      "model",
      "cwd",
      "maxTurns",
      "maxWallClockMs",
      "allowedTools",
      "outputMode",
      "permissionMode",
      "command",
      "env",
      "secretEnv",
      "hasOutsideEffects",
    ],
    example: {
      kind: "agentic",
      runner: "claude-cli",
      prompt: "Check repository status and summarize pending changes.",
      cwd: "/path/to/repo",
      permissionMode: "read-only",
      outputMode: "json",
    },
  },
  {
    kind: "agentic",
    runner: "codex-cli",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (Codex CLI)",
    description:
      "Invoke the local `codex exec` CLI with prompt, model, cwd, and sandbox permission mode.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "prompt"],
    optionalFields: [
      "systemPrompt",
      "model",
      "cwd",
      "maxWallClockMs",
      "permissionMode",
      "command",
      "env",
      "secretEnv",
      "hasOutsideEffects",
    ],
    example: {
      kind: "agentic",
      runner: "codex-cli",
      prompt: "Inspect recent logs and report anomalies.",
      cwd: "/path/to/repo",
      permissionMode: "read-only",
    },
  },
  {
    kind: "agentic",
    runner: "gemini-cli",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (Gemini CLI)",
    description:
      "Invoke the local `gemini` CLI in non-interactive prompt mode with optional JSON output and cwd.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "prompt"],
    optionalFields: [
      "systemPrompt",
      "model",
      "cwd",
      "maxWallClockMs",
      "outputMode",
      "permissionMode",
      "command",
      "env",
      "secretEnv",
      "hasOutsideEffects",
    ],
    example: {
      kind: "agentic",
      runner: "gemini-cli",
      prompt: "Summarize today's context facts.",
      outputMode: "json",
      permissionMode: "read-only",
    },
  },
  {
    kind: "agentic",
    runner: "http-agent",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (HTTP Agent Endpoint)",
    description:
      "Invoke any remote or local HTTP agent API (OpenAI-compatible, Ollama, custom agent server) with Keychain auth secrets.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "url", "prompt"],
    optionalFields: [
      "method",
      "systemPrompt",
      "model",
      "headers",
      "authSecret",
      "bodyTemplate",
      "maxWallClockMs",
      "permissionMode",
      "hasOutsideEffects",
    ],
    example: {
      kind: "agentic",
      runner: "http-agent",
      url: "http://127.0.0.1:11434/api/generate",
      model: "llama3.2",
      prompt: "Analyze the task context and return JSON summary.",
    },
  },
  {
    kind: "agentic",
    runner: "custom-cli",
    actionId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
    title: "Agentic (Custom CLI Agent)",
    description:
      "Invoke any issuer-specified local agent executable with template args ({{prompt}}, {{model}}, {{cwd}}, {{contextJson}}) and optional stdin.",
    defaultOutsideEffects: "permission_dependent",
    requiredFields: ["kind", "runner", "command", "prompt"],
    optionalFields: [
      "args",
      "systemPrompt",
      "model",
      "cwd",
      "stdinMode",
      "maxWallClockMs",
      "outputMode",
      "permissionMode",
      "env",
      "secretEnv",
      "hasOutsideEffects",
    ],
    example: {
      kind: "agentic",
      runner: "custom-cli",
      command: "my-agent",
      args: ["run", "--prompt", "{{prompt}}", "--model", "{{model}}"],
      prompt: "Run nightly audit",
      permissionMode: "read-only",
    },
  },
  {
    kind: "http",
    actionId: BUILTIN_ACTION_IDS.HTTP_REQUEST,
    title: "HTTP / Webhook Request",
    description:
      "Invoke an HTTP endpoint. GET/HEAD run read-only by default; mutating methods (POST/PUT/PATCH/DELETE) require human approval unless hasOutsideEffects=false.",
    defaultOutsideEffects: "method_dependent",
    requiredFields: ["kind", "url"],
    optionalFields: [
      "method",
      "headers",
      "authSecret",
      "body",
      "expectedStatus",
      "timeoutMs",
      "hasOutsideEffects",
    ],
    example: {
      kind: "http",
      method: "GET",
      url: "https://api.example.com/health",
      expectedStatus: [200],
    },
  },
  {
    kind: "shell",
    actionId: BUILTIN_ACTION_IDS.SHELL_EXEC,
    title: "Shell / Local Command",
    description:
      "Invoke a local binary or script with args, cwd, and Keychain secretEnv. Gated behind human approval by default unless hasOutsideEffects=false.",
    defaultOutsideEffects: true,
    requiredFields: ["kind", "command"],
    optionalFields: [
      "args",
      "cwd",
      "env",
      "secretEnv",
      "stdin",
      "useShell",
      "timeoutMs",
      "hasOutsideEffects",
    ],
    example: {
      kind: "shell",
      command: "uptime",
      args: [],
      hasOutsideEffects: false,
    },
  },
  {
    kind: "notify",
    actionId: BUILTIN_ACTION_IDS.NOTIFY,
    title: "Notification / Human Reminder",
    description:
      "Deliver a scheduled reminder or alert via an installed notifier or the built-in macOS/audit alert channel.",
    defaultOutsideEffects: false,
    requiredFields: ["kind", "message"],
    optionalFields: [
      "title",
      "severity",
      "notifierId",
      "recipient",
      "sound",
      "requireAcknowledgement",
      "config",
    ],
    example: {
      kind: "notify",
      title: "Standup check-in",
      message: "Time for daily standup.",
      severity: "warn",
      requireAcknowledgement: true,
    },
  },
  {
    kind: "extension",
    actionId: "<extension-action-id>",
    title: "Extension Action / Comparator",
    description:
      "Invoke any action or comparator contributed by an installed extension.",
    defaultOutsideEffects: false,
    requiredFields: ["kind", "actionId"],
    optionalFields: [
      "stepKind",
      "input",
      "timeoutMs",
      "retry",
      "idempotencyKey",
      "concurrencyGroup",
    ],
    example: {
      kind: "extension",
      actionId: "my.extension.action",
      input: {},
    },
  },
  {
    kind: "pipeline",
    actionId: "<multi-step>",
    title: "Custom Multi-Step Pipeline",
    description:
      "Compose multiple built-in or extension steps sequentially with conditions, retries, and idempotency keys.",
    defaultOutsideEffects: false,
    requiredFields: ["kind", "steps"],
    optionalFields: [],
    example: {
      kind: "pipeline",
      steps: [
        {
          id: "step-1",
          kind: "action",
          refId: BUILTIN_ACTION_IDS.HTTP_REQUEST,
          input: { url: "https://api.example.com/status", method: "GET" },
        },
      ],
    },
  },
];

export interface CompiledTaskInvocation {
  taskType: TaskType;
  pipeline: PipelineStepSpec[];
  defaultEscalationPolicy?: EscalationPolicySpec;
}

export function compileTaskInvocation(
  invocation: TaskInvocationSpec,
  taskTitle: string
): CompiledTaskInvocation {
  switch (invocation.kind) {
    case "agentic": {
      if (!invocation.prompt || !invocation.prompt.trim()) {
        throw new Error('Agentic invocation requires a non-empty "prompt"');
      }
      const validRunners: AgenticRunnerKind[] = [
        "claude-sdk",
        "claude-cli",
        "codex-cli",
        "gemini-cli",
        "http-agent",
        "custom-cli",
      ];
      if (!validRunners.includes(invocation.runner)) {
        throw new Error(
          `Unsupported agentic runner "${String(invocation.runner)}". Expected one of: ${validRunners.join(", ")}`
        );
      }
      if (invocation.runner === "http-agent" && !invocation.url) {
        throw new Error('Agentic runner "http-agent" requires "url"');
      }
      if (invocation.runner === "custom-cli" && !invocation.command) {
        throw new Error('Agentic runner "custom-cli" requires "command"');
      }
      return {
        taskType: "agentic",
        pipeline: [
          {
            id: "invoke-agent",
            kind: "action",
            refId: BUILTIN_ACTION_IDS.AGENT_INVOKE,
            input: { ...invocation },
            timeoutMs: invocation.maxWallClockMs
              ? invocation.maxWallClockMs + 5_000
              : undefined,
          },
        ],
      };
    }

    case "http": {
      if (!invocation.url || !invocation.url.trim()) {
        throw new Error('HTTP invocation requires a non-empty "url"');
      }
      return {
        taskType: "http",
        pipeline: [
          {
            id: "invoke-http",
            kind: "action",
            refId: BUILTIN_ACTION_IDS.HTTP_REQUEST,
            input: { ...invocation },
            timeoutMs: invocation.timeoutMs
              ? invocation.timeoutMs + 2_000
              : undefined,
          },
        ],
      };
    }

    case "shell": {
      if (!invocation.command || !invocation.command.trim()) {
        throw new Error('Shell invocation requires a non-empty "command"');
      }
      return {
        taskType: "shell",
        pipeline: [
          {
            id: "invoke-shell",
            kind: "action",
            refId: BUILTIN_ACTION_IDS.SHELL_EXEC,
            input: { ...invocation },
            timeoutMs: invocation.timeoutMs
              ? invocation.timeoutMs + 2_000
              : undefined,
          },
        ],
      };
    }

    case "notify": {
      if (!invocation.message || !invocation.message.trim()) {
        throw new Error('Notify invocation requires a non-empty "message"');
      }
      const severity: Severity =
        invocation.severity ?? (invocation.requireAcknowledgement ? "warn" : "info");
      const defaultEscalationPolicy: EscalationPolicySpec | undefined =
        invocation.requireAcknowledgement
          ? {
              triggerOnSeverity: severity,
              requireAcknowledgement: true,
              stages: [
                {
                  afterMinutes: 0,
                  notifierId: invocation.notifierId ?? BUILTIN_ACTION_IDS.NOTIFY,
                  recipient: invocation.recipient ?? "owner",
                  config: invocation.config,
                },
              ],
            }
          : undefined;
      return {
        taskType: "notify",
        pipeline: [
          {
            id: "invoke-notify",
            kind: "action",
            refId: BUILTIN_ACTION_IDS.NOTIFY,
            input: {
              ...invocation,
              title: invocation.title ?? taskTitle,
              severity,
            },
          },
        ],
        defaultEscalationPolicy,
      };
    }

    case "extension": {
      if (!invocation.actionId || !invocation.actionId.trim()) {
        throw new Error('Extension invocation requires a non-empty "actionId"');
      }
      return {
        taskType: "extension",
        pipeline: [
          {
            id: "invoke-extension",
            kind: invocation.stepKind ?? "action",
            refId: invocation.actionId,
            input: invocation.input ?? {},
            timeoutMs: invocation.timeoutMs,
            retry: invocation.retry,
            idempotencyKey: invocation.idempotencyKey,
            concurrencyGroup: invocation.concurrencyGroup,
          },
        ],
      };
    }

    case "pipeline": {
      if (!Array.isArray(invocation.steps) || invocation.steps.length === 0) {
        throw new Error('Pipeline invocation requires a non-empty "steps" array');
      }
      return {
        taskType: "pipeline",
        pipeline: invocation.steps,
      };
    }

    default: {
      throw new Error(
        `Unsupported invocation kind "${String((invocation as { kind?: unknown }).kind)}"`
      );
    }
  }
}

export interface BuiltinActionExecutionContext {
  taskId: string;
  taskTitle: string;
  runId: string;
  stepId: string;
  input: Record<string, unknown>;
  bundle: ContextBundleView;
  earlierStepResults: StepResult[];
  nowIso: string;
  timezone: string;
  defaultResultSchemaId?: string;
  allowedExtensionIds?: string[];
  approvalContext?: { proposalId: string; approvalId: string };
}

function parseJsonSafe(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function normalizeSeverity(val: unknown, fallback: Severity = "info"): Severity {
  if (val === "info" || val === "warn" || val === "critical") return val;
  return fallback;
}

function runSubprocess(opts: {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  useShell?: boolean;
  timeoutMs: number;
}): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}> {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: Boolean(opts.useShell),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const appendBounded = (buf: string, chunk: Buffer): string => {
      if (buf.length >= MAX_CAPTURE_BYTES) return buf;
      const next = buf + chunk.toString("utf8");
      return next.length > MAX_CAPTURE_BYTES
        ? next.slice(0, MAX_CAPTURE_BYTES)
        : next;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1500).unref();
    }, opts.timeoutMs);
    timer.unref();

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startMs,
      });
    });

    if (opts.stdin !== undefined) {
      child.stdin?.write(opts.stdin);
    }
    child.stdin?.end();
  });
}

export class BuiltinActionRegistry {
  constructor(
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly secrets: SecretStore,
    private readonly redactor: SecretRedactor,
    private readonly aiRunner: AiRunner,
    private readonly extensionHost: ExtensionHost
  ) {}

  isBuiltinAction(actionId: string): boolean {
    return BUILTIN_ACTION_SET.has(actionId);
  }

  hasOutsideEffects(actionId: string, input: Record<string, unknown>): boolean {
    switch (actionId) {
      case BUILTIN_ACTION_IDS.AI_RUN:
      case BUILTIN_ACTION_IDS.NOTIFY:
        return false;
      case BUILTIN_ACTION_IDS.AGENT_INVOKE: {
        if (typeof input.hasOutsideEffects === "boolean") {
          return input.hasOutsideEffects;
        }
        return input.permissionMode === "allow-writes";
      }
      case BUILTIN_ACTION_IDS.HTTP_REQUEST: {
        if (typeof input.hasOutsideEffects === "boolean") {
          return input.hasOutsideEffects;
        }
        const method = String(input.method ?? "GET").toUpperCase();
        return !SAFE_HTTP_METHODS.has(method);
      }
      case BUILTIN_ACTION_IDS.SHELL_EXEC: {
        if (typeof input.hasOutsideEffects === "boolean") {
          return input.hasOutsideEffects;
        }
        return true;
      }
      default:
        return false;
    }
  }

  describeProposal(
    actionId: string,
    input: Record<string, unknown>
  ): { title: string; summary: string; target?: string } {
    switch (actionId) {
      case BUILTIN_ACTION_IDS.AGENT_INVOKE: {
        const runner = String(input.runner ?? "agent");
        const model = input.model ? ` (${String(input.model)})` : "";
        return {
          title: `Invoke agentic runner "${runner}"${model}`,
          summary: `Run ${runner} with permissionMode=${String(input.permissionMode ?? "allow-writes")}`,
          target: typeof input.url === "string" ? input.url : typeof input.cwd === "string" ? input.cwd : runner,
        };
      }
      case BUILTIN_ACTION_IDS.HTTP_REQUEST: {
        const method = String(input.method ?? "GET").toUpperCase();
        const url = String(input.url ?? "");
        return {
          title: `HTTP ${method} ${url}`,
          summary: `Send HTTP ${method} request to ${url}`,
          target: url,
        };
      }
      case BUILTIN_ACTION_IDS.SHELL_EXEC: {
        const command = String(input.command ?? "");
        const args = Array.isArray(input.args) ? input.args.map(String).join(" ") : "";
        const cmdPreview = args ? `${command} ${args}` : command;
        return {
          title: `Run shell command: ${command}`,
          summary: `Execute "${cmdPreview}"${input.cwd ? ` in ${String(input.cwd)}` : ""}`,
          target: typeof input.cwd === "string" ? input.cwd : command,
        };
      }
      default:
        return {
          title: `Execute ${actionId}`,
          summary: `Invoke built-in action "${actionId}"`,
        };
    }
  }

  async execute(
    actionId: string,
    ctx: BuiltinActionExecutionContext
  ): Promise<StepResult> {
    switch (actionId) {
      case BUILTIN_ACTION_IDS.AI_RUN:
        return await this.aiRunner.runStep({
          taskId: ctx.taskId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          input: ctx.input,
          bundle: ctx.bundle,
          earlierStepResults: ctx.earlierStepResults,
          timezone: ctx.timezone,
          defaultResultSchemaId: ctx.defaultResultSchemaId,
          allowedExtensionIds: ctx.allowedExtensionIds,
        });

      case BUILTIN_ACTION_IDS.AGENT_INVOKE:
        return await this.executeAgentInvoke(ctx);

      case BUILTIN_ACTION_IDS.HTTP_REQUEST:
        return await this.executeHttpRequest(ctx);

      case BUILTIN_ACTION_IDS.SHELL_EXEC:
        return await this.executeShellExec(ctx);

      case BUILTIN_ACTION_IDS.NOTIFY:
        return await this.executeNotify(ctx);

      default:
        throw new Error(`Unknown built-in action "${actionId}"`);
    }
  }

  private resolveSecretEnv(
    secretEnv?: Record<string, string>
  ): Record<string, string> {
    const resolved: Record<string, string> = {};
    if (!secretEnv) return resolved;
    for (const [envVar, secretName] of Object.entries(secretEnv)) {
      const val = this.secrets.getSecret(secretName);
      if (val === null) {
        throw new Error(
          `Secret "${secretName}" referenced by secretEnv.${envVar} was not found`
        );
      }
      this.redactor.register(secretName, val);
      resolved[envVar] = val;
    }
    return resolved;
  }

  private applyAuthSecret(
    headers: Record<string, string>,
    authSecret?: HttpAuthSecretSpec
  ): void {
    if (!authSecret) return;
    const val = this.secrets.getSecret(authSecret.secretName);
    if (val === null) {
      throw new Error(
        `Secret "${authSecret.secretName}" referenced by authSecret was not found`
      );
    }
    this.redactor.register(authSecret.secretName, val);
    const headerName = authSecret.header ?? "Authorization";
    const prefix = authSecret.prefix ?? "Bearer ";
    headers[headerName] = `${prefix}${val}`;
  }

  private buildAgentPromptPayload(
    spec: AgenticInvocationSpec,
    ctx: BuiltinActionExecutionContext
  ): { fullPrompt: string; contextJson: string } {
    const contextObj = {
      taskId: ctx.taskId,
      taskTitle: ctx.taskTitle,
      runId: ctx.runId,
      nowIso: ctx.nowIso,
      timezone: ctx.timezone,
      bundleVersion: ctx.bundle.version,
      freeText: ctx.bundle.freeText,
      facts: ctx.bundle.facts,
      urls: ctx.bundle.urls,
      earlierStepResults: ctx.earlierStepResults,
    };
    const contextJson = JSON.stringify(contextObj);
    const parts: string[] = [];
    if (spec.systemPrompt) {
      parts.push(`System instructions:\n${spec.systemPrompt}`);
    }
    parts.push(spec.prompt);
    parts.push(`\nTask Context (${ctx.nowIso} ${ctx.timezone}):\n${contextJson}`);
    return { fullPrompt: parts.join("\n\n"), contextJson };
  }

  private async executeAgentInvoke(
    ctx: BuiltinActionExecutionContext
  ): Promise<StepResult> {
    const spec = ctx.input as unknown as AgenticInvocationSpec;
    const runner: AgenticRunnerKind = spec.runner ?? "claude-sdk";

    if (runner === "claude-sdk") {
      return await this.aiRunner.runStep({
        taskId: ctx.taskId,
        runId: ctx.runId,
        stepId: ctx.stepId,
        input: ctx.input,
        bundle: ctx.bundle,
        earlierStepResults: ctx.earlierStepResults,
        timezone: ctx.timezone,
        defaultResultSchemaId: ctx.defaultResultSchemaId,
        allowedExtensionIds: spec.allowedExtensionIds ?? ctx.allowedExtensionIds,
      });
    }

    const timeoutMs =
      typeof spec.maxWallClockMs === "number" ? spec.maxWallClockMs : 60_000;
    const { fullPrompt, contextJson } = this.buildAgentPromptPayload(spec, ctx);

    if (runner === "http-agent") {
      if (!spec.url) {
        throw new Error('Agentic runner "http-agent" requires "url"');
      }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(spec.headers ?? {}),
      };
      this.applyAuthSecret(headers, spec.authSecret);

      const templateVars: Record<string, unknown> = {
        prompt: spec.prompt,
        fullPrompt,
        systemPrompt: spec.systemPrompt ?? "",
        model: spec.model ?? "",
        nowIso: ctx.nowIso,
        timezone: ctx.timezone,
        contextJson,
        ...ctx.bundle.facts,
      };
      const bodyPayload = spec.bodyTemplate
        ? interpolateValue(spec.bodyTemplate, templateVars)
        : {
            model: spec.model,
            systemPrompt: spec.systemPrompt,
            prompt: spec.prompt,
            nowIso: ctx.nowIso,
            timezone: ctx.timezone,
            context: {
              taskId: ctx.taskId,
              taskTitle: ctx.taskTitle,
              facts: ctx.bundle.facts,
              freeText: ctx.bundle.freeText,
              urls: ctx.bundle.urls,
              earlierStepResults: ctx.earlierStepResults,
            },
          };

      const startMs = Date.now();
      const res = await fetch(spec.url, {
        method: spec.method ?? "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = (await res.text()).slice(0, MAX_CAPTURE_BYTES);
      const durationMs = Date.now() - startMs;
      const parsed = parseJsonSafe(rawText);

      if (!res.ok) {
        throw new Error(
          `HTTP agent endpoint returned status ${res.status}: ${this.redactor.redactString(rawText.slice(0, 300))}`
        );
      }

      return this.buildAgentStepResult({
        ctx,
        runner,
        model: spec.model,
        rawText,
        parsed,
        durationMs,
      });
    }

    // CLI agent runners: claude-cli, codex-cli, gemini-cli, custom-cli
    let command: string;
    let args: string[];
    let stdin: string | undefined;

    if (runner === "claude-cli") {
      command = spec.command || "claude";
      args = ["-p", fullPrompt];
      if (spec.outputMode === "json") {
        args.push("--output-format", "json");
      }
      if (spec.model) {
        args.push("--model", spec.model);
      }
      if (typeof spec.maxTurns === "number") {
        args.push("--max-turns", String(spec.maxTurns));
      }
      if (spec.systemPrompt) {
        args.push("--append-system-prompt", spec.systemPrompt);
      }
      if (Array.isArray(spec.allowedTools) && spec.allowedTools.length > 0) {
        args.push("--allowedTools", spec.allowedTools.join(","));
      }
    } else if (runner === "codex-cli") {
      command = spec.command || "codex";
      args = ["exec"];
      if (spec.model) {
        args.push("--model", spec.model);
      }
      const sandbox =
        spec.permissionMode === "allow-writes" ? "workspace-write" : "read-only";
      args.push("--sandbox", sandbox);
      args.push(fullPrompt);
    } else if (runner === "gemini-cli") {
      command = spec.command || "gemini";
      args = ["-p", fullPrompt];
      if (spec.model) {
        args.push("--model", spec.model);
      }
      if (spec.outputMode === "json") {
        args.push("--output-format", "json");
      }
    } else {
      // custom-cli
      if (!spec.command) {
        throw new Error('Agentic runner "custom-cli" requires "command"');
      }
      command = spec.command;
      const vars: Record<string, unknown> = {
        prompt: spec.prompt,
        fullPrompt,
        systemPrompt: spec.systemPrompt ?? "",
        model: spec.model ?? "",
        cwd: spec.cwd ?? process.cwd(),
        nowIso: ctx.nowIso,
        timezone: ctx.timezone,
        contextJson,
        ...ctx.bundle.facts,
      };
      args = (spec.args ?? []).map((a) => String(interpolateValue(a, vars)));
      if (spec.stdinMode === "prompt") {
        stdin = fullPrompt;
      } else if (spec.stdinMode === "json") {
        stdin = JSON.stringify({
          prompt: spec.prompt,
          systemPrompt: spec.systemPrompt,
          model: spec.model,
          nowIso: ctx.nowIso,
          timezone: ctx.timezone,
          context: JSON.parse(contextJson),
        });
      }
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(spec.env ?? {}),
      ...this.resolveSecretEnv(spec.secretEnv),
    };

    const proc = await runSubprocess({
      command,
      args,
      cwd: spec.cwd,
      env,
      stdin,
      useShell: false,
      timeoutMs,
    });

    if (proc.timedOut) {
      throw new Error(
        `Agentic runner "${runner}" exceeded wall-clock budget of ${timeoutMs}ms`
      );
    }
    if (proc.exitCode !== 0) {
      const errPreview = this.redactor.redactString(
        (proc.stderr || proc.stdout).trim().slice(0, 400)
      );
      throw new Error(
        `Agentic runner "${runner}" exited with code ${String(proc.exitCode)}${errPreview ? `: ${errPreview}` : ""}`
      );
    }

    const parsed = parseJsonSafe(proc.stdout);
    return this.buildAgentStepResult({
      ctx,
      runner,
      model: spec.model,
      rawText: proc.stdout,
      parsed,
      durationMs: proc.durationMs,
    });
  }

  private buildAgentStepResult(params: {
    ctx: BuiltinActionExecutionContext;
    runner: AgenticRunnerKind;
    model?: string;
    rawText: string;
    parsed: unknown;
    durationMs: number;
  }): StepResult {
    const cleanText = this.redactor.redactString(params.rawText.trim());
    const cleanParsed =
      params.parsed !== undefined ? this.redactor.redactValue(params.parsed) : undefined;
    const obj =
      cleanParsed && typeof cleanParsed === "object" && !Array.isArray(cleanParsed)
        ? (cleanParsed as Record<string, unknown>)
        : undefined;

    const summary =
      typeof obj?.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : typeof obj?.result === "string" && obj.result.trim()
          ? obj.result.trim().slice(0, 280)
          : cleanText
            ? cleanText.slice(0, 280)
            : `Agentic runner "${params.runner}" completed`;

    const severity = normalizeSeverity(obj?.severity, "info");
    const proposedActions = Array.isArray(obj?.proposedActions)
      ? (obj.proposedActions as ProposedActionInput[])
      : undefined;

    const extraFacts =
      obj?.factsProduced &&
      typeof obj.factsProduced === "object" &&
      !Array.isArray(obj.factsProduced)
        ? (obj.factsProduced as Record<string, unknown>)
        : {};

    this.audit.append({
      category: "ai",
      action: "ai.agent_invoked",
      actor: BUILTIN_ACTION_IDS.AGENT_INVOKE,
      taskId: params.ctx.taskId,
      runId: params.ctx.runId,
      details: {
        stepId: params.ctx.stepId,
        runner: params.runner,
        model: params.model,
        durationMs: params.durationMs,
        severity,
        proposedCount: proposedActions?.length ?? 0,
      },
    });

    return {
      summary,
      details: {
        runner: params.runner,
        ...(params.model ? { model: params.model } : {}),
        durationMs: params.durationMs,
        ...(cleanParsed !== undefined ? { structuredOutput: cleanParsed } : { output: cleanText }),
      },
      severity,
      factsProduced: {
        "agent.lastRunner": params.runner,
        "agent.lastSummary": summary,
        ...(params.model ? { "agent.lastModel": params.model } : {}),
        ...extraFacts,
      },
      proposedActions,
    };
  }

  private async executeHttpRequest(
    ctx: BuiltinActionExecutionContext
  ): Promise<StepResult> {
    const spec = ctx.input as unknown as HttpInvocationSpec;
    if (!spec.url) {
      throw new Error('core.http_request requires "url"');
    }
    const method = String(spec.method ?? "GET").toUpperCase();
    const timeoutMs = typeof spec.timeoutMs === "number" ? spec.timeoutMs : 30_000;
    const headers: Record<string, string> = { ...(spec.headers ?? {}) };
    this.applyAuthSecret(headers, spec.authSecret);

    let body: string | undefined;
    if (spec.body !== undefined && method !== "GET" && method !== "HEAD") {
      if (typeof spec.body === "string") {
        body = spec.body;
      } else {
        body = JSON.stringify(spec.body);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
          headers["Content-Type"] = "application/json";
        }
      }
    }

    const startMs = Date.now();
    const res = await fetch(spec.url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = (await res.text()).slice(0, MAX_CAPTURE_BYTES);
    const durationMs = Date.now() - startMs;
    const cleanText = this.redactor.redactString(rawText);
    const parsed = parseJsonSafe(cleanText);

    const expected = spec.expectedStatus;
    const ok = expected && expected.length > 0
      ? expected.includes(res.status)
      : res.status >= 200 && res.status < 300;
    const severity: Severity = ok ? "info" : res.status >= 500 ? "critical" : "warn";

    return {
      summary: `HTTP ${method} ${spec.url} -> ${res.status}${ok ? "" : " (unexpected status)"}`,
      details: {
        method,
        url: spec.url,
        status: res.status,
        ok,
        durationMs,
        body: parsed ?? cleanText,
      },
      severity,
      factsProduced: {
        "http.status": res.status,
        "http.ok": ok,
        "http.url": spec.url,
        ...(parsed !== undefined ? { "http.json": parsed } : { "http.text": cleanText.slice(0, 1000) }),
      },
    };
  }

  private async executeShellExec(
    ctx: BuiltinActionExecutionContext
  ): Promise<StepResult> {
    const spec = ctx.input as unknown as ShellInvocationSpec;
    if (!spec.command) {
      throw new Error('core.shell_exec requires "command"');
    }
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const timeoutMs = typeof spec.timeoutMs === "number" ? spec.timeoutMs : 30_000;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(spec.env ?? {}),
      ...this.resolveSecretEnv(spec.secretEnv),
    };

    const proc = await runSubprocess({
      command: spec.command,
      args,
      cwd: spec.cwd,
      env,
      stdin: spec.stdin,
      useShell: Boolean(spec.useShell),
      timeoutMs,
    });

    if (proc.timedOut) {
      throw new Error(`Shell command "${spec.command}" timed out after ${timeoutMs}ms`);
    }

    const stdout = this.redactor.redactString(proc.stdout.trim());
    const stderr = this.redactor.redactString(proc.stderr.trim());
    const ok = proc.exitCode === 0;
    const severity: Severity = ok ? "info" : "critical";

    return {
      summary: ok
        ? `Command "${spec.command}" succeeded${stdout ? `: ${stdout.slice(0, 160)}` : ""}`
        : `Command "${spec.command}" exited with code ${String(proc.exitCode)}${stderr ? `: ${stderr.slice(0, 160)}` : ""}`,
      details: {
        command: spec.command,
        args,
        cwd: spec.cwd,
        exitCode: proc.exitCode,
        signal: proc.signal,
        durationMs: proc.durationMs,
        stdout,
        stderr,
      },
      severity,
      factsProduced: {
        "shell.exitCode": proc.exitCode,
        "shell.ok": ok,
        ...(stdout ? { "shell.stdout": stdout.slice(0, 2000) } : {}),
        ...(stderr ? { "shell.stderr": stderr.slice(0, 2000) } : {}),
      },
    };
  }

  private async executeNotify(
    ctx: BuiltinActionExecutionContext
  ): Promise<StepResult> {
    const spec = ctx.input as unknown as NotifyInvocationSpec;
    const title = spec.title || ctx.taskTitle;
    const message = spec.message || ctx.taskTitle;
    const severity = normalizeSeverity(spec.severity, "info");
    const recipient = spec.recipient ?? "owner";

    if (spec.notifierId) {
      const receipt = await this.extensionHost.invokeNotifier(spec.notifierId, {
        taskId: ctx.taskId,
        taskTitle: ctx.taskTitle,
        runId: ctx.runId,
        severity,
        stageIndex: 0,
        repeatNumber: 0,
        recipient,
        title,
        body: message,
        facts: ctx.bundle.facts,
        config: spec.config,
      });
      return {
        summary: `Notified via "${spec.notifierId}": ${title}`,
        details: { receipt, title, message },
        severity,
        factsProduced: {
          "notify.lastChannel": spec.notifierId,
          "notify.lastMessage": message,
          "notify.lastAt": this.clock.nowIso(),
        },
      };
    }

    let executedNative = false;
    if (
      process.platform === "darwin" &&
      process.env.AGENTS_CLOCK_NATIVE_DESKTOP_ALERTS === "1"
    ) {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const soundClause = spec.sound ? ' sound name "Glass"' : "";
      const script = `display notification "${esc(message)}" with title "${esc(title)}"${soundClause}`;
      await new Promise<void>((resolve) => {
        execFile("osascript", ["-e", script], () => resolve());
      });
      executedNative = true;
    }

    this.audit.append({
      category: "notification",
      action: "notification.sent",
      actor: BUILTIN_ACTION_IDS.NOTIFY,
      taskId: ctx.taskId,
      runId: ctx.runId,
      details: {
        channel: "core.notify",
        recipient,
        title,
        message,
        severity,
        executedNative,
      },
    });

    return {
      summary: `Reminder: ${title} — ${message}`,
      details: {
        channel: "core.notify",
        recipient,
        title,
        message,
        executedNative,
      },
      severity,
      factsProduced: {
        "notify.lastChannel": "core.notify",
        "notify.lastMessage": message,
        "notify.lastAt": this.clock.nowIso(),
      },
    };
  }
}
