import crypto from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import rrulePkg from "rrule";
import { CatchUpPolicy, ScheduleSpec } from "@agents-clock/extension-sdk";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb, SqliteStatement } from "../storage/db.js";
import { TaskRecord } from "../storage/repositories.js";

const { RRule } = rrulePkg;

export interface DueTriggerItem {
  taskId: string;
  scheduleId: string;
  dueAtMs: number;
  idempotencyKey: string;
  triggerReason: string;
  catchUpMeta?: Record<string, unknown>;
}

const DEFAULT_CATCH_UP: CatchUpPolicy = {
  mode: "run_once",
  maxCatchUpRuns: 10,
};

const MAX_TS_CACHE = 4096;
const tsCache = new Map<string, number>();

const MAX_RRULE_CACHE = 512;
const rruleCache = new Map<string, InstanceType<typeof RRule>>();

function parseTimestampInZone(ts: string, timezone: string): number {
  const key = `${timezone}\0${ts}`;
  const cached = tsCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  let ms: number;
  if (ts.includes("[")) {
    ms = Temporal.ZonedDateTime.from(ts, { disambiguation: "compatible" })
      .epochMilliseconds;
  } else if (/Z$/i.test(ts)) {
    const parsed = Date.parse(ts);
    ms = Number.isNaN(parsed)
      ? Temporal.Instant.from(ts).epochMilliseconds
      : parsed;
  } else if (/[+-]\d{2}:\d{2}$/.test(ts)) {
    ms = Temporal.Instant.from(ts).epochMilliseconds;
  } else {
    const plain = Temporal.PlainDateTime.from(ts);
    ms = plain
      .toZonedDateTime(timezone, { disambiguation: "compatible" })
      .epochMilliseconds;
  }

  if (tsCache.size >= MAX_TS_CACHE) {
    const oldest = tsCache.keys().next().value;
    if (oldest !== undefined) tsCache.delete(oldest);
  }
  tsCache.set(key, ms);
  return ms;
}

function toPlainDateTimeInZone(ts: string, timezone: string): Temporal.PlainDateTime {
  if (ts.includes("[")) {
    return Temporal.ZonedDateTime.from(ts, { disambiguation: "compatible" })
      .toInstant()
      .toZonedDateTimeISO(timezone)
      .toPlainDateTime();
  }
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(ts)) {
    return Temporal.Instant.from(ts)
      .toZonedDateTimeISO(timezone)
      .toPlainDateTime();
  }
  return Temporal.PlainDateTime.from(ts);
}

function getCachedRRule(
  sched: Extract<ScheduleSpec, { kind: "rrule" }>
): InstanceType<typeof RRule> {
  const cacheKey = `${sched.timezone}\0${sched.dtstart}\0${sched.rrule}`;
  const cached = rruleCache.get(cacheKey);
  if (cached) return cached;

  const dtPlain = toPlainDateTimeInZone(sched.dtstart, sched.timezone);
  const floatingStart = new Date(
    Date.UTC(
      dtPlain.year,
      dtPlain.month - 1,
      dtPlain.day,
      dtPlain.hour,
      dtPlain.minute,
      dtPlain.second
    )
  );
  const parsedOpts = RRule.parseString(sched.rrule);
  // noCache=true avoids unbounded linear array growth inside rrule.Cache across ticks
  const rule = new RRule(
    {
      ...parsedOpts,
      dtstart: floatingStart,
    },
    true
  );

  if (rruleCache.size >= MAX_RRULE_CACHE) {
    const oldest = rruleCache.keys().next().value;
    if (oldest !== undefined) rruleCache.delete(oldest);
  }
  rruleCache.set(cacheKey, rule);
  return rule;
}

export function getScheduleId(sched: ScheduleSpec, index: number): string {
  return sched.id ?? `sched-${index}`;
}

/**
 * Computes all occurrence epoch timestamps strictly in `(windowStartMs, windowEndMs]`.
 */
