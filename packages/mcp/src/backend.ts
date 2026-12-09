import path from "node:path";
import {
  BuiltinInvocationOption,
  ContextAttachment,
  ContextBundleView,
  ContextUrl,
  QueueOverflowPolicy,
  ScheduleSpec,
  TaskDeadlineSpec,
  TaskDependencySpec,
  TaskState,
} from "agent-cadence-sdk";
import {
  CoreService,
  CreateTaskInput,
  EscalationIncidentRecord,
  InstalledExtensionRecord,
  ProposedActionRecord,
  QueueRunSnapshot,
  RunRecord,
  RunStepRecord,
  TaskRecord,
  inspectExistingDaemon,
} from "agent-cadence-core";

export interface McpQueueSnapshot {
  maxConcurrentRuns: number;
  activeCount: number;
  queuedCount: number;
  activeRuns: RunRecord[];
  queuedRuns: QueueRunSnapshot[];
}

export interface McpBackend {
  listExtensions(): Promise<InstalledExtensionRecord[]>;
  listTemplates(): Promise<ReturnType<CoreService["listTemplates"]>>;
  listBuiltinInvocations(): Promise<BuiltinInvocationOption[]>;
  createTask(input: CreateTaskInput): Promise<TaskRecord>;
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
  ): Promise<TaskRecord>;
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
  ): Promise<ContextBundleView>;
  listTasks(filters?: { state?: TaskState; tag?: string }): Promise<TaskRecord[]>;
  getTaskDetail(taskId: string): Promise<{ task: TaskRecord; bundle: ContextBundleView } | null>;
  triggerTaskRun(
    taskId: string,
    opts?: {
      triggerReason?: string;
      triggerPayload?: Record<string, unknown>;
      idempotencyKey?: string;
      wait?: boolean;
      waitTimeoutMs?: number;
    }
  ): Promise<RunRecord | null>;
  getRunStatus(
    runId: string,
    opts?: { waitMs?: number }
  ): Promise<{
    run: RunRecord;
    steps: RunStepRecord[];
    queuePosition: number | null;
    heldReason: string | null;
  }>;
  getTaskResults(taskId: string): Promise<{
    task: TaskRecord;
    bundle: ContextBundleView | null;
    runs: RunRecord[];
    stepsByRun: Record<string, RunStepRecord[]>;
    bundleVersions: ReturnType<CoreService["getTaskLogs"]>["bundleVersions"];
    proposals: ProposedActionRecord[];
    auditEntries: ReturnType<CoreService["getTaskLogs"]>["auditEntries"];
    aiTranscripts: ReturnType<CoreService["getTaskLogs"]>["aiTranscripts"];
  } | null>;
  getAttentionQueue(): Promise<{
    incidents: Array<EscalationIncidentRecord & { taskTitle?: string }>;
    proposals: ProposedActionRecord[];
  }>;
  getTimelineAndQueue(): Promise<{
    timeline: ReturnType<CoreService["getTimeline"]>;
    queue: McpQueueSnapshot;
  }>;
  snoozeTask(taskId: string, durationOrIso: string | number, actor?: string): Promise<TaskRecord>;
  acknowledgeTask(
    taskId: string,
    actor?: string,
    note?: string
  ): Promise<{ acknowledged: number; task: TaskRecord }>;
  cancelTask(taskId: string, actor?: string): Promise<TaskRecord>;
  cancelRun(runId: string, actor?: string): Promise<RunRecord>;
  emitTrigger(
    triggerId: string,
    params: {
      payload: Record<string, unknown>;
      headers?: Record<string, string>;
      rawBody?: string;
    }
  ): Promise<{ matched: boolean; triggeredTasks: string[] }>;
  close(): Promise<void>;
}

export class InProcessMcpBackend implements McpBackend {
  constructor(public readonly core: CoreService) {}

  async listExtensions(): Promise<InstalledExtensionRecord[]> {
    return this.core.listExtensions();
  }

  async listTemplates() {
    return this.core.listTemplates();
  }

  async listBuiltinInvocations(): Promise<BuiltinInvocationOption[]> {
    return this.core.listBuiltinInvocations();
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    return this.core.createTask(input);
  }

  async instantiateTemplate(
    templateId: string,
    opts: Parameters<CoreService["instantiateTemplate"]>[1]
  ): Promise<TaskRecord> {
    return this.core.instantiateTemplate(templateId, opts);
  }

