import crypto from "node:crypto";
import {
  CapabilitySpec,
  ContextAttachment,
  ContextBundleView,
  ContextUrl,
  EscalationPolicySpec,
  ExtensionManifest,
  PipelineStepSpec,
  QueueOverflowPolicy,
  RunOutputSnapshot,
  ScheduleSpec,
  Severity,
  StepResult,
  TaskDeadlineSpec,
  TaskDependencySpec,
  TaskInvocationSpec,
  TaskState,
  TaskSummaryView,
  TaskType,
} from "agent-cadence-sdk";
import { SqliteDb } from "./db.js";

export interface TaskRecord {
  id: string;
  title: string;
  owner: string;
  tags: string[];
  taskType?: TaskType;
  invocation?: TaskInvocationSpec;
  templateId?: string;
  state: TaskState;
  schedules: ScheduleSpec[];
  contextSources: Array<{ sourceId: string; config?: Record<string, unknown> }>;
  pipeline: PipelineStepSpec[];
  escalationPolicy?: EscalationPolicySpec;
  parentTaskId?: string;
  dependencies: TaskDependencySpec[];
  deadline?: TaskDeadlineSpec;
  snoozedUntilMs?: number;
  maxConcurrency: number;
  maxQueued?: number;
  queueOverflowPolicy?: QueueOverflowPolicy;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RunRecord {
  id: string;
  taskId: string;
  triggerReason: string;
  idempotencyKey?: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  severity?: Severity;
  summary?: string;
  contextVersion: number;
  catchUpMeta?: Record<string, unknown>;
  triggerPayload?: Record<string, unknown>;
  queuedAtMs: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  recoveryCount?: number;
}

export interface RunStepRecord {
  id: string;
  runId: string;
  stepIndex: number;
  stepId: string;
  kind: "action" | "comparator";
  refId: string;
  status: "succeeded" | "failed" | "skipped" | "proposed";
  attempt: number;
  idempotencyKey?: string;
  result?: StepResult;
  errorText?: string;
  startedAtMs: number;
  finishedAtMs?: number;
}

export interface ProposedActionRecord {
  id: string;
  taskId: string;
  runId: string;
  extensionId: string;
  actionId: string;
  title: string;
  reason: string;
  preview: {
    summary: string;
    target?: string;
    diffOrPayload: Record<string, unknown>;
  };
  input: Record<string, unknown>;
  inputSha256: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  createdAtMs: number;
  decidedAtMs?: number;
  executedAtMs?: number;
  executionResult?: StepResult;
}

export interface EscalationIncidentRecord {
  id: string;
  taskId: string;
  runId: string;
  severity: Severity;
  status: "open" | "snoozed" | "acknowledged" | "closed";
  currentStage: number;
  repeatCount: number;
  openedAtMs: number;
  lastNotifiedAtMs?: number;
  nextActionAtMs?: number;
  snoozedUntilMs?: number;
  acknowledgedBy?: string;
  acknowledgedAtMs?: number;
}

export interface InstalledExtensionRecord {
  id: string;
  manifest: ExtensionManifest;
  installDir: string;
  requestedCapabilities: CapabilitySpec;
  grantedCapabilities: CapabilitySpec;
  enabled: boolean;
  installedAtMs: number;
  updatedAtMs: number;
}

export interface AiTranscriptRecord {
  id: string;
  taskId: string;
  runId: string;
  stepId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  exposedTools: string[];
  messages: unknown[];
  structuredOutput?: unknown;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  createdAtMs: number;
}

export function toTaskSummaryView(task: TaskRecord): TaskSummaryView {
  return {
    id: task.id,
    title: task.title,
    owner: task.owner,
    tags: task.tags,
    taskType: task.taskType,
    templateId: task.templateId,
    state: task.state,
    schedules: task.schedules,
    deadline: task.deadline,
    createdAt: new Date(task.createdAtMs).toISOString(),
    updatedAt: new Date(task.updatedAtMs).toISOString(),
  };
}

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    owner: String(row.owner),
    tags: JSON.parse(String(row.tags_json)) as string[],
    taskType: (row.task_type as TaskType | null) ?? undefined,
    invocation: row.invocation_json
      ? (JSON.parse(String(row.invocation_json)) as TaskInvocationSpec)
      : undefined,
    templateId: (row.template_id as string | null) ?? undefined,
    state: String(row.state) as TaskState,
    schedules: JSON.parse(String(row.schedules_json)) as ScheduleSpec[],
    contextSources: JSON.parse(String(row.context_sources_json)) as Array<{
      sourceId: string;
      config?: Record<string, unknown>;
    }>,
    pipeline: JSON.parse(String(row.pipeline_json)) as PipelineStepSpec[],
    escalationPolicy: row.escalation_policy_json
      ? (JSON.parse(String(row.escalation_policy_json)) as EscalationPolicySpec)
      : undefined,
    parentTaskId: (row.parent_task_id as string | null) ?? undefined,
    dependencies: JSON.parse(String(row.dependencies_json)) as TaskDependencySpec[],
    deadline: row.deadline_json
      ? (JSON.parse(String(row.deadline_json)) as TaskDeadlineSpec)
      : undefined,
    snoozedUntilMs:
      row.snoozed_until_ms !== null && row.snoozed_until_ms !== undefined
        ? Number(row.snoozed_until_ms)
        : undefined,
    maxConcurrency: Number(row.max_concurrency),
    maxQueued:
      row.max_queued !== null && row.max_queued !== undefined
        ? Number(row.max_queued)
        : 32,
    queueOverflowPolicy:
      (row.queue_overflow_policy as QueueOverflowPolicy | null) ?? "queue",
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function mapRunRow(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    triggerReason: String(row.trigger_reason),
    idempotencyKey: (row.idempotency_key as string | null) ?? undefined,
    status: String(row.status) as RunRecord["status"],
    severity: (row.severity as Severity | null) ?? undefined,
    summary: (row.summary as string | null) ?? undefined,
    contextVersion: Number(row.context_version),
    catchUpMeta: row.catch_up_meta_json
      ? (JSON.parse(String(row.catch_up_meta_json)) as Record<string, unknown>)
      : undefined,
    triggerPayload: row.trigger_payload_json
      ? (JSON.parse(String(row.trigger_payload_json)) as Record<string, unknown>)
      : undefined,
    queuedAtMs: Number(row.queued_at_ms),
    startedAtMs:
      row.started_at_ms !== null && row.started_at_ms !== undefined
        ? Number(row.started_at_ms)
        : undefined,
    finishedAtMs:
      row.finished_at_ms !== null && row.finished_at_ms !== undefined
        ? Number(row.finished_at_ms)
        : undefined,
    recoveryCount:
      row.recovery_count !== null && row.recovery_count !== undefined
        ? Number(row.recovery_count)
        : 0,
  };
}

