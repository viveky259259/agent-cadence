import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { CoreEventEnvelope, TaskState } from "agent-cadence-sdk";
import { CoreService } from "../core-service.js";
import { QueueFullError } from "../engine/run-engine.js";

export interface HttpApiServerOptions {
  port?: number;
  host?: string;
  uiAssetsDir?: string;
}

async function readJsonBody(req: IncomingMessage): Promise<{ raw: string; json: Record<string, unknown> }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return { raw: "", json: {} };
  }
  return { raw, json: JSON.parse(raw) as Record<string, unknown> };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

export class HttpApiServer {
  private server: http.Server | null = null;
  private sseClients = new Set<ServerResponse>();
  private unsubscribeEvents: (() => void) | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly uiAssetsDir?: string;

  constructor(
    private readonly core: CoreService,
    opts?: HttpApiServerOptions
  ) {
    this.host = opts?.host ?? "127.0.0.1";
    this.port = opts?.port ?? 4873;
    this.uiAssetsDir = opts?.uiAssetsDir;
  }

  async start(): Promise<{ host: string; port: number }> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const errObj = err as Error & { code?: string };
        const msg = errObj.message || "Internal error";
        const status =
          errObj instanceof QueueFullError || errObj.code === "ERR_QUEUE_FULL"
            ? 429
            : msg.includes("not found")
              ? 404
              : msg.includes("approval") || msg.includes("Capability")
                ? 403
                : 400;
        if (!res.headersSent) {
          sendJson(res, status, { error: msg, code: errObj.code });
        }
      });
    });

    this.unsubscribeEvents = this.core.events.subscribe((ev: CoreEventEnvelope) => {
      const line = `data: ${JSON.stringify(ev)}\n\n`;
      for (const client of this.sseClients) {
        try {
          client.write(line);
        } catch {
          this.sseClients.delete(client);
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });

    const addr = this.server.address();
    if (addr && typeof addr === "object") {
      return { host: this.host, port: addr.port };
    }
    return { host: this.host, port: this.port };
  }

  async stop(): Promise<void> {
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  private resolveUiFile(relPath: string): string | null {
    const baseDir = this.uiAssetsDir;
    if (!baseDir) return null;
    const candidate = path.resolve(baseDir, relPath.replace(/^\/+/, ""));
    if (!candidate.startsWith(path.resolve(baseDir))) return null;
    return fs.existsSync(candidate) ? candidate : null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${this.host}`);
    const pathname = url.pathname;
    const method = req.method || "GET";

    // Static UI assets
    if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/styles.css" || pathname === "/app.js")) {
      const target = pathname === "/" ? "index.html" : pathname.slice(1);
      const filePath = this.resolveUiFile(target);
      if (filePath) {
        const mime = target.endsWith(".css")
          ? "text/css; charset=utf-8"
          : target.endsWith(".js")
            ? "application/javascript; charset=utf-8"
            : "text/html; charset=utf-8";
        res.writeHead(200, { "Content-Type": mime });
        res.end(fs.readFileSync(filePath));
        return;
      }
    }

    if (method === "GET" && pathname === "/api/v1/health") {
      const snap = this.core.getQueueSnapshot();
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        nowIso: this.core.clock.nowIso(),
        activeRuns: snap.activeCount,
        queuedRuns: snap.queuedCount,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/v1/queue") {
      sendJson(res, 200, this.core.getQueueSnapshot());
      return;
    }

    const runMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)(?:\/(.+))?$/);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]);
      const sub = runMatch[2];
      if (!sub && method === "GET") {
        const waitMsParam = url.searchParams.get("waitMs");
        const waitMs = waitMsParam ? Number(waitMsParam) : undefined;
        return sendJson(res, 200, await this.core.getRunStatus(runId, { waitMs }));
      }
      if (sub === "cancel" && method === "POST") {
        const { json } = await readJsonBody(req);
        return sendJson(
          res,
          200,
          this.core.cancelRun(runId, String(json.actor ?? "api"))
        );
      }
    }

    if (method === "GET" && pathname === "/api/v1/events/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => this.sseClients.delete(res));
      return;
    }

    if (method === "GET" && pathname === "/api/v1/timeline") {
      sendJson(res, 200, this.core.getTimeline());
      return;
    }

    if (method === "GET" && pathname === "/api/v1/attention") {
      sendJson(res, 200, this.core.getAttentionQueue());
      return;
    }

    if (method === "GET" && pathname === "/api/v1/invocations") {
      sendJson(res, 200, this.core.listBuiltinInvocations());
      return;
    }

    if (method === "GET" && pathname === "/api/v1/tasks") {
      const state = url.searchParams.get("state") as TaskState | null;
      const tag = url.searchParams.get("tag");
      sendJson(
        res,
        200,
        this.core.listTasks({
          state: state || undefined,
          tag: tag || undefined,
        })
      );
      return;
    }

    if (method === "POST" && pathname === "/api/v1/tasks") {
      const { json } = await readJsonBody(req);
      const task = this.core.createTask(json as never);
      sendJson(res, 201, task);
      return;
    }

    const taskMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)(?:\/(.+))?$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const sub = taskMatch[2];
      if (!sub && method === "GET") {
        const task = this.core.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: "Task not found" });
        const bundle = this.core.getLatestBundle(taskId);
        return sendJson(res, 200, { task, bundle });
      }
      if (sub === "context" && method === "POST") {
        const { json } = await readJsonBody(req);
        return sendJson(res, 200, this.core.attachContext(taskId, json as never));
      }
      if (sub === "run-now" && method === "POST") {
        const { json } = await readJsonBody(req);
        const run = await this.core.runNow(taskId, json as never);
        const statusCode =
          run && (run.status === "queued" || run.status === "running") ? 202 : 200;
        return sendJson(res, statusCode, { run });
      }
      if (sub === "snooze" && method === "POST") {
        const { json } = await readJsonBody(req);
        const target = (json.until ?? json.minutes ?? 15) as string | number;
        this.core.snoozeTask(taskId, target, String(json.actor ?? "api"));
        return sendJson(res, 200, { ok: true, task: this.core.getTask(taskId) });
      }
      if (sub === "ack" && method === "POST") {
        const { json } = await readJsonBody(req);
        const count = this.core.acknowledgeTask(
          taskId,
          String(json.actor ?? "api"),
          typeof json.note === "string" ? json.note : undefined
        );
        return sendJson(res, 200, { acknowledged: count, task: this.core.getTask(taskId) });
      }
      if (sub === "cancel" && method === "POST") {
        const { json } = await readJsonBody(req);
        return sendJson(
          res,
          200,
          this.core.cancelTask(taskId, String(json.actor ?? "api"))
        );
      }
      if (sub === "logs" && method === "GET") {
        return sendJson(res, 200, this.core.getTaskLogs(taskId));
      }
      if (sub === "panels" && method === "GET") {
        return sendJson(res, 200, await this.core.renderTaskPanels(taskId));
      }
    }

    if (method === "GET" && pathname === "/api/v1/proposals") {
      const status = url.searchParams.get("status") as never;
      return sendJson(res, 200, this.core.listProposals({ status: status || undefined }));
    }

    const propMatch = pathname.match(/^\/api\/v1\/proposals\/([^/]+)\/(approve|reject)$/);
    if (propMatch && method === "POST") {
      const proposalId = decodeURIComponent(propMatch[1]);
      const action = propMatch[2];
      const { json } = await readJsonBody(req);
      const actor = String(json.approver ?? "api");
      const note = typeof json.note === "string" ? json.note : undefined;
      if (action === "approve") {
        return sendJson(res, 200, await this.core.approveProposal(proposalId, actor, note));
      }
      return sendJson(res, 200, this.core.rejectProposal(proposalId, actor, note));
    }

    if (method === "GET" && pathname === "/api/v1/templates") {
      return sendJson(res, 200, this.core.listTemplates());
    }

    const tplMatch = pathname.match(/^\/api\/v1\/templates\/([^/]+)\/instantiate$/);
    if (tplMatch && method === "POST") {
      const templateId = decodeURIComponent(tplMatch[1]);
      const { json } = await readJsonBody(req);
      return sendJson(
        res,
        201,
        this.core.instantiateTemplate(templateId, json as never)
      );
    }

    if (method === "GET" && pathname === "/api/v1/extensions") {
      return sendJson(res, 200, this.core.listExtensions());
    }

    if (method === "POST" && pathname === "/api/v1/extensions/install") {
      const { json } = await readJsonBody(req);
      const ext = await this.core.installExtension(String(json.sourceDir), {
        grantAllRequested: Boolean(json.grantAllRequested),
        grants: json.grants as never,
        actor: typeof json.actor === "string" ? json.actor : "api",
      });
      return sendJson(res, 201, ext);
    }

    const extMatch = pathname.match(/^\/api\/v1\/extensions\/([^/]+)(?:\/(grant|revoke))?$/);
    if (extMatch) {
      const extId = decodeURIComponent(extMatch[1]);
      const sub = extMatch[2];
      if (!sub && method === "DELETE") {
        const ok = await this.core.uninstallExtension(extId, "api");
        return sendJson(res, ok ? 200 : 404, { uninstalled: ok });
      }
      if (sub === "grant" && method === "POST") {
        const { json } = await readJsonBody(req);
        return sendJson(
          res,
          200,
          await this.core.grantCapabilities(extId, json as never, "api")
        );
      }
      if (sub === "revoke" && method === "POST") {
        const { json } = await readJsonBody(req);
        return sendJson(
          res,
          200,
          await this.core.revokeCapabilities(extId, json as never, "api")
        );
      }
    }

    const trigMatch = pathname.match(/^\/api\/v1\/triggers\/([^/]+)$/);
    if (trigMatch && method === "POST") {
      const triggerId = decodeURIComponent(trigMatch[1]);
      const { raw, json } = await readJsonBody(req);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      const out = await this.core.ingestWebhookTrigger(triggerId, {
        payload: json,
        headers,
        rawBody: raw,
      });
      return sendJson(res, 200, out);
    }

    if (method === "GET" && pathname === "/api/v1/secrets") {
      return sendJson(res, 200, { names: this.core.listSecretNames() });
    }
    if (method === "POST" && pathname === "/api/v1/secrets") {
      const { json } = await readJsonBody(req);
      const handle = this.core.setSecret(String(json.name), String(json.value), "api");
      return sendJson(res, 201, { handle });
    }
    const secDel = pathname.match(/^\/api\/v1\/secrets\/([^/]+)$/);
    if (secDel && method === "DELETE") {
      return sendJson(res, 200, {
        deleted: this.core.deleteSecret(decodeURIComponent(secDel[1]), "api"),
      });
    }

    if (method === "GET" && pathname === "/api/v1/audit") {
      const taskId = url.searchParams.get("taskId") || undefined;
      return sendJson(res, 200, this.core.queryAudit({ taskId }));
    }
    if (method === "GET" && pathname === "/api/v1/audit/verify") {
      return sendJson(res, 200, this.core.verifyAuditChain());
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  }
}