  async attachContext(
    taskId: string,
    patch: Parameters<CoreService["attachContext"]>[1]
  ): Promise<ContextBundleView> {
    return this.core.attachContext(taskId, patch);
  }

  async listTasks(filters?: { state?: TaskState; tag?: string }): Promise<TaskRecord[]> {
    return this.core.listTasks(filters);
  }

  async getTaskDetail(
    taskId: string
  ): Promise<{ task: TaskRecord; bundle: ContextBundleView } | null> {
    const task = this.core.getTask(taskId);
    if (!task) return null;
    const bundle = this.core.getLatestBundle(taskId)!;
    return { task, bundle };
  }

  async triggerTaskRun(
    taskId: string,
    opts?: Parameters<CoreService["runNow"]>[1]
  ): Promise<RunRecord | null> {
    return await this.core.runNow(taskId, opts);
  }

  async getRunStatus(runId: string, opts?: { waitMs?: number }) {
    return await this.core.getRunStatus(runId, opts);
  }

  async getTaskResults(taskId: string) {
    const task = this.core.getTask(taskId);
    if (!task) return null;
    const bundle = this.core.getLatestBundle(taskId);
    const logs = this.core.getTaskLogs(taskId);
    return { task, bundle, ...logs };
  }

  async getAttentionQueue() {
    return this.core.getAttentionQueue();
  }

  async getTimelineAndQueue() {
    return {
      timeline: this.core.getTimeline(),
      queue: this.core.getQueueSnapshot(),
    };
  }

  async snoozeTask(
    taskId: string,
    durationOrIso: string | number,
    actor = "mcp-agent"
  ): Promise<TaskRecord> {
    this.core.snoozeTask(taskId, durationOrIso, actor);
    return this.core.getTask(taskId)!;
  }

  async acknowledgeTask(
    taskId: string,
    actor = "mcp-agent",
    note?: string
  ): Promise<{ acknowledged: number; task: TaskRecord }> {
    const acknowledged = this.core.acknowledgeTask(taskId, actor, note);
    return { acknowledged, task: this.core.getTask(taskId)! };
  }

  async cancelTask(taskId: string, actor = "mcp-agent"): Promise<TaskRecord> {
    return this.core.cancelTask(taskId, actor);
  }

  async cancelRun(runId: string, actor = "mcp-agent"): Promise<RunRecord> {
    return this.core.cancelRun(runId, actor);
  }

  async emitTrigger(
    triggerId: string,
    params: {
      payload: Record<string, unknown>;
      headers?: Record<string, string>;
      rawBody?: string;
    }
  ): Promise<{ matched: boolean; triggeredTasks: string[] }> {
    return await this.core.ingestWebhookTrigger(triggerId, params);
  }

  async close(): Promise<void> {
    // Caller owns injected CoreService lifecycle
  }
}

