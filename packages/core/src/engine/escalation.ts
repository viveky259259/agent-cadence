import crypto from "node:crypto";
import {
  EscalationPolicySpec,
  NotifierPayload,
  QuietHoursSpec,
  SEVERITY_ORDER,
  Severity,
} from "agent-cadence-sdk";
import { Clock } from "../clock.js";
import { EventBus } from "../events/event-bus.js";
import { ExtensionHost } from "../extensions/extension-host.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb } from "../storage/db.js";
import {
  ContextBundleRepository,
  EscalationIncidentRecord,
  TaskRecord,
  TaskRepository,
} from "../storage/repositories.js";

function mapIncidentRow(r: Record<string, unknown>): EscalationIncidentRecord {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    runId: String(r.run_id),
    severity: String(r.severity) as Severity,
    status: String(r.status) as EscalationIncidentRecord["status"],
    currentStage: Number(r.current_stage),
    repeatCount: Number(r.repeat_count),
    openedAtMs: Number(r.opened_at_ms),
    lastNotifiedAtMs:
      r.last_notified_at_ms !== null && r.last_notified_at_ms !== undefined
        ? Number(r.last_notified_at_ms)
        : undefined,
    nextActionAtMs:
      r.next_action_at_ms !== null && r.next_action_at_ms !== undefined
        ? Number(r.next_action_at_ms)
        : undefined,
    snoozedUntilMs:
      r.snoozed_until_ms !== null && r.snoozed_until_ms !== undefined
        ? Number(r.snoozed_until_ms)
        : undefined,
    acknowledgedBy: (r.acknowledged_by as string | null) ?? undefined,
    acknowledgedAtMs:
      r.acknowledged_at_ms !== null && r.acknowledged_at_ms !== undefined
        ? Number(r.acknowledged_at_ms)
        : undefined,
  };
}

function parseLocalMinutes(hhmm: string): { hour: number; minute: number; total: number } {
  const [hStr, mStr] = hhmm.split(":");
  const hour = Number(hStr);
  const minute = Number(mStr);
  return { hour, minute, total: hour * 60 + minute };
}

export function evaluateQuietHours(
  quietHours: QuietHoursSpec | undefined,
  nowMs: number
): { inQuietHours: boolean; endsAtMs: number } {
  if (!quietHours) {
    return { inQuietHours: false, endsAtMs: nowMs };
  }
  const zoned = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(
    quietHours.timezone
  );
  const nowMinutes = zoned.hour * 60 + zoned.minute;
  const start = parseLocalMinutes(quietHours.startLocalTime);
  const end = parseLocalMinutes(quietHours.endLocalTime);

  if (start.total === end.total) {
    return { inQuietHours: false, endsAtMs: nowMs };
  }

  if (start.total < end.total) {
    const inside = nowMinutes >= start.total && nowMinutes < end.total;
    if (!inside) return { inQuietHours: false, endsAtMs: nowMs };
    const endsAt = zoned.with(
      { hour: end.hour, minute: end.minute, second: 0, millisecond: 0 },
      { disambiguation: "compatible" }
    );
    return { inQuietHours: true, endsAtMs: endsAt.epochMilliseconds };
  }

  // Overnight span (e.g. 22:00 -> 07:00)
  const inside = nowMinutes >= start.total || nowMinutes < end.total;
  if (!inside) return { inQuietHours: false, endsAtMs: nowMs };
  const targetDay = nowMinutes >= start.total ? zoned.add({ days: 1 }) : zoned;
  const endsAt = targetDay.with(
    { hour: end.hour, minute: end.minute, second: 0, millisecond: 0 },
    { disambiguation: "compatible" }
  );
  return { inQuietHours: true, endsAtMs: endsAt.epochMilliseconds };
}

