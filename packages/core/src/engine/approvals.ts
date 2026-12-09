import crypto from "node:crypto";
import { ProposedActionInput, StepResult } from "agent-cadence-sdk";
import { Clock } from "../clock.js";
import { EventBus } from "../events/event-bus.js";
import { ExtensionHost } from "../extensions/extension-host.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb } from "../storage/db.js";
import {
  ContextBundleRepository,
  ProposedActionRecord,
  TaskRepository,
} from "../storage/repositories.js";
import { SecretRedactor } from "../storage/secrets.js";
import { canonicalJson, sha256 } from "../utils.js";
import { BuiltinActionRegistry } from "./builtin-actions.js";

function mapProposalRow(r: Record<string, unknown>): ProposedActionRecord {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    runId: String(r.run_id),
    extensionId: String(r.extension_id),
    actionId: String(r.action_id),
    title: String(r.title),
    reason: String(r.reason),
    preview: JSON.parse(String(r.preview_json)) as ProposedActionRecord["preview"],
    input: JSON.parse(String(r.input_json)) as Record<string, unknown>,
    inputSha256: String(r.input_sha256),
    status: String(r.status) as ProposedActionRecord["status"],
    createdAtMs: Number(r.created_at_ms),
    decidedAtMs:
      r.decided_at_ms !== null && r.decided_at_ms !== undefined
        ? Number(r.decided_at_ms)
        : undefined,
    executedAtMs:
      r.executed_at_ms !== null && r.executed_at_ms !== undefined
        ? Number(r.executed_at_ms)
        : undefined,
    executionResult: r.execution_result_json
      ? (JSON.parse(String(r.execution_result_json)) as StepResult)
      : undefined,
  };
}

export class ApprovalsEngine {
  private refreshTaskStateCallback: (taskId: string) => void = () => {};
  private builtinActions?: BuiltinActionRegistry;

  constructor(
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly events: EventBus,
    private readonly redactor: SecretRedactor,
    private readonly extensionHost: ExtensionHost,
    private readonly tasksRepo: TaskRepository,
    private readonly bundlesRepo: ContextBundleRepository
  ) {}

  setRefreshTaskState(cb: (taskId: string) => void): void {
    this.refreshTaskStateCallback = cb;
  }

  setBuiltinActions(builtinActions: BuiltinActionRegistry): void {
    this.builtinActions = builtinActions;
  }

