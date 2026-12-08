import fs from "node:fs";
import {
  ExtensionManifest,
  Severity,
  UiPanelView,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  comparators: {
    "ops.pipeline_status_check": async ({ bundle }) => {
      const p = bundle.triggerPayload ?? {};
      const service = String(p.service ?? bundle.facts["deploy.service"] ?? "unknown-service");
      const pipelineId = String(p.pipelineId ?? bundle.facts["deploy.pipelineId"] ?? "unknown-pipeline");
      const commit = String(p.commit ?? bundle.facts["deploy.commit"] ?? "");
      const status = String(p.status ?? bundle.facts["deploy.status"] ?? "unknown").toLowerCase();
      const logSnippet = String(p.logSnippet ?? bundle.facts["deploy.logSnippet"] ?? "");
      const rerunUrl = String(p.rerunUrl ?? bundle.facts["deploy.rerunUrl"] ?? "");

      const failed = status === "failed" || status === "error" || status === "failure";
      const severity: Severity = failed ? "critical" : "info";

      const factsProduced: Record<string, unknown> = {
        "deploy.service": service,
        "deploy.pipelineId": pipelineId,
        "deploy.commit": commit,
        "deploy.status": status,
        "deploy.logSnippet": logSnippet,
        "deploy.rerunUrl": rerunUrl,
      };

      if (failed && rerunUrl) {
        factsProduced["ai.proposedActionTemplate"] = {
          actionId: "ops.rerun_pipeline",
          title: `Rerun pipeline ${pipelineId} (${service})`,
          reason: `Pipeline ${pipelineId} failed: ${logSnippet.slice(0, 140)}`,
          preview: {
            summary: `POST rerun to ${rerunUrl} for ${service} pipeline ${pipelineId}`,
            target: rerunUrl,
            diffOrPayload: { service, pipelineId, commit, status },
          },
          input: {
            rerunUrl,
            pipelineId,
            service,
            reason: `Rerun after failure: ${logSnippet.slice(0, 140)}`,
          },
          idempotencyKey: `rerun:${pipelineId}`,
        };
      }

      return {
        summary: failed
          ? `Deploy/CI FAILURE on ${service} (pipeline=${pipelineId}): ${logSnippet.slice(0, 100)}`
          : `Deploy/CI ${status} on ${service} (pipeline=${pipelineId})`,
        details: { service, pipelineId, commit, status, logSnippet },
        severity,
        factsProduced,
      };
    },
  },
  actions: {
    "ops.rerun_pipeline": async ({ input, approvalProof }) => {
      if (!approvalProof?.approvalId) {
        throw new Error("ops.rerun_pipeline requires verified human approval");
      }
      const rerunUrl = String(input.rerunUrl);
      const res = await fetch(rerunUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipelineId: input.pipelineId,
          service: input.service,
          reason: input.reason,
        }),
      });
      if (!res.ok) {
        throw new Error(`Rerun POST failed with HTTP ${res.status}`);
      }
      return {
        summary: `Triggered rerun for ${String(input.service)} pipeline ${String(input.pipelineId)} (HTTP ${res.status})`,
        details: { rerunUrl, status: res.status },
        severity: "info",
        factsProduced: { "deploy.lastRerunPipelineId": input.pipelineId },
      };
    },
  },
  uiPanels: {
    "ops.incident_timeline": async ({ bundle, nowIso }): Promise<UiPanelView> => {
      const facts = bundle?.facts ?? {};
      const items = (bundle?.earlierRuns ?? []).map((r) => ({
        timestamp: r.finishedAt,
        title: String(r.factsProduced?.["deploy.pipelineId"] ?? r.runId),
        detail: r.summary,
        severity: r.severity,
      }));
      return {
        title: "Deploy & CI Watch",
        subtitle: `Service: ${String(facts["deploy.service"] ?? "unassigned")}`,
        updatedAt: nowIso,
        sections: [
          {
            kind: "metric_strip",
            metrics: [
              { label: "Service", value: String(facts["deploy.service"] ?? "-") },
              { label: "Pipeline", value: String(facts["deploy.pipelineId"] ?? "-") },
              {
                label: "Status",
                value: String(facts["deploy.status"] ?? "-"),
                severity: facts["deploy.status"] === "failed" ? "critical" : "info",
              },
            ],
          },
          {
            kind: "timeline",
            title: "Pipeline Runs",
            items,
          },
        ],
      };
    },
  },
});