export class TaskRepository {
  constructor(private readonly db: SqliteDb) {}

  insert(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, title, owner, tags_json, task_type, invocation_json, template_id, state, schedules_json,
          context_sources_json, pipeline_json, escalation_policy_json,
          parent_task_id, dependencies_json, deadline_json, snoozed_until_ms,
          max_concurrency, max_queued, queue_overflow_policy, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.title,
        task.owner,
        JSON.stringify(task.tags),
        task.taskType ?? null,
        task.invocation ? JSON.stringify(task.invocation) : null,
        task.templateId ?? null,
        task.state,
        JSON.stringify(task.schedules),
        JSON.stringify(task.contextSources),
        JSON.stringify(task.pipeline),
        task.escalationPolicy ? JSON.stringify(task.escalationPolicy) : null,
        task.parentTaskId ?? null,
        JSON.stringify(task.dependencies),
        task.deadline ? JSON.stringify(task.deadline) : null,
        task.snoozedUntilMs ?? null,
        task.maxConcurrency,
        task.maxQueued ?? 32,
        task.queueOverflowPolicy ?? "queue",
        task.createdAtMs,
        task.updatedAtMs
      );
  }

  getById(id: string): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  list(filters?: { state?: TaskState; tag?: string }): TaskRecord[] {
    const rows = (
      filters?.state
        ? this.db
            .prepare("SELECT * FROM tasks WHERE state = ? ORDER BY created_at_ms DESC")
            .all(filters.state)
        : this.db.prepare("SELECT * FROM tasks ORDER BY created_at_ms DESC").all()
    ) as Array<Record<string, unknown>>;
    const mapped = rows.map(mapTaskRow);
    if (filters?.tag) {
      return mapped.filter((t) => t.tags.includes(filters.tag!));
    }
    return mapped;
  }

  updateState(id: string, state: TaskState, updatedAtMs: number, snoozedUntilMs?: number | null): void {
    this.db
      .prepare(
        "UPDATE tasks SET state = ?, snoozed_until_ms = ?, updated_at_ms = ? WHERE id = ?"
      )
      .run(state, snoozedUntilMs ?? null, updatedAtMs, id);
  }

  updateSchedules(id: string, schedules: ScheduleSpec[], updatedAtMs: number): void {
    this.db
      .prepare("UPDATE tasks SET schedules_json = ?, updated_at_ms = ? WHERE id = ?")
      .run(JSON.stringify(schedules), updatedAtMs, id);
  }

  updatePipeline(id: string, pipeline: PipelineStepSpec[], updatedAtMs: number): void {
    this.db
      .prepare("UPDATE tasks SET pipeline_json = ?, updated_at_ms = ? WHERE id = ?")
      .run(JSON.stringify(pipeline), updatedAtMs, id);
  }
}

