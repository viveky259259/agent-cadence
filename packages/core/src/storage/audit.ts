import crypto from "node:crypto";
import { Clock } from "../clock.js";
import { canonicalJson, sha256 } from "../utils.js";
import { SqliteDb } from "./db.js";
import { SecretRedactor } from "./secrets.js";

export interface AuditEntryInput {
  category:
    | "task"
    | "schedule"
    | "run"
    | "proposal"
    | "approval"
    | "escalation"
    | "notification"
    | "extension"
    | "ai"
    | "daemon"
    | "secret";
  action: string;
  actor: string;
  taskId?: string | null;
  runId?: string | null;
  proposalId?: string | null;
  extensionId?: string | null;
  details?: Record<string, unknown>;
}

export interface AuditLogEntry {
  seq: number;
  id: string;
  category: string;
  action: string;
  actor: string;
  taskId: string | null;
  runId: string | null;
  proposalId: string | null;
  extensionId: string | null;
  details: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  createdAtMs: number;
}

const GENESIS_HASH = "0".repeat(64);

export class AuditLog {
  private readonly appendTx: (input: AuditEntryInput) => AuditLogEntry;

  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly redactor: SecretRedactor
  ) {
    this.appendTx = this.db.transaction((input: AuditEntryInput): AuditLogEntry => {
      const last = this.db
        .prepare("SELECT seq, entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1")
        .get() as { seq: number; entry_hash: string } | undefined;

      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.entry_hash : GENESIS_HASH;
      const id = crypto.randomUUID();
      const createdAtMs = this.clock.nowMs();
      const sanitizedDetails = this.redactor.redactValue(input.details ?? {});
      const detailsJson = canonicalJson(sanitizedDetails);

      const corePayload = canonicalJson({
        seq,
        id,
        category: input.category,
        action: input.action,
        actor: input.actor,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        proposalId: input.proposalId ?? null,
        extensionId: input.extensionId ?? null,
        detailsJson,
        createdAtMs,
      });

      const entryHash = sha256(`${prevHash}|${seq}|${corePayload}`);

      this.db
        .prepare(
          `INSERT INTO audit_log
           (seq, id, category, action, actor, task_id, run_id, proposal_id, extension_id, details_json, prev_hash, entry_hash, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          seq,
          id,
          input.category,
          input.action,
          input.actor,
          input.taskId ?? null,
          input.runId ?? null,
          input.proposalId ?? null,
          input.extensionId ?? null,
          detailsJson,
          prevHash,
          entryHash,
          createdAtMs
        );

      return {
        seq,
        id,
        category: input.category,
        action: input.action,
        actor: input.actor,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        proposalId: input.proposalId ?? null,
        extensionId: input.extensionId ?? null,
        details: sanitizedDetails,
        prevHash,
        entryHash,
        createdAtMs,
      };
    });
  }

  append(input: AuditEntryInput): AuditLogEntry {
    return this.appendTx(input);
  }

  query(filters?: {
    taskId?: string;
    runId?: string;
    proposalId?: string;
    extensionId?: string;
    action?: string;
    limit?: number;
  }): AuditLogEntry[] {
    const clauses: string[] = [];
    const args: unknown[] = [];

    if (filters?.taskId) {
      clauses.push("task_id = ?");
      args.push(filters.taskId);
    }
    if (filters?.runId) {
      clauses.push("run_id = ?");
      args.push(filters.runId);
    }
    if (filters?.proposalId) {
      clauses.push("proposal_id = ?");
      args.push(filters.proposalId);
    }
    if (filters?.extensionId) {
      clauses.push("extension_id = ?");
      args.push(filters.extensionId);
    }
    if (filters?.action) {
      clauses.push("action = ?");
      args.push(filters.action);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ? `LIMIT ${Math.max(1, Math.min(1000, filters.limit))}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${where} ORDER BY seq ASC ${limit}`)
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      seq: Number(r.seq),
      id: String(r.id),
      category: String(r.category),
      action: String(r.action),
      actor: String(r.actor),
      taskId: (r.task_id as string | null) ?? null,
      runId: (r.run_id as string | null) ?? null,
      proposalId: (r.proposal_id as string | null) ?? null,
      extensionId: (r.extension_id as string | null) ?? null,
      details: JSON.parse(String(r.details_json)) as Record<string, unknown>,
      prevHash: String(r.prev_hash),
      entryHash: String(r.entry_hash),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  verifyChain(): { valid: boolean; count: number; brokenAtSeq?: number; reason?: string } {
    const rows = this.db
      .prepare("SELECT * FROM audit_log ORDER BY seq ASC")
      .all() as Array<Record<string, unknown>>;

    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;

    for (const row of rows) {
      const seq = Number(row.seq);
      if (seq !== expectedSeq) {
        return {
          valid: false,
          count: rows.length,
          brokenAtSeq: seq,
          reason: `Sequence gap: expected ${expectedSeq}, got ${seq}`,
        };
      }
      const prevHash = String(row.prev_hash);
      if (prevHash !== expectedPrev) {
        return {
          valid: false,
          count: rows.length,
          brokenAtSeq: seq,
          reason: `prev_hash mismatch at seq ${seq}`,
        };
      }

      const corePayload = canonicalJson({
        seq,
        id: String(row.id),
        category: String(row.category),
        action: String(row.action),
        actor: String(row.actor),
        taskId: (row.task_id as string | null) ?? null,
        runId: (row.run_id as string | null) ?? null,
        proposalId: (row.proposal_id as string | null) ?? null,
        extensionId: (row.extension_id as string | null) ?? null,
        detailsJson: String(row.details_json),
        createdAtMs: Number(row.created_at_ms),
      });

      const computed = sha256(`${prevHash}|${seq}|${corePayload}`);
      const stored = String(row.entry_hash);
      if (computed !== stored) {
        return {
          valid: false,
          count: rows.length,
          brokenAtSeq: seq,
          reason: `entry_hash mismatch at seq ${seq}`,
        };
      }

      expectedPrev = stored;
      expectedSeq += 1;
    }

    return { valid: true, count: rows.length };
  }
}
