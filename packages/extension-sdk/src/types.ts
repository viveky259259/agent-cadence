export type Severity = "info" | "warn" | "critical";

export const SEVERITY_ORDER: Record<Severity, number> = {
  info: 0,
  warn: 1,
  critical: 2,
};

export type TaskState =
  | "scheduled"
  | "running"
  | "waiting_for_acknowledgement"
  | "waiting_for_approval"
  | "snoozed"
  | "done"
  | "failed"
  | "cancelled";

export type QueueOverflowPolicy = "queue" | "coalesce" | "drop_oldest" | "reject";

export interface SecretHandle {
  readonly __kind: "secret_handle";
  readonly name: string;
}

export function secretHandle(name: string): SecretHandle {
  return { __kind: "secret_handle", name };
}

export function isSecretHandle(val: unknown): val is SecretHandle {
  return (
    typeof val === "object" &&
    val !== null &&
    (val as Record<string, unknown>).__kind === "secret_handle" &&
    typeof (val as Record<string, unknown>).name === "string"
  );
}

export interface ContextAttachment {
  id: string;
  name: string;
  mimeType: string;
  uri: string;
  sha256?: string;
  sizeBytes?: number;
}

export interface ContextUrl {
  url: string;
  label?: string;
  metadata?: Record<string, unknown>;
}

export interface RunOutputSnapshot {
  runId: string;
  finishedAt: string;
  severity: Severity;
  summary: string;
  factsProduced: Record<string, unknown>;
  stepResults: StepResult[];
}

export interface ContextBundleView {
  version: number;
  freeText: string;
  attachments: ContextAttachment[];
  urls: ContextUrl[];
  facts: Record<string, unknown>;
  schemaIds: string[];
  earlierRuns: RunOutputSnapshot[];
  triggerPayload?: Record<string, unknown>;
}

export interface ProposedActionInput {
  actionId: string;
  title: string;
  reason: string;
  preview: {
    summary: string;
    target?: string;
    diffOrPayload: Record<string, unknown>;
  };
  input: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface CatchUpPolicy {
  mode: "skip" | "run_once" | "run_all" | "within_window";
  maxAgeMs?: number;
  maxCatchUpRuns?: number;
}

export type ScheduleSpec =
  | {
      id?: string;
      kind: "one_off";
      at: string;
      timezone: string;
      catchUp?: CatchUpPolicy;
    }
  | {
      id?: string;
      kind: "cron";
      expr: string;
      timezone: string;
      catchUp?: CatchUpPolicy;
    }
  | {
      id?: string;
      kind: "rrule";
      rrule: string;
      dtstart: string;
      timezone: string;
      catchUp?: CatchUpPolicy;
    }
  | {
      id?: string;
      kind: "explicit_list";
      times: string[];
      timezone: string;
      catchUp?: CatchUpPolicy;
    }
  | {
      id?: string;
      kind: "relative";
      afterTaskId: string;
      offsetMs: number;
      onOutcome?: "done" | "any_finished" | "failed";
    }
  | {
      id?: string;
      kind: "event";
      triggerId: string;
      filter?: Record<string, unknown>;
    };

export interface StepCondition {
  minSeverity?: Severity;
  factEquals?: Record<string, unknown>;
}

export interface RetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  backoffMultiplier?: number;
  maxDelayMs?: number;
}

export interface PipelineStepSpec {
  id: string;
  kind: "action" | "comparator";
  refId: string;
  input?: Record<string, unknown>;
  when?: StepCondition;
  timeoutMs?: number;
  retry?: RetryPolicy;
  idempotencyKey?: string;
  concurrencyGroup?: string;
}

export interface EscalationStageSpec {
  afterMinutes: number;
  repeatEveryMinutes?: number;
  maxRepeats?: number;
  minSeverity?: Severity;
  notifierId: string;
  recipient: string;
  config?: Record<string, unknown>;
}

export interface QuietHoursSpec {
  startLocalTime: string; // HH:MM
  endLocalTime: string;   // HH:MM
  timezone: string;
  criticalOverride: boolean;
}

export interface EscalationPolicySpec {
  triggerOnSeverity: Severity;
  requireAcknowledgement: boolean;
  stages: EscalationStageSpec[];
  quietHours?: QuietHoursSpec;
  defaultSnoozeMinutes?: number;
}

export interface TaskDependencySpec {
  taskId: string;
  mode: "after_completion";
}

export interface TaskDeadlineSpec {
  dueAt: string;
  timezone?: string;
  countdownMinutes: number[];
}

export type NextStepRequest =
  | {
      kind: "append_pipeline_step";
      step: PipelineStepSpec;
    }
  | {
      kind: "ensure_followup_task";
      dedupeKey: string;
      title: string;
      schedules?: ScheduleSpec[];
      deadline?: TaskDeadlineSpec;
      dependencies?: TaskDependencySpec[];
      pipeline?: PipelineStepSpec[];
      escalationPolicy?: EscalationPolicySpec;
      contextFacts?: Record<string, unknown>;
      tags?: string[];
    }
  | {
      kind: "add_task_schedule";
      schedule: ScheduleSpec;
      dedupeKey: string;
    };

export interface StepResult {
  summary: string;
  details: Record<string, unknown>;
  severity: Severity;
  factsProduced?: Record<string, unknown>;
  proposedActions?: ProposedActionInput[];
  nextStepsRequested?: NextStepRequest[];
}

export interface ContextSourceOutput {
  facts?: Record<string, unknown>;
  attachments?: ContextAttachment[];
  urls?: ContextUrl[];
  freeTextAppend?: string;
}

