import crypto from "node:crypto";
import { CoreEventEnvelope } from "@agents-clock/extension-sdk";
import { Clock } from "../clock.js";
import { SqliteDb } from "../storage/db.js";
import { SecretRedactor } from "../storage/secrets.js";

export type EventListener = (event: CoreEventEnvelope) => void | Promise<void>;

export class EventBus {
  private listeners = new Set<EventListener>();
  private extensionForwarder?: (event: CoreEventEnvelope) => Promise<void>;

  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly redactor: SecretRedactor
  ) {}

  setExtensionForwarder(fn: (event: CoreEventEnvelope) => Promise<void>): void {
    this.extensionForwarder = fn;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(
    type: string,
    payload: Record<string, unknown>,
    opts?: { taskId?: string; runId?: string }
  ): CoreEventEnvelope {
    const id = crypto.randomUUID();
    const createdAtMs = this.clock.nowMs();
    const sanitizedPayload = this.redactor.redactValue(payload);
    const res = this.db
      .prepare(
        "INSERT INTO events (id, type, task_id, run_id, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        type,
        opts?.taskId ?? null,
        opts?.runId ?? null,
        JSON.stringify(sanitizedPayload),
        createdAtMs
      );

    const envelope: CoreEventEnvelope = {
      seq: Number(res.lastInsertRowid),
      id,
      type,
      taskId: opts?.taskId,
      runId: opts?.runId,
      payload: sanitizedPayload,
      createdAt: new Date(createdAtMs).toISOString(),
    };

    for (const listener of this.listeners) {
      try {
        void listener(envelope);
      } catch {
        // Isolate subscriber failures
      }
    }

    if (this.extensionForwarder) {
      void this.extensionForwarder(envelope).catch(() => {});
    }

    return envelope;
  }

  listRecent(limit = 100, type?: string): CoreEventEnvelope[] {
    const rows = (
      type
        ? this.db
            .prepare("SELECT * FROM events WHERE type = ? ORDER BY seq DESC LIMIT ?")
            .all(type, limit)
        : this.db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT ?").all(limit)
    ) as Array<Record<string, unknown>>;

    return rows.reverse().map((r) => ({
      seq: Number(r.seq),
      id: String(r.id),
      type: String(r.type),
      taskId: (r.task_id as string | null) ?? undefined,
      runId: (r.run_id as string | null) ?? undefined,
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: new Date(Number(r.created_at_ms)).toISOString(),
    }));
  }
}
