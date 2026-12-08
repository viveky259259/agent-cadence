import { CapabilitySpec, ExtensionManifest } from "./manifest.js";
import {
  ContextBundleView,
  ContextSourceOutput,
  CoreEventEnvelope,
  NotifierDeliveryReceipt,
  NotifierPayload,
  StepResult,
  TaskSummaryView,
  UiPanelView,
} from "./types.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: Record<string, unknown>;
  };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export function isJsonRpcRequest(msg: unknown): msg is JsonRpcRequest {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as JsonRpcRequest).jsonrpc === "2.0" &&
    typeof (msg as JsonRpcRequest).id === "string" &&
    typeof (msg as JsonRpcRequest).method === "string"
  );
}

export function isJsonRpcNotification(msg: unknown): msg is JsonRpcNotification {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as JsonRpcRequest).jsonrpc === "2.0" &&
    (msg as JsonRpcRequest).id === undefined &&
    typeof (msg as JsonRpcNotification).method === "string"
  );
}

export function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as JsonRpcResponse).jsonrpc === "2.0" &&
    typeof (msg as JsonRpcResponse).id === "string" &&
    (msg as JsonRpcRequest).method === undefined
  );
}

export interface WorkerHandshakeParams {
  extensionId: string;
  coreApiVersion: string;
  grantedCapabilities: CapabilitySpec;
  dataSinkDir?: string;
}

export interface WorkerHandshakeResult {
  extensionId: string;
  version: string;
  contributionsSummary: {
    triggers: string[];
    actions: string[];
    notifiers: string[];
    contextSources: string[];
    comparators: string[];
    uiPanels: string[];
  };
}

export interface ContextSourceResolveParams {
  sourceId: string;
  taskId: string;
  runId: string;
  config: Record<string, unknown>;
  bundle: ContextBundleView;
  nowIso: string;
  timezone: string;
}

export interface ComparatorEvaluateParams {
  comparatorId: string;
  taskId: string;
  runId: string;
  config: Record<string, unknown>;
  bundle: ContextBundleView;
  nowIso: string;
  timezone: string;
}

export interface ActionExecuteParams {
  actionId: string;
  taskId: string;
  runId: string;
  input: Record<string, unknown>;
  bundle: ContextBundleView;
  nowIso: string;
  timezone: string;
  approvalProof?: {
    proposalId: string;
    approvalId: string;
  };
}

export interface NotifierDeliverParams {
  notifierId: string;
  payload: NotifierPayload;
}

export interface TriggerStartParams {
  triggerId: string;
  taskId: string;
  config: Record<string, unknown>;
}

export interface TriggerIngestParams {
  triggerId: string;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
  rawBody?: string;
}

export interface UiPanelRenderParams {
  panelId: string;
  task?: TaskSummaryView;
  bundle?: ContextBundleView;
  allTasks?: TaskSummaryView[];
  nowIso: string;
}

export interface CoreApiBridge {
  emitTrigger(params: {
    triggerId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ accepted: boolean; triggeredTasks: string[] }>;
  resolveGrantedSecret(params: { handleName: string }): Promise<{ value: string }>;
  checkBrowserProfile(params: { profile: string }): Promise<{ allowed: boolean }>;
  listTasks(params?: { tag?: string; state?: string }): Promise<TaskSummaryView[]>;
  getTask(params: { taskId: string }): Promise<TaskSummaryView | null>;
  reportViolation(params: {
    capability: string;
    target: string;
    message: string;
  }): Promise<void>;
  deliverDesktopAlert?(params: {
    kind: "notification" | "alarm";
    title: string;
    subtitle?: string;
    body: string;
    soundFile?: string;
  }): Promise<{ executedNative: boolean }>;
}

export interface ExtensionExecutionContext {
  extensionId: string;
  grantedCapabilities: CapabilitySpec;
  coreApi: CoreApiBridge;
  log(level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void;
}

export interface TriggerHandler {
  start?(
    config: Record<string, unknown>,
    ctx: ExtensionExecutionContext,
    taskId: string
  ): Promise<void> | void;
  stop?(taskId: string, ctx: ExtensionExecutionContext): Promise<void> | void;
  ingest?(
    params: TriggerIngestParams,
    ctx: ExtensionExecutionContext
  ): Promise<{ matched: boolean; payload?: Record<string, unknown>; idempotencyKey?: string }>;
}

export type ContextSourceHandler = (
  params: ContextSourceResolveParams,
  ctx: ExtensionExecutionContext
) => Promise<ContextSourceOutput>;

export type ComparatorHandler = (
  params: ComparatorEvaluateParams,
  ctx: ExtensionExecutionContext
) => Promise<StepResult>;

export type ActionHandler = (
  params: ActionExecuteParams,
  ctx: ExtensionExecutionContext
) => Promise<StepResult>;

export type NotifierHandler = (
  params: NotifierDeliverParams,
  ctx: ExtensionExecutionContext
) => Promise<NotifierDeliveryReceipt>;

export type UiPanelHandler = (
  params: UiPanelRenderParams,
  ctx: ExtensionExecutionContext
) => Promise<UiPanelView>;

export interface ExtensionDefinition {
  manifest: ExtensionManifest;
  triggers?: Record<string, TriggerHandler>;
  contextSources?: Record<string, ContextSourceHandler>;
  comparators?: Record<string, ComparatorHandler>;
  actions?: Record<string, ActionHandler>;
  notifiers?: Record<string, NotifierHandler>;
  uiPanels?: Record<string, UiPanelHandler>;
  onEvent?: (event: CoreEventEnvelope, ctx: ExtensionExecutionContext) => Promise<void> | void;
}