export function computeOccurrencesInWindow(
  sched: ScheduleSpec,
  windowStartMs: number,
  windowEndMs: number,
  alreadyFiredTimes: number[] = []
): number[] {
  if (windowEndMs <= windowStartMs) return [];

  switch (sched.kind) {
    case "one_off": {
      const targetMs = parseTimestampInZone(sched.at, sched.timezone);
      if (
        targetMs > windowStartMs &&
        targetMs <= windowEndMs &&
        !alreadyFiredTimes.includes(targetMs)
      ) {
        return [targetMs];
      }
      return [];
    }

    case "explicit_list": {
      const firedSet = alreadyFiredTimes.length > 0 ? new Set(alreadyFiredTimes) : null;
      const out: number[] = [];
      for (const rawTime of sched.times) {
        const ms = parseTimestampInZone(rawTime, sched.timezone);
        if (ms > windowStartMs && ms <= windowEndMs && !(firedSet && firedSet.has(ms))) {
          out.push(ms);
        }
      }
      return out.length > 1 ? out.sort((a, b) => a - b) : out;
    }

    case "cron": {
      const firedSet = alreadyFiredTimes.length > 0 ? new Set(alreadyFiredTimes) : null;
      const expr = CronExpressionParser.parse(sched.expr, {
        currentDate: new Date(windowStartMs),
        tz: sched.timezone,
      });
      const out: number[] = [];
      for (let i = 0; i < 500; i++) {
        const next = expr.next().toDate().getTime();
        if (next > windowEndMs) break;
        if (next > windowStartMs && !(firedSet && firedSet.has(next))) {
          out.push(next);
        }
      }
      return out;
    }

    case "rrule": {
      const firedSet = alreadyFiredTimes.length > 0 ? new Set(alreadyFiredTimes) : null;
      const rule = getCachedRRule(sched);

      const padMs = 26 * 3_600_000;
      const startZoned = Temporal.Instant.fromEpochMilliseconds(
        windowStartMs - padMs
      ).toZonedDateTimeISO(sched.timezone);
      const endZoned = Temporal.Instant.fromEpochMilliseconds(
        windowEndMs + padMs
      ).toZonedDateTimeISO(sched.timezone);

      const searchStart = new Date(
        Date.UTC(
          startZoned.year,
          startZoned.month - 1,
          startZoned.day,
          startZoned.hour,
          startZoned.minute,
          startZoned.second
        )
      );
      const searchEnd = new Date(
        Date.UTC(
          endZoned.year,
          endZoned.month - 1,
          endZoned.day,
          endZoned.hour,
          endZoned.minute,
          endZoned.second
        )
      );

      const floatingDates = rule.between(searchStart, searchEnd, true);
      const out: number[] = [];
      for (const fd of floatingDates) {
        const occPlain = new Temporal.PlainDateTime(
          fd.getUTCFullYear(),
          fd.getUTCMonth() + 1,
          fd.getUTCDate(),
          fd.getUTCHours(),
          fd.getUTCMinutes(),
          fd.getUTCSeconds()
        );
        const occMs = occPlain.toZonedDateTime(sched.timezone, {
          disambiguation: "compatible",
        }).epochMilliseconds;
        if (occMs > windowStartMs && occMs <= windowEndMs && !(firedSet && firedSet.has(occMs))) {
          out.push(occMs);
        }
      }
      return out.length > 1 ? out.sort((a, b) => a - b) : out;
    }

    case "relative":
    case "event":
      return [];
  }
}

const RRULE_HORIZONS_MS = [
  3 * 86_400_000,
  35 * 86_400_000,
  400 * 86_400_000,
];

export function computeNextOccurrenceAfter(
  sched: ScheduleSpec,
  afterMs: number,
  alreadyFiredTimes: number[] = []
): number | null {
  const firedSet = alreadyFiredTimes.length > 0 ? new Set(alreadyFiredTimes) : null;
  switch (sched.kind) {
    case "one_off": {
      const ms = parseTimestampInZone(sched.at, sched.timezone);
      return ms > afterMs && !(firedSet && firedSet.has(ms)) ? ms : null;
    }
    case "explicit_list": {
      let earliest: number | null = null;
      for (const t of sched.times) {
        const ms = parseTimestampInZone(t, sched.timezone);
        if (ms > afterMs && !(firedSet && firedSet.has(ms))) {
          if (earliest === null || ms < earliest) {
            earliest = ms;
          }
        }
      }
      return earliest;
    }
    case "cron": {
      const expr = CronExpressionParser.parse(sched.expr, {
        currentDate: new Date(afterMs),
        tz: sched.timezone,
      });
      for (let i = 0; i < 100; i++) {
        const candidate = expr.next().toDate().getTime();
        if (!(firedSet && firedSet.has(candidate))) return candidate;
      }
      return null;
    }
    case "rrule": {
      // Progressive horizon search avoids scanning 400 days when next run is soon
      for (const horizonMs of RRULE_HORIZONS_MS) {
        const occurrences = computeOccurrencesInWindow(
          sched,
          afterMs,
          afterMs + horizonMs,
          alreadyFiredTimes
        );
        if (occurrences.length > 0) {
          return occurrences[0];
        }
      }
      return null;
    }
    case "relative":
    case "event":
      return null;
  }
}

