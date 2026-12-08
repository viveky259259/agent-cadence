import fs from "node:fs";
import * as cheerio from "cheerio";
import {
  ExtensionExecutionContext,
  ExtensionManifest,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

function parseNumericIfRequested(val: string, forceNum: boolean): string | number {
  if (!forceNum) return val;
  const m = val.match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!m) return val;
  const normalized = m[0].replace(/,/g, "");
  const n = Number(normalized);
  return !Number.isNaN(n) ? n : val;
}

interface SelectorConfig {
  selector: string;
  attr?: string;
  parseNumber?: boolean;
  multiple?: boolean;
  default?: unknown;
}

async function extractPageFacts(
  config: Record<string, unknown>,
  ctx: ExtensionExecutionContext
): Promise<{ url: string; facts: Record<string, unknown>; title: string; textSnippet: string }> {
  const url = String(config.url || "");
  if (!url) {
    throw new Error("browser.read requires config.url");
  }
  const profile = String(config.profile || "default");
  await ctx.coreApi.checkBrowserProfile({ profile });

  const timeoutMs = Number(config.timeoutMs ?? 10_000);
  const customHeaders =
    config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)
      ? (config.headers as Record<string, string>)
      : {};

  const response = await fetch(url, {
    headers: {
      "User-Agent": `agents-clock-browser-reader/1.0 profile=${profile}`,
      ...customHeaders,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching "${url}"`);
  }

  const contentType = response.headers.get("content-type") || "";
  const bodyText = await response.text();
  const selectors = (config.selectors ?? {}) as Record<string, string | SelectorConfig>;
  const numericKeys = new Set(
    Array.isArray(config.numericKeys) ? (config.numericKeys as string[]) : []
  );

  const facts: Record<string, unknown> = {};

  if (contentType.includes("application/json")) {
    const json = JSON.parse(bodyText) as Record<string, unknown>;
    if (Object.keys(selectors).length === 0) {
      Object.assign(facts, json);
    } else {
      for (const [factKey, sel] of Object.entries(selectors)) {
        const pathKey = typeof sel === "string" ? sel : sel.selector;
        const raw = json[pathKey];
        if (raw !== undefined) {
          facts[factKey] = raw;
        } else if (typeof sel !== "string" && sel.default !== undefined) {
          facts[factKey] = sel.default;
        }
      }
    }
    return {
      url,
      facts,
      title: String(json.title ?? url),
      textSnippet: bodyText.slice(0, 500),
    };
  }

  const $ = cheerio.load(bodyText);
  const title = $("title").text().trim() || url;
  for (const [factKey, spec] of Object.entries(selectors)) {
    const sel = typeof spec === "string" ? spec : spec.selector;
    const attr = typeof spec === "string" ? undefined : spec.attr;
    const parseNum =
      numericKeys.has(factKey) ||
      (typeof spec !== "string" && Boolean(spec.parseNumber));
    const multiple = typeof spec !== "string" && Boolean(spec.multiple);

    const els = $(sel);
    if (els.length === 0) {
      if (typeof spec !== "string" && spec.default !== undefined) {
        facts[factKey] = spec.default;
      }
      continue;
    }

    if (multiple) {
      const arr: Array<string | number> = [];
      els.each((_i, node) => {
        const raw = (attr ? $(node).attr(attr) ?? "" : $(node).text()).trim();
        arr.push(parseNumericIfRequested(raw, parseNum));
      });
      facts[factKey] = arr;
    } else {
      const el = els.first();
      const rawText = (attr ? el.attr(attr) ?? "" : el.text()).trim();
      facts[factKey] = parseNumericIfRequested(rawText, parseNum);
    }
  }

  const textSnippet = $("body").text().replace(/\s+/g, " ").trim().slice(0, 1000);
  return { url, facts, title, textSnippet };
}

export default defineExtension({
  manifest,
  contextSources: {
    "browser.read": async ({ config }, ctx) => {
      const extracted = await extractPageFacts(config, ctx);
      return {
        facts: extracted.facts,
        urls: [{ url: extracted.url, label: extracted.title }],
        freeTextAppend: `Browser read (${extracted.url}): ${extracted.textSnippet.slice(0, 240)}`,
      };
    },
  },
  actions: {
    "browser.extract": async ({ input }, ctx) => {
      const extracted = await extractPageFacts(input, ctx);
      return {
        summary: `Extracted ${Object.keys(extracted.facts).length} field(s) from ${extracted.url}`,
        details: extracted,
        severity: "info",
        factsProduced: extracted.facts,
      };
    },
  },
});
