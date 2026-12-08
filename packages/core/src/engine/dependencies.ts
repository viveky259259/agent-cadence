import { TaskDependencySpec } from "@agents-clock/extension-sdk";
import { EventBus } from "../events/event-bus.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb, SqliteStatement } from "../storage/db.js";
import { TaskRecord, TaskRepository } from "../storage/repositories.js";

export class CyclicDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CyclicDependencyError";
  }
}

export function assertNoDependencyCycles(
  newTaskId: string,
  dependencies: TaskDependencySpec[],
  tasksRepo: TaskRepository
): void {
  const visited = new Set<string>();
  const queue = dependencies.map((d) => d.taskId);

  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (depId === newTaskId) {
      throw new CyclicDependencyError(
        `Dependency cycle detected involving task "${newTaskId}"`
      );
    }
    if (visited.has(depId)) continue;
    visited.add(depId);

    const depTask = tasksRepo.getById(depId);
    if (!depTask) {
      throw new Error(`Dependency task "${depId}" does not exist`);
    }
    for (const parentDep of depTask.dependencies) {
      queue.push(parentDep.taskId);
    }
  }
}

export function areDependenciesSatisfied(
  task: TaskRecord,
  tasksLookup: TaskRepository | ReadonlyMap<string, TaskRecord>
): boolean {
  if (task.dependencies.length === 0) return true;
  const isMap = tasksLookup instanceof Map;
  for (const dep of task.dependencies) {
    const target = isMap
      ? (tasksLookup as ReadonlyMap<string, TaskRecord>).get(dep.taskId)
      : (tasksLookup as TaskRepository).getById(dep.taskId);
    if (!target || target.state !== "done") {
      return false;
    }
  }
  return true;
}

export function parseDeadlineMs(task: TaskRecord): number | null {
  if (!task.deadline) return null;
  const dueAt = task.deadline.dueAt;
  if (dueAt.includes("[")) {
    return Temporal.ZonedDateTime.from(dueAt, { disambiguation: "compatible" })
      .epochMilliseconds;
  }
  if (/Z$/i.test(dueAt)) {
    const parsed = Date.parse(dueAt);
    return Number.isNaN(parsed) ? Temporal.Instant.from(dueAt).epochMilliseconds : parsed;
  }
  if (/[+-]\d{2}:\d{2}$/.test(dueAt)) {
    return Temporal.Instant.from(dueAt).epochMilliseconds;
  }
  const tz = task.deadline.timezone || "UTC";
  return Temporal.PlainDateTime.from(dueAt)
    .toZonedDateTime(tz, { disambiguation: "compatible" })
    .epochMilliseconds;
}

export class DeadlineTracker {
  private readonly hasEmissionStmt: SqliteStatement;
  private readonly insertEmissionStmt: SqliteStatement;

  constructor(
    private readonly db: SqliteDb,
    private readonly audit: AuditLog,
    private readonly events: EventBus
  ) {
    this.hasEmissionStmt = this.db.prepare(
      "SELECT 1 FROM deadline_emissions WHERE task_id = ? AND offset_minutes = ?"
    );
    this.insertEmissionStmt = this.db.prepare(
      "INSERT INTO deadline_emissions (task_id, offset_minutes, emitted_at_ms) VALUES (?, ?, ?)"
    );
  }

  evaluateDeadlines(tasks: TaskRecord[], nowMs: number): void {
    const active: TaskRecord[] = [];
    for (const task of tasks) {
      if (task.deadline && task.state !== "done" && task.state !== "cancelled") {
        active.push(task);
      }
    }
    if (active.length === 0) return;

    this.db.transaction(() => {
      for (const task of active) {
        const dueAtMs = parseDeadlineMs(task);
        if (dueAtMs === null) continue;

        const sortedOffsets = [...task.deadline!.countdownMinutes].sort((a, b) => b - a);
        for (const offsetMinutes of sortedOffsets) {
          const thresholdMs = dueAtMs - offsetMinutes * 60_000;
          if (nowMs >= thresholdMs && nowMs < dueAtMs) {
            const already = this.hasEmissionStmt.get(task.id, offsetMinutes);
            if (!already) {
              this.insertEmissionStmt.run(task.id, offsetMinutes, nowMs);

              const remainingMinutes = Math.max(
                0,
                Math.round((dueAtMs - nowMs) / 60_000)
              );
              this.audit.append({
                category: "schedule",
                action: "deadline.approaching",
                actor: "deadline-tracker",
                taskId: task.id,
                details: {
                  dueAt: new Date(dueAtMs).toISOString(),
                  offsetMinutes,
                  remainingMinutes,
                },
              });
              this.events.emit(
                "deadline.approaching",
                {
                  taskTitle: task.title,
                  dueAt: new Date(dueAtMs).toISOString(),
                  offsetMinutes,
                  remainingMinutes,
                },
                { taskId: task.id }
              );
            }
          }
        }

        if (nowMs >= dueAtMs) {
          const missedSentinel = -1;
          const alreadyMissed = this.hasEmissionStmt.get(task.id, missedSentinel);
          if (!alreadyMissed) {
            this.insertEmissionStmt.run(task.id, missedSentinel, nowMs);

            this.audit.append({
              category: "schedule",
              action: "deadline.missed",
              actor: "deadline-tracker",
              taskId: task.id,
              details: {
                dueAt: new Date(dueAtMs).toISOString(),
                overdueMs: nowMs - dueAtMs,
              },
            });
            this.events.emit(
              "deadline.missed",
              {
                taskTitle: task.title,
                dueAt: new Date(dueAtMs).toISOString(),
                overdueMs: nowMs - dueAtMs,
              },
              { taskId: task.id }
            );
          }
        }
      }
    })();
  }
}