interface ScheduleStateRow {
  task_id: string;
  schedule_id: string;
  last_evaluated_at_ms: number;
  next_due_at_ms: number | null;
  fired_times_json: string;
}

interface RelativeTriggerRow {
  id: string;
  target_task_id: string;
  schedule_id: string;
  after_task_id: string;
  offset_ms: number;
  on_outcome: string;
  due_at_ms: number | null;
  fired: number;
}

export class ScheduleEngine {
  private readonly normalTickGraceMs: number;
  private readonly countStatesForTaskStmt: SqliteStatement;
  private readonly hasStateForScheduleStmt: SqliteStatement;
  private readonly insertStateStmt: SqliteStatement;
  private readonly hasRelForScheduleStmt: SqliteStatement;
  private readonly insertRelStmt: SqliteStatement;
  private readonly getWatermarkStmt: SqliteStatement;
  private readonly setWatermarkStmt: SqliteStatement;
  private readonly findPendingRelByAfterStmt: SqliteStatement;
  private readonly setRelDueAtStmt: SqliteStatement;
  private readonly getRelFiredStmt: SqliteStatement;
  private readonly getStateFiredStmt: SqliteStatement;
  private readonly listAllStatesStmt: SqliteStatement;
  private readonly listAllRelStmt: SqliteStatement;
  private readonly listUnfiredRelStmt: SqliteStatement;
  private readonly markRelFiredStmt: SqliteStatement;
  private readonly updateLastEvalOnlyStmt: SqliteStatement;
  private readonly updateStateNextOnlyStmt: SqliteStatement;
  private readonly updateStateFullStmt: SqliteStatement;
  private readonly getUnfiredRelDueForSchedStmt: SqliteStatement;