async function httpJson<T>(
  baseUrl: string,
  route: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`${baseUrl}${route}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const text = await res.text();
  const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    const err = new Error(String(parsed.error || `HTTP ${res.status}`)) as Error & {
      code?: string;
      status?: number;
    };
    err.code = typeof parsed.code === "string" ? parsed.code : undefined;
    err.status = res.status;
    throw err;
  }
  return parsed as T;
}

/**
 * Daemon-aware MCP backend:
 * - Routes requests over HTTP to the live `agents-clock` daemon whenever `daemon.json`
 *   points to a healthy process (preventing SQLite lock contention and duplicate workers).
 * - Falls back cleanly to a recovered in-process `CoreService` when the daemon is offline.
 */
export class AutoRoutingMcpBackend implements McpBackend {
  private readonly corePrivateDir: string;
  private localCore: CoreService | null = null;
  private routeLock: Promise<unknown> = Promise.resolve();
  private lastMode: "http" | "local" | "none" = "none";

  constructor(public readonly dataDir: string) {
    this.corePrivateDir = path.join(path.resolve(dataDir), "core-private");
  }

  getActiveMode(): "http" | "local" | "none" {
    return this.lastMode;
  }

  private async closeLocalCoreIfOpen(): Promise<void> {
    if (this.localCore) {
      const target = this.localCore;
      this.localCore = null;
      await target.close();
    }
  }

  private async ensureLocalCore(): Promise<CoreService> {
    if (!this.localCore) {
      const core = new CoreService({ dataDir: this.dataDir });
      core.runEngine.recoverInterruptedRuns();
      core.runEngine.reconcileStaleTaskStates();
      core.approvals.recoverInterruptedProposals();
      await core.syncEventTriggers();
      this.localCore = core;
    }
    this.lastMode = "local";
    return this.localCore;
  }

  private withRoute<T>(
    httpFn: (baseUrl: string) => Promise<T>,
    localFn: (core: CoreService) => Promise<T>
  ): Promise<T> {
    const run = this.routeLock.then(async () => {
      const existing = await inspectExistingDaemon(this.corePrivateDir);
      if (existing.status === "alive" && existing.info?.baseUrl) {
        await this.closeLocalCoreIfOpen();
        this.lastMode = "http";
        try {
          return await httpFn(existing.info.baseUrl);
        } catch (err) {
          // Only fall back on transport failure (daemon died mid-call), never HTTP 4xx logic errors
          const e = err as Error & { status?: number; cause?: { code?: string } };
          if (e.status !== undefined) {
            throw err;
          }
          const core = await this.ensureLocalCore();
          return await localFn(core);
        }
      }

      const core = await this.ensureLocalCore();
      return await localFn(core);
    });
    this.routeLock = run.catch(() => {});
    return run;
  }

  async listExtensions(): Promise<InstalledExtensionRecord[]> {
    return await this.withRoute(
      (base) => httpJson(base, "/api/v1/extensions"),
      async (core) => core.listExtensions()
    );
  }

  async listTemplates(): Promise<ReturnType<CoreService["listTemplates"]>> {
    return await this.withRoute(
      (base) => httpJson<ReturnType<CoreService["listTemplates"]>>(base, "/api/v1/templates"),
      async (core) => core.listTemplates()
    );
  }

  async listBuiltinInvocations(): Promise<BuiltinInvocationOption[]> {
    return await this.withRoute(
      (base) => httpJson<BuiltinInvocationOption[]>(base, "/api/v1/invocations"),
      async (core) => core.listBuiltinInvocations()
    );
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    return await this.withRoute(
      (base) =>
        httpJson(base, "/api/v1/tasks", {
          method: "POST",
          body: JSON.stringify(input),
        }),
      async (core) => core.createTask(input)
    );
  }

  async instantiateTemplate(
    templateId: string,
    opts: Parameters<CoreService["instantiateTemplate"]>[1]
  ): Promise<TaskRecord> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/templates/${encodeURIComponent(templateId)}/instantiate`, {
          method: "POST",
          body: JSON.stringify(opts),
        }),
      async (core) => core.instantiateTemplate(templateId, opts)
    );
  }

  async attachContext(
    taskId: string,
    patch: Parameters<CoreService["attachContext"]>[1]
  ): Promise<ContextBundleView> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/tasks/${encodeURIComponent(taskId)}/context`, {
          method: "POST",
          body: JSON.stringify(patch),
        }),
      async (core) => core.attachContext(taskId, patch)
    );
  }

  async listTasks(filters?: { state?: TaskState; tag?: string }): Promise<TaskRecord[]> {
    const q = new URLSearchParams();
    if (filters?.state) q.set("state", filters.state);
    if (filters?.tag) q.set("tag", filters.tag);
    const qs = q.toString();
    return await this.withRoute(
      (base) => httpJson(base, `/api/v1/tasks${qs ? `?${qs}` : ""}`),
      async (core) => core.listTasks(filters)
    );
  }

  async getTaskDetail(
    taskId: string
  ): Promise<{ task: TaskRecord; bundle: ContextBundleView } | null> {
    return await this.withRoute(
      async (base) => {
        try {
          return await httpJson<{ task: TaskRecord; bundle: ContextBundleView }>(
            base,
            `/api/v1/tasks/${encodeURIComponent(taskId)}`
          );
        } catch (err) {
          if ((err as { status?: number }).status === 404) return null;
          throw err;
        }
      },
      async (core) => {
        const task = core.getTask(taskId);
        if (!task) return null;
        return { task, bundle: core.getLatestBundle(taskId)! };
      }
    );
  }

  async triggerTaskRun(
    taskId: string,
    opts?: Parameters<CoreService["runNow"]>[1]
  ): Promise<RunRecord | null> {
    return await this.withRoute(
      async (base) => {
        const res = await httpJson<{ run: RunRecord | null }>(
          base,
          `/api/v1/tasks/${encodeURIComponent(taskId)}/run-now`,
          {
            method: "POST",
            body: JSON.stringify(opts ?? {}),
          }
        );
        return res.run;
      },
      async (core) => await core.runNow(taskId, opts)
    );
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
    const qs = opts?.waitMs ? `?waitMs=${encodeURIComponent(String(opts.waitMs))}` : "";
    return await this.withRoute(
      (base) => httpJson(base, `/api/v1/runs/${encodeURIComponent(runId)}${qs}`),
      async (core) => await core.getRunStatus(runId, opts)
    );
  }

  async getTaskResults(taskId: string) {
    return await this.withRoute(
      async (base) => {
        let detail: { task: TaskRecord; bundle: ContextBundleView };
        try {
          detail = await httpJson(base, `/api/v1/tasks/${encodeURIComponent(taskId)}`);
        } catch (err) {
          if ((err as { status?: number }).status === 404) return null;
          throw err;
        }
        const logs = await httpJson<ReturnType<CoreService["getTaskLogs"]>>(
          base,
          `/api/v1/tasks/${encodeURIComponent(taskId)}/logs`
        );
        return { task: detail.task, bundle: detail.bundle, ...logs };
      },
      async (core) => {
        const task = core.getTask(taskId);
        if (!task) return null;
        const bundle = core.getLatestBundle(taskId);
        const logs = core.getTaskLogs(taskId);
        return { task, bundle, ...logs };
      }
    );
  }

  async getAttentionQueue(): Promise<{
    incidents: Array<EscalationIncidentRecord & { taskTitle?: string }>;
    proposals: ProposedActionRecord[];
  }> {
    return await this.withRoute(
      (base) => httpJson(base, "/api/v1/attention"),
      async (core) => core.getAttentionQueue()
    );
  }

  async getTimelineAndQueue() {
    return await this.withRoute(
      async (base) => {
        const [timeline, queue] = await Promise.all([
          httpJson<ReturnType<CoreService["getTimeline"]>>(base, "/api/v1/timeline"),
          httpJson<McpQueueSnapshot>(base, "/api/v1/queue"),
        ]);
        return { timeline, queue };
      },
      async (core) => ({
        timeline: core.getTimeline(),
        queue: core.getQueueSnapshot(),
      })
    );
  }

  async snoozeTask(
    taskId: string,
    durationOrIso: string | number,
    actor = "mcp-agent"
  ): Promise<TaskRecord> {
    return await this.withRoute(
      async (base) => {
        const res = await httpJson<{ task: TaskRecord }>(
          base,
          `/api/v1/tasks/${encodeURIComponent(taskId)}/snooze`,
          {
            method: "POST",
            body: JSON.stringify({ until: durationOrIso, actor }),
          }
        );
        return res.task;
      },
      async (core) => {
        core.snoozeTask(taskId, durationOrIso, actor);
        return core.getTask(taskId)!;
      }
    );
  }

  async acknowledgeTask(
    taskId: string,
    actor = "mcp-agent",
    note?: string
  ): Promise<{ acknowledged: number; task: TaskRecord }> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/tasks/${encodeURIComponent(taskId)}/ack`, {
          method: "POST",
          body: JSON.stringify({ actor, note }),
        }),
      async (core) => ({
        acknowledged: core.acknowledgeTask(taskId, actor, note),
        task: core.getTask(taskId)!,
      })
    );
  }

  async cancelTask(taskId: string, actor = "mcp-agent"): Promise<TaskRecord> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
          method: "POST",
          body: JSON.stringify({ actor }),
        }),
      async (core) => core.cancelTask(taskId, actor)
    );
  }

  async cancelRun(runId: string, actor = "mcp-agent"): Promise<RunRecord> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
          method: "POST",
          body: JSON.stringify({ actor }),
        }),
      async (core) => core.cancelRun(runId, actor)
    );
  }

  async emitTrigger(
    triggerId: string,
    params: {
      payload: Record<string, unknown>;
      headers?: Record<string, string>;
      rawBody?: string;
    }
  ): Promise<{ matched: boolean; triggeredTasks: string[] }> {
    return await this.withRoute(
      (base) =>
        httpJson(base, `/api/v1/triggers/${encodeURIComponent(triggerId)}`, {
          method: "POST",
          body: params.rawBody ?? JSON.stringify(params.payload),
          headers: {
            "Content-Type": "application/json",
            ...(params.headers ?? {}),
          },
        }),
      async (core) => await core.ingestWebhookTrigger(triggerId, params)
    );
  }

  async close(): Promise<void> {
    await this.routeLock.catch(() => {});
    await this.closeLocalCoreIfOpen();
  }
}

export type { QueueOverflowPolicy, TaskDeadlineSpec };
