import crypto from "node:crypto";
import path from "node:path";
import {
  BuiltinInvocationOption,
  CapabilitySpec,
  ContextAttachment,
  ContextBundleView,
  ContextUrl,
  CoreEventEnvelope,
  EscalationPolicySpec,
  NextStepRequest,
  PipelineStepSpec,
  QueueOverflowPolicy,
  ScheduleSpec,
  SecretHandle,
  TaskDeadlineSpec,
  TaskDependencySpec,
  TaskInvocationSpec,
  TaskState,
  TaskType,
  UiPanelView,
} from "agent-cadence-sdk";
import { AiAgentBackend, AiRunner, createDefaultAiBackend } from "./ai/ai-runner.js";
import { Clock, SystemClock } from "./clock.js";
import { ApprovalsEngine } from "./engine/approvals.js";
import {
  BUILTIN_INVOCATION_OPTIONS,
  BuiltinActionRegistry,
  compileTaskInvocation,
} from "./engine/builtin-actions.js";
import {
  DeadlineTracker,
  areDependenciesSatisfied,
  assertNoDependencyCycles,
  parseDeadlineMs,
} from "./engine/dependencies.js";
import { EscalationEngine } from "./engine/escalation.js";
import { RunEngine } from "./engine/run-engine.js";
import { EventBus } from "./events/event-bus.js";
import { ExtensionHost } from "./extensions/extension-host.js";
import { SchemaRegistry } from "./extensions/schema-registry.js";
import { parseDurationMs, parseNaturalSchedule } from "./schedule/natural-language.js";
import { ScheduleEngine } from "./schedule/schedule-engine.js";
import { AuditLog } from "./storage/audit.js";
import { EncryptedDatabase } from "./storage/db.js";
import {
  AiTranscriptRecord,
  ContextBundleRepository,
  EscalationIncidentRecord,
  InstalledExtensionRecord,
  ProposedActionRecord,
  RunRecord,
  RunRepository,
  RunStepRecord,
  TaskRecord,
  TaskRepository,
  toTaskSummaryView,
} from "./storage/repositories.js";
import {
  SecretRedactor,
  SecretStore,
  createDefaultSecretStore,
  ensureDbMasterKey,
} from "./storage/secrets.js";
import { interpolateValue } from "./utils.js";

export interface CoreServiceOptions {
  dataDir: string;
  clock?: Clock;
  redactor?: SecretRedactor;
  secretStore?: SecretStore;
  aiBackend?: AiAgentBackend;
  maxConcurrentRuns?: number;
  defaultRpcTimeoutMs?: number;
  normalTickGraceMs?: number;
}

export interface CreateTaskInput {
  id?: string;
  title: string;
  owner?: string;
  tags?: string[];
  taskType?: TaskType;
  invocation?: TaskInvocationSpec;
  templateId?: string;
  schedules?: ScheduleSpec[];
  naturalSchedule?: string;
  timezone?: string;
  contextSources?: Array<{ sourceId: string; config?: Record<string, unknown> }>;
  pipeline?: PipelineStepSpec[];
  escalationPolicy?: EscalationPolicySpec;
  parentTaskId?: string;
  dependencies?: TaskDependencySpec[];
  deadline?: TaskDeadlineSpec;
  freeText?: string;
  facts?: Record<string, unknown>;
  urls?: ContextUrl[];
  attachments?: ContextAttachment[];
  schemaIds?: string[];
  maxConcurrency?: number;
  maxQueued?: number;
  queueOverflowPolicy?: QueueOverflowPolicy;
  actor?: string;
}

function subsetMatches(
  filter: Record<string, unknown> | undefined,
  payload: Record<string, unknown>
): boolean {
  if (!filter) return true;
  for (const [k, expected] of Object.entries(filter)) {
    if (payload[k] !== expected) return false;
  }
  return true;
}

