import fs from "node:fs";
import path from "node:path";
import {
  ExtensionManifest,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

interface EmailFrame {
  messageId: string;
  from: string;
  subject: string;
  body: string;
  receivedAt: string;
}

function parseEmlText(raw: string, fallbackId: string): EmailFrame {
  const splitIdx = raw.search(/\r?\n\r?\n/);
  const rawHeaders = splitIdx === -1 ? "" : raw.slice(0, splitIdx);
  // Unfold RFC 822 multiline folded headers
  const headerPart = rawHeaders.replace(/\r?\n[ \t]+/g, " ");
  const bodyPart = splitIdx === -1 ? raw : raw.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
  const getHeader = (name: string): string => {
    const m = headerPart.match(new RegExp(`^${name}:\\s*(.+)$`, "im"));
    return m ? m[1].trim() : "";
  };
  return {
    messageId: getHeader("Message-ID") || fallbackId,
    from: getHeader("From"),
    subject: getHeader("Subject"),
    body: bodyPart.trim(),
    receivedAt: getHeader("Date") || new Date().toISOString(),
  };
}

function matchesRule(email: EmailFrame, config: Record<string, unknown>): boolean {
  if (typeof config.fromPattern === "string" && config.fromPattern) {
    if (!new RegExp(config.fromPattern, "i").test(email.from)) return false;
  }
  if (typeof config.subjectPattern === "string" && config.subjectPattern) {
    if (!new RegExp(config.subjectPattern, "i").test(email.subject)) return false;
  }
  if (typeof config.bodyPattern === "string" && config.bodyPattern) {
    if (!new RegExp(config.bodyPattern, "i").test(email.body)) return false;
  }
  return true;
}

const watchers = new Map<string, NodeJS.Timeout>();
const seenFiles = new Map<string, Set<string>>();

export default defineExtension({
  manifest,
  triggers: {
    "email.inbound_rule": {
      async start(config, ctx, taskId) {
        const maildir =
          typeof config.maildirPath === "string"
            ? config.maildirPath
            : typeof config["email.maildirPath"] === "string"
              ? String(config["email.maildirPath"])
              : "";
        if (!maildir) return;
        const existingTimer = watchers.get(taskId);
        if (existingTimer) clearInterval(existingTimer);
        const seen = new Set<string>();
        seenFiles.set(taskId, seen);

        const scan = async () => {
          if (!fs.existsSync(maildir)) return;
          for (const entry of fs.readdirSync(maildir)) {
            if (
              entry.startsWith(".") ||
              entry.endsWith(".tmp") ||
              entry.endsWith("~") ||
              (!entry.endsWith(".eml") && !entry.endsWith(".json"))
            ) {
              continue;
            }
            const fullPath = path.join(maildir, entry);
            if (seen.has(fullPath)) continue;

            try {
              const raw = fs.readFileSync(fullPath, "utf8");
              let email: EmailFrame;
              if (entry.endsWith(".json")) {
                const obj = JSON.parse(raw) as Partial<EmailFrame>;
                email = {
                  messageId: obj.messageId || entry,
                  from: obj.from || "",
                  subject: obj.subject || "",
                  body: obj.body || "",
                  receivedAt: obj.receivedAt || new Date().toISOString(),
                };
              } else {
                email = parseEmlText(raw, entry);
              }
              seen.add(fullPath);

              if (matchesRule(email, config)) {
                await ctx.coreApi.emitTrigger({
                  triggerId: "email.inbound_rule",
                  payload: { ...email, filePath: fullPath },
                  idempotencyKey: email.messageId,
                });
              }
            } catch (err) {
              seen.add(fullPath);
              ctx.log("warn", `Skipping malformed email file "${entry}": ${(err as Error).message}`);
            }
          }
        };

        await scan();
        const timer = setInterval(() => {
          void scan().catch(() => {});
        }, 150);
        timer.unref();
        watchers.set(taskId, timer);
      },

      async stop(taskId) {
        const t = watchers.get(taskId);
        if (t) clearInterval(t);
        watchers.delete(taskId);
        seenFiles.delete(taskId);
      },

      async ingest(params) {
        const p = params.payload;
        const email: EmailFrame =
          typeof p.rawEml === "string"
            ? parseEmlText(p.rawEml, String(p.messageId ?? Date.now()))
            : {
                messageId: String(p.messageId ?? Date.now()),
                from: String(p.from ?? ""),
                subject: String(p.subject ?? ""),
                body: String(p.body ?? ""),
                receivedAt: String(p.receivedAt ?? new Date().toISOString()),
              };
        return {
          matched: true,
          payload: email as unknown as Record<string, unknown>,
          idempotencyKey: email.messageId,
        };
      },
    },
  },

  contextSources: {
    "email.extract_fields": async ({ config, bundle }) => {
      let text = "";
      const tp = bundle.triggerPayload;
      if (tp && (typeof tp.subject === "string" || typeof tp.body === "string")) {
        text = `${String(tp.subject ?? "")}\n${String(tp.body ?? "")}`;
      } else if (typeof config.emlPath === "string" && config.emlPath) {
        if (fs.existsSync(config.emlPath)) {
          text = fs.readFileSync(config.emlPath, "utf8");
        }
      }

      if (!text.trim()) {
        return { facts: {} };
      }

      const patterns = (config.patterns ?? {}) as Record<string, string>;
      const numericKeys = new Set(
        Array.isArray(config.numericKeys) ? (config.numericKeys as string[]) : []
      );
      const facts: Record<string, unknown> = {};

      for (const [factKey, regexStr] of Object.entries(patterns)) {
        const re = new RegExp(regexStr, "im");
        const m = text.match(re);
        if (m) {
          const raw = (m[1] ?? m[0]).trim();
          if (numericKeys.has(factKey)) {
            const num = Number(raw.replace(/[^0-9.-]/g, ""));
            facts[factKey] = Number.isNaN(num) ? raw : num;
          } else {
            facts[factKey] = raw;
          }
        }
      }

      return {
        facts,
        freeTextAppend: tp?.subject ? `Email subject: ${String(tp.subject)}` : undefined,
      };
    },
  },
});
