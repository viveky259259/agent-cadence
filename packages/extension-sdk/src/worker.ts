import crypto from "node:crypto";
import {
  ActionExecuteParams,
  ComparatorEvaluateParams,
  ContextSourceResolveParams,
  CoreApiBridge,
  ExtensionDefinition,
  ExtensionExecutionContext,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  NotifierDeliverParams,
  TriggerIngestParams,
  TriggerStartParams,
  UiPanelRenderParams,
  WorkerHandshakeParams,
  isJsonRpcRequest,
  isJsonRpcResponse,
} from "./protocol.js";
import { CoreEventEnvelope } from "./types.js";
import { CORE_EXTENSION_API_VERSION, isCompatibleCoreApi } from "./version.js";

export function defineExtension(def: ExtensionDefinition): ExtensionDefinition {
  return def;
}

function sendIpc(msg: JsonRpcMessage): void {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

export class ExtensionWorkerRuntime {
  private pendingRequests = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private ctx: ExtensionExecutionContext | null = null;
  private running = true;

  constructor(private readonly def: ExtensionDefinition) {}

  start(): void {
    process.on("message", (msg: unknown) => {
      void this.handleMessage(msg);
    });

    process.on("disconnect", () => {
      this.cleanupPending(new Error("IPC channel disconnected"));
      this.running = false;
    });
  }

  private cleanupPending(err: Error): void {
    for (const [id, entry] of this.pendingRequests) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pendingRequests.delete(id);
    }
  }

  private callCore(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.running || typeof process.send !== "function") {
      return Promise.reject(new Error("Worker IPC disconnected"));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Core API call "${method}" timed out`));
      }, 15_000);
      this.pendingRequests.set(id, { resolve, reject, timer });
      const req: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
      sendIpc(req);
    });
  }

  private buildContext(handshake: WorkerHandshakeParams): ExtensionExecutionContext {
    const coreApi: CoreApiBridge = {
      emitTrigger: async (params) =>
        (await this.callCore("core.emitTrigger", params)) as {
          accepted: boolean;
          triggeredTasks: string[];
        },
      resolveGrantedSecret: async (params) =>
        (await this.callCore("core.resolveGrantedSecret", params)) as { value: string },
      checkBrowserProfile: async (params) =>
        (await this.callCore("core.checkBrowserProfile", params)) as { allowed: boolean },
      listTasks: async (params) =>
        (await this.callCore("core.listTasks", (params ?? {}) as Record<string, unknown>)) as never,
      getTask: async (params) =>
        (await this.callCore("core.getTask", params)) as never,
      reportViolation: async (params) => {
        await this.callCore("core.reportViolation", params);
      },
      deliverDesktopAlert: async (params) =>
        (await this.callCore(
          "core.deliverDesktopAlert",
          params as unknown as Record<string, unknown>
        )) as { executedNative: boolean },
    };

    return {
      extensionId: handshake.extensionId,
      grantedCapabilities: handshake.grantedCapabilities,
      coreApi,
      log: (level, message, meta) => {
        sendIpc({
          jsonrpc: "2.0",
          method: "core.log",
          params: { level, message, meta },
        });
      },
    };
  }

  private async handleMessage(msg: unknown): Promise<void> {
    if (isJsonRpcResponse(msg)) {
      const entry = this.pendingRequests.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pendingRequests.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message) as Error & {
          code?: unknown;
          data?: Record<string, unknown>;
        };
        err.code = msg.error.data?.code ?? msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (!isJsonRpcRequest(msg)) {
      return;
    }

    const res: JsonRpcResponse = { jsonrpc: "2.0", id: msg.id };
    try {
      res.result = await this.dispatch(msg.method, msg.params ?? {});
    } catch (err) {
      const errorObj = err as Error & { code?: unknown; data?: Record<string, unknown> };
      const codeStr = typeof errorObj.code === "string" ? errorObj.code : undefined;
      res.error = {
        code: typeof errorObj.code === "number" ? errorObj.code : -32000,
        message: errorObj.message || "Worker handler error",
        data: {
          name: errorObj.name,
          code: codeStr,
          ...(errorObj.data ?? {}),
        },
      };
      if (
        codeStr === "ERR_ACCESS_DENIED" ||
        codeStr === "ERR_CAPABILITY_DENIED"
      ) {
        sendIpc({
          jsonrpc: "2.0",
          method: "core.reportViolation",
          params: {
            capability: codeStr === "ERR_ACCESS_DENIED" ? "sandbox_permission" : "capability",
            target: msg.method,
            message: errorObj.message,
          },
        });
      }
    }
    sendIpc(res);
  }

  private requireContext(): ExtensionExecutionContext {
    if (!this.ctx) {
      throw new Error("Worker not initialized: worker.handshake has not completed");
    }
    return this.ctx;
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "worker.handshake": {
        const p = params as unknown as WorkerHandshakeParams;
        if (!isCompatibleCoreApi(this.def.manifest.coreApiVersion, p.coreApiVersion || CORE_EXTENSION_API_VERSION)) {
          throw new Error(
            `Extension "${this.def.manifest.id}" requires ${this.def.manifest.coreApiVersion}, core is ${p.coreApiVersion}`
          );
        }
        this.ctx = this.buildContext(p);
        return {
          extensionId: this.def.manifest.id,
          version: this.def.manifest.version,
          contributionsSummary: {
            triggers: Object.keys(this.def.triggers ?? {}),
            actions: Object.keys(this.def.actions ?? {}),
            notifiers: Object.keys(this.def.notifiers ?? {}),
            contextSources: Object.keys(this.def.contextSources ?? {}),
            comparators: Object.keys(this.def.comparators ?? {}),
            uiPanels: Object.keys(this.def.uiPanels ?? {}),
          },
        };
      }
      case "worker.ping": {
        return { ok: true, extensionId: this.def.manifest.id };
      }
      case "worker.shutdown": {
        this.running = false;
        setImmediate(() => process.exit(0));
        return { ok: true };
      }
      case "contextSource.resolve": {
        const ctx = this.requireContext();
        const p = params as unknown as ContextSourceResolveParams;
        const handler = this.def.contextSources?.[p.sourceId];
        if (!handler) throw new Error(`Unknown contextSource "${p.sourceId}"`);
        return await handler(p, ctx);
      }
      case "comparator.evaluate": {
        const ctx = this.requireContext();
        const p = params as unknown as ComparatorEvaluateParams;
        const handler = this.def.comparators?.[p.comparatorId];
        if (!handler) throw new Error(`Unknown comparator "${p.comparatorId}"`);
        return await handler(p, ctx);
      }
      case "action.execute": {
        const ctx = this.requireContext();
        const p = params as unknown as ActionExecuteParams;
        const handler = this.def.actions?.[p.actionId];
        if (!handler) throw new Error(`Unknown action "${p.actionId}"`);
        return await handler(p, ctx);
      }
      case "notifier.deliver": {
        const ctx = this.requireContext();
        const p = params as unknown as NotifierDeliverParams;
        const handler = this.def.notifiers?.[p.notifierId];
        if (!handler) throw new Error(`Unknown notifier "${p.notifierId}"`);
        return await handler(p, ctx);
      }
      case "trigger.start": {
        const ctx = this.requireContext();
        const p = params as unknown as TriggerStartParams;
        const handler = this.def.triggers?.[p.triggerId];
        if (!handler) throw new Error(`Unknown trigger "${p.triggerId}"`);
        await handler.start?.(p.config, ctx, p.taskId);
        return { started: true };
      }
      case "trigger.stop": {
        const ctx = this.requireContext();
        const p = params as { triggerId: string; taskId: string };
        const handler = this.def.triggers?.[p.triggerId];
        await handler?.stop?.(p.taskId, ctx);
        return { stopped: true };
      }
      case "trigger.ingest": {
        const ctx = this.requireContext();
        const p = params as unknown as TriggerIngestParams;
        const handler = this.def.triggers?.[p.triggerId];
        if (!handler?.ingest) throw new Error(`Trigger "${p.triggerId}" does not support ingest`);
        return await handler.ingest(p, ctx);
      }
      case "uiPanel.render": {
        const ctx = this.requireContext();
        const p = params as unknown as UiPanelRenderParams;
        const handler = this.def.uiPanels?.[p.panelId];
        if (!handler) throw new Error(`Unknown uiPanel "${p.panelId}"`);
        return await handler(p, ctx);
      }
      case "event.notify": {
        const ctx = this.requireContext();
        const event = params.event as CoreEventEnvelope;
        if (this.def.onEvent) {
          await this.def.onEvent(event, ctx);
        }
        return { received: true };
      }
      default:
        throw new Error(`Unsupported RPC method "${method}"`);
    }
  }
}
