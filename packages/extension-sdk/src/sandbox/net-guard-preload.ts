import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const net = require("node:net") as typeof import("node:net");
const tls = require("node:tls") as typeof import("node:tls");
const http = require("node:http") as typeof import("node:http");
const https = require("node:https") as typeof import("node:https");

function loadGrantedPatterns(): string[] {
  const raw = process.env.AGENTS_CLOCK_GRANTED_NET;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const grantedPatterns = loadGrantedPatterns();

function splitHostPort(pattern: string): { host: string; port: string } {
  if (pattern.startsWith("[")) {
    const endBracket = pattern.indexOf("]");
    if (endBracket !== -1) {
      const host = pattern.slice(1, endBracket);
      const rest = pattern.slice(endBracket + 1);
      const port = rest.startsWith(":") ? rest.slice(1) : "*";
      return { host: host.toLowerCase(), port: port || "*" };
    }
  }
  const idx = pattern.lastIndexOf(":");
  if (idx > 0 && !pattern.includes("]")) {
    return {
      host: pattern.slice(0, idx).toLowerCase(),
      port: pattern.slice(idx + 1) || "*",
    };
  }
  return { host: pattern.toLowerCase(), port: "*" };
}

function hostMatches(patternHost: string, targetHost: string): boolean {
  const h = targetHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (patternHost === "*") return true;
  if (patternHost.startsWith("*.")) {
    const suffix = patternHost.slice(2);
    return h === suffix || h.endsWith("." + suffix);
  }
  return h === patternHost;
}

function isTargetAllowed(host: string, port: number | string | undefined): boolean {
  if (!host) return false;
  const portStr = port !== undefined ? String(port) : "";
  for (const pat of grantedPatterns) {
    const { host: pHost, port: pPort } = splitHostPort(pat);
    if (!hostMatches(pHost, host)) continue;
    if (pPort === "*" || pPort === portStr) return true;
  }
  return false;
}

function reportAndThrow(target: string, message: string): never {
  if (typeof process.send === "function") {
    try {
      process.send({
        jsonrpc: "2.0",
        method: "core.reportViolation",
        params: {
          capability: "network",
          target,
          message,
        },
      });
    } catch {
      // Ignore IPC failure while throwing
    }
  }
  const err = new Error(message) as Error & { code?: string };
  err.code = "ERR_CAPABILITY_DENIED";
  throw err;
}

// 1. Intercept global fetch before DNS resolution
const origFetch = globalThis.fetch;
if (typeof origFetch === "function") {
  globalThis.fetch = async function guardedFetch(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    const port = url.port || defaultPort;
    if (!isTargetAllowed(url.hostname, port)) {
      reportAndThrow(
        `${url.hostname}:${port}`,
        `Undeclared network fetch to "${url.hostname}:${port}" denied by capability policy`
      );
    }
    return origFetch.call(globalThis, input, init);
  };
}

// 2. Intercept http/https request
function guardHttpMethod(
  origFn: Function,
  defaultPort: number
): (...args: unknown[]) => unknown {
  return function guardedHttpRequest(this: unknown, ...args: unknown[]) {
    let host = "localhost";
    let port: number | string = defaultPort;
    const first = args[0];
    if (typeof first === "string" || first instanceof URL) {
      const u = new URL(String(first));
      host = u.hostname;
      port = u.port || defaultPort;
    } else if (first && typeof first === "object") {
      const opts = first as Record<string, unknown>;
      host = String(opts.hostname ?? opts.host ?? "localhost");
      port = (opts.port as number | string | undefined) ?? defaultPort;
      if (opts.socketPath) {
        reportAndThrow(
          String(opts.socketPath),
          `Unix socket HTTP request "${String(opts.socketPath)}" denied by capability policy`
        );
      }
    }
    if (!isTargetAllowed(host, port)) {
      reportAndThrow(
        `${host}:${port}`,
        `Undeclared network request to "${host}:${port}" denied by capability policy`
      );
    }
    return origFn.apply(this, args);
  };
}

http.request = guardHttpMethod(http.request, 80) as typeof http.request;
http.get = guardHttpMethod(http.get, 80) as typeof http.get;
https.request = guardHttpMethod(https.request, 443) as typeof https.request;
https.get = guardHttpMethod(https.get, 443) as typeof https.get;

// 3. Intercept tls.connect
const origTlsConnect = tls.connect;
tls.connect = function guardedTlsConnect(this: unknown, ...args: unknown[]) {
  const first = args[0];
  if (first && typeof first === "object") {
    const opts = first as Record<string, unknown>;
    if (opts.path) {
      reportAndThrow(String(opts.path), `Unix socket TLS connection denied`);
    }
    const host = String(opts.host ?? opts.servername ?? "localhost");
    const port = (opts.port as number | string | undefined) ?? 443;
    if (!isTargetAllowed(host, port)) {
      reportAndThrow(
        `${host}:${port}`,
        `Undeclared TLS connection to "${host}:${port}" denied by capability policy`
      );
    }
  } else if (typeof first === "number") {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    if (!isTargetAllowed(host, first)) {
      reportAndThrow(
        `${host}:${first}`,
        `Undeclared TLS connection to "${host}:${first}" denied by capability policy`
      );
    }
  }
  return (origTlsConnect as Function).apply(this, args);
} as typeof tls.connect;

// 4. Intercept net.Socket.prototype.connect (Node 26 normalizes args[0] to [opts, cb])
const origSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(
  this: import("node:net").Socket,
  ...args: unknown[]
) {
  const raw = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof raw === "string") {
    reportAndThrow(raw, `Unix domain socket "${raw}" denied by capability policy`);
  }
  if (raw && typeof raw === "object") {
    const opts = raw as Record<string, unknown>;
    if (opts.path) {
      reportAndThrow(
        String(opts.path),
        `Unix domain socket "${String(opts.path)}" denied by capability policy`
      );
    }
    const host = String(opts.host ?? opts.hostname ?? "127.0.0.1");
    const port = opts.port as number | string | undefined;
    if (!isTargetAllowed(host, port)) {
      reportAndThrow(
        `${host}:${String(port ?? "")}`,
        `Undeclared socket connect to "${host}:${String(port ?? "")}" denied by capability policy`
      );
    }
  } else if (typeof raw === "number") {
    const host = typeof args[1] === "string" ? args[1] : "127.0.0.1";
    if (!isTargetAllowed(host, raw)) {
      reportAndThrow(
        `${host}:${raw}`,
        `Undeclared socket connect to "${host}:${raw}" denied by capability policy`
      );
    }
  }
  return (origSocketConnect as Function).apply(this, args);
} as typeof net.Socket.prototype.connect;
