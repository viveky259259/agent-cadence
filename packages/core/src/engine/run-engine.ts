import crypto from "node:crypto";
import {
  ContextBundleView,
  NextStepRequest,
  PipelineStepSpec,
  SEVERITY_ORDER,
  ScheduleSpec,
  Severity,
  StepResult,
} from "agent-cadence-sdk";
import { AiRunner } from "../ai/ai-runner.js";
import { Clock } from "../clock.js";
import { EventBus } from "../events/event-bus.js";
import { ExtensionHost } from "../extensions/extension-host.js";
import { ScheduleEngine, getScheduleId } from "../schedule/schedule-engine.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb } from "../storage/db.js";
import {
  ContextBundleRepository,
  RunRecord,
  RunRepository,
  TaskRecord,
  TaskRepository,
} from "../storage/repositories.js";
import { SecretRedactor } from "../storage/secrets.js";
import { interpolateValue, sleepMs } from "../utils.js";
import { ApprovalsEngine } from "./approvals.js";
import { BuiltinActionRegistry } from "./builtin-actions.js";
import { areDependenciesSatisfied } from "./dependencies.js";
import { EscalationEngine } from "./escalation.js";

export class QueueFullError extends Error {
  public readonly code = "ERR_QUEUE_FULL";
  constructor(taskId: string, maxQueued: number) {
    super(`Task "${taskId}" run queue is full (maxQueued=${maxQueued})`);
    this.name = "QueueFullError";
  }
}

