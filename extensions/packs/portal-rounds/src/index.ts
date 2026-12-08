import fs from "node:fs";
import {
  ExtensionManifest,
  NextStepRequest,
  Severity,
  UiPanelView,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

function rankIndex(order: string[], val: unknown): number {
  if (typeof val !== "string") return -1;
  const norm = val.trim().toLowerCase();
  return order.findIndex((item) => item.toLowerCase() === norm);
}

export default defineExtension({
  manifest,
  comparators: {
    "portal.regression_check": async ({ config, bundle, timezone }) => {
      const tierOrder = Array.isArray(config.tierOrder)
        ? (config.tierOrder as string[])
        : ["Tier-1", "Tier-2", "Tier-3"];
      const statusOrder = Array.isArray(config.statusOrder)
        ? (config.statusOrder as string[])
        : ["accepted", "offered", "conditional", "waitlisted", "revoked"];

      const currentStatus = bundle.facts["offer.status"];
      const currentTier = bundle.facts["offer.tier"];
      const currentFee =
        bundle.facts["offer.fee"] !== undefined ? Number(bundle.facts["offer.fee"]) : undefined;
      const roundNumber = Number(bundle.facts["round.number"] ?? bundle.earlierRuns.length + 1);
      const closesAt = bundle.facts["window.closesAt"];
      const decisionUrl = String(bundle.facts["decisionUrl"] ?? "");

      const prevFromSnap = bundle.facts["snapshot.previous"] as
        | Record<string, unknown>
        | null
        | undefined;
      const prevRunSnap = bundle.earlierRuns[0]?.factsProduced?.["snapshot.saved"] as
        | Record<string, unknown>
        | undefined;
      const prev = prevFromSnap ?? prevRunSnap ?? null;

      const reasons: string[] = [];
      if (prev) {
        const prevTierIdx = rankIndex(tierOrder, prev["offer.tier"]);
        const curTierIdx = rankIndex(tierOrder, currentTier);
        if (prevTierIdx !== -1 && curTierIdx !== -1 && curTierIdx > prevTierIdx) {
          reasons.push(
            `Tier downgraded from ${String(prev["offer.tier"])} to ${String(currentTier)}`
          );
        }

        const prevStatusIdx = rankIndex(statusOrder, prev["offer.status"]);
        const curStatusIdx = rankIndex(statusOrder, currentStatus);
        if (prevStatusIdx !== -1 && curStatusIdx !== -1 && curStatusIdx > prevStatusIdx) {
          reasons.push(
            `Status regressed from ${String(prev["offer.status"])} to ${String(currentStatus)}`
          );
        }

        if (prev["offer.fee"] !== undefined && currentFee !== undefined) {
          const prevFee = Number(prev["offer.fee"]);
          if (!Number.isNaN(prevFee) && !Number.isNaN(currentFee) && currentFee > prevFee) {
            reasons.push(`Fee increased from ${prevFee} to ${currentFee}`);
          }
        }
      }

      const regressed = reasons.length > 0;
      const severity: Severity = regressed ? "critical" : "info";
      const roundSnapshot = {
        round: roundNumber,
        status: currentStatus ?? null,
        tier: currentTier ?? null,
        fee: currentFee ?? null,
        regressed,
        reasons,
      };

      const nextStepsRequested: NextStepRequest[] = [];
      if (regressed && typeof closesAt === "string" && closesAt.trim()) {
        nextStepsRequested.push({
          kind: "ensure_followup_task",
          dedupeKey: "decide-before-window-closes",
          title: "Decide before the window closes",
          deadline: {
            dueAt: closesAt,
            timezone,
            countdownMinutes: [120, 30, 5],
          },
          schedules: [],
          pipeline: [],
          escalationPolicy: {
            triggerOnSeverity: "warn",
            requireAcknowledgement: true,
            stages: [
              {
                afterMinutes: 0,
                notifierId: "macos.notification",
                recipient: "applicant",
              },
            ],
          },
          contextFacts: {
            "portal.parentRound": roundNumber,
            "portal.regressionReasons": reasons,
          },
          tags: ["portal-rounds", "window-decision"],
        });
      }

      const factsProduced: Record<string, unknown> = {
        "portal.regressed": regressed,
        "portal.regressionReasons": reasons,
        "portal.roundSnapshot": roundSnapshot,
      };

      if (regressed && decisionUrl) {
        factsProduced["ai.proposedActionTemplate"] = {
          actionId: "portal.submit_decision",
          title: `Submit appeal / response for Round ${roundNumber}`,
          reason: reasons.join("; "),
          preview: {
            summary: `POST decision "appeal_regression" to ${decisionUrl}`,
            target: decisionUrl,
            diffOrPayload: {
              decision: "appeal_regression",
              round: roundNumber,
              reasons,
              observed: { status: currentStatus, tier: currentTier, fee: currentFee },
            },
          },
          input: {
            decisionUrl,
            decision: "appeal_regression",
            round: roundNumber,
            note: reasons.join("; "),
          },
          idempotencyKey: `portal-decision-round-${roundNumber}`,
        };
      }

      return {
        summary: regressed
          ? `CRITICAL portal regression in Round ${roundNumber}: ${reasons.join("; ")}`
          : `Portal Round ${roundNumber} stable (status=${String(currentStatus)}, tier=${String(currentTier)}, fee=${String(currentFee)})`,
        details: { regressed, reasons, roundSnapshot, previous: prev },
        severity,
        factsProduced,
        nextStepsRequested,
      };
    },
  },
  actions: {
    "portal.submit_decision": async ({ input, approvalProof }) => {
      if (!approvalProof?.approvalId) {
        throw new Error("portal.submit_decision requires verified human approval");
      }
      const decisionUrl = String(input.decisionUrl);
      const payload = {
        decision: input.decision,
        round: input.round,
        note: input.note,
        approvedAt: new Date().toISOString(),
      };
      const res = await fetch(decisionUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw new Error(`Decision POST to ${decisionUrl} failed with HTTP ${res.status}`);
      }
      const respText = await res.text();
      return {
        summary: `Submitted portal decision "${String(input.decision)}" (HTTP ${res.status})`,
        details: { decisionUrl, status: res.status, response: respText },
        severity: "info",
        factsProduced: {
          "portal.lastSubmittedDecision": input.decision,
          "portal.lastSubmittedRound": input.round ?? null,
        },
      };
    },
  },
  uiPanels: {
    "portal.rounds_table": async ({ bundle, nowIso }): Promise<UiPanelView> => {
      const facts = bundle?.facts ?? {};
      const rows: Array<Record<string, string | number | boolean | null> & { _severity?: Severity }> = [];

      const earlier = [...(bundle?.earlierRuns ?? [])].reverse();
      for (const run of earlier) {
        const snap = run.factsProduced?.["portal.roundSnapshot"] as
          | {
              round?: number;
              status?: string;
              tier?: string;
              fee?: number;
              regressed?: boolean;
              reasons?: string[];
            }
          | undefined;
        if (snap) {
          rows.push({
            round: snap.round ?? rows.length + 1,
            timestamp: run.finishedAt,
            status: snap.status ?? "-",
            tier: snap.tier ?? "-",
            fee: snap.fee ?? "-",
            outcome: snap.regressed ? (snap.reasons ?? ["Regressed"]).join("; ") : "OK",
            _severity: snap.regressed ? "critical" : "info",
          });
        }
      }

      return {
        title: "Portal Revision Rounds",
        subtitle: "Round-by-round offer status, tier, and fee tracker",
        updatedAt: nowIso,
        sections: [
          {
            kind: "metric_strip",
            metrics: [
              { label: "Status", value: String(facts["offer.status"] ?? "pending") },
              { label: "Tier", value: String(facts["offer.tier"] ?? "-") },
              {
                label: "Fee",
                value: facts["offer.fee"] !== undefined ? `$${String(facts["offer.fee"])}` : "-",
              },
              {
                label: "Regression",
                value: facts["portal.regressed"] ? "YES" : "No",
                severity: facts["portal.regressed"] ? "critical" : "info",
              },
            ],
          },
          {
            kind: "table",
            title: "Round History",
            columns: [
              { key: "round", label: "Round" },
              { key: "timestamp", label: "Recorded At" },
              { key: "status", label: "Status" },
              { key: "tier", label: "Tier" },
              { key: "fee", label: "Fee" },
              { key: "outcome", label: "Assessment" },
            ],
            rows,
          },
        ],
      };
    },
  },
});
