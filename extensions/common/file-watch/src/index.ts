import fs from "node:fs";
import path from "node:path";
import { ExtensionManifest, defineExtension } from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

const timers = new Map<string, NodeJS.Timeout>();

function parseStructuredFile(filePath: string): Record<string, unknown> {
  const raw = fs.readFileSync(filePath, "utf8");
  if (filePath.endsWith(".json")) {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  }
  const out: Record<string, unknown> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim();
    if (val === "true") out[key] = true;
    else if (val === "false") out[key] = false;
    else if (val !== "" && !Number.isNaN(Number(val))) out[key] = Number(val);
    else out[key] = val;
  }
  return out;
}

export default defineExtension({
  manifest,
  triggers: {
    "file.watch": {
      async start(config, ctx, taskId) {
        const watchPath =
          typeof config.watchPath === "string"
            ? config.watchPath
            : typeof config["file.watchPath"] === "string"
              ? String(config["file.watchPath"])
              : "";
        if (!watchPath) return;
        const existingTimer = timers.get(taskId);
        if (existingTimer) clearInterval(existingTimer);
        const mtimes = new Map<string, number>();

        const scan = async () => {
          if (!fs.existsSync(watchPath)) return;
          const st = fs.statSync(watchPath);
          const candidates = st.isDirectory()
            ? fs
                .readdirSync(watchPath)
                .filter(
                  (f) => !f.startsWith(".") && !f.endsWith(".tmp") && !f.endsWith("~")
                )
                .map((f) => path.join(watchPath, f))
            : [watchPath];

          for (const fp of candidates) {
            try {
              if (!fs.existsSync(fp)) continue;
              const fst = fs.statSync(fp);
              if (!fst.isFile()) continue;
              const prev = mtimes.get(fp);
              if (prev === undefined || fst.mtimeMs > prev) {
                mtimes.set(fp, fst.mtimeMs);
                await ctx.coreApi.emitTrigger({
                  triggerId: "file.watch",
                  payload: {
                    filePath: fp,
                    eventType: prev === undefined ? "created" : "modified",
                    mtimeMs: fst.mtimeMs,
                  },
                  idempotencyKey: `${fp}:${fst.mtimeMs}`,
                });
              }
            } catch (err) {
              ctx.log("warn", `File watch skipped "${fp}": ${(err as Error).message}`);
            }
          }
        };

        await scan();
        const timer = setInterval(() => {
          void scan().catch(() => {});
        }, 150);
        timer.unref();
        timers.set(taskId, timer);
      },

      async stop(taskId) {
        const t = timers.get(taskId);
        if (t) clearInterval(t);
        timers.delete(taskId);
      },

      async ingest(params) {
        const fp = String(params.payload.filePath ?? "");
        return {
          matched: Boolean(fp),
          payload: params.payload,
          idempotencyKey: fp ? `${fp}:${String(params.payload.mtimeMs ?? Date.now())}` : undefined,
        };
      },
    },
  },

  contextSources: {
    "file.read_structured": async ({ config, bundle }) => {
      const candidatePath =
        (typeof config.filePath === "string" && config.filePath) ||
        (typeof bundle.triggerPayload?.filePath === "string" &&
          bundle.triggerPayload.filePath) ||
        (typeof config.pathFactKey === "string" &&
        typeof bundle.facts[config.pathFactKey] === "string"
          ? String(bundle.facts[config.pathFactKey])
          : "");

      if (!candidatePath || !fs.existsSync(candidatePath)) {
        return { facts: {} };
      }

      try {
        const extracted = parseStructuredFile(candidatePath);
        const prefix = typeof config.keyPrefix === "string" ? config.keyPrefix : "";
        const facts: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(extracted)) {
          facts[`${prefix}${k}`] = v;
        }
        return {
          facts,
          freeTextAppend: `Read file ${candidatePath}`,
        };
      } catch (err) {
        return {
          facts: {},
          freeTextAppend: `Failed parsing file ${candidatePath}: ${(err as Error).message}`,
        };
      }
    },
  },
});