export class ContextBundleRepository {
  constructor(private readonly db: SqliteDb) {}

  saveNewVersion(
    taskId: string,
    source: string,
    bundle: Omit<ContextBundleView, "version" | "earlierRuns">,
    createdAtMs: number
  ): ContextBundleView {
    const latest = this.db
      .prepare(
        "SELECT COALESCE(MAX(version), 0) AS max_ver FROM context_bundle_versions WHERE task_id = ?"
      )
      .get(taskId) as { max_ver: number };
    const nextVer = (latest?.max_ver ?? 0) + 1;
    const stored = {
      freeText: bundle.freeText,
      attachments: bundle.attachments,
      urls: bundle.urls,
      facts: bundle.facts,
      schemaIds: bundle.schemaIds,
      triggerPayload: bundle.triggerPayload,
    };
    this.db
      .prepare(
        `INSERT INTO context_bundle_versions (id, task_id, version, source, bundle_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        crypto.randomUUID(),
        taskId,
        nextVer,
        source,
        JSON.stringify(stored),
        createdAtMs
      );
    return this.getLatestView(taskId)!;
  }

  getLatestView(taskId: string): ContextBundleView | null {
    const row = this.db
      .prepare(
        "SELECT version, bundle_json FROM context_bundle_versions WHERE task_id = ? ORDER BY version DESC LIMIT 1"
      )
      .get(taskId) as { version: number; bundle_json: string } | undefined;
    if (!row) return null;
    const data = JSON.parse(row.bundle_json) as {
      freeText?: string;
      attachments?: ContextAttachment[];
      urls?: ContextUrl[];
      facts?: Record<string, unknown>;
      schemaIds?: string[];
      triggerPayload?: Record<string, unknown>;
    };

    const earlierRuns = this.getEarlierRuns(taskId, 20);
    return {
      version: Number(row.version),
      freeText: data.freeText ?? "",
      attachments: data.attachments ?? [],
      urls: data.urls ?? [],
      facts: data.facts ?? {},
      schemaIds: data.schemaIds ?? [],
      earlierRuns,
      triggerPayload: data.triggerPayload,
    };
  }

  getVersions(taskId: string): Array<{ version: number; source: string; createdAtMs: number; bundle: Record<string, unknown> }> {
    const rows = this.db
      .prepare(
        "SELECT version, source, bundle_json, created_at_ms FROM context_bundle_versions WHERE task_id = ? ORDER BY version ASC"
      )
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      version: Number(r.version),
      source: String(r.source),
      createdAtMs: Number(r.created_at_ms),
      bundle: JSON.parse(String(r.bundle_json)) as Record<string, unknown>,
    }));
  }

  private getEarlierRuns(taskId: string, limit: number): RunOutputSnapshot[] {
    const runRows = this.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE task_id = ? AND status IN ('succeeded', 'failed')
         ORDER BY finished_at_ms DESC, queued_at_ms DESC LIMIT ?`
      )
      .all(taskId, limit) as Array<Record<string, unknown>>;

    return runRows.map((rr) => {
      const runId = String(rr.id);
      const stepRows = this.db
        .prepare("SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC")
        .all(runId) as Array<Record<string, unknown>>;
      const stepResults: StepResult[] = [];
      const factsProduced: Record<string, unknown> = {};
      for (const sr of stepRows) {
        if (sr.result_json) {
          const parsed = JSON.parse(String(sr.result_json)) as StepResult;
          stepResults.push(parsed);
          if (parsed.factsProduced) {
            Object.assign(factsProduced, parsed.factsProduced);
          }
        }
      }
      return {
        runId,
        finishedAt: new Date(Number(rr.finished_at_ms ?? rr.queued_at_ms)).toISOString(),
        severity: (rr.severity as Severity) || "info",
        summary: String(rr.summary ?? ""),
        factsProduced,
        stepResults,
      };
    });
  }
}