export class CoreService {
  public readonly dataDir: string;
  public readonly corePrivateDir: string;
  public readonly clock: Clock;
  public readonly redactor: SecretRedactor;
  public readonly secrets: SecretStore;
  public readonly database: EncryptedDatabase;
  public readonly audit: AuditLog;
  public readonly events: EventBus;
  public readonly schemas: SchemaRegistry;
  public readonly extensionHost: ExtensionHost;
  public readonly tasksRepo: TaskRepository;
  public readonly bundlesRepo: ContextBundleRepository;
  public readonly runsRepo: RunRepository;
  public readonly scheduleEngine: ScheduleEngine;
  public readonly deadlineTracker: DeadlineTracker;
  public readonly approvals: ApprovalsEngine;
  public readonly escalation: EscalationEngine;
  public readonly aiBackend: AiAgentBackend;
  public readonly aiRunner: AiRunner;
  public readonly builtinActions: BuiltinActionRegistry;
  public readonly runEngine: RunEngine;
  private readonly startedEventTriggers = new Map<string, string>();
  private closing = false;

  constructor(opts: CoreServiceOptions) {
    this.dataDir = path.resolve(opts.dataDir);
    this.corePrivateDir = path.join(this.dataDir, "core-private");
    this.clock = opts.clock ?? new SystemClock();
    this.redactor = opts.redactor ?? new SecretRedactor();
    this.secrets = opts.secretStore ?? createDefaultSecretStore(this.corePrivateDir, this.redactor);
    const dbMasterKey = ensureDbMasterKey(this.secrets);

    this.database = new EncryptedDatabase(this.corePrivateDir, dbMasterKey);
    const db = this.database.db;

    this.audit = new AuditLog(db, this.clock, this.redactor);
    this.events = new EventBus(db, this.clock, this.redactor);
    this.schemas = new SchemaRegistry();
    this.extensionHost = new ExtensionHost(
      this.dataDir,
      db,
      this.clock,
      this.audit,
      this.events,
      this.secrets,
      this.redactor,
      this.schemas,
      { defaultRpcTimeoutMs: opts.defaultRpcTimeoutMs }
    );

    this.tasksRepo = new TaskRepository(db);
    this.bundlesRepo = new ContextBundleRepository(db);
    this.runsRepo = new RunRepository(db);
    this.scheduleEngine = new ScheduleEngine(db, this.audit, {
      normalTickGraceMs: opts.normalTickGraceMs,
    });
    this.deadlineTracker = new DeadlineTracker(db, this.audit, this.events);

    this.approvals = new ApprovalsEngine(
      db,
      this.clock,
      this.audit,
      this.events,
      this.redactor,
      this.extensionHost,
      this.tasksRepo,
      this.bundlesRepo
    );
    this.escalation = new EscalationEngine(
      db,
      this.clock,
      this.audit,
      this.events,
      this.extensionHost,
      this.tasksRepo,
      this.bundlesRepo
    );

    this.aiBackend = opts.aiBackend ?? createDefaultAiBackend();
    this.aiRunner = new AiRunner(
      db,
      this.clock,
      this.audit,
      this.redactor,
      this.schemas,
      this.extensionHost,
      this.aiBackend
    );
    this.builtinActions = new BuiltinActionRegistry(
      this.clock,
      this.audit,
      this.secrets,
      this.redactor,
      this.aiRunner,
      this.extensionHost
    );
    this.approvals.setBuiltinActions(this.builtinActions);

    this.runEngine = new RunEngine(
      db,
      this.clock,
      this.audit,
      this.events,
      this.redactor,
      this.extensionHost,
      this.aiRunner,
      this.builtinActions,
      this.tasksRepo,
      this.bundlesRepo,
      this.runsRepo,
      this.scheduleEngine,
      this.approvals,
      this.escalation,
      { maxConcurrentRuns: opts.maxConcurrentRuns }
    );

    this.approvals.setRefreshTaskState((taskId) => this.runEngine.refreshTaskState(taskId));
    this.escalation.setRefreshTaskState((taskId) => this.runEngine.refreshTaskState(taskId));
    this.runEngine.setCallbacks({
      createFollowupTask: (parent, req) => this.createFollowupFromRequest(parent, req),
    });

    this.extensionHost.setCallbacks({
      onTriggerEmitted: async (params) =>
        await this.handleExtensionTriggerEmission(params),
      listTasks: (filters) =>
        this.listTasks({
          tag: filters?.tag,
          state: filters?.state as TaskState | undefined,
        }).map(toTaskSummaryView),
      getTask: (taskId) => {
        const t = this.getTask(taskId);
        return t ? toTaskSummaryView(t) : null;
      },
      onWorkerStopped: (extensionId) => {
        let removedAny = false;
        for (const [key, ownerExtId] of this.startedEventTriggers) {
          if (ownerExtId === extensionId) {
            this.startedEventTriggers.delete(key);
            removedAny = true;
          }
        }
        if (removedAny && !this.closing) {
          setImmediate(() => {
            if (!this.closing) {
              void this.syncEventTriggers();
            }
          });
        }
      },
    });

    this.events.setExtensionForwarder((ev) =>
      this.extensionHost.forwardEventToSubscribedExtensions(ev)
    );
  }