export class EscalationEngine {
  private refreshTaskStateCallback: (taskId: string) => void = () => {};

  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly events: EventBus,
    private readonly extensionHost: ExtensionHost,
    private readonly tasksRepo: TaskRepository,
    private readonly bundlesRepo: ContextBundleRepository
  ) {}

  setRefreshTaskState(cb: (taskId: string) => void): void {
    this.refreshTaskStateCallback = cb;
  }

  listOpenIncidents(): EscalationIncidentRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM escalation_incidents WHERE status IN ('open', 'snoozed') ORDER BY opened_at_ms DESC"
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapIncidentRow);
  }

  hasOpenOrSnoozedIncident(taskId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM escalation_incidents WHERE task_id = ? AND status IN ('open', 'snoozed') LIMIT 1"
      )
      .get(taskId);
    return Boolean(row);
  }

  getActiveIncidentForTask(taskId: string): EscalationIncidentRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM escalation_incidents WHERE task_id = ? AND status IN ('open', 'snoozed') ORDER BY opened_at_ms DESC LIMIT 1"
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapIncidentRow(row) : null;
  }

  async onRunFinished(
    task: TaskRecord,
    runId: string,
    severity: Severity,
    summary: string
  ): Promise<void> {
    const policy = task.escalationPolicy;
    if (!policy) return;
    if (SEVERITY_ORDER[severity] < SEVERITY_ORDER[policy.triggerOnSeverity]) {
      return;
    }

    const stages = [...policy.stages]
      .filter(
        (s) =>
          !s.minSeverity ||
          SEVERITY_ORDER[severity] >= SEVERITY_ORDER[s.minSeverity]
      )
      .sort((a, b) => a.afterMinutes - b.afterMinutes);
    if (stages.length === 0) return;

    const nowMs = this.clock.nowMs();
    const existing = this.getActiveIncidentForTask(task.id);

    if (!policy.requireAcknowledgement) {
      // Fire Stage 0 immediately without locking task in waiting_for_acknowledgement
      await this.dispatchStageNotification(
        task,
        runId,
        undefined,
        policy,
        stages[0],
        0,
        0,
        severity,
        summary
      );
      return;
    }

    if (existing) {
      // Escalate severity if worse and fire newly eligible immediate stage
      if (SEVERITY_ORDER[severity] > SEVERITY_ORDER[existing.severity]) {
        this.db
          .prepare("UPDATE escalation_incidents SET severity = ? WHERE id = ?")
          .run(severity, existing.id);
        const escalated = this.getIncidentById(existing.id)!;
        await this.processIncidentStep(escalated, task, policy, summary);
      }
      return;
    }

    const incidentId = crypto.randomUUID();
    const firstStage = stages[0];
    const nextActionAt =
      firstStage.afterMinutes === 0
        ? nowMs
        : nowMs + firstStage.afterMinutes * 60_000;

    this.db
      .prepare(
        `INSERT INTO escalation_incidents (
          id, task_id, run_id, severity, status, current_stage, repeat_count,
          opened_at_ms, last_notified_at_ms, next_action_at_ms
        ) VALUES (?, ?, ?, ?, 'open', 0, 0, ?, NULL, ?)`
      )
      .run(incidentId, task.id, runId, severity, nowMs, nextActionAt);

    this.audit.append({
      category: "escalation",
      action: "escalation.triggered",
      actor: "escalation-engine",
      taskId: task.id,
      runId,
      details: { incidentId, severity, summary },
    });
    this.events.emit(
      "escalation.triggered",
      { incidentId, severity, summary },
      { taskId: task.id, runId }
    );

    if (firstStage.afterMinutes === 0) {
      const created = this.getIncidentById(incidentId)!;
      await this.processIncidentStep(created, task, policy, summary);
    }

    this.refreshTaskStateCallback(task.id);
  }

  private getIncidentById(id: string): EscalationIncidentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM escalation_incidents WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapIncidentRow(row) : null;
  }

  private computeNextActionMs(
    openedAtMs: number,
    nowMs: number,
    stages: EscalationPolicySpec["stages"],
    stageIdx: number,
    repeatCount: number
  ): number | null {
    const stage = stages[stageIdx];
    const nextStage = stages[stageIdx + 1];
    const nextStageAt = nextStage ? openedAtMs + nextStage.afterMinutes * 60_000 : null;

    let nextRepeatAt: number | null = null;
    if (
      stage?.repeatEveryMinutes &&
      stage.repeatEveryMinutes > 0 &&
      (stage.maxRepeats === undefined || repeatCount < stage.maxRepeats)
    ) {
      nextRepeatAt = nowMs + stage.repeatEveryMinutes * 60_000;
    }

    if (nextStageAt !== null && nextRepeatAt !== null) {
      return Math.min(nextStageAt, nextRepeatAt);
    }
    return nextStageAt ?? nextRepeatAt;
  }

  private async dispatchStageNotification(
    task: TaskRecord,
    runId: string,
    incidentId: string | undefined,
    policy: EscalationPolicySpec,
    stage: EscalationPolicySpec["stages"][number],
    stageIndex: number,
    repeatNumber: number,
    severity: Severity,
    summary: string
  ): Promise<{ delivered: boolean; deferredUntilMs?: number }> {
    const nowMs = this.clock.nowMs();
    const quiet = evaluateQuietHours(policy.quietHours, nowMs);

    if (quiet.inQuietHours) {
      const canOverride =
        severity === "critical" && Boolean(policy.quietHours?.criticalOverride);
      if (!canOverride) {
        this.audit.append({
          category: "notification",
          action: "notification.deferred_quiet_hours",
          actor: "escalation-engine",
          taskId: task.id,
          runId,
          details: {
            incidentId,
            severity,
            notifierId: stage.notifierId,
            deferredUntil: new Date(quiet.endsAtMs).toISOString(),
          },
        });
        this.events.emit(
          "notification.deferred_quiet_hours",
          {
            incidentId,
            severity,
            notifierId: stage.notifierId,
            deferredUntilMs: quiet.endsAtMs,
          },
          { taskId: task.id, runId }
        );
        return { delivered: false, deferredUntilMs: quiet.endsAtMs };
      }

      this.audit.append({
        category: "notification",
        action: "notification.critical_override",
        actor: "escalation-engine",
        taskId: task.id,
        runId,
        details: {
          incidentId,
          notifierId: stage.notifierId,
          recipient: stage.recipient,
        },
      });
      this.events.emit(
        "notification.critical_override",
        { incidentId, notifierId: stage.notifierId, recipient: stage.recipient },
        { taskId: task.id, runId }
      );
    }

    const bundle = this.bundlesRepo.getLatestView(task.id);
    const payload: NotifierPayload = {
      taskId: task.id,
      taskTitle: task.title,
      runId,
      incidentId,
      severity,
      stageIndex,
      repeatNumber,
      recipient: stage.recipient,
      title: `[${severity.toUpperCase()}] ${task.title}`,
      body: summary || `Task "${task.title}" triggered ${severity} alert`,
      facts: bundle?.facts,
      config: stage.config,
    };

    const receipt =
      stage.notifierId === "core.notify"
        ? {
            delivered: true,
            channel: "core.notify",
            recipient: stage.recipient,
            timestamp: this.clock.nowIso(),
          }
        : await this.extensionHost.invokeNotifier(stage.notifierId, payload);

    this.audit.append({
      category: "notification",
      action: "notification.sent",
      actor: "escalation-engine",
      taskId: task.id,
      runId,
      details: {
        incidentId,
        notifierId: stage.notifierId,
        recipient: stage.recipient,
        stageIndex,
        repeatNumber,
        severity,
        receipt,
      },
    });
    this.events.emit(
      "notification.sent",
      {
        incidentId,
        notifierId: stage.notifierId,
        recipient: stage.recipient,
        stageIndex,
        repeatNumber,
        severity,
        receipt,
      },
      { taskId: task.id, runId }
    );

    return { delivered: true };
  }

  private async processIncidentStep(
    inc: EscalationIncidentRecord,
    task: TaskRecord,
    policy: EscalationPolicySpec,
    summaryText: string
  ): Promise<void> {
    const stages = [...policy.stages]
      .filter(
        (s) =>
          !s.minSeverity ||
          SEVERITY_ORDER[inc.severity] >= SEVERITY_ORDER[s.minSeverity]
      )
      .sort((a, b) => a.afterMinutes - b.afterMinutes);
    if (stages.length === 0) return;

    const nowMs = this.clock.nowMs();
    const elapsedMinutes = (nowMs - inc.openedAtMs) / 60_000;

    // Determine whether we advance to a higher stage (never skip an immediate Stage 0 for another afterMinutes=0 stage)
    let targetStage = inc.currentStage;
    let targetRepeat = inc.repeatCount;

    for (let i = inc.currentStage + 1; i < stages.length; i++) {
      const canAdvance =
        elapsedMinutes >= stages[i].afterMinutes &&
        (inc.lastNotifiedAtMs !== undefined || stages[i].afterMinutes > 0);
      if (canAdvance) {
        targetStage = i;
        targetRepeat = 0;
      }
    }

    const isInitialZeroSend = inc.lastNotifiedAtMs === undefined;
    const escalated = targetStage > inc.currentStage;
    const nextRepeatNum = escalated
      ? 0
      : isInitialZeroSend
        ? 0
        : inc.repeatCount + 1;

    const stage = stages[targetStage];
    const delivery = await this.dispatchStageNotification(
      task,
      inc.runId,
      inc.id,
      policy,
      stage,
      targetStage,
      nextRepeatNum,
      inc.severity,
      summaryText
    );

    if (!delivery.delivered && delivery.deferredUntilMs) {
      this.db
        .prepare("UPDATE escalation_incidents SET next_action_at_ms = ? WHERE id = ?")
        .run(delivery.deferredUntilMs, inc.id);
      return;
    }

    if (escalated) {
      this.audit.append({
        category: "escalation",
        action: "escalation.escalated",
        actor: "escalation-engine",
        taskId: task.id,
        runId: inc.runId,
        details: {
          incidentId: inc.id,
          fromStage: inc.currentStage,
          toStage: targetStage,
          notifierId: stage.notifierId,
          recipient: stage.recipient,
        },
      });
      this.events.emit(
        "escalation.escalated",
        {
          incidentId: inc.id,
          fromStage: inc.currentStage,
          toStage: targetStage,
          notifierId: stage.notifierId,
          recipient: stage.recipient,
        },
        { taskId: task.id, runId: inc.runId }
      );
    }

    const nextAt = this.computeNextActionMs(
      inc.openedAtMs,
      nowMs,
      stages,
      targetStage,
      nextRepeatNum
    );

    this.db
      .prepare(
        `UPDATE escalation_incidents
         SET current_stage = ?, repeat_count = ?, last_notified_at_ms = ?, next_action_at_ms = ?
         WHERE id = ?`
      )
      .run(targetStage, nextRepeatNum, nowMs, nextAt, inc.id);
  }

  async tickEscalations(nowMs: number): Promise<void> {
    // 1. Wake expired snoozed tasks
    const snoozedTasks = this.db
      .prepare(
        "SELECT id FROM tasks WHERE state = 'snoozed' AND snoozed_until_ms IS NOT NULL AND snoozed_until_ms <= ?"
      )
      .all(nowMs) as Array<{ id: string }>;

    for (const row of snoozedTasks) {
      this.db
        .prepare(
          "UPDATE escalation_incidents SET status = 'open', snoozed_until_ms = NULL, next_action_at_ms = ? WHERE task_id = ? AND status = 'snoozed'"
        )
        .run(nowMs, row.id);
      this.db
        .prepare("UPDATE tasks SET snoozed_until_ms = NULL, updated_at_ms = ? WHERE id = ?")
        .run(nowMs, row.id);
      this.audit.append({
        category: "escalation",
        action: "task.snooze_expired",
        actor: "escalation-engine",
        taskId: row.id,
      });
      this.refreshTaskStateCallback(row.id);
    }

    // 2. Process due open escalation incidents
    const dueIncidents = this.db
      .prepare(
        `SELECT * FROM escalation_incidents
         WHERE status = 'open' AND next_action_at_ms IS NOT NULL AND next_action_at_ms <= ?
         ORDER BY next_action_at_ms ASC`
      )
      .all(nowMs) as Array<Record<string, unknown>>;

    for (const row of dueIncidents) {
      const inc = mapIncidentRow(row);
      const task = this.tasksRepo.getById(inc.taskId);
      if (!task || !task.escalationPolicy || task.state === "cancelled") {
        continue;
      }
      await this.processIncidentStep(
        inc,
        task,
        task.escalationPolicy,
        `Escalated alert for ${task.title}`
      );
    }
  }

  acknowledgeTask(taskId: string, actor: string, note?: string): number {
    const nowMs = this.clock.nowMs();
    const res = this.db
      .prepare(
        `UPDATE escalation_incidents
         SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at_ms = ?, next_action_at_ms = NULL, snoozed_until_ms = NULL
         WHERE task_id = ? AND status IN ('open', 'snoozed')`
      )
      .run(actor, nowMs, taskId);

    this.db
      .prepare("UPDATE tasks SET snoozed_until_ms = NULL, updated_at_ms = ? WHERE id = ?")
      .run(nowMs, taskId);

    this.audit.append({
      category: "escalation",
      action: "task.acknowledged",
      actor,
      taskId,
      details: { incidentsClosed: res.changes, note },
    });
    this.events.emit("task.acknowledged", { actor, note }, { taskId });
    this.refreshTaskStateCallback(taskId);
    return res.changes;
  }

  snoozeTask(taskId: string, untilMs: number, actor: string): void {
    const nowMs = this.clock.nowMs();
    this.db
      .prepare(
        `UPDATE escalation_incidents
         SET status = 'snoozed', snoozed_until_ms = ?, next_action_at_ms = ?
         WHERE task_id = ? AND status IN ('open', 'snoozed')`
      )
      .run(untilMs, untilMs, taskId);

    this.tasksRepo.updateState(taskId, "snoozed", nowMs, untilMs);

    this.audit.append({
      category: "escalation",
      action: "task.snoozed",
      actor,
      taskId,
      details: { until: new Date(untilMs).toISOString() },
    });
    this.events.emit(
      "task.snoozed",
      { actor, until: new Date(untilMs).toISOString() },
      { taskId }
    );
  }
}
