import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import type BetterSqlite3 from "better-sqlite3";

export type SqliteDb = BetterSqlite3.Database;
export type SqliteStatement<T = unknown> = BetterSqlite3.Statement<unknown[], T>;

export class EncryptedDatabase {
  public readonly db: SqliteDb;
  public readonly dbPath: string;

  constructor(corePrivateDir: string, masterKeyHex: string) {
    fs.mkdirSync(corePrivateDir, { recursive: true, mode: 0o700 });
    this.dbPath = path.join(corePrivateDir, "core.sqlite");
    if (!/^[0-9a-f]{64}$/i.test(masterKeyHex)) {
      throw new Error("Database master key must be a 64-character hex string");
    }

    const rawDb = new (Database as unknown as new (file: string) => SqliteDb)(
      this.dbPath
    );
    rawDb.pragma("cipher = 'chacha20'");
    rawDb.pragma(`key = '${masterKeyHex}'`);
    rawDb.pragma("journal_mode = WAL");
    rawDb.pragma("foreign_keys = ON");
    rawDb.pragma("busy_timeout = 5000");

    this.db = rawDb;
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        owner TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        template_id TEXT,
        state TEXT NOT NULL,
        schedules_json TEXT NOT NULL,
        context_sources_json TEXT NOT NULL,
        pipeline_json TEXT NOT NULL,
        escalation_policy_json TEXT,
        parent_task_id TEXT,
        dependencies_json TEXT NOT NULL,
        deadline_json TEXT,
        snoozed_until_ms INTEGER,
        max_concurrency INTEGER NOT NULL DEFAULT 1,
        max_queued INTEGER NOT NULL DEFAULT 32,
        queue_overflow_policy TEXT NOT NULL DEFAULT 'queue',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);

      CREATE TABLE IF NOT EXISTS context_bundle_versions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        source TEXT NOT NULL,
        bundle_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(task_id, version),
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS schedule_states (
        task_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        last_evaluated_at_ms INTEGER NOT NULL,
        next_due_at_ms INTEGER,
        fired_times_json TEXT NOT NULL,
        PRIMARY KEY(task_id, schedule_id),
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS relative_schedule_triggers (
        id TEXT PRIMARY KEY,
        target_task_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        after_task_id TEXT NOT NULL,
        offset_ms INTEGER NOT NULL,
        on_outcome TEXT NOT NULL,
        due_at_ms INTEGER,
        fired INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(target_task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS scheduler_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deadline_emissions (
        task_id TEXT NOT NULL,
        offset_minutes INTEGER NOT NULL,
        emitted_at_ms INTEGER NOT NULL,
        PRIMARY KEY(task_id, offset_minutes),
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        status TEXT NOT NULL,
        severity TEXT,
        summary TEXT,
        context_version INTEGER NOT NULL,
        catch_up_meta_json TEXT,
        trigger_payload_json TEXT,
        queued_at_ms INTEGER NOT NULL,
        started_at_ms INTEGER,
        finished_at_ms INTEGER,
        recovery_count INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, queued_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);

      CREATE TABLE IF NOT EXISTS run_steps (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        step_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        idempotency_key TEXT,
        result_json TEXT,
        error_text TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        FOREIGN KEY(run_id) REFERENCES task_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS idempotency_ledger (
        scope TEXT NOT NULL,
        idem_key TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY(scope, idem_key)
      );

      CREATE TABLE IF NOT EXISTS task_followup_dedupes (
        parent_task_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        child_task_id TEXT NOT NULL,
        PRIMARY KEY(parent_task_id, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS task_schedule_dedupes (
        task_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        PRIMARY KEY(task_id, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS proposed_actions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        extension_id TEXT NOT NULL,
        action_id TEXT NOT NULL,
        title TEXT NOT NULL,
        reason TEXT NOT NULL,
        preview_json TEXT NOT NULL,
        input_json TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        decided_at_ms INTEGER,
        executed_at_ms INTEGER,
        execution_result_json TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposed_actions(status);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        proposal_id TEXT UNIQUE NOT NULL,
        approver TEXT NOT NULL,
        decision TEXT NOT NULL,
        note TEXT,
        input_sha256 TEXT NOT NULL,
        decided_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER,
        FOREIGN KEY(proposal_id) REFERENCES proposed_actions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS escalation_incidents (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        current_stage INTEGER NOT NULL,
        repeat_count INTEGER NOT NULL,
        opened_at_ms INTEGER NOT NULL,
        last_notified_at_ms INTEGER,
        next_action_at_ms INTEGER,
        snoozed_until_ms INTEGER,
        acknowledged_by TEXT,
        acknowledged_at_ms INTEGER,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_incidents_status ON escalation_incidents(status);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installed_extensions (
        id TEXT PRIMARY KEY,
        manifest_json TEXT NOT NULL,
        install_dir TEXT NOT NULL,
        requested_capabilities_json TEXT NOT NULL,
        granted_capabilities_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        installed_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_transcripts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        model TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        exposed_tools_json TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        structured_output_json TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS ai_transcripts_no_update
      BEFORE UPDATE ON ai_transcripts
      BEGIN
        SELECT RAISE(ABORT, 'ai_transcripts is append-only');
      END;

      CREATE TRIGGER IF NOT EXISTS ai_transcripts_no_delete
      BEFORE DELETE ON ai_transcripts
      BEGIN
        SELECT RAISE(ABORT, 'ai_transcripts is append-only');
      END;

      CREATE TABLE IF NOT EXISTS audit_log (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        proposal_id TEXT,
        extension_id TEXT,
        details_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS audit_log_no_update
      BEFORE UPDATE ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit_log is append-only');
      END;

      CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
      BEFORE DELETE ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit_log is append-only');
      END;
    `);

    // Idempotent column migrations for existing encrypted databases
    this.ensureColumn("tasks", "max_queued", "INTEGER NOT NULL DEFAULT 32");
    this.ensureColumn("tasks", "queue_overflow_policy", "TEXT NOT NULL DEFAULT 'queue'");
    this.ensureColumn("tasks", "task_type", "TEXT");
    this.ensureColumn("tasks", "invocation_json", "TEXT");
    this.ensureColumn("task_runs", "recovery_count", "INTEGER NOT NULL DEFAULT 0");
  }

  private ensureColumn(table: string, column: string, ddlType: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
    }
  }

  checkpointAndClose(): void {
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // Ignore checkpoint error if already closing
    }
    this.db.close();
  }
}