export class RunRepository {
  constructor(private readonly db: SqliteDb) {}

  insertRun(run: RunRecord): boolean {
    try {
      this.db
        .prepare(
          `INSERT INTO task_runs (
            id, task_id, trigger_reason, idempotency_key, status, severity,
            summary, context_version, catch_up_meta_json, trigger_payload_json,
            queued_at_ms, started_at_ms, finished_at_ms, recovery_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.taskId,
          run.triggerReason,
          run.idempotencyKey ?? null,
          run.status,
          run.severity ?? null,
          run.summary ?? null,
          run.contextVersion,
          run.catchUpMeta ? JSON.stringify(run.catchUpMeta) : null,
          run.triggerPayload ? JSON.stringify(run.triggerPayload) : null,
          run.queuedAtMs,
          run.startedAtMs ?? null,
          run.finishedAtMs ?? null,
          run.recoveryCount ?? 0
        );
      return true;
    } catch (err) {
      const msg = (err as Error).message || "";
      if (msg.includes("UNIQUE constraint failed: task_runs.idempotency_key")) {
        return false;
      }
      throw err;
    }
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM task_runs WHERE id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : null;
  }

  listByTask(taskId: string): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY queued_at_ms DESC")
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapRunRow);
  }

  listByStatus(status: RunRecord["status"]): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_runs WHERE status = ? ORDER BY queued_at_ms ASC")
      .all(status) as Array<Record<string, unknown>>;
    return rows.map(mapRunRow);
  }

  listRecent(limit = 30): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_runs ORDER BY queued_at_ms DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapRunRow);
  }

  countRunningTotal(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM task_runs WHERE status = 'running'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  countRunningForTask(taskId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM task_runs WHERE task_id = ? AND status = 'running'"
      )
      .get(taskId) as { cnt: number };
    return Number(row.cnt);
  }

  countQueuedForTask(taskId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM task_runs WHERE task_id = ? AND status = 'queued'"
      )
      .get(taskId) as { cnt: number };
    return Number(row.cnt);
  }

  listQueued(): RunRecord[] {
    return this.listByStatus("queued");
  }

  listRunning(): RunRecord[] {
    return this.listByStatus("running");
  }

  getLatestQueuedForTask(taskId: string): RunRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM task_runs WHERE task_id = ? AND status = 'queued' ORDER BY queued_at_ms DESC, rowid DESC LIMIT 1"
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : null;
  }

  getOldestQueuedForTask(taskId: string): RunRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM task_runs WHERE task_id = ? AND status = 'queued' ORDER BY queued_at_ms ASC, rowid ASC LIMIT 1"
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : null;
  }

  coalesceQueuedRun(
    runId: string,
    patch: {
      triggerReason: string;
      triggerPayload?: Record<string, unknown>;
      catchUpMeta?: Record<string, unknown>;
      queuedAtMs: number;
    }
  ): RunRecord {
    this.db
      .prepare(
        `UPDATE task_runs
         SET trigger_reason = ?, trigger_payload_json = ?, catch_up_meta_json = ?, queued_at_ms = ?
         WHERE id = ? AND status = 'queued'`
      )
      .run(
        patch.triggerReason,
        patch.triggerPayload ? JSON.stringify(patch.triggerPayload) : null,
        patch.catchUpMeta ? JSON.stringify(patch.catchUpMeta) : null,
        patch.queuedAtMs,
        runId
      );
    return this.getRun(runId)!;
  }

  claimLaunchableRuns(
    maxConcurrentRuns: number,
    nowMs: number,
    isTaskLaunchable: (task: TaskRecord) => boolean
  ): { claimed: RunRecord[]; autoCancelled: RunRecord[] } {
    const tx = this.db.transaction(() => {
      const queuedRows = this.db
        .prepare("SELECT * FROM task_runs WHERE status = 'queued' ORDER BY queued_at_ms ASC, rowid ASC")
        .all() as Array<Record<string, unknown>>;

      let runningTotal = this.countRunningTotal();
      const runningPerTask = new Map<string, number>();
      const claimed: RunRecord[] = [];
      const autoCancelled: RunRecord[] = [];

      for (const rRow of queuedRows) {
        const run = mapRunRow(rRow);
        const taskRow = this.db
          .prepare("SELECT * FROM tasks WHERE id = ?")
          .get(run.taskId) as Record<string, unknown> | undefined;

        if (!taskRow || String(taskRow.state) === "cancelled") {
          this.db
            .prepare(
              "UPDATE task_runs SET status = 'cancelled', severity = 'info', summary = 'Task cancelled', finished_at_ms = ? WHERE id = ? AND status = 'queued'"
            )
            .run(nowMs, run.id);
          autoCancelled.push(this.getRun(run.id)!);
          continue;
        }

        if (runningTotal >= maxConcurrentRuns) {
          continue;
        }

        const task = mapTaskRow(taskRow);
        if (task.state === "snoozed") {
          continue;
        }
        if (!isTaskLaunchable(task)) {
          continue;
        }

        const curTaskRunning =
          runningPerTask.get(task.id) ?? this.countRunningForTask(task.id);
        if (curTaskRunning >= task.maxConcurrency) {
          continue;
        }

        const upd = this.db
          .prepare(
            "UPDATE task_runs SET status = 'running', started_at_ms = ? WHERE id = ? AND status = 'queued'"
          )
          .run(nowMs, run.id);
        if (upd.changes === 1) {
          this.db
            .prepare("UPDATE tasks SET state = 'running', updated_at_ms = ? WHERE id = ?")
            .run(nowMs, task.id);
          runningTotal += 1;
          runningPerTask.set(task.id, curTaskRunning + 1);
          claimed.push(this.getRun(run.id)!);
        }
      }

      return { claimed, autoCancelled };
    });

    return tx.immediate();
  }

  markRunning(runId: string, startedAtMs: number): void {
    this.db
      .prepare("UPDATE task_runs SET status = 'running', started_at_ms = ? WHERE id = ?")
      .run(startedAtMs, runId);
  }

  markFinished(
    runId: string,
    status: "succeeded" | "failed" | "cancelled",
    severity: Severity,
    summary: string,
    finishedAtMs: number
  ): void {
    this.db
      .prepare(
        "UPDATE task_runs SET status = ?, severity = ?, summary = ?, finished_at_ms = ? WHERE id = ?"
      )
      .run(status, severity, summary, finishedAtMs, runId);
  }

  requeueStaleRunning(): number {
    const res = this.db
      .prepare(
        "UPDATE task_runs SET status = 'queued', recovery_count = recovery_count + 1 WHERE status = 'running'"
      )
      .run();
    return res.changes;
  }

  incrementRecoveryAndListRunning(): Array<RunRecord & { nextRecoveryCount: number }> {
    const running = this.listRunning();
    return running.map((r) => ({
      ...r,
      nextRecoveryCount: (r.recoveryCount ?? 0) + 1,
    }));
  }

  requeueWithRecoveryCount(runId: string, recoveryCount: number): void {
    this.db
      .prepare(
        "UPDATE task_runs SET status = 'queued', recovery_count = ? WHERE id = ? AND status = 'running'"
      )
      .run(recoveryCount, runId);
  }

  recordStep(step: RunStepRecord): void {
    this.db
      .prepare(
        `INSERT INTO run_steps (
          id, run_id, step_index, step_id, kind, ref_id, status, attempt,
          idempotency_key, result_json, error_text, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        step.id,
        step.runId,
        step.stepIndex,
        step.stepId,
        step.kind,
        step.refId,
        step.status,
        step.attempt,
        step.idempotencyKey ?? null,
        step.result ? JSON.stringify(step.result) : null,
        step.errorText ?? null,
        step.startedAtMs,
        step.finishedAtMs ?? null
      );
  }

  listSteps(runId: string): RunStepRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, attempt ASC")
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      stepIndex: Number(r.step_index),
      stepId: String(r.step_id),
      kind: String(r.kind) as "action" | "comparator",
      refId: String(r.ref_id),
      status: String(r.status) as RunStepRecord["status"],
      attempt: Number(r.attempt),
      idempotencyKey: (r.idempotency_key as string | null) ?? undefined,
      result: r.result_json
        ? (JSON.parse(String(r.result_json)) as StepResult)
        : undefined,
      errorText: (r.error_text as string | null) ?? undefined,
      startedAtMs: Number(r.started_at_ms),
      finishedAtMs:
        r.finished_at_ms !== null && r.finished_at_ms !== undefined
          ? Number(r.finished_at_ms)
          : undefined,
    }));
  }
}