  createProposal(
    taskId: string,
    runId: string,
    proposal: ProposedActionInput
  ): ProposedActionRecord {
    const contrib = this.extensionHost.getActionContribution(proposal.actionId);
    const extensionId = contrib?.extensionId
      ?? (this.builtinActions?.isBuiltinAction(proposal.actionId) ? "core" : "unknown");

    const cleanInput = this.redactor.redactValue(proposal.input);
    const cleanPreview = this.redactor.redactValue(proposal.preview);
    const inputHash = sha256(canonicalJson(cleanInput));

    if (proposal.idempotencyKey) {
      const existing = this.db
        .prepare(
          `SELECT p.* FROM proposed_actions p
           WHERE p.task_id = ? AND p.action_id = ? AND p.input_sha256 = ? AND p.status = 'pending'
           LIMIT 1`
        )
        .get(taskId, proposal.actionId, inputHash) as
        | Record<string, unknown>
        | undefined;
      if (existing) {
        return mapProposalRow(existing);
      }
    }

    const id = crypto.randomUUID();
    const nowMs = this.clock.nowMs();
    this.db
      .prepare(
        `INSERT INTO proposed_actions (
          id, task_id, run_id, extension_id, action_id, title, reason,
          preview_json, input_json, input_sha256, status, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        id,
        taskId,
        runId,
        extensionId,
        proposal.actionId,
        proposal.title,
        proposal.reason,
        JSON.stringify(cleanPreview),
        JSON.stringify(cleanInput),
        inputHash,
        nowMs
      );

    this.audit.append({
      category: "proposal",
      action: "proposal.created",
      actor: "engine",
      taskId,
      runId,
      proposalId: id,
      extensionId,
      details: {
        actionId: proposal.actionId,
        title: proposal.title,
        preview: cleanPreview,
        inputSha256: inputHash,
      },
    });
    this.events.emit(
      "proposal.created",
      {
        proposalId: id,
        actionId: proposal.actionId,
        title: proposal.title,
        reason: proposal.reason,
        preview: cleanPreview,
      },
      { taskId, runId }
    );

    this.refreshTaskStateCallback(taskId);
    return this.getProposal(id)!;
  }

  getProposal(proposalId: string): ProposedActionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM proposed_actions WHERE id = ?")
      .get(proposalId) as Record<string, unknown> | undefined;
    return row ? mapProposalRow(row) : null;
  }

  listProposals(filters?: {
    taskId?: string;
    status?: ProposedActionRecord["status"];
  }): ProposedActionRecord[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filters?.taskId) {
      clauses.push("task_id = ?");
      args.push(filters.taskId);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      args.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM proposed_actions ${where} ORDER BY created_at_ms DESC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapProposalRow);
  }

  hasPendingProposals(taskId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM proposed_actions WHERE task_id = ? AND status = 'pending' LIMIT 1"
      )
      .get(taskId);
    return Boolean(row);
  }

  async approveProposal(
    proposalId: string,
    approver: string,
    note?: string
  ): Promise<{ proposal: ProposedActionRecord; executionResult: StepResult }> {
    const proposal = this.getProposal(proposalId);
    if (!proposal) {
      throw new Error(`Proposal "${proposalId}" not found`);
    }
    if (proposal.status !== "pending") {
      throw new Error(
        `Proposal "${proposalId}" is already in status "${proposal.status}"`
      );
    }

    const approvalId = crypto.randomUUID();
    const nowMs = this.clock.nowMs();

    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO approvals (id, proposal_id, approver, decision, note, input_sha256, decided_at_ms, consumed_at_ms)
           VALUES (?, ?, ?, 'approved', ?, ?, ?, NULL)`
        )
        .run(approvalId, proposalId, approver, note ?? null, proposal.inputSha256, nowMs);

      this.db
        .prepare("UPDATE proposed_actions SET status = 'approved', decided_at_ms = ? WHERE id = ?")
        .run(nowMs, proposalId);

      this.audit.append({
        category: "approval",
        action: "approval.granted",
        actor: approver,
        taskId: proposal.taskId,
        runId: proposal.runId,
        proposalId,
        extensionId: proposal.extensionId,
        details: {
          approvalId,
          actionId: proposal.actionId,
          note,
          inputSha256: proposal.inputSha256,
        },
      });
    })();

    this.events.emit(
      "approval.granted",
      {
        proposalId,
        approvalId,
        approver,
        actionId: proposal.actionId,
      },
      { taskId: proposal.taskId, runId: proposal.runId }
    );

    const task = this.tasksRepo.getById(proposal.taskId);
    const bundle = this.bundlesRepo.getLatestView(proposal.taskId);
    if (!task || !bundle) {
      throw new Error(`Task "${proposal.taskId}" missing during approval execution`);
    }

    let executionResult: StepResult;
    try {
      if (this.builtinActions?.isBuiltinAction(proposal.actionId)) {
        executionResult = await this.builtinActions.execute(proposal.actionId, {
          taskId: proposal.taskId,
          taskTitle: task.title,
          runId: proposal.runId,
          stepId: `approved:${proposal.id}`,
          input: proposal.input,
          bundle,
          earlierStepResults: [],
          nowIso: this.clock.nowIso(),
          timezone: "UTC",
          approvalContext: { proposalId, approvalId },
        });
      } else {
        executionResult = await this.extensionHost.invokeAction(
          proposal.actionId,
          {
            taskId: proposal.taskId,
            runId: proposal.runId,
            input: proposal.input,
            bundle,
            nowIso: this.clock.nowIso(),
            timezone: "UTC",
          },
          { proposalId, approvalId }
        );
      }
    } catch (err) {
      this.db
        .prepare("UPDATE proposed_actions SET status = 'failed' WHERE id = ?")
        .run(proposalId);
      this.audit.append({
        category: "proposal",
        action: "proposal.execution_failed",
        actor: approver,
        taskId: proposal.taskId,
        runId: proposal.runId,
        proposalId,
        extensionId: proposal.extensionId,
        details: { error: (err as Error).message },
      });
      this.refreshTaskStateCallback(proposal.taskId);
      throw err;
    }

    const executedAtMs = this.clock.nowMs();
    this.db
      .prepare(
        "UPDATE proposed_actions SET status = 'executed', executed_at_ms = ?, execution_result_json = ? WHERE id = ?"
      )
      .run(executedAtMs, JSON.stringify(executionResult), proposalId);

    if (
      executionResult.factsProduced &&
      Object.keys(executionResult.factsProduced).length > 0
    ) {
      this.bundlesRepo.saveNewVersion(
        proposal.taskId,
        `proposal_executed:${proposal.actionId}`,
        {
          freeText: bundle.freeText,
          attachments: bundle.attachments,
          urls: bundle.urls,
          facts: { ...bundle.facts, ...executionResult.factsProduced },
          schemaIds: bundle.schemaIds,
          triggerPayload: bundle.triggerPayload,
        },
        executedAtMs
      );
    }

    this.audit.append({
      category: "proposal",
      action: "proposal.executed",
      actor: approver,
      taskId: proposal.taskId,
      runId: proposal.runId,
      proposalId,
      extensionId: proposal.extensionId,
      details: {
        actionId: proposal.actionId,
        summary: executionResult.summary,
        severity: executionResult.severity,
      },
    });
    this.events.emit(
      "proposal.executed",
      {
        proposalId,
        actionId: proposal.actionId,
        result: executionResult,
      },
      { taskId: proposal.taskId, runId: proposal.runId }
    );

    this.refreshTaskStateCallback(proposal.taskId);
    return {
      proposal: this.getProposal(proposalId)!,
      executionResult,
    };
  }

  rejectProposal(
    proposalId: string,
    approver: string,
    note?: string
  ): ProposedActionRecord {
    const proposal = this.getProposal(proposalId);
    if (!proposal) throw new Error(`Proposal "${proposalId}" not found`);
    if (proposal.status !== "pending") {
      throw new Error(`Proposal "${proposalId}" is not pending`);
    }
    const nowMs = this.clock.nowMs();
    const approvalId = crypto.randomUUID();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO approvals (id, proposal_id, approver, decision, note, input_sha256, decided_at_ms, consumed_at_ms)
           VALUES (?, ?, ?, 'rejected', ?, ?, ?, ?)`
        )
        .run(
          approvalId,
          proposalId,
          approver,
          note ?? null,
          proposal.inputSha256,
          nowMs,
          nowMs
        );
      this.db
        .prepare(
          "UPDATE proposed_actions SET status = 'rejected', decided_at_ms = ? WHERE id = ?"
        )
        .run(nowMs, proposalId);

      this.audit.append({
        category: "approval",
        action: "approval.rejected",
        actor: approver,
        taskId: proposal.taskId,
        runId: proposal.runId,
        proposalId,
        extensionId: proposal.extensionId,
        details: { actionId: proposal.actionId, note },
      });
    })();

    this.events.emit(
      "approval.rejected",
      { proposalId, approver, note },
      { taskId: proposal.taskId, runId: proposal.runId }
    );
    this.refreshTaskStateCallback(proposal.taskId);
    return this.getProposal(proposalId)!;
  }

  /**
   * Reconciles proposals that were left in status `'approved'` when the process
   * crashed or restarted before completion. Never blindly replays outside effects;
   * marks them `'failed'` with clear crash provenance and refreshes parent task state.
   */
  recoverInterruptedProposals(): number {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.task_id, p.run_id, p.extension_id, p.action_id, a.consumed_at_ms
         FROM proposed_actions p
         LEFT JOIN approvals a ON a.proposal_id = p.id
         WHERE p.status = 'approved'`
      )
      .all() as Array<{
      id: string;
      task_id: string;
      run_id: string;
      extension_id: string;
      action_id: string;
      consumed_at_ms: number | null;
    }>;

    const nowMs = this.clock.nowMs();
    for (const r of rows) {
      const dispatchedBeforeCrash = r.consumed_at_ms !== null;
      const result: StepResult = {
        summary: dispatchedBeforeCrash
          ? `Action "${r.action_id}" interrupted after dispatch; verify external side effect before re-proposing`
          : `Approval for "${r.action_id}" interrupted before dispatch; verify and re-propose if still needed`,
        details: {
          interruptedByRestart: true,
          dispatchedBeforeCrash,
        },
        severity: "critical",
      };

      this.db
        .prepare(
          "UPDATE proposed_actions SET status = 'failed', execution_result_json = ?, executed_at_ms = ? WHERE id = ?"
        )
        .run(JSON.stringify(result), nowMs, r.id);

      this.audit.append({
        category: "proposal",
        action: "proposal.interrupted_by_restart",
        actor: "approvals-recovery",
        taskId: r.task_id,
        runId: r.run_id,
        proposalId: r.id,
        extensionId: r.extension_id,
        details: {
          actionId: r.action_id,
          dispatchedBeforeCrash,
        },
      });
      this.events.emit(
        "proposal.interrupted_by_restart",
        {
          proposalId: r.id,
          actionId: r.action_id,
          dispatchedBeforeCrash,
        },
        { taskId: r.task_id, runId: r.run_id }
      );
      this.refreshTaskStateCallback(r.task_id);
    }

    return rows.length;
  }
}