  constructor(
    private readonly db: SqliteDb,
    private readonly audit: AuditLog,
    opts?: { normalTickGraceMs?: number }
  ) {
    this.normalTickGraceMs = opts?.normalTickGraceMs ?? 60_000;
    this.countStatesForTaskStmt = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM schedule_states WHERE task_id = ?"
    );
    this.hasStateForScheduleStmt = this.db.prepare(
      "SELECT 1 FROM schedule_states WHERE task_id = ? AND schedule_id = ?"
    );
    this.insertStateStmt = this.db.prepare(
      `INSERT INTO schedule_states (task_id, schedule_id, last_evaluated_at_ms, next_due_at_ms, fired_times_json)
       VALUES (?, ?, ?, ?, '[]')`
    );
    this.hasRelForScheduleStmt = this.db.prepare(
      "SELECT 1 FROM relative_schedule_triggers WHERE target_task_id = ? AND schedule_id = ?"
    );
    this.insertRelStmt = this.db.prepare(
      `INSERT INTO relative_schedule_triggers
       (id, target_task_id, schedule_id, after_task_id, offset_ms, on_outcome, due_at_ms, fired)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0)`
    );
    this.getWatermarkStmt = this.db.prepare(
      "SELECT value_json FROM scheduler_meta WHERE key = 'last_tick_at_ms'"
    );
    this.setWatermarkStmt = this.db.prepare(
      `INSERT INTO scheduler_meta (key, value_json) VALUES ('last_tick_at_ms', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
    );
    this.findPendingRelByAfterStmt = this.db.prepare(
      "SELECT id, on_outcome, offset_ms FROM relative_schedule_triggers WHERE after_task_id = ? AND fired = 0 AND due_at_ms IS NULL"
    );
    this.setRelDueAtStmt = this.db.prepare(
      "UPDATE relative_schedule_triggers SET due_at_ms = ? WHERE id = ?"
    );
    this.getRelFiredStmt = this.db.prepare(
      "SELECT fired FROM relative_schedule_triggers WHERE target_task_id = ? AND schedule_id = ?"
    );
    this.getStateFiredStmt = this.db.prepare(
      "SELECT fired_times_json FROM schedule_states WHERE task_id = ? AND schedule_id = ?"
    );
    this.listAllStatesStmt = this.db.prepare(
      "SELECT task_id, schedule_id, last_evaluated_at_ms, next_due_at_ms, fired_times_json FROM schedule_states"
    );
    this.listAllRelStmt = this.db.prepare(
      "SELECT id, target_task_id, schedule_id, after_task_id, offset_ms, on_outcome, due_at_ms, fired FROM relative_schedule_triggers"
    );
    this.listUnfiredRelStmt = this.db.prepare(
      "SELECT target_task_id, schedule_id, due_at_ms FROM relative_schedule_triggers WHERE fired = 0 AND due_at_ms IS NOT NULL"
    );
    this.markRelFiredStmt = this.db.prepare(
      "UPDATE relative_schedule_triggers SET fired = 1 WHERE id = ?"
    );
    this.updateLastEvalOnlyStmt = this.db.prepare(
      "UPDATE schedule_states SET last_evaluated_at_ms = ? WHERE task_id = ? AND schedule_id = ?"
    );
    this.updateStateNextOnlyStmt = this.db.prepare(
      "UPDATE schedule_states SET last_evaluated_at_ms = ?, next_due_at_ms = ? WHERE task_id = ? AND schedule_id = ?"
    );
    this.updateStateFullStmt = this.db.prepare(
      "UPDATE schedule_states SET last_evaluated_at_ms = ?, next_due_at_ms = ?, fired_times_json = ? WHERE task_id = ? AND schedule_id = ?"
    );
    this.getUnfiredRelDueForSchedStmt = this.db.prepare(
      "SELECT due_at_ms FROM relative_schedule_triggers WHERE target_task_id = ? AND schedule_id = ? AND fired = 0"
    );
  }

  initializeTaskSchedules(task: TaskRecord, baseMs: number): void {
    this.db.transaction(() => {
      const existingCount = this.countStatesForTaskStmt.get(task.id) as { cnt: number };

      for (let i = 0; i < task.schedules.length; i++) {
        const sched = task.schedules[i];
        const schedId = getScheduleId(sched, i);

        const exists = this.hasStateForScheduleStmt.get(task.id, schedId);

        if (!exists) {
          const initBase = baseMs - 1;
          const nextDue = computeNextOccurrenceAfter(sched, initBase, []);
          this.insertStateStmt.run(task.id, schedId, initBase, nextDue);
        }

        if (sched.kind === "relative") {
          const relExists = this.hasRelForScheduleStmt.get(task.id, schedId);
          if (!relExists) {
            this.insertRelStmt.run(
              crypto.randomUUID(),
              task.id,
              schedId,
              sched.afterTaskId,
              sched.offsetMs,
              sched.onOutcome ?? "done"
            );
          }
        }
      }

      if (existingCount.cnt === 0) {
        this.setLastTickWatermark(baseMs);
      }
    })();
  }

  getLastTickWatermark(): number | null {
    const row = this.getWatermarkStmt.get() as { value_json: string } | undefined;
    return row ? Number(JSON.parse(row.value_json)) : null;
  }

  setLastTickWatermark(nowMs: number): void {
    this.setWatermarkStmt.run(JSON.stringify(nowMs));
  }

  onTaskFinished(completedTaskId: string, outcome: "done" | "failed", finishedAtMs: number): void {
    const rows = this.findPendingRelByAfterStmt.all(completedTaskId) as Array<{
      id: string;
      on_outcome: string;
      offset_ms: number;
    }>;
    if (rows.length === 0) return;

    this.db.transaction(() => {
      for (const row of rows) {
        const matches =
          row.on_outcome === "any_finished" || row.on_outcome === outcome;
        if (matches) {
          const dueAt = finishedAtMs + Number(row.offset_ms);
          this.setRelDueAtStmt.run(dueAt, String(row.id));
        }
      }
    })();
  }

  hasPendingFutureWork(task: TaskRecord, nowMs: number): boolean {
    if (task.state === "cancelled" || task.state === "failed") return false;

    for (let i = 0; i < task.schedules.length; i++) {
      const sched = task.schedules[i];
      const schedId = getScheduleId(sched, i);
      if (sched.kind === "cron" || sched.kind === "rrule" || sched.kind === "event") {
        return true;
      }
      if (sched.kind === "relative") {
        const rel = this.getRelFiredStmt.get(task.id, schedId) as
          | { fired: number }
          | undefined;
        if (!rel || rel.fired === 0) return true;
        continue;
      }
      const stateRow = this.getStateFiredStmt.get(task.id, schedId) as
        | { fired_times_json: string }
        | undefined;
      const fired = stateRow ? (JSON.parse(stateRow.fired_times_json) as number[]) : [];
      const next = computeNextOccurrenceAfter(sched, nowMs - 1, fired);
      if (next !== null) return true;
    }

    return false;
  }

  evaluateDue(
    tasks: TaskRecord[],
    nowMs: number,
    isTaskEligible: (task: TaskRecord) => boolean = () => true
  ): DueTriggerItem[] {
    const dueItems: DueTriggerItem[] = [];

    this.db.transaction(() => {
      const allStates = this.listAllStatesStmt.all() as ScheduleStateRow[];
      const stateMap = new Map<string, ScheduleStateRow>();
      for (const row of allStates) {
        stateMap.set(`${row.task_id}\0${row.schedule_id}`, row);
      }

      const allRels = this.listAllRelStmt.all() as RelativeTriggerRow[];
      const relMap = new Map<string, RelativeTriggerRow[]>();
      for (const rel of allRels) {
        const k = `${rel.target_task_id}\0${rel.schedule_id}`;
        let list = relMap.get(k);
        if (!list) {
          list = [];
          relMap.set(k, list);
        }
        list.push(rel);
      }

      for (const task of tasks) {
        if (
          task.state === "cancelled" ||
          task.state === "snoozed" ||
          task.state === "waiting_for_acknowledgement"
        ) {
          continue;
        }

        // Ensure schedule state rows exist before checking task eligibility
        for (let i = 0; i < task.schedules.length; i++) {
          const sched = task.schedules[i];
          const schedId = getScheduleId(sched, i);
          const stateKey = `${task.id}\0${schedId}`;

          if (!stateMap.has(stateKey)) {
            const initBase = nowMs - 1;
            const nextDue = computeNextOccurrenceAfter(sched, initBase, []);
            this.insertStateStmt.run(task.id, schedId, initBase, nextDue);
            stateMap.set(stateKey, {
              task_id: task.id,
              schedule_id: schedId,
              last_evaluated_at_ms: initBase,
              next_due_at_ms: nextDue,
              fired_times_json: "[]",
            });
          }

          if (sched.kind === "relative" && !relMap.has(stateKey)) {
            const relId = crypto.randomUUID();
            const onOutcome = sched.onOutcome ?? "done";
            this.insertRelStmt.run(
              relId,
              task.id,
              schedId,
              sched.afterTaskId,
              sched.offsetMs,
              onOutcome
            );
            relMap.set(stateKey, [
              {
                id: relId,
                target_task_id: task.id,
                schedule_id: schedId,
                after_task_id: sched.afterTaskId,
                offset_ms: sched.offsetMs,
                on_outcome: onOutcome,
                due_at_ms: null,
                fired: 0,
              },
            ]);
          }
        }

        if (!isTaskEligible(task)) {
          continue;
        }

        for (let i = 0; i < task.schedules.length; i++) {
          const sched = task.schedules[i];
          const schedId = getScheduleId(sched, i);
          const stateKey = `${task.id}\0${schedId}`;

          if (sched.kind === "relative") {
            const relRows = relMap.get(stateKey);
            if (relRows) {
              for (const rel of relRows) {
                if (rel.fired === 0 && rel.due_at_ms !== null && rel.due_at_ms <= nowMs) {
                  const dueMs = Number(rel.due_at_ms);
                  rel.fired = 1;
                  this.markRelFiredStmt.run(String(rel.id));
                  dueItems.push({
                    taskId: task.id,
                    scheduleId: schedId,
                    dueAtMs: dueMs,
                    idempotencyKey: `${task.id}:${schedId}:rel:${rel.id}`,
                    triggerReason: `relative:${sched.afterTaskId}+${sched.offsetMs}ms`,
                  });
                }
              }
            }
            continue;
          }

          if (sched.kind === "event") {
            continue;
          }

          const stateRow = stateMap.get(stateKey);
          const lastEval = stateRow ? Number(stateRow.last_evaluated_at_ms) : nowMs - 1;

          // Protect watermark against backward clock skew (e.g., NTP jump)
          if (nowMs < lastEval) {
            if (lastEval - nowMs > 5000) {
              this.audit.append({
                category: "schedule",
                action: "clock.backward_skew_detected",
                actor: "scheduler",
                taskId: task.id,
                details: {
                  scheduleId: schedId,
                  lastEvaluatedAtMs: lastEval,
                  nowMs,
                  skewMs: lastEval - nowMs,
                },
              });
            }
            continue;
          }

          if (stateRow && nowMs === lastEval) {
            continue;
          }

          const nextDueCached =
            stateRow && stateRow.next_due_at_ms !== null && stateRow.next_due_at_ms !== undefined
              ? Number(stateRow.next_due_at_ms)
              : null;

          // Fast path: cached next_due_at_ms guarantees no unfired occurrences in (lastEval, nowMs]
          if (
            stateRow &&
            ((nextDueCached !== null && nowMs < nextDueCached) ||
              (nextDueCached === null &&
                (sched.kind === "one_off" || sched.kind === "explicit_list")))
          ) {
            stateRow.last_evaluated_at_ms = nowMs;
            this.updateLastEvalOnlyStmt.run(nowMs, task.id, schedId);
            continue;
          }

          const firedTimes = stateRow
            ? (JSON.parse(stateRow.fired_times_json) as number[])
            : [];

          const occurrences = computeOccurrencesInWindow(
            sched,
            lastEval,
            nowMs,
            firedTimes
          );

          if (occurrences.length === 0) {
            const nextDue = computeNextOccurrenceAfter(sched, nowMs, firedTimes);
            this.updateStateNextOnlyStmt.run(nowMs, nextDue, task.id, schedId);
            continue;
          }

          const isCatchUp =
            occurrences.length > 1 ||
            nowMs - occurrences[0] > this.normalTickGraceMs;
          const policy: CatchUpPolicy = sched.catchUp ?? DEFAULT_CATCH_UP;

          if (!isCatchUp) {
            const occMs = occurrences[0];
            firedTimes.push(occMs);
            const nextDue = computeNextOccurrenceAfter(sched, nowMs, firedTimes);
            this.updateStateFullStmt.run(
              nowMs,
              nextDue,
              JSON.stringify(firedTimes.slice(-100)),
              task.id,
              schedId
            );

            dueItems.push({
              taskId: task.id,
              scheduleId: schedId,
              dueAtMs: occMs,
              idempotencyKey: `${task.id}:${schedId}:${occMs}`,
              triggerReason: `schedule:${sched.kind}`,
            });
            continue;
          }

          // Catch-up handling after sleep or daemon downtime
          const latestMissedMs = occurrences[occurrences.length - 1];
          const catchUpMeta = {
            policy: policy.mode,
            missedCount: occurrences.length,
            missedTimes: occurrences.map((t) => new Date(t).toISOString()),
          };

          if (policy.mode === "skip") {
            this.audit.append({
              category: "schedule",
              action: "schedule.missed_skipped",
              actor: "scheduler",
              taskId: task.id,
              details: { scheduleId: schedId, ...catchUpMeta },
            });
          } else if (policy.mode === "within_window") {
            const maxAge = policy.maxAgeMs ?? 3_600_000;
            if (nowMs - latestMissedMs <= maxAge) {
              dueItems.push({
                taskId: task.id,
                scheduleId: schedId,
                dueAtMs: latestMissedMs,
                idempotencyKey: `${task.id}:${schedId}:catchup-once:${latestMissedMs}`,
                triggerReason: `catchup:within_window`,
                catchUpMeta,
              });
            } else {
              this.audit.append({
                category: "schedule",
                action: "schedule.missed_expired_window",
                actor: "scheduler",
                taskId: task.id,
                details: { scheduleId: schedId, maxAgeMs: maxAge, ...catchUpMeta },
              });
            }
          } else if (policy.mode === "run_once") {
            dueItems.push({
              taskId: task.id,
              scheduleId: schedId,
              dueAtMs: latestMissedMs,
              idempotencyKey: `${task.id}:${schedId}:catchup-once:${latestMissedMs}`,
              triggerReason: `catchup:run_once`,
              catchUpMeta,
            });
          } else if (policy.mode === "run_all") {
            const cap = policy.maxCatchUpRuns ?? 10;
            const selected = occurrences.slice(-cap);
            for (const occMs of selected) {
              dueItems.push({
                taskId: task.id,
                scheduleId: schedId,
                dueAtMs: occMs,
                idempotencyKey: `${task.id}:${schedId}:${occMs}`,
                triggerReason: `catchup:run_all`,
                catchUpMeta,
              });
            }
          }

          for (const occ of occurrences) firedTimes.push(occ);
          const nextDue = computeNextOccurrenceAfter(sched, nowMs, firedTimes);
          this.updateStateFullStmt.run(
            nowMs,
            nextDue,
            JSON.stringify(firedTimes.slice(-100)),
            task.id,
            schedId
          );
        }
      }

      const prevWatermark = this.getLastTickWatermark();
      if (prevWatermark === null || nowMs > prevWatermark) {
        this.setLastTickWatermark(nowMs);
      }
    })();

    return dueItems;
  }

  getUpcomingMapForTasks(tasks: TaskRecord[], nowMs: number): Map<string, number | null> {
    const result = new Map<string, number | null>();
    if (tasks.length === 0) return result;

    const allStates = this.listAllStatesStmt.all() as ScheduleStateRow[];
    const stateMap = new Map<string, ScheduleStateRow>();
    for (const row of allStates) {
      stateMap.set(`${row.task_id}\0${row.schedule_id}`, row);
    }

    const unfiredRels = this.listUnfiredRelStmt.all() as Array<{
      target_task_id: string;
      schedule_id: string;
      due_at_ms: number;
    }>;
    const relDueMap = new Map<string, number>();
    for (const r of unfiredRels) {
      const k = `${r.target_task_id}\0${r.schedule_id}`;
      const due = Number(r.due_at_ms);
      const prev = relDueMap.get(k);
      if (prev === undefined || due < prev) {
        relDueMap.set(k, due);
      }
    }

    for (const task of tasks) {
      let earliest: number | null = null;
      for (let i = 0; i < task.schedules.length; i++) {
        const sched = task.schedules[i];
        const schedId = getScheduleId(sched, i);
        const stateKey = `${task.id}\0${schedId}`;

        if (sched.kind === "relative") {
          const relDue = relDueMap.get(stateKey);
          if (relDue !== undefined) {
            earliest = earliest === null ? relDue : Math.min(earliest, relDue);
          }
          continue;
        }
        if (sched.kind === "event") {
          continue;
        }

        const stateRow = stateMap.get(stateKey);
        if (stateRow && Number(stateRow.last_evaluated_at_ms) <= nowMs) {
          const nextCached =
            stateRow.next_due_at_ms !== null && stateRow.next_due_at_ms !== undefined
              ? Number(stateRow.next_due_at_ms)
              : null;
          if (nextCached !== null && nextCached >= nowMs) {
            earliest = earliest === null ? nextCached : Math.min(earliest, nextCached);
            continue;
          }
          if (
            nextCached === null &&
            (sched.kind === "one_off" || sched.kind === "explicit_list")
          ) {
            continue;
          }
        }

        const fired = stateRow ? (JSON.parse(stateRow.fired_times_json) as number[]) : [];
        const next = computeNextOccurrenceAfter(sched, nowMs - 1, fired);
        if (next !== null) {
          earliest = earliest === null ? next : Math.min(earliest, next);
        }
      }
      result.set(task.id, earliest);
    }

    return result;
  }

  getUpcomingForTask(task: TaskRecord, nowMs: number): number | null {
    let earliest: number | null = null;
    for (let i = 0; i < task.schedules.length; i++) {
      const sched = task.schedules[i];
      const schedId = getScheduleId(sched, i);
      if (sched.kind === "relative") {
        const rel = this.getUnfiredRelDueForSchedStmt.get(task.id, schedId) as
          | { due_at_ms: number | null }
          | undefined;
        if (rel?.due_at_ms !== null && rel?.due_at_ms !== undefined) {
          earliest = earliest === null ? rel.due_at_ms : Math.min(earliest, rel.due_at_ms);
        }
        continue;
      }
      if (sched.kind === "event") {
        continue;
      }
      const stateRow = this.getStateFiredStmt.get(task.id, schedId) as
        | { fired_times_json: string }
        | undefined;
      const fired = stateRow ? (JSON.parse(stateRow.fired_times_json) as number[]) : [];
      const next = computeNextOccurrenceAfter(sched, nowMs - 1, fired);
      if (next !== null) {
        earliest = earliest === null ? next : Math.min(earliest, next);
      }
    }
    return earliest;
  }
}
