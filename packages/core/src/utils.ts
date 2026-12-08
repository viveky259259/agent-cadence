import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Resolves symlinks (such as macOS /var -> /private/var or /tmp -> /private/tmp)
 * on the deepest existing ancestor so Node `--permission` path grants match realpath.
 */
export function canonicalizePathForPermission(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.realpathSync(cursor);
  return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
}

function getPathValue(obj: Record<string, unknown>, dottedKey: string): unknown {
  if (dottedKey in obj) {
    return obj[dottedKey];
  }
  const parts = dottedKey.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function interpolateTemplateString(
  template: string,
  facts: Record<string, unknown>
): string {
  return template.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_m, key: string) => {
    const val = getPathValue(facts, key);
    return val === undefined || val === null ? "" : String(val);
  });
}

export function interpolateValue<T>(value: T, facts: Record<string, unknown>): T {
  if (typeof value === "string") {
    const exactMatch = value.match(/^\{\{\s*([^}\s]+)\s*\}\}$/);
    if (exactMatch) {
      const resolved = getPathValue(facts, exactMatch[1]);
      if (resolved !== undefined) {
        return resolved as T;
      }
    }
    return interpolateTemplateString(value, facts) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, facts)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateValue(v, facts);
    }
    return out as T;
  }
  return value;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
