import fs from "node:fs";
import {
  ExtensionManifest,
  SEVERITY_ORDER,
  Severity,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

function pickKeys(
  source: Record<string, unknown>,
  keys?: string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const list = keys && keys.length > 0 ? keys : Object.keys(source);
  for (const k of list) {
    if (k.startsWith("snapshot.") || k.startsWith("ai.")) continue;
    if (k in source) out[k] = source[k];
  }
  return out;
}

export default defineExtension({
  manifest,
  contextSources: {
    "snapshot.previous": async ({ config, bundle }) => {
      const keys = Array.isArray(config.keys) ? (config.keys as string[]) : undefined;
      const prevRun = bundle.earlierRuns[0];
      if (!prevRun) {
        return {
          facts: {
            "snapshot.hasBaseline": false,
            "snapshot.previous": null,
          },
        };
      }
      const saved = prevRun.factsProduced?.["snapshot.saved"];
      const baseSource =
        saved && typeof saved === "object" && !Array.isArray(saved)
          ? (saved as Record<string, unknown>)
          : prevRun.factsProduced ?? {};
      return {
        facts: {
          "snapshot.hasBaseline": true,
          "snapshot.previous": pickKeys(baseSource, keys),
        },
      };
    },
  },
  comparators: {
    "snapshot.diff": async ({ config, bundle }) => {
      const keys = Array.isArray(config.keys) ? (config.keys as string[]) : undefined;
      const severityOnChange =
        (config.severityOnChange as Severity | undefined) ?? "warn";
      const current = pickKeys(bundle.facts, keys);

      const prevFromFact = bundle.facts["snapshot.previous"];
      const prevFromRun = bundle.earlierRuns[0]?.factsProduced?.["snapshot.saved"];
      const previous =
        prevFromFact && typeof prevFromFact === "object" && !Array.isArray(prevFromFact)
          ? (prevFromFact as Record<string, unknown>)
          : prevFromRun && typeof prevFromRun === "object" && !Array.isArray(prevFromRun)
            ? (prevFromRun as Record<string, unknown>)
            : null;

      if (!previous) {
        return {
          summary: `Captured initial snapshot baseline (${Object.keys(current).length} keys)`,
          details: { baseline: true, current },
          severity: "info",
          factsProduced: {
            "snapshot.saved": current,
            "snapshot.changed": false,
            "snapshot.diffs": [],
            "snapshot.changedKeys": [],
          },
        };
      }

      const allKeys = [...new Set([...Object.keys(previous), ...Object.keys(current)])];
      const diffs: Array<{ key: string; before: unknown; after: unknown }> = [];
      for (const k of allKeys) {
        if (JSON.stringify(previous[k]) !== JSON.stringify(current[k])) {
          diffs.push({ key: k, before: previous[k] ?? null, after: current[k] ?? null });
        }
      }

      const changed = diffs.length > 0;
      return {
        summary: changed
          ? `Detected ${diffs.length} snapshot change(s): ${diffs.map((d) => d.key).join(", ")}`
          : "No changes since previous snapshot",
        details: { diffs, previous, current },
        severity: changed ? severityOnChange : "info",
        factsProduced: {
          "snapshot.saved": current,
          "snapshot.changed": changed,
          "snapshot.diffs": diffs,
          "snapshot.changedKeys": diffs.map((d) => d.key),
        },
      };
    },

    "threshold.check": async ({ config, bundle }) => {
      const factKey = String(config.factKey);
      const op = String(config.op);
      const threshold = Number(config.value);
      const severityOnMatch = (config.severityOnMatch as Severity | undefined) ?? "warn";
      const actual = Number(bundle.facts[factKey]);

      if (Number.isNaN(actual)) {
        return {
          summary: `Threshold skipped: "${factKey}" is not numeric`,
          details: { factKey, actual: bundle.facts[factKey] },
          severity: "info",
        };
      }

      const matched =
        (op === "gt" && actual > threshold) ||
        (op === "gte" && actual >= threshold) ||
        (op === "lt" && actual < threshold) ||
        (op === "lte" && actual <= threshold);

      return {
        summary: matched
          ? `Threshold triggered: ${factKey} (${actual}) ${op} ${threshold}`
          : `Threshold ok: ${factKey} (${actual})`,
        details: { factKey, op, threshold, actual, matched },
        severity: matched ? severityOnMatch : "info",
        factsProduced: {
          "threshold.matched": matched,
        },
      };
    },

    "ruleset.eval": async ({ config, bundle }) => {
      const rules = Array.isArray(config.rules)
        ? (config.rules as Array<{
            factKey: string;
            eq?: unknown;
            neq?: unknown;
            severity?: Severity;
            message?: string;
          }>)
        : [];
      const matches: string[] = [];
      let maxSeverity: Severity = "info";

      for (const r of rules) {
        const val = bundle.facts[r.factKey];
        const hit =
          ("eq" in r && val === r.eq) || ("neq" in r && val !== r.neq);
        if (hit) {
          matches.push(r.message || `Rule matched on ${r.factKey}`);
          const sev = r.severity ?? "warn";
          if (SEVERITY_ORDER[sev] > SEVERITY_ORDER[maxSeverity]) {
            maxSeverity = sev;
          }
        }
      }

      return {
        summary:
          matches.length > 0
            ? matches.join("; ")
            : `Evaluated ${rules.length} rule(s) with no alerts`,
        details: { matches },
        severity: maxSeverity,
        factsProduced: { "ruleset.matches": matches },
      };
    },
  },
});