  private createFollowupFromRequest(
    parentTask: TaskRecord,
    req: Extract<NextStepRequest, { kind: "ensure_followup_task" }>
  ): TaskRecord {
    const parentBundle = this.bundlesRepo.getLatestView(parentTask.id);
    const mergedFacts = {
      ...(parentBundle?.facts ?? {}),
      ...(req.contextFacts ?? {}),
    };
    return this.createTask({
      title: req.title,
      owner: parentTask.owner,
      tags: [...new Set([...parentTask.tags, ...(req.tags ?? []), "followup"])],
      schedules: req.schedules ?? [],
      pipeline: req.pipeline ?? [],
      escalationPolicy: req.escalationPolicy,
      parentTaskId: parentTask.id,
      dependencies: req.dependencies ?? [],
      deadline: req.deadline,
      facts: mergedFacts,
      actor: "engine:followup",
    });
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const id = input.id || crypto.randomUUID();
    const nowMs = this.clock.nowMs();
    const tz = input.timezone || "UTC";

    const schedules: ScheduleSpec[] = [...(input.schedules ?? [])];
    if (input.naturalSchedule) {
      schedules.push(parseNaturalSchedule(input.naturalSchedule, nowMs, tz));
    }

    const dependencies = input.dependencies ?? [];
    if (dependencies.length > 0) {
      assertNoDependencyCycles(id, dependencies, this.tasksRepo);
    }

    const facts = this.redactor.redactValue(input.facts ?? {});
    const schemaIds = input.schemaIds ?? [];

    // Validate against any attached bundle schemas if registered
    for (const schemaId of schemaIds) {
      const schema = this.schemas.get(schemaId);
      if (schema && schema.kind === "bundle") {
        this.schemas.validate(schemaId, facts);
      }
    }

    const compiled = input.invocation
      ? compileTaskInvocation(input.invocation, input.title)
      : undefined;

    const effectivePipeline =
      input.pipeline && input.pipeline.length > 0
        ? input.pipeline
        : (compiled?.pipeline ?? []);
    const effectiveTaskType: TaskType | undefined =
      compiled?.taskType ?? input.taskType;
    const effectiveEscalationPolicy =
      input.escalationPolicy ?? compiled?.defaultEscalationPolicy;
    const sanitizedInvocation = input.invocation
      ? this.redactor.redactValue(input.invocation)
      : undefined;

    const task: TaskRecord = {
      id,
      title: input.title,
      owner: input.owner ?? "local-user",
      tags: input.tags ?? [],
      taskType: effectiveTaskType,
      invocation: sanitizedInvocation,
      templateId: input.templateId,
      state: "scheduled",
      schedules,
      contextSources: input.contextSources ?? [],
      pipeline: effectivePipeline,
      escalationPolicy: effectiveEscalationPolicy,
      parentTaskId: input.parentTaskId,
      dependencies,
      deadline: input.deadline,
      maxConcurrency: input.maxConcurrency ?? 1,
      maxQueued: input.maxQueued ?? 32,
      queueOverflowPolicy: input.queueOverflowPolicy ?? "queue",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    this.tasksRepo.insert(task);
    this.bundlesRepo.saveNewVersion(
      id,
      "initial",
      {
        freeText: this.redactor.redactString(input.freeText ?? ""),
        attachments: input.attachments ?? [],
        urls: input.urls ?? [],
        facts,
        schemaIds,
      },
      nowMs
    );

    this.scheduleEngine.initializeTaskSchedules(task, nowMs);

    this.audit.append({
      category: "task",
      action: "task.created",
      actor: input.actor ?? task.owner,
      taskId: id,
      details: {
        title: task.title,
        taskType: task.taskType,
        templateId: task.templateId,
        schedules: task.schedules,
        dependencies: task.dependencies,
      },
    });
    this.events.emit(
      "task.created",
      { title: task.title, templateId: task.templateId, state: task.state },
      { taskId: id }
    );

    return this.tasksRepo.getById(id)!;
  }

  listBuiltinInvocations(): BuiltinInvocationOption[] {
    return BUILTIN_INVOCATION_OPTIONS;
  }

  instantiateTemplate(
    templateId: string,
    opts: {
      title?: string;
      owner?: string;
      params?: Record<string, unknown>;
      naturalSchedule?: string;
      schedules?: ScheduleSpec[];
      timezone?: string;
      tags?: string[];
      dependencies?: TaskDependencySpec[];
      actor?: string;
    }
  ): TaskRecord {
    const tpl = this.extensionHost.getTemplate(templateId);
    if (!tpl) {
      throw new Error(`Template "${templateId}" is not installed`);
    }

    const params = opts.params ?? {};
    if (tpl.parametersSchema) {
      this.schemas.validateAdHoc(
        `template:${templateId}:params`,
        tpl.parametersSchema,
        params
      );
    }

    const tz = opts.timezone || "UTC";
    const resolvedSchedules = opts.schedules
      ? opts.schedules
      : opts.naturalSchedule
        ? [parseNaturalSchedule(opts.naturalSchedule, this.clock.nowMs(), tz)]
        : interpolateValue(tpl.schedules, params);

    let deadline: TaskDeadlineSpec | undefined;
    if (tpl.deadlineTemplate) {
      const dueRaw = params[tpl.deadlineTemplate.fromParamOrFact];
      if (typeof dueRaw === "string" && dueRaw.trim()) {
        deadline = {
          dueAt: dueRaw,
          timezone: tz,
          countdownMinutes: tpl.deadlineTemplate.countdownMinutes,
        };
      }
    }

    return this.createTask({
      title: opts.title ?? tpl.name,
      owner: opts.owner,
      tags: [...new Set([...(tpl.defaultTags ?? []), ...(opts.tags ?? [])])],
      templateId: tpl.id,
      schedules: resolvedSchedules,
      timezone: tz,
      contextSources: tpl.contextSources ?? [],
      pipeline: tpl.pipeline,
      escalationPolicy: tpl.escalationPolicy,
      dependencies: opts.dependencies,
      deadline,
      facts: params,
      schemaIds: tpl.bundleSchemaIds ?? [],
      actor: opts.actor,
    });
  }

  getTask(taskId: string): TaskRecord | null {
    return this.tasksRepo.getById(taskId);
  }

  listTasks(filters?: { state?: TaskState; tag?: string }): TaskRecord[] {
    return this.tasksRepo.list(filters);
  }

  getLatestBundle(taskId: string): ContextBundleView | null {
    return this.bundlesRepo.getLatestView(taskId);
  }

  attachContext(
    taskId: string,
    patch: {
      freeText?: string;
      appendFreeText?: string;
      facts?: Record<string, unknown>;
      urls?: ContextUrl[];
      attachments?: ContextAttachment[];
      actor?: string;
    }
  ): ContextBundleView {
    const task = this.tasksRepo.getById(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    const cur = this.bundlesRepo.getLatestView(taskId)!;

    const mergedFacts = {
      ...cur.facts,
      ...this.redactor.redactValue(patch.facts ?? {}),
    };
    const nextFreeText =
      patch.freeText !== undefined
        ? this.redactor.redactString(patch.freeText)
        : patch.appendFreeText
          ? cur.freeText
            ? `${cur.freeText}\n${this.redactor.redactString(patch.appendFreeText)}`
            : this.redactor.redactString(patch.appendFreeText)
          : cur.freeText;

    const updated = this.bundlesRepo.saveNewVersion(
      taskId,
      `attach:${patch.actor ?? "user"}`,
      {
        freeText: nextFreeText,
        attachments: [...cur.attachments, ...(patch.attachments ?? [])],
        urls: [...cur.urls, ...(patch.urls ?? [])],
        facts: mergedFacts,
        schemaIds: cur.schemaIds,
        triggerPayload: cur.triggerPayload,
      },
      this.clock.nowMs()
    );

    this.audit.append({
      category: "task",
      action: "task.context_attached",
      actor: patch.actor ?? "user",
      taskId,
      details: { version: updated.version },
    });

    return updated;
  }

  async runNow(
    taskId: string,
    opts?: {
      triggerReason?: string;
      triggerPayload?: Record<string, unknown>;
      idempotencyKey?: string;
      wait?: boolean;
      waitTimeoutMs?: number;
    }
  ): Promise<RunRecord | null> {
    const run = this.runEngine.enqueueRun({
      taskId,
      triggerReason: opts?.triggerReason ?? "manual",
      triggerPayload: opts?.triggerPayload,
      idempotencyKey: opts?.idempotencyKey,
    });
    if (!run) return null;
    const drainPromise = this.runEngine.drainQueue();
    if (opts?.wait === false) {
      void drainPromise.catch(() => {});
      return this.runsRepo.getRun(run.id);
    }
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    const res = await this.runEngine.waitForRun(run.id, waitMs);
    return res.run;
  }

  async getRunStatus(
    runId: string,
    opts?: { waitMs?: number }
  ): Promise<{
    run: RunRecord;
    steps: RunStepRecord[];
    queuePosition: number | null;
    heldReason: string | null;
  }> {
    let run = this.runsRepo.getRun(runId);
    if (!run) {
      throw new Error(`Run "${runId}" not found`);
    }
    if (
      opts?.waitMs &&
      opts.waitMs > 0 &&
      (run.status === "queued" || run.status === "running")
    ) {
      const waited = await this.runEngine.waitForRun(runId, opts.waitMs);
      run = waited.run;
    }
    const steps = this.runsRepo.listSteps(runId);
    const snap = this.runEngine.getQueueSnapshot();
    const queuedEntry = snap.queuedRuns.find((q) => q.run.id === runId);
    return {
      run,
      steps,
      queuePosition: queuedEntry?.queuePosition ?? null,
      heldReason: queuedEntry?.heldReason ?? null,
    };
  }

  cancelRun(runId: string, actor = "user"): RunRecord {
    return this.runEngine.cancelRun(runId, actor);
  }

  getQueueSnapshot() {
    return this.runEngine.getQueueSnapshot();
  }

  async syncEventTriggers(preloadedTasks?: TaskRecord[]): Promise<void> {
    if (this.closing) return;
    const tasks = preloadedTasks ?? this.tasksRepo.list();
    for (const task of tasks) {
      if (task.state === "cancelled" || task.state === "done") continue;
      const hasUnstartedEvent = task.schedules.some(
        (s) =>
          s.kind === "event" &&
          !this.startedEventTriggers.has(`${task.id}:${s.triggerId}`)
      );
      if (!hasUnstartedEvent) continue;

      const bundle = this.bundlesRepo.getLatestView(task.id);
      for (const sched of task.schedules) {
        if (sched.kind !== "event") continue;
        const key = `${task.id}:${sched.triggerId}`;
        if (this.startedEventTriggers.has(key)) continue;
        const trigContrib = this.extensionHost.getTriggerContribution(sched.triggerId);
        if (!trigContrib) continue;
        try {
          await this.extensionHost.startTrigger(sched.triggerId, task.id, {
            ...(bundle?.facts ?? {}),
            ...(sched.filter ?? {}),
          });
          this.startedEventTriggers.set(key, trigContrib.extensionId);
        } catch (err) {
          this.audit.append({
            category: "extension",
            action: "trigger.start_failed",
            actor: "core",
            taskId: task.id,
            details: {
              triggerId: sched.triggerId,
              error: (err as Error).message,
            },
          });
        }
      }
    }
  }

  async tick(): Promise<{ enqueued: number; completed: RunRecord[] }> {
    const initialTasks = this.tasksRepo.list();
    await this.syncEventTriggers(initialTasks);
    const nowMs = this.clock.nowMs();

    // 1. Evaluate deadlines & countdown events
    this.deadlineTracker.evaluateDeadlines(initialTasks, nowMs);

    // 2. Wake snoozed tasks & process escalation repeats/stages
    await this.escalation.tickEscalations(nowMs);

    // 3. Evaluate due schedules (including sleep/restart catch-up)
    const freshTasks = this.tasksRepo.list();
    const taskById = new Map(freshTasks.map((t) => [t.id, t]));
    const due = this.scheduleEngine.evaluateDue(freshTasks, nowMs, (t) =>
      areDependenciesSatisfied(t, taskById)
    );

    let enqueued = 0;
    for (const item of due) {
      const run = this.runEngine.enqueueRun({
        taskId: item.taskId,
        triggerReason: item.triggerReason,
        idempotencyKey: item.idempotencyKey,
        catchUpMeta: item.catchUpMeta,
      });
      if (run) enqueued += 1;
    }

    // 4. Drain durable run queue
    const completed = await this.runEngine.drainQueue();
    return { enqueued, completed };
  }

  async recoverAndTick(): Promise<{
    requeuedInterrupted: number;
    poisonPillAborted: number;
    reconciledTasks: number;
    interruptedProposals: number;
    missedGapMs: number;
    enqueued: number;
    completed: RunRecord[];
  }> {
    const runRec = this.runEngine.recoverInterruptedRuns();
    const reconciledTasks = this.runEngine.reconcileStaleTaskStates();
    const interruptedProposals = this.approvals.recoverInterruptedProposals();
    const lastWatermark = this.scheduleEngine.getLastTickWatermark();
    const nowMs = this.clock.nowMs();
    const missedGapMs = lastWatermark !== null ? Math.max(0, nowMs - lastWatermark) : 0;

    const tickRes = await this.tick();
    return {
      requeuedInterrupted: runRec.requeued,
      poisonPillAborted: runRec.poisonPillAborted,
      reconciledTasks,
      interruptedProposals,
      missedGapMs,
      ...tickRes,
    };
  }

  snoozeTask(taskId: string, durationOrIso: string | number, actor = "user"): void {
    const task = this.tasksRepo.getById(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    const nowMs = this.clock.nowMs();
    let untilMs: number;
    if (typeof durationOrIso === "number") {
      untilMs = nowMs + durationOrIso * 60_000;
    } else if (/^\d{4}-\d{2}-\d{2}/.test(durationOrIso)) {
      untilMs = Date.parse(durationOrIso);
    } else {
      untilMs = nowMs + parseDurationMs(durationOrIso);
    }
    this.escalation.snoozeTask(taskId, untilMs, actor);
  }

  acknowledgeTask(taskId: string, actor = "user", note?: string): number {
    const task = this.tasksRepo.getById(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    return this.escalation.acknowledgeTask(taskId, actor, note);
  }

  cancelTask(taskId: string, actor = "user"): TaskRecord {
    const task = this.tasksRepo.getById(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    this.runEngine.cancelTaskRuns(taskId);
    this.tasksRepo.updateState(taskId, "cancelled", this.clock.nowMs(), null);
    this.audit.append({
      category: "task",
      action: "task.cancelled",
      actor,
      taskId,
    });
    this.events.emit("task.cancelled", { actor }, { taskId });
    return this.tasksRepo.getById(taskId)!;
  }

  async approveProposal(proposalId: string, approver = "user", note?: string) {
    return await this.approvals.approveProposal(proposalId, approver, note);
  }

  rejectProposal(proposalId: string, approver = "user", note?: string): ProposedActionRecord {
    return this.approvals.rejectProposal(proposalId, approver, note);
  }

  listProposals(filters?: {
    taskId?: string;
    status?: ProposedActionRecord["status"];
  }): ProposedActionRecord[] {
    return this.approvals.listProposals(filters);
  }

  private async handleExtensionTriggerEmission(params: {
    extensionId: string;
    triggerId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ accepted: boolean; triggeredTasks: string[] }> {
    const tasks = this.tasksRepo.list();
    const triggeredTasks: string[] = [];

    for (const task of tasks) {
      if (task.state === "cancelled" || task.state === "snoozed") continue;
      const matchingEventSched = task.schedules.find(
        (s) =>
          s.kind === "event" &&
          s.triggerId === params.triggerId &&
          subsetMatches(s.filter, params.payload)
      );
      if (!matchingEventSched) continue;

      const idemKey = params.idempotencyKey
        ? `${task.id}:trigger:${params.triggerId}:${params.idempotencyKey}`
        : undefined;
      const run = this.runEngine.enqueueRun({
        taskId: task.id,
        triggerReason: `event:${params.triggerId}`,
        triggerPayload: params.payload,
        idempotencyKey: idemKey,
      });
      if (run) {
        triggeredTasks.push(task.id);
      }
    }

    if (triggeredTasks.length > 0) {
      await this.runEngine.drainQueue();
    }

    return { accepted: true, triggeredTasks };
  }

  async ingestWebhookTrigger(
    triggerId: string,
    params: {
      payload: Record<string, unknown>;
      headers?: Record<string, string>;
      rawBody?: string;
    }
  ): Promise<{ matched: boolean; triggeredTasks: string[] }> {
    const res = await this.extensionHost.ingestTrigger(triggerId, params);
    if (!res.matched) {
      return { matched: false, triggeredTasks: [] };
    }
    const trigOwner = this.extensionHost.getTriggerContribution(triggerId);
    const out = await this.handleExtensionTriggerEmission({
      extensionId: trigOwner?.extensionId ?? "unknown",
      triggerId,
      payload: res.payload ?? params.payload,
      idempotencyKey: res.idempotencyKey,
    });
    return { matched: true, triggeredTasks: out.triggeredTasks };
  }

  getTaskLogs(taskId: string): {
    runs: RunRecord[];
    stepsByRun: Record<string, RunStepRecord[]>;
    bundleVersions: Array<{
      version: number;
      source: string;
      createdAtMs: number;
      bundle: Record<string, unknown>;
    }>;
    proposals: ProposedActionRecord[];
    auditEntries: ReturnType<AuditLog["query"]>;
    aiTranscripts: AiTranscriptRecord[];
  } {
    const runs = this.runsRepo.listByTask(taskId);
    const stepsByRun: Record<string, RunStepRecord[]> = {};
    for (const r of runs) {
      stepsByRun[r.id] = this.runsRepo.listSteps(r.id);
    }
    const transcriptRows = this.database.db
      .prepare("SELECT * FROM ai_transcripts WHERE task_id = ? ORDER BY created_at_ms DESC")
      .all(taskId) as Array<Record<string, unknown>>;

    const aiTranscripts: AiTranscriptRecord[] = transcriptRows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      runId: String(r.run_id),
      stepId: String(r.step_id),
      model: String(r.model),
      systemPrompt: String(r.system_prompt),
      userPrompt: String(r.user_prompt),
      exposedTools: JSON.parse(String(r.exposed_tools_json)) as string[],
      messages: JSON.parse(String(r.messages_json)) as unknown[],
      structuredOutput: r.structured_output_json
        ? JSON.parse(String(r.structured_output_json))
        : undefined,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      durationMs: Number(r.duration_ms),
      createdAtMs: Number(r.created_at_ms),
    }));

    return {
      runs,
      stepsByRun,
      bundleVersions: this.bundlesRepo.getVersions(taskId),
      proposals: this.approvals.listProposals({ taskId }),
      auditEntries: this.audit.query({ taskId }),
      aiTranscripts,
    };
  }

  async renderTaskPanels(
    taskId: string
  ): Promise<Array<{ panelId: string; extensionId: string; view: UiPanelView }>> {
    const task = this.tasksRepo.getById(taskId);
    if (!task) throw new Error(`Task "${taskId}" not found`);
    const bundle = this.bundlesRepo.getLatestView(taskId)!;
    const summary = toTaskSummaryView(task);
    const matching = this.extensionHost.listUiPanelsForTask(summary, bundle.schemaIds);

    const rendered: Array<{ panelId: string; extensionId: string; view: UiPanelView }> = [];
    for (const m of matching) {
      const view = await this.extensionHost.renderUiPanel(m.contrib.id, {
        task: summary,
        bundle,
        nowIso: this.clock.nowIso(),
      });
      rendered.push({ panelId: m.contrib.id, extensionId: m.extensionId, view });
    }
    return rendered;
  }

  getAttentionQueue(): {
    incidents: Array<EscalationIncidentRecord & { taskTitle?: string }>;
    proposals: ProposedActionRecord[];
  } {
    const incidents = this.escalation.listOpenIncidents().map((inc) => ({
      ...inc,
      taskTitle: this.tasksRepo.getById(inc.taskId)?.title,
    }));
    const proposals = this.approvals.listProposals({ status: "pending" });
    return { incidents, proposals };
  }

  getTimeline(): {
    nowIso: string;
    upcoming: Array<{ taskId: string; title: string; state: TaskState; nextDueAt: string | null; deadlineAt: string | null }>;
    recentRuns: RunRecord[];
  } {
    const nowMs = this.clock.nowMs();
    const tasks = this.tasksRepo.list();
    const upcomingMap = this.scheduleEngine.getUpcomingMapForTasks(tasks, nowMs);
    const upcoming = tasks.map((t) => {
      const nextDueMs = upcomingMap.get(t.id) ?? null;
      const deadlineMs = parseDeadlineMs(t);
      return {
        taskId: t.id,
        title: t.title,
        state: t.state,
        nextDueAt: nextDueMs !== null ? new Date(nextDueMs).toISOString() : null,
        deadlineAt: deadlineMs !== null ? new Date(deadlineMs).toISOString() : null,
      };
    });
    const recentRuns = this.runsRepo.listRecent(30);
    return { nowIso: this.clock.nowIso(), upcoming, recentRuns };
  }

  // Extension & Secret management passthroughs
  async installExtension(
    sourceDir: string,
    opts?: { grantAllRequested?: boolean; grants?: Partial<CapabilitySpec>; actor?: string }
  ): Promise<InstalledExtensionRecord> {
    return await this.extensionHost.installExtension(sourceDir, opts);
  }

  async uninstallExtension(extensionId: string, actor?: string): Promise<boolean> {
    return await this.extensionHost.uninstallExtension(extensionId, actor);
  }

  async grantCapabilities(
    extensionId: string,
    grants: Partial<CapabilitySpec>,
    actor?: string
  ): Promise<InstalledExtensionRecord> {
    return await this.extensionHost.grantCapabilities(extensionId, grants, actor);
  }

  async revokeCapabilities(
    extensionId: string,
    revocations: Partial<CapabilitySpec>,
    actor?: string
  ): Promise<InstalledExtensionRecord> {
    return await this.extensionHost.revokeCapabilities(extensionId, revocations, actor);
  }

  listExtensions(): InstalledExtensionRecord[] {
    return this.extensionHost.listExtensions();
  }

  listTemplates() {
    return this.extensionHost.listTemplates();
  }

  setSecret(name: string, value: string, actor = "user"): SecretHandle {
    const handle = this.secrets.setSecret(name, value);
    this.redactor.register(name, value);
    this.audit.append({
      category: "secret",
      action: "secret.set",
      actor,
      details: { handleName: name },
    });
    return handle;
  }

  deleteSecret(name: string, actor = "user"): boolean {
    const ok = this.secrets.deleteSecret(name);
    this.redactor.unregister(name);
    this.audit.append({
      category: "secret",
      action: "secret.deleted",
      actor,
      details: { handleName: name, deleted: ok },
    });
    return ok;
  }

  listSecretNames(): string[] {
    return this.secrets.listSecretNames().filter((n) => !n.startsWith("system:"));
  }

  queryAudit(filters?: Parameters<AuditLog["query"]>[0]) {
    return this.audit.query(filters);
  }

  verifyAuditChain() {
    return this.audit.verifyChain();
  }

  async close(opts?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await this.runEngine.waitForActiveRuns({
      timeoutMs: opts?.drainTimeoutMs ?? 5000,
      abortOnTimeout: true,
    });
    await this.extensionHost.shutdownAllWorkers();
    this.database.checkpointAndClose();
  }
}