export interface QueueRunSnapshot {
  run: RunRecord;
  queuePosition: number;
  heldReason:
    | "task_cancelled"
    | "task_snoozed"
    | "unmet_dependencies"
    | "task_max_concurrency"
    | "max_concurrent_runs"
    | "ready";
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await sleepMs(ms);
    return;
  }
  if (signal.aborted) {
    throw new Error("Run cancelled");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Run cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunEngineCallbacks {
  createFollowupTask: (
    parentTask: TaskRecord,
    req: Extract<NextStepRequest, { kind: "ensure_followup_task" }>
  ) => TaskRecord;
}

export class RunEngine {
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly activeRunPromises = new Map<string, Promise<RunRecord>>();
  private readonly runWaiters = new Map<string, Set<(run: RunRecord) => void>>();
  private readonly concurrencyGroupCounts = new Map<string, number>();
  private readonly maxConcurrentRuns: number;
  private shuttingDown = false;
  private callbacks: RunEngineCallbacks = {
    createFollowupTask: () => {
      throw new Error("createFollowupTask callback not initialized");
    },
  };

  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly events: EventBus,
    private readonly redactor: SecretRedactor,
    private readonly extensionHost: ExtensionHost,
    private readonly aiRunner: AiRunner,
    private readonly builtinActions: BuiltinActionRegistry,
    private readonly tasksRepo: TaskRepository,
    private readonly bundlesRepo: ContextBundleRepository,
    private readonly runsRepo: RunRepository,
    private readonly scheduleEngine: ScheduleEngine,
    private readonly approvals: ApprovalsEngine,
    private readonly escalation: EscalationEngine,
    opts?: { maxConcurrentRuns?: number }
  ) {
    this.maxConcurrentRuns = opts?.maxConcurrentRuns ?? 4;
  }

  setCallbacks(callbacks: RunEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  recoverInterruptedRuns(maxCrashRecoveries = 3): {
    requeued: number;
    poisonPillAborted: number;
  } {
    const interrupted = this.runsRepo.incrementRecoveryAndListRunning();
    let requeued = 0;
    let poisonPillAborted = 0;
    const nowMs = this.clock.nowMs();

    for (const run of interrupted) {
      if (run.nextRecoveryCount > maxCrashRecoveries) {
        this.runsRepo.markFinished(
          run.id,
          "failed",
          "critical",
          `Run aborted after exceeding max crash recovery attempts (${maxCrashRecoveries})`,
          nowMs
        );
        this.db
          .prepare("UPDATE task_runs SET recovery_count = ? WHERE id = ?")
          .run(run.nextRecoveryCount, run.id);
        this.audit.append({
          category: "run",
          action: "run.poison_pill_aborted",
          actor: "run-engine",
          taskId: run.taskId,
          runId: run.id,
          details: {
            recoveryCount: run.nextRecoveryCount,
            maxCrashRecoveries,
          },
        });
        this.events.emit(
          "run.failed",
          {
            reason: "poison_pill_aborted",
            recoveryCount: run.nextRecoveryCount,
          },
          { taskId: run.taskId, runId: run.id }
        );
        this.refreshTaskState(run.taskId, "failed");
        poisonPillAborted += 1;
      } else {
        this.runsRepo.requeueWithRecoveryCount(run.id, run.nextRecoveryCount);
        requeued += 1;
      }
    }

    if (requeued > 0) {
      this.audit.append({
        category: "run",
        action: "runs.recovered_after_restart",
        actor: "run-engine",
        details: { requeuedCount: requeued },
      });
    }

    return { requeued, poisonPillAborted };
  }

  reconcileStaleTaskStates(): number {
    const runningTasks = this.tasksRepo.list({ state: "running" });
    let reconciled = 0;
    for (const t of runningTasks) {
      const activeRuns =
        this.runsRepo.countRunningForTask(t.id) +
        this.runsRepo.countQueuedForTask(t.id);
      if (activeRuns === 0) {
        this.refreshTaskState(t.id);
        this.audit.append({
          category: "task",
          action: "task.reconciled_stale_running",
          actor: "run-engine",
          taskId: t.id,
        });
        reconciled += 1;
      }
    }
    return reconciled;
  }

  enqueueRun(params: {
    taskId: string;
    triggerReason: string;
    idempotencyKey?: string;
    catchUpMeta?: Record<string, unknown>;
    triggerPayload?: Record<string, unknown>;
  }): RunRecord | null {
    const task = this.tasksRepo.getById(params.taskId);
    if (!task) throw new Error(`Task "${params.taskId}" not found`);
    if (task.state === "cancelled") return null;

    if (params.idempotencyKey) {
      const existingByIdem = this.db
        .prepare("SELECT id FROM task_runs WHERE idempotency_key = ?")
        .get(params.idempotencyKey);
      if (existingByIdem) {
        return null;
      }
    }

    if (!areDependenciesSatisfied(task, this.tasksRepo)) {
      this.audit.append({
        category: "run",
        action: "run.deferred_unmet_dependencies",
        actor: "run-engine",
        taskId: task.id,
        details: { dependencies: task.dependencies },
      });
      return null;
    }

    const policy = task.queueOverflowPolicy ?? "queue";
    const maxQueued = Math.max(1, task.maxQueued ?? 32);
    const nowMs = this.clock.nowMs();

    if (policy === "coalesce") {
      const existingQueued = this.runsRepo.getLatestQueuedForTask(task.id);
      if (existingQueued && !existingQueued.idempotencyKey && !params.idempotencyKey) {
        const mergedPayload =
          existingQueued.triggerPayload || params.triggerPayload
            ? {
                ...(existingQueued.triggerPayload ?? {}),
                ...(params.triggerPayload ?? {}),
              }
            : undefined;
        const mergedCatchUp =
          existingQueued.catchUpMeta || params.catchUpMeta
            ? {
                ...(existingQueued.catchUpMeta ?? {}),
                ...(params.catchUpMeta ?? {}),
              }
            : undefined;
        const coalesced = this.runsRepo.coalesceQueuedRun(existingQueued.id, {
          triggerReason: params.triggerReason,
          triggerPayload: mergedPayload,
          catchUpMeta: mergedCatchUp,
          queuedAtMs: nowMs,
        });
        this.audit.append({
          category: "run",
          action: "run.coalesced_in_queue",
          actor: "run-engine",
          taskId: task.id,
          runId: coalesced.id,
          details: { triggerReason: params.triggerReason },
        });
        return coalesced;
      }
    }

    if (policy === "drop_oldest") {
      while (this.runsRepo.countQueuedForTask(task.id) >= maxQueued) {
        const oldest = this.runsRepo.getOldestQueuedForTask(task.id);
        if (!oldest) break;
        this.runsRepo.markFinished(
          oldest.id,
          "cancelled",
          "info",
          "Dropped oldest queued run due to drop_oldest policy",
          nowMs
        );
        this.notifyRunWaiters(oldest.id);
        this.audit.append({
          category: "run",
          action: "run.dropped_overflow",
          actor: "run-engine",
          taskId: task.id,
          runId: oldest.id,
          details: { maxQueued },
        });
      }
    } else if (this.runsRepo.countQueuedForTask(task.id) >= maxQueued) {
      this.audit.append({
        category: "run",
        action: "run.rejected_queue_full",
        actor: "run-engine",
        taskId: task.id,
        details: { maxQueued, policy },
      });
      throw new QueueFullError(task.id, maxQueued);
    }

    const latestBundle = this.bundlesRepo.getLatestView(task.id);
    const runId = crypto.randomUUID();
    const run: RunRecord = {
      id: runId,
      taskId: task.id,
      triggerReason: params.triggerReason,
      idempotencyKey: params.idempotencyKey,
      status: "queued",
      contextVersion: latestBundle?.version ?? 1,
      catchUpMeta: params.catchUpMeta,
      triggerPayload: params.triggerPayload,
      queuedAtMs: nowMs,
      recoveryCount: 0,
    };

    const inserted = this.runsRepo.insertRun(run);
    if (!inserted) {
      return null;
    }

    this.audit.append({
      category: "run",
      action: "run.queued",
      actor: "run-engine",
      taskId: task.id,
      runId,
      details: {
        triggerReason: params.triggerReason,
        idempotencyKey: params.idempotencyKey,
        catchUpMeta: params.catchUpMeta,
      },
    });
    this.events.emit(
      "task.due",
      {
        taskTitle: task.title,
        triggerReason: params.triggerReason,
        catchUpMeta: params.catchUpMeta,
      },
      { taskId: task.id, runId }
    );

    return run;
  }

  private notifyRunWaiters(runId: string): void {
    const waiters = this.runWaiters.get(runId);
    if (!waiters || waiters.size === 0) return;
    const latest = this.runsRepo.getRun(runId);
    if (!latest) return;
    this.runWaiters.delete(runId);
    for (const cb of waiters) {
      cb(latest);
    }
  }

  async waitForRun(
    runId: string,
    timeoutMs = 30_000
  ): Promise<{ run: RunRecord; timedOut: boolean }> {
    const current = this.runsRepo.getRun(runId);
    if (!current) {
      throw new Error(`Run "${runId}" not found`);
    }
    if (
      current.status === "succeeded" ||
      current.status === "failed" ||
      current.status === "cancelled"
    ) {
      return { run: current, timedOut: false };
    }

    return await new Promise((resolve) => {
      let set = this.runWaiters.get(runId);
      if (!set) {
        set = new Set();
        this.runWaiters.set(runId, set);
      }

      const onDone = (finished: RunRecord) => {
        clearTimeout(timer);
        resolve({ run: finished, timedOut: false });
      };

      const timer = setTimeout(() => {
        set?.delete(onDone);
        if (set?.size === 0) this.runWaiters.delete(runId);
        resolve({ run: this.runsRepo.getRun(runId) ?? current, timedOut: true });
      }, timeoutMs);
      timer.unref?.();

      set.add(onDone);
    });
  }

  cancelRun(runId: string, actor = "user"): RunRecord {
    const run = this.runsRepo.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found`);
    if (
      run.status === "succeeded" ||
      run.status === "failed" ||
      run.status === "cancelled"
    ) {
      return run;
    }

    if (run.status === "queued") {
      this.runsRepo.markFinished(
        run.id,
        "cancelled",
        "info",
        `Cancelled in queue by ${actor}`,
        this.clock.nowMs()
      );
      this.audit.append({
        category: "run",
        action: "run.cancelled",
        actor,
        taskId: run.taskId,
        runId: run.id,
      });
      this.events.emit("run.cancelled", { actor }, { taskId: run.taskId, runId: run.id });
      this.notifyRunWaiters(run.id);
      this.refreshTaskState(run.taskId);
      if (!this.shuttingDown) {
        setImmediate(() => {
          void this.drainQueue();
        });
      }
      return this.runsRepo.getRun(run.id)!;
    }

    const ac = this.activeAbortControllers.get(run.id);
    if (ac) {
      ac.abort(new Error(`Run cancelled by ${actor}`));
    }
    this.audit.append({
      category: "run",
      action: "run.cancel_requested",
      actor,
      taskId: run.taskId,
      runId: run.id,
    });
    return this.runsRepo.getRun(run.id)!;
  }

  cancelTaskRuns(taskId: string): void {
    const queued = this.runsRepo
      .listByTask(taskId)
      .filter((r) => r.status === "queued" || r.status === "running");

    for (const run of queued) {
      const ac = this.activeAbortControllers.get(run.id);
      if (ac) {
        ac.abort(new Error("Task cancelled"));
      }
      if (run.status === "queued") {
        this.runsRepo.markFinished(
          run.id,
          "cancelled",
          "info",
          "Cancelled before execution",
          this.clock.nowMs()
        );
        this.notifyRunWaiters(run.id);
      }
    }
  }

  getQueueSnapshot(): {
    maxConcurrentRuns: number;
    activeCount: number;
    queuedCount: number;
    activeRuns: RunRecord[];
    queuedRuns: QueueRunSnapshot[];
  } {
    const activeRuns = this.runsRepo.listRunning();
    const queued = this.runsRepo.listQueued();
    const runningPerTask = new Map<string, number>();
    for (const ar of activeRuns) {
      runningPerTask.set(ar.taskId, (runningPerTask.get(ar.taskId) ?? 0) + 1);
    }

    const queuedRuns: QueueRunSnapshot[] = queued.map((run, idx) => {
      const task = this.tasksRepo.getById(run.taskId);
      let heldReason: QueueRunSnapshot["heldReason"] = "ready";
      if (!task || task.state === "cancelled") {
        heldReason = "task_cancelled";
      } else if (task.state === "snoozed") {
        heldReason = "task_snoozed";
      } else if (!areDependenciesSatisfied(task, this.tasksRepo)) {
        heldReason = "unmet_dependencies";
      } else if ((runningPerTask.get(task.id) ?? 0) >= task.maxConcurrency) {
        heldReason = "task_max_concurrency";
      } else if (activeRuns.length >= this.maxConcurrentRuns) {
        heldReason = "max_concurrent_runs";
      }
      return {
        run,
        queuePosition: idx + 1,
        heldReason,
      };
    });

    return {
      maxConcurrentRuns: this.maxConcurrentRuns,
      activeCount: activeRuns.length,
      queuedCount: queuedRuns.length,
      activeRuns,
      queuedRuns,
    };
  }

  async drainQueue(): Promise<RunRecord[]> {
    if (this.shuttingDown) return [];

    const { claimed, autoCancelled } = this.runsRepo.claimLaunchableRuns(
      this.maxConcurrentRuns,
      this.clock.nowMs(),
      (t) => areDependenciesSatisfied(t, this.tasksRepo)
    );

    for (const c of autoCancelled) {
      this.notifyRunWaiters(c.id);
    }

    if (claimed.length === 0) return [];

    const promises = claimed.map((run) => {
      const p = this.executeClaimedRun(run).finally(() => {
        this.activeRunPromises.delete(run.id);
        this.notifyRunWaiters(run.id);
        if (!this.shuttingDown) {
          setImmediate(() => {
            void this.drainQueue();
          });
        }
      });
      this.activeRunPromises.set(run.id, p);
      return p;
    });

    return await Promise.all(promises);
  }

  async waitForActiveRuns(opts?: {
    timeoutMs?: number;
    abortOnTimeout?: boolean;
  }): Promise<void> {
    this.shuttingDown = true;
    const timeoutMs = opts?.timeoutMs ?? 5000;
    if (this.activeRunPromises.size === 0) return;

    const allDone = Promise.allSettled([...this.activeRunPromises.values()]);
    const timedOut = await Promise.race([
      allDone.then(() => false),
      sleepMs(timeoutMs).then(() => true),
    ]);

    if (timedOut && opts?.abortOnTimeout !== false) {
      for (const ac of this.activeAbortControllers.values()) {
        ac.abort(new Error("Daemon shutting down"));
      }
      await Promise.race([allDone, sleepMs(500)]);
    }
  }

  private getTaskTimezone(task: TaskRecord): string {
    for (const sched of task.schedules) {
      if ("timezone" in sched && sched.timezone) return sched.timezone;
    }
    return task.deadline?.timezone || "UTC";
  }

  private stepConditionMet(
    step: PipelineStepSpec,
    maxSeverity: Severity,
    bundle: ContextBundleView
  ): boolean {
    if (!step.when) return true;
    if (step.when.minSeverity) {
      if (SEVERITY_ORDER[maxSeverity] < SEVERITY_ORDER[step.when.minSeverity]) {
        return false;
      }
    }
    if (step.when.factEquals) {
      for (const [k, expected] of Object.entries(step.when.factEquals)) {
        if (bundle.facts[k] !== expected) {
          return false;
        }
      }
    }
    return true;
  }

  private checkIdempotencyLedger(scope: string, key: string): StepResult | null {
    const row = this.db
      .prepare(
        "SELECT outcome_json FROM idempotency_ledger WHERE scope = ? AND idem_key = ?"
      )
      .get(scope, key) as { outcome_json: string } | undefined;
    return row ? (JSON.parse(row.outcome_json) as StepResult) : null;
  }

  private saveIdempotencyLedger(scope: string, key: string, result: StepResult): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency_ledger (scope, idem_key, outcome_json, created_at_ms)
         VALUES (?, ?, ?, ?)`
      )
      .run(scope, key, JSON.stringify(result), this.clock.nowMs());
  }

  private async acquireGroupSlot(
    group: string | undefined,
    signal?: AbortSignal
  ): Promise<void> {
    if (!group) return;
    while ((this.concurrencyGroupCounts.get(group) ?? 0) >= 1) {
      await sleepWithAbort(10, signal);
    }
    if (signal?.aborted) {
      throw new Error("Run cancelled");
    }
    this.concurrencyGroupCounts.set(group, (this.concurrencyGroupCounts.get(group) ?? 0) + 1);
  }

  private releaseGroupSlot(group: string | undefined): void {
    if (!group) return;
    const cur = this.concurrencyGroupCounts.get(group) ?? 1;
    if (cur <= 1) this.concurrencyGroupCounts.delete(group);
    else this.concurrencyGroupCounts.set(group, cur - 1);
  }

  private async executeClaimedRun(run: RunRecord): Promise<RunRecord> {
    const task = this.tasksRepo.getById(run.taskId)!;

    const abortController = new AbortController();
    this.activeAbortControllers.set(run.id, abortController);

    this.events.emit("run.started", { triggerReason: run.triggerReason }, { taskId: task.id, runId: run.id });

    const timezone = this.getTaskTimezone(task);
    let bundle = this.bundlesRepo.getLatestView(task.id)!;
    if (run.triggerPayload) {
      bundle = this.bundlesRepo.saveNewVersion(
        task.id,
        `trigger:${run.triggerReason}`,
        {
          freeText: bundle.freeText,
          attachments: bundle.attachments,
          urls: bundle.urls,
          facts: bundle.facts,
          schemaIds: bundle.schemaIds,
          triggerPayload: run.triggerPayload,
        },
        this.clock.nowMs()
      );
    }

    let maxSeverity: Severity = "info";
    const stepResults: StepResult[] = [];
    const summaries: string[] = [];
    let finalStatus: "succeeded" | "failed" | "cancelled" = "succeeded";

    try {
      // Phase 1: Hydrate context sources
      for (const cs of task.contextSources) {
        if (abortController.signal.aborted) {
          throw new Error("Run cancelled");
        }
        const resolvedConfig = interpolateValue(cs.config ?? {}, bundle.facts);
        const output = await this.extensionHost.resolveContextSource(cs.sourceId, {
          taskId: task.id,
          runId: run.id,
          config: resolvedConfig,
          bundle,
          nowIso: this.clock.nowIso(),
          timezone,
        });
        const mergedFacts = { ...bundle.facts, ...(output.facts ?? {}) };
        const mergedAttachments = [...bundle.attachments, ...(output.attachments ?? [])];
        const mergedUrls = [...bundle.urls, ...(output.urls ?? [])];
        const nextFreeText = output.freeTextAppend
          ? bundle.freeText
            ? `${bundle.freeText}\n${output.freeTextAppend}`
            : output.freeTextAppend
          : bundle.freeText;

        bundle = this.bundlesRepo.saveNewVersion(
          task.id,
          `context_source:${cs.sourceId}`,
          {
            freeText: nextFreeText,
            attachments: mergedAttachments,
            urls: mergedUrls,
            facts: mergedFacts,
            schemaIds: bundle.schemaIds,
            triggerPayload: bundle.triggerPayload,
          },
          this.clock.nowMs()
        );
      }

      // Phase 2: Execute dynamic pipeline
      const pipelineQueue: PipelineStepSpec[] = [...task.pipeline];
      const template = task.templateId
        ? this.extensionHost.getTemplate(task.templateId)
        : null;
      const allowedExtIds = this.collectTaskExtensionIds(task);

      for (let idx = 0; idx < pipelineQueue.length; idx++) {
        if (abortController.signal.aborted) {
          throw new Error("Run cancelled");
        }
        const step = pipelineQueue[idx];

        if (!this.stepConditionMet(step, maxSeverity, bundle)) {
          this.runsRepo.recordStep({
            id: crypto.randomUUID(),
            runId: run.id,
            stepIndex: idx,
            stepId: step.id,
            kind: step.kind,
            refId: step.refId,
            status: "skipped",
            attempt: 0,
            startedAtMs: this.clock.nowMs(),
            finishedAtMs: this.clock.nowMs(),
          });
          continue;
        }

        const resolvedInput =
          step.refId === "core.agent_invoke"
            ? {
                ...interpolateValue(step.input ?? {}, bundle.facts),
                ...(step.input?.args !== undefined ? { args: step.input.args } : {}),
                ...(step.input?.bodyTemplate !== undefined
                  ? { bodyTemplate: step.input.bodyTemplate }
                  : {}),
              }
            : interpolateValue(step.input ?? {}, bundle.facts);
        const effectiveIdemKey = step.idempotencyKey
          ? interpolateValue(step.idempotencyKey, bundle.facts)
          : undefined;

        if (effectiveIdemKey) {
          const cached = this.checkIdempotencyLedger(
            `step:${task.id}:${step.id}`,
            effectiveIdemKey
          );
          if (cached) {
            stepResults.push(cached);
            summaries.push(cached.summary);
            if (SEVERITY_ORDER[cached.severity] > SEVERITY_ORDER[maxSeverity]) {
              maxSeverity = cached.severity;
            }
            this.runsRepo.recordStep({
              id: crypto.randomUUID(),
              runId: run.id,
              stepIndex: idx,
              stepId: step.id,
              kind: step.kind,
              refId: step.refId,
              status: "succeeded",
              attempt: 0,
              idempotencyKey: effectiveIdemKey,
              result: cached,
              startedAtMs: this.clock.nowMs(),
              finishedAtMs: this.clock.nowMs(),
            });
            continue;
          }
        }

        // Outside-effect action in pipeline MUST become a ProposedAction, never auto-run!
        if (step.kind === "action") {
          if (this.builtinActions.isBuiltinAction(step.refId)) {
            if (this.builtinActions.hasOutsideEffects(step.refId, resolvedInput)) {
              const desc = this.builtinActions.describeProposal(step.refId, resolvedInput);
              const prop = this.approvals.createProposal(task.id, run.id, {
                actionId: step.refId,
                title: desc.title,
                reason: `Pipeline step "${step.id}" requested built-in outside-effect action`,
                preview: {
                  summary: desc.summary,
                  target: desc.target,
                  diffOrPayload: resolvedInput,
                },
                input: resolvedInput,
                idempotencyKey: effectiveIdemKey,
              });
              const synthetic: StepResult = {
                summary: `Proposed "${step.refId}" for human approval (proposal=${prop.id})`,
                details: { proposalId: prop.id, awaitingApproval: true },
                severity: "warn",
              };
              stepResults.push(synthetic);
              summaries.push(synthetic.summary);
              this.runsRepo.recordStep({
                id: crypto.randomUUID(),
                runId: run.id,
                stepIndex: idx,
                stepId: step.id,
                kind: step.kind,
                refId: step.refId,
                status: "proposed",
                attempt: 1,
                idempotencyKey: effectiveIdemKey,
                result: synthetic,
                startedAtMs: this.clock.nowMs(),
                finishedAtMs: this.clock.nowMs(),
              });
              continue;
            }
          } else {
            const contrib = this.extensionHost.getActionContribution(step.refId);
            if (contrib?.contrib.hasOutsideEffects) {
              const prop = this.approvals.createProposal(task.id, run.id, {
                actionId: step.refId,
                title: `Execute ${contrib.contrib.name}`,
                reason: `Pipeline step "${step.id}" requested outside-effect action`,
                preview: {
                  summary: `Invoke "${step.refId}" with prepared input`,
                  diffOrPayload: resolvedInput,
                },
                input: resolvedInput,
                idempotencyKey: effectiveIdemKey,
              });
              const synthetic: StepResult = {
                summary: `Proposed "${step.refId}" for human approval (proposal=${prop.id})`,
                details: { proposalId: prop.id, awaitingApproval: true },
                severity: "warn",
              };
              stepResults.push(synthetic);
              summaries.push(synthetic.summary);
              this.runsRepo.recordStep({
                id: crypto.randomUUID(),
                runId: run.id,
                stepIndex: idx,
                stepId: step.id,
                kind: step.kind,
                refId: step.refId,
                status: "proposed",
                attempt: 1,
                idempotencyKey: effectiveIdemKey,
                result: synthetic,
                startedAtMs: this.clock.nowMs(),
                finishedAtMs: this.clock.nowMs(),
              });
              continue;
            }
          }
        }

        // Execute step with retries & concurrency group
        const maxAttempts = Math.max(1, step.retry?.maxAttempts ?? 1);
        let delayMs = step.retry?.initialDelayMs ?? 20;
        const mult = step.retry?.backoffMultiplier ?? 2;
        const maxDelayMs = step.retry?.maxDelayMs ?? 5000;

        let stepOutcome: StepResult | undefined;
        let lastErr: Error | undefined;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (abortController.signal.aborted) {
            throw new Error("Run cancelled");
          }
          const attemptStart = this.clock.nowMs();
          await this.acquireGroupSlot(step.concurrencyGroup, abortController.signal);
          try {
            if (step.kind === "comparator") {
              stepOutcome = await this.extensionHost.evaluateComparator(
                step.refId,
                {
                  taskId: task.id,
                  runId: run.id,
                  config: resolvedInput,
                  bundle,
                  nowIso: this.clock.nowIso(),
                  timezone,
                },
                step.timeoutMs
              );
            } else if (this.builtinActions.isBuiltinAction(step.refId)) {
              stepOutcome = await this.builtinActions.execute(step.refId, {
                taskId: task.id,
                taskTitle: task.title,
                runId: run.id,
                stepId: step.id,
                input: resolvedInput,
                bundle,
                earlierStepResults: stepResults,
                nowIso: this.clock.nowIso(),
                timezone,
                defaultResultSchemaId: template?.resultSchemaId,
                allowedExtensionIds: allowedExtIds,
              });
            } else {
              stepOutcome = await this.extensionHost.invokeAction(
                step.refId,
                {
                  taskId: task.id,
                  runId: run.id,
                  input: resolvedInput,
                  bundle,
                  nowIso: this.clock.nowIso(),
                  timezone,
                },
                undefined,
                step.timeoutMs
              );
            }

            const sanitizedResult = this.redactor.redactValue(stepOutcome);
            stepOutcome = sanitizedResult;

            this.runsRepo.recordStep({
              id: crypto.randomUUID(),
              runId: run.id,
              stepIndex: idx,
              stepId: step.id,
              kind: step.kind,
              refId: step.refId,
              status: "succeeded",
              attempt,
              idempotencyKey: effectiveIdemKey,
              result: sanitizedResult,
              startedAtMs: attemptStart,
              finishedAtMs: this.clock.nowMs(),
            });
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err as Error;
            this.runsRepo.recordStep({
              id: crypto.randomUUID(),
              runId: run.id,
              stepIndex: idx,
              stepId: step.id,
              kind: step.kind,
              refId: step.refId,
              status: "failed",
              attempt,
              idempotencyKey: effectiveIdemKey,
              errorText: this.redactor.redactString(lastErr.message),
              startedAtMs: attemptStart,
              finishedAtMs: this.clock.nowMs(),
            });
            if (attempt < maxAttempts) {
              await sleepWithAbort(delayMs, abortController.signal);
              delayMs = Math.min(maxDelayMs, Math.round(delayMs * mult));
            }
          } finally {
            this.releaseGroupSlot(step.concurrencyGroup);
          }
        }

        if (lastErr || !stepOutcome) {
          throw lastErr ?? new Error(`Step "${step.id}" failed`);
        }

        if (effectiveIdemKey) {
          this.saveIdempotencyLedger(
            `step:${task.id}:${step.id}`,
            effectiveIdemKey,
            stepOutcome
          );
        }

        stepResults.push(stepOutcome);
        summaries.push(stepOutcome.summary);
        if (SEVERITY_ORDER[stepOutcome.severity] > SEVERITY_ORDER[maxSeverity]) {
          maxSeverity = stepOutcome.severity;
        }

        if (
          stepOutcome.factsProduced &&
          Object.keys(stepOutcome.factsProduced).length > 0
        ) {
          bundle = this.bundlesRepo.saveNewVersion(
            task.id,
            `step:${step.id}`,
            {
              freeText: bundle.freeText,
              attachments: bundle.attachments,
              urls: bundle.urls,
              facts: { ...bundle.facts, ...stepOutcome.factsProduced },
              schemaIds: bundle.schemaIds,
              triggerPayload: bundle.triggerPayload,
            },
            this.clock.nowMs()
          );
        }

        for (const propInput of stepOutcome.proposedActions ?? []) {
          this.approvals.createProposal(task.id, run.id, propInput);
        }

        for (const nextReq of stepOutcome.nextStepsRequested ?? []) {
          if (nextReq.kind === "append_pipeline_step") {
            pipelineQueue.push(nextReq.step);
          } else if (nextReq.kind === "ensure_followup_task") {
            this.handleFollowupRequest(task, nextReq);
          } else if (nextReq.kind === "add_task_schedule") {
            this.handleAddScheduleRequest(task, nextReq.dedupeKey, nextReq.schedule);
          }
        }
      }
    } catch (err) {
      const msg = this.redactor.redactString((err as Error).message);
      finalStatus = abortController.signal.aborted ? "cancelled" : "failed";
      maxSeverity = finalStatus === "cancelled" ? maxSeverity : "critical";
      summaries.push(`Error: ${msg}`);
    } finally {
      this.activeAbortControllers.delete(run.id);
    }

    const finishedAtMs = this.clock.nowMs();
    const aggregateSummary = summaries.join(" | ") || `Run ${finalStatus}`;

    this.runsRepo.markFinished(
      run.id,
      finalStatus,
      maxSeverity,
      aggregateSummary,
      finishedAtMs
    );

    this.audit.append({
      category: "run",
      action: "run.finished",
      actor: "run-engine",
      taskId: task.id,
      runId: run.id,
      details: {
        status: finalStatus,
        severity: maxSeverity,
        summary: aggregateSummary,
      },
    });

    this.events.emit(
      "run.finished",
      { status: finalStatus, severity: maxSeverity, summary: aggregateSummary },
      { taskId: task.id, runId: run.id }
    );
    this.events.emit(
      `result.${maxSeverity}`,
      { status: finalStatus, severity: maxSeverity, summary: aggregateSummary },
      { taskId: task.id, runId: run.id }
    );

    if (finalStatus !== "cancelled") {
      await this.escalation.onRunFinished(
        this.tasksRepo.getById(task.id)!,
        run.id,
        maxSeverity,
        aggregateSummary
      );
    }

    this.refreshTaskState(task.id, finalStatus);

    const updatedTask = this.tasksRepo.getById(task.id)!;
    if (updatedTask.state === "done" || updatedTask.state === "failed") {
      this.scheduleEngine.onTaskFinished(
        task.id,
        updatedTask.state === "done" ? "done" : "failed",
        finishedAtMs
      );
    }

    return this.runsRepo.getRun(run.id)!;
  }

  private collectTaskExtensionIds(task: TaskRecord): string[] {
    const ids = new Set<string>();
    for (const step of task.pipeline) {
      const act = this.extensionHost.getActionContribution(step.refId);
      if (act) ids.add(act.extensionId);
    }
    for (const ext of this.extensionHost.listExtensions()) {
      for (const cs of ext.manifest.contributions.contextSources ?? []) {
        if (task.contextSources.some((tcs) => tcs.sourceId === cs.id)) {
          ids.add(ext.id);
        }
      }
      for (const cmp of ext.manifest.contributions.comparators ?? []) {
        if (task.pipeline.some((p) => p.refId === cmp.id)) {
          ids.add(ext.id);
        }
      }
      if (
        task.templateId &&
        ext.manifest.contributions.templates?.some((t) => t.id === task.templateId)
      ) {
        ids.add(ext.id);
        // Include extensions referenced by template actions/tools
        for (const a of ext.manifest.contributions.actions ?? []) {
          if (a.exposeAsAiTool) ids.add(ext.id);
        }
      }
    }
    return [...ids];
  }

  private handleFollowupRequest(
    parentTask: TaskRecord,
    req: Extract<NextStepRequest, { kind: "ensure_followup_task" }>
  ): void {
    const existing = this.db
      .prepare(
        "SELECT child_task_id FROM task_followup_dedupes WHERE parent_task_id = ? AND dedupe_key = ?"
      )
      .get(parentTask.id, req.dedupeKey) as { child_task_id: string } | undefined;
    if (existing) {
      return;
    }
    const child = this.callbacks.createFollowupTask(parentTask, req);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO task_followup_dedupes (parent_task_id, dedupe_key, child_task_id) VALUES (?, ?, ?)"
      )
      .run(parentTask.id, req.dedupeKey, child.id);
  }

  private handleAddScheduleRequest(
    task: TaskRecord,
    dedupeKey: string,
    schedule: ScheduleSpec
  ): void {
    const existing = this.db
      .prepare(
        "SELECT schedule_id FROM task_schedule_dedupes WHERE task_id = ? AND dedupe_key = ?"
      )
      .get(task.id, dedupeKey) as { schedule_id: string } | undefined;
    if (existing) return;

    const freshTask = this.tasksRepo.getById(task.id)!;
    const schedId = schedule.id ?? `dyn-${dedupeKey}`;
    const withId: ScheduleSpec = { ...schedule, id: schedId };
    const nextSchedules = [...freshTask.schedules, withId];
    const nowMs = this.clock.nowMs();
    this.tasksRepo.updateSchedules(task.id, nextSchedules, nowMs);
    this.scheduleEngine.initializeTaskSchedules(
      { ...freshTask, schedules: nextSchedules },
      nowMs
    );
    this.db
      .prepare(
        "INSERT OR IGNORE INTO task_schedule_dedupes (task_id, dedupe_key, schedule_id) VALUES (?, ?, ?)"
      )
      .run(task.id, dedupeKey, getScheduleId(withId, nextSchedules.length - 1));
  }

  refreshTaskState(taskId: string, lastRunStatus?: "succeeded" | "failed" | "cancelled"): void {
    const task = this.tasksRepo.getById(taskId);
    if (!task || task.state === "cancelled") return;
    const nowMs = this.clock.nowMs();

    let nextState = task.state;
    const inc = this.escalation.getActiveIncidentForTask(taskId);

    if (
      (inc?.status === "snoozed" && inc.snoozedUntilMs && inc.snoozedUntilMs > nowMs) ||
      (task.state === "snoozed" && task.snoozedUntilMs && task.snoozedUntilMs > nowMs)
    ) {
      nextState = "snoozed";
    } else if (inc?.status === "open") {
      nextState = "waiting_for_acknowledgement";
    } else if (this.approvals.hasPendingProposals(taskId)) {
      nextState = "waiting_for_approval";
    } else if (this.scheduleEngine.hasPendingFutureWork(task, nowMs)) {
      nextState = "scheduled";
    } else if (lastRunStatus === "failed") {
      nextState = "failed";
    } else {
      const latestRun = this.runsRepo.listByTask(taskId)[0];
      nextState = latestRun?.status === "failed" ? "failed" : "done";
    }

    if (nextState !== task.state) {
      const nextSnooze =
        nextState === "snoozed"
          ? task.snoozedUntilMs ?? inc?.snoozedUntilMs ?? null
          : null;
      this.tasksRepo.updateState(taskId, nextState, nowMs, nextSnooze);
    }
  }
}