export interface NotifierPayload {
  taskId: string;
  taskTitle: string;
  runId: string;
  incidentId?: string;
  severity: Severity;
  stageIndex: number;
  repeatNumber: number;
  recipient: string;
  title: string;
  body: string;
  facts?: Record<string, unknown>;
  config?: Record<string, unknown>;
}

export interface NotifierDeliveryReceipt {
  delivered: boolean;
  channel: string;
  recipient: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export type UiPanelSection =
  | {
      kind: "metric_strip";
      metrics: Array<{ label: string; value: string; severity?: Severity }>;
    }
  | {
      kind: "table";
      title?: string;
      columns: Array<{ key: string; label: string }>;
      rows: Array<Record<string, string | number | boolean | null> & { _severity?: Severity }>;
    }
  | {
      kind: "timeline";
      title?: string;
      items: Array<{ timestamp: string; title: string; detail?: string; severity?: Severity }>;
    }
  | {
      kind: "kv_list";
      title?: string;
      items: Array<{ key: string; value: string }>;
    }
  | {
      kind: "bar_chart";
      title?: string;
      bars: Array<{ label: string; value: number; unit?: string; severity?: Severity }>;
    }
  | {
      kind: "callout";
      severity: Severity;
      title: string;
      body: string;
    };

export interface UiPanelView {
  title: string;
  subtitle?: string;
  updatedAt: string;
  sections: UiPanelSection[];
}

export interface TaskSummaryView {
  id: string;
  title: string;
  owner: string;
  tags: string[];
  taskType?: TaskType;
  templateId?: string;
  state: TaskState;
  schedules: ScheduleSpec[];
  deadline?: TaskDeadlineSpec;
  createdAt: string;
  updatedAt: string;
}

export type TaskType =
  | "agentic"
  | "http"
  | "shell"
  | "notify"
  | "extension"
  | "pipeline";

export type AgenticRunnerKind =
  | "claude-sdk"
  | "claude-cli"
  | "codex-cli"
  | "gemini-cli"
  | "http-agent"
  | "custom-cli";

export type AgenticPermissionMode =
  | "read-only"
  | "propose-only"
  | "allow-writes";

export interface HttpAuthSecretSpec {
  secretName: string;
  header?: string;
  prefix?: string;
}

export interface AgenticInvocationSpec {
  kind: "agentic";
  runner: AgenticRunnerKind;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  cwd?: string;
  maxTurns?: number;
  maxTokens?: number;
  maxWallClockMs?: number;
  permissionMode?: AgenticPermissionMode;
  outputMode?: "text" | "json";
  resultSchemaId?: string;
  resultSchema?: Record<string, unknown>;
  allowedTools?: string[];
  allowedExtensionIds?: string[];
  env?: Record<string, string>;
  /** Maps environment variable name -> Keychain secret name (resolved at runtime, never logged). */
  secretEnv?: Record<string, string>;
  /** For runner="custom-cli" (or overriding executable for inbuilt CLIs). */
  command?: string;
  /** For runner="custom-cli" (supports {{prompt}}, {{systemPrompt}}, {{model}}, {{cwd}}, {{contextJson}}). */
  args?: string[];
  stdinMode?: "prompt" | "json" | "none";
  /** For runner="http-agent". */
  url?: string;
  method?: "POST" | "PUT" | "PATCH";
  headers?: Record<string, string>;
  authSecret?: HttpAuthSecretSpec;
  bodyTemplate?: Record<string, unknown>;
  /** Explicitly mark whether invoking this agent has outside effects (defaults to true only when permissionMode="allow-writes"). */
  hasOutsideEffects?: boolean;
}

export interface HttpInvocationSpec {
  kind: "http";
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  authSecret?: HttpAuthSecretSpec;
  body?: unknown;
  expectedStatus?: number[];
  timeoutMs?: number;
  /** Defaults to false for GET/HEAD, true for POST/PUT/PATCH/DELETE. */
  hasOutsideEffects?: boolean;
}

export interface ShellInvocationSpec {
  kind: "shell";
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Maps environment variable name -> Keychain secret name (resolved at runtime, never logged). */
  secretEnv?: Record<string, string>;
  stdin?: string;
  useShell?: boolean;
  timeoutMs?: number;
  /** Defaults to true for safety; set false for explicitly read-only commands. */
  hasOutsideEffects?: boolean;
}

export interface NotifyInvocationSpec {
  kind: "notify";
  title?: string;
  message: string;
  severity?: Severity;
  notifierId?: string;
  recipient?: string;
  sound?: boolean;
  requireAcknowledgement?: boolean;
  config?: Record<string, unknown>;
}

export interface ExtensionInvocationSpec {
  kind: "extension";
  actionId: string;
  stepKind?: "action" | "comparator";
  input?: Record<string, unknown>;
  timeoutMs?: number;
  retry?: RetryPolicy;
  idempotencyKey?: string;
  concurrencyGroup?: string;
}

export interface PipelineInvocationSpec {
  kind: "pipeline";
  steps: PipelineStepSpec[];
}

export type TaskInvocationSpec =
  | AgenticInvocationSpec
  | HttpInvocationSpec
  | ShellInvocationSpec
  | NotifyInvocationSpec
  | ExtensionInvocationSpec
  | PipelineInvocationSpec;

export interface BuiltinInvocationOption {
  kind: TaskType;
  runner?: AgenticRunnerKind;
  actionId: string;
  title: string;
  description: string;
  defaultOutsideEffects: boolean | "method_dependent" | "permission_dependent";
  requiredFields: string[];
  optionalFields: string[];
  example: TaskInvocationSpec;
}

export interface CoreEventEnvelope {
  seq: number;
  id: string;
  type: string;
  taskId?: string;
  runId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}
