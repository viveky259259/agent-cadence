import { ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ActionContribution,
  CORE_EXTENSION_API_VERSION,
  CapabilitySpec,
  ComparatorContribution,
  ContextBundleView,
  ContextSourceContribution,
  ContextSourceOutput,
  CoreEventEnvelope,
  ExtensionManifest,
  JsonRpcRequest,
  NotifierContribution,
  NotifierDeliveryReceipt,
  NotifierPayload,
  StepResult,
  TaskSummaryView,
  TemplateContribution,
  TriggerContribution,
  UiPanelContribution,
  UiPanelView,
  assertCompatibleManifest,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
} from "agent-cadence-sdk";
import { Clock } from "../clock.js";
import { EventBus } from "../events/event-bus.js";
import { AuditLog } from "../storage/audit.js";
import { SqliteDb } from "../storage/db.js";
import { InstalledExtensionRecord } from "../storage/repositories.js";
import { SecretRedactor, SecretStore } from "../storage/secrets.js";
import { canonicalJson, canonicalizePathForPermission, sha256 } from "../utils.js";
import { SchemaRegistry } from "./schema-registry.js";

const require = createRequire(import.meta.url);

export class CapabilityDeniedError extends Error {
  public readonly code = "ERR_CAPABILITY_DENIED";
  constructor(message: string) {
    super(message);
    this.name = "CapabilityDeniedError";
  }
}

export class ApprovalRequiredError extends Error {
  public readonly code = "ERR_APPROVAL_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "ApprovalRequiredError";
  }
}

export class ExtensionCrashedError extends Error {
  public readonly code = "ERR_EXTENSION_CRASHED";
  constructor(
    public readonly extensionId: string,
    message: string
  ) {
    super(message);
    this.name = "ExtensionCrashedError";
  }
}

export class ExtensionHangTimeoutError extends Error {
  public readonly code = "ERR_EXTENSION_HANG_TIMEOUT";
  constructor(
    public readonly extensionId: string,
    public readonly method: string,
    public readonly timeoutMs: number
  ) {
    super(`Extension "${extensionId}" hung on "${method}" beyond ${timeoutMs}ms and was terminated`);
    this.name = "ExtensionHangTimeoutError";
  }
}

export interface ApprovalAuthProof {
  proposalId: string;
  approvalId: string;
}

interface WorkerState {
  extensionId: string;
  child: ChildProcess;
  pending: Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >;
  stderrTail: string;
}

export interface ExtensionHostCoreCallbacks {
  onTriggerEmitted: (params: {
    extensionId: string;
    triggerId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<{ accepted: boolean; triggeredTasks: string[] }>;
  listTasks: (filters?: { tag?: string; state?: string }) => TaskSummaryView[];
  getTask: (taskId: string) => TaskSummaryView | null;
  onWorkerStopped?: (extensionId: string) => void;
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function expandPermissionPaths(rawPath: string): string[] {
  const canon = canonicalizePathForPermission(rawPath);
  try {
    if (fs.existsSync(canon) && fs.statSync(canon).isFile()) {
      return [canon];
    }
  } catch {
    // Fall through to directory + child glob
  }
  return [canon, path.join(canon, "*")];
}

function mergeCapabilities(base: CapabilitySpec, add: Partial<CapabilitySpec>): CapabilitySpec {
  const uniq = (arr?: string[]) => [...new Set((arr ?? []).filter(Boolean))];
  return {
    network: uniq([...(base.network ?? []), ...(add.network ?? [])]),
    filesystem: {
      read: uniq([...(base.filesystem?.read ?? []), ...(add.filesystem?.read ?? [])]),
      write: uniq([...(base.filesystem?.write ?? []), ...(add.filesystem?.write ?? [])]),
    },
    browserProfiles: uniq([
      ...(base.browserProfiles ?? []),
      ...(add.browserProfiles ?? []),
    ]),
    secrets: uniq([...(base.secrets ?? []), ...(add.secrets ?? [])]),
    outsideEffects: Boolean(base.outsideEffects || add.outsideEffects),
    events: uniq([...(base.events ?? []), ...(add.events ?? [])]),
  };
}

function subtractCapabilities(
  base: CapabilitySpec,
  remove: Partial<CapabilitySpec>
): CapabilitySpec {
  const diff = (arr: string[] | undefined, rm: string[] | undefined) => {
    const rmSet = new Set(rm ?? []);
    return (arr ?? []).filter((x) => !rmSet.has(x));
  };
  return {
    network: diff(base.network, remove.network),
    filesystem: {
      read: diff(base.filesystem?.read, remove.filesystem?.read),
      write: diff(base.filesystem?.write, remove.filesystem?.write),
    },
    browserProfiles: diff(base.browserProfiles, remove.browserProfiles),
    secrets: diff(base.secrets, remove.secrets),
    outsideEffects: remove.outsideEffects ? false : Boolean(base.outsideEffects),
    events: diff(base.events, remove.events),
  };
}

export class ExtensionHost {
  private readonly runtimeDir: string;
  private readonly extensionsRoot: string;
  private readonly sdkRuntimePkgDir: string;
  private readonly workspaceNodeModulesDir: string | null;

  private readonly workers = new Map<string, WorkerState>();
  private readonly triggerToExt = new Map<
    string,
    { extensionId: string; contrib: TriggerContribution }
  >();
  private readonly actionToExt = new Map<
    string,
    { extensionId: string; contrib: ActionContribution }
  >();
  private readonly notifierToExt = new Map<
    string,
    { extensionId: string; contrib: NotifierContribution }
  >();
  private readonly contextSourceToExt = new Map<
    string,
    { extensionId: string; contrib: ContextSourceContribution }
  >();
  private readonly comparatorToExt = new Map<
    string,
    { extensionId: string; contrib: ComparatorContribution }
  >();
  private readonly templateToExt = new Map<
    string,
    { extensionId: string; contrib: TemplateContribution }
  >();
  private readonly uiPanelToExt = new Map<
    string,
    { extensionId: string; contrib: UiPanelContribution }
  >();

  private callbacks: ExtensionHostCoreCallbacks = {
    onTriggerEmitted: async () => ({ accepted: false, triggeredTasks: [] }),
    listTasks: () => [],
    getTask: () => null,
  };

  private readonly defaultRpcTimeoutMs: number;
  private readonly dataSinkDir: string;

  constructor(
    private readonly dataDir: string,
    private readonly db: SqliteDb,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly events: EventBus,
    private readonly secrets: SecretStore,
    private readonly redactor: SecretRedactor,
    public readonly schemas: SchemaRegistry,
    opts?: { defaultRpcTimeoutMs?: number }
  ) {
    this.defaultRpcTimeoutMs = opts?.defaultRpcTimeoutMs ?? 5000;
    this.runtimeDir = path.join(this.dataDir, "runtime");
    this.extensionsRoot = path.join(this.runtimeDir, "extensions");
    this.sdkRuntimePkgDir = path.join(
      this.runtimeDir,
      "node_modules",
      "agent-cadence-sdk"
    );
    this.dataSinkDir = path.join(this.dataDir, "test-sinks");

    fs.mkdirSync(this.extensionsRoot, { recursive: true });
    fs.mkdirSync(this.sdkRuntimePkgDir, { recursive: true });
    fs.mkdirSync(this.dataSinkDir, { recursive: true });

    this.workspaceNodeModulesDir = this.locateNodeModulesWith("semver");
    this.syncSdkRuntime();
    this.loadInstalledFromDb();
  }

  setCallbacks(callbacks: ExtensionHostCoreCallbacks): void {
    this.callbacks = callbacks;
  }

  private locateNodeModulesWith(pkgName: string): string | null {
    const sdkEntry = require.resolve("agent-cadence-sdk/package.json");
    let cursor = path.dirname(sdkEntry);
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(cursor, "node_modules");
      if (fs.existsSync(path.join(candidate, pkgName))) {
        return canonicalizePathForPermission(candidate);
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return null;
  }

  private syncSdkRuntime(): void {
    const sdkPkgJson = require.resolve("agent-cadence-sdk/package.json");
    const sdkSrcRoot = path.dirname(sdkPkgJson);
    fs.rmSync(this.sdkRuntimePkgDir, { recursive: true, force: true });
    fs.mkdirSync(this.sdkRuntimePkgDir, { recursive: true });
    fs.copyFileSync(
      path.join(sdkSrcRoot, "package.json"),
      path.join(this.sdkRuntimePkgDir, "package.json")
    );
    const distSrc = path.join(sdkSrcRoot, "dist");
    if (fs.existsSync(distSrc)) {
      copyDirRecursive(distSrc, path.join(this.sdkRuntimePkgDir, "dist"));
    }

    if (this.workspaceNodeModulesDir && fs.existsSync(this.workspaceNodeModulesDir)) {
      const runtimeNm = path.join(this.runtimeDir, "node_modules");
      fs.mkdirSync(runtimeNm, { recursive: true });
      for (const entry of fs.readdirSync(this.workspaceNodeModulesDir)) {
        if (
          entry === "@agent-cadence" ||
          entry === "@agents-clock" ||
          entry.startsWith("agent-cadence") ||
          entry.startsWith(".")
        ) {
          continue;
        }
        const target = path.join(this.workspaceNodeModulesDir, entry);
        const linkPath = path.join(runtimeNm, entry);
        try {
          if (!fs.existsSync(linkPath)) {
            fs.symlinkSync(target, linkPath, "dir");
          }
        } catch {
          // Ignore symlink race
        }
      }
    }
  }

  private loadInstalledFromDb(): void {
    const rows = this.db
      .prepare("SELECT * FROM installed_extensions ORDER BY installed_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const rec = this.mapExtensionRow(r);
      if (rec.enabled) {
        this.registerContributions(rec.manifest);
      }
    }
  }

  private mapExtensionRow(row: Record<string, unknown>): InstalledExtensionRecord {
    return {
      id: String(row.id),
      manifest: JSON.parse(String(row.manifest_json)) as ExtensionManifest,
      installDir: String(row.install_dir),
      requestedCapabilities: JSON.parse(
        String(row.requested_capabilities_json)
      ) as CapabilitySpec,
      grantedCapabilities: JSON.parse(
        String(row.granted_capabilities_json)
      ) as CapabilitySpec,
      enabled: Number(row.enabled) === 1,
      installedAtMs: Number(row.installed_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  private registerContributions(manifest: ExtensionManifest): void {
    const c = manifest.contributions;
    for (const s of c.schemas ?? []) this.schemas.register(manifest.id, s);
    for (const t of c.triggers ?? [])
      this.triggerToExt.set(t.id, { extensionId: manifest.id, contrib: t });
    for (const a of c.actions ?? [])
      this.actionToExt.set(a.id, { extensionId: manifest.id, contrib: a });
    for (const n of c.notifiers ?? [])
      this.notifierToExt.set(n.id, { extensionId: manifest.id, contrib: n });
    for (const cs of c.contextSources ?? [])
      this.contextSourceToExt.set(cs.id, { extensionId: manifest.id, contrib: cs });
    for (const cmp of c.comparators ?? [])
      this.comparatorToExt.set(cmp.id, { extensionId: manifest.id, contrib: cmp });
    for (const tpl of c.templates ?? [])
      this.templateToExt.set(tpl.id, { extensionId: manifest.id, contrib: tpl });
    for (const panel of c.uiPanels ?? [])
      this.uiPanelToExt.set(panel.id, { extensionId: manifest.id, contrib: panel });
  }

  private unregisterContributions(extensionId: string): void {
    this.schemas.unregisterByExtension(extensionId);
    for (const map of [
      this.triggerToExt,
      this.actionToExt,
      this.notifierToExt,
      this.contextSourceToExt,
      this.comparatorToExt,
      this.templateToExt,
      this.uiPanelToExt,
    ] as Array<Map<string, { extensionId: string }>>) {
      for (const [k, v] of map) {
        if (v.extensionId === extensionId) map.delete(k);
      }
    }
  }

  async installExtension(
    sourceDir: string,
    opts?: {
      grantAllRequested?: boolean;
      grants?: Partial<CapabilitySpec>;
      actor?: string;
    }
  ): Promise<InstalledExtensionRecord> {
    const absSource = path.resolve(sourceDir);
    const manifestPath = path.join(absSource, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`No manifest.json found in "${absSource}"`);
    }
    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    const manifest = assertCompatibleManifest(rawManifest, CORE_EXTENSION_API_VERSION);

    if (manifest.entrypoint) {
      const entryFile = path.resolve(absSource, manifest.entrypoint);
      if (!fs.existsSync(entryFile)) {
        throw new Error(
          `Extension "${manifest.id}" entrypoint "${manifest.entrypoint}" not found at "${entryFile}"`
        );
      }
    }

    const installDir = path.join(this.extensionsRoot, manifest.id);
    fs.rmSync(installDir, { recursive: true, force: true });
    copyDirRecursive(absSource, installDir);

    const granted: CapabilitySpec = opts?.grantAllRequested
      ? mergeCapabilities({}, manifest.capabilities)
      : mergeCapabilities({}, opts?.grants ?? {});

    const nowMs = this.clock.nowMs();
    const existing = this.getExtension(manifest.id);
    if (existing) {
      await this.stopWorker(manifest.id);
      this.unregisterContributions(manifest.id);
    }

    this.db
      .prepare(
        `INSERT INTO installed_extensions (
          id, manifest_json, install_dir, requested_capabilities_json,
          granted_capabilities_json, enabled, installed_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          manifest_json = excluded.manifest_json,
          install_dir = excluded.install_dir,
          requested_capabilities_json = excluded.requested_capabilities_json,
          granted_capabilities_json = excluded.granted_capabilities_json,
          enabled = 1,
          updated_at_ms = excluded.updated_at_ms`
      )
      .run(
        manifest.id,
        JSON.stringify(manifest),
        installDir,
        JSON.stringify(manifest.capabilities),
        JSON.stringify(granted),
        existing?.installedAtMs ?? nowMs,
        nowMs
      );

    this.registerContributions(manifest);

    this.audit.append({
      category: "extension",
      action: "extension.installed",
      actor: opts?.actor ?? "user",
      extensionId: manifest.id,
      details: {
        version: manifest.version,
        coreApiVersion: manifest.coreApiVersion,
        requestedCapabilities: manifest.capabilities,
        grantedCapabilities: granted,
      },
    });
    this.events.emit("extension.installed", {
      extensionId: manifest.id,
      version: manifest.version,
      grantedCapabilities: granted,
    });

    return this.getExtension(manifest.id)!;
  }

  async uninstallExtension(extensionId: string, actor = "user"): Promise<boolean> {
    const existing = this.getExtension(extensionId);
    if (!existing) return false;

    await this.stopWorker(extensionId);
    this.unregisterContributions(extensionId);
    fs.rmSync(existing.installDir, { recursive: true, force: true });
    this.db.prepare("DELETE FROM installed_extensions WHERE id = ?").run(extensionId);

    this.audit.append({
      category: "extension",
      action: "extension.uninstalled",
      actor,
      extensionId,
      details: { version: existing.manifest.version },
    });
    this.events.emit("extension.uninstalled", { extensionId });
    return true;
  }

  async grantCapabilities(
    extensionId: string,
    grants: Partial<CapabilitySpec>,
    actor = "user"
  ): Promise<InstalledExtensionRecord> {
    const ext = this.getExtension(extensionId);
    if (!ext) throw new Error(`Extension "${extensionId}" is not installed`);

    const updated = mergeCapabilities(ext.grantedCapabilities, grants);
    const nowMs = this.clock.nowMs();
    this.db
      .prepare(
        "UPDATE installed_extensions SET granted_capabilities_json = ?, updated_at_ms = ? WHERE id = ?"
      )
      .run(JSON.stringify(updated), nowMs, extensionId);

    // Restart worker so Node --permission flags reflect new grants immediately
    await this.stopWorker(extensionId);

    this.audit.append({
      category: "extension",
      action: "extension.capabilities_granted",
      actor,
      extensionId,
      details: { grants, resultingCapabilities: updated },
    });
    return this.getExtension(extensionId)!;
  }

  async revokeCapabilities(
    extensionId: string,
    revocations: Partial<CapabilitySpec>,
    actor = "user"
  ): Promise<InstalledExtensionRecord> {
    const ext = this.getExtension(extensionId);
    if (!ext) throw new Error(`Extension "${extensionId}" is not installed`);

    const updated = subtractCapabilities(ext.grantedCapabilities, revocations);
    const nowMs = this.clock.nowMs();
    this.db
      .prepare(
        "UPDATE installed_extensions SET granted_capabilities_json = ?, updated_at_ms = ? WHERE id = ?"
      )
      .run(JSON.stringify(updated), nowMs, extensionId);

    // Immediately terminate running worker so revoked capabilities vanish
    await this.stopWorker(extensionId);

    this.audit.append({
      category: "extension",
      action: "extension.capabilities_revoked",
      actor,
      extensionId,
      details: { revocations, resultingCapabilities: updated },
    });
    return this.getExtension(extensionId)!;
  }

  getExtension(extensionId: string): InstalledExtensionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM installed_extensions WHERE id = ?")
      .get(extensionId) as Record<string, unknown> | undefined;
    return row ? this.mapExtensionRow(row) : null;
  }

  listExtensions(): InstalledExtensionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM installed_extensions ORDER BY installed_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExtensionRow(r));
  }

  listTemplates(): Array<TemplateContribution & { extensionId: string }> {
    return [...this.templateToExt.values()].map((v) => ({
      ...v.contrib,
      extensionId: v.extensionId,
    }));
  }

  getTemplate(templateId: string): (TemplateContribution & { extensionId: string }) | null {
    const entry = this.templateToExt.get(templateId);
    return entry ? { ...entry.contrib, extensionId: entry.extensionId } : null;
  }

  getActionContribution(
    actionId: string
  ): { extensionId: string; contrib: ActionContribution } | null {
    return this.actionToExt.get(actionId) ?? null;
  }

  getTriggerContribution(
    triggerId: string
  ): { extensionId: string; contrib: TriggerContribution } | null {
    return this.triggerToExt.get(triggerId) ?? null;
  }

  listUiPanelsForTask(
    task: TaskSummaryView,
    bundleSchemaIds: string[]
  ): Array<{ extensionId: string; contrib: UiPanelContribution }> {
    const out: Array<{ extensionId: string; contrib: UiPanelContribution }> = [];
    const tagAndSchemaSet = new Set([...task.tags, ...bundleSchemaIds]);
    for (const entry of this.uiPanelToExt.values()) {
      const filters = entry.contrib.matchTagsOrSchemas ?? [];
      if (filters.length === 0 || filters.some((f) => tagAndSchemaSet.has(f))) {
        out.push(entry);
      }
    }
    return out;
  }

  listReadOnlyAiTools(allowedExtensionIds?: string[]): Array<{
    fullName: string;
    extensionId: string;
    action: ActionContribution;
  }> {
    const allowedSet = allowedExtensionIds ? new Set(allowedExtensionIds) : null;
    const tools: Array<{
      fullName: string;
      extensionId: string;
      action: ActionContribution;
    }> = [];
    for (const { extensionId, contrib } of this.actionToExt.values()) {
      if (contrib.hasOutsideEffects) continue;
      if (!contrib.exposeAsAiTool) continue;
      if (allowedSet && !allowedSet.has(extensionId)) continue;
      tools.push({
        fullName: `${extensionId}__${contrib.id}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
        extensionId,
        action: contrib,
      });
    }
    return tools;
  }

  private recordViolation(
    extensionId: string,
    capability: string,
    target: string,
    message: string
  ): void {
    this.audit.append({
      category: "extension",
      action: "extension.violation",
      actor: `extension:${extensionId}`,
      extensionId,
      details: { capability, target, message },
    });
    this.events.emit("extension.violation", {
      extensionId,
      capability,
      target,
      message,
    });
  }

  private recordFault(
    extensionId: string,
    reason: string,
    details: Record<string, unknown>
  ): void {
    this.audit.append({
      category: "extension",
      action: "extension.fault",
      actor: "extension-supervisor",
      extensionId,
      details: { reason, ...details },
    });
    this.events.emit("extension.fault", {
      extensionId,
      reason,
      ...details,
    });
  }

  private async ensureWorker(extensionId: string): Promise<WorkerState> {
    const existing = this.workers.get(extensionId);
    if (existing && existing.child.connected && !existing.child.killed) {
      return existing;
    }

    const ext = this.getExtension(extensionId);
    if (!ext) throw new Error(`Extension "${extensionId}" is not installed`);
    if (!ext.enabled) throw new Error(`Extension "${extensionId}" is disabled`);
    if (!ext.manifest.entrypoint) {
      throw new Error(`Extension "${extensionId}" has no entrypoint (template-only)`);
    }

    const granted = ext.grantedCapabilities;
    const canonExtDir = canonicalizePathForPermission(ext.installDir);
    const canonSdkNodeModules = canonicalizePathForPermission(
      path.join(this.runtimeDir, "node_modules")
    );
    const canonEntrypoint = canonicalizePathForPermission(
      path.join(ext.installDir, ext.manifest.entrypoint)
    );
    const bootstrapPath = canonicalizePathForPermission(
      path.join(this.sdkRuntimePkgDir, "dist", "sandbox", "worker-bootstrap.js")
    );
    const netPreloadPath = canonicalizePathForPermission(
      path.join(this.sdkRuntimePkgDir, "dist", "sandbox", "net-guard-preload.js")
    );

    const readAllow = new Set<string>([
      ...expandPermissionPaths(canonExtDir),
      ...expandPermissionPaths(canonSdkNodeModules),
    ]);
    if (this.workspaceNodeModulesDir) {
      for (const p of expandPermissionPaths(this.workspaceNodeModulesDir)) {
        readAllow.add(p);
      }
    }
    for (const rPath of granted.filesystem?.read ?? []) {
      for (const p of expandPermissionPaths(rPath)) readAllow.add(p);
    }

    const writeAllow = new Set<string>();
    for (const wPath of granted.filesystem?.write ?? []) {
      for (const p of expandPermissionPaths(wPath)) {
        writeAllow.add(p);
        readAllow.add(p);
      }
    }

    const nodeArgs: string[] = ["--permission"];
    for (const rp of readAllow) {
      nodeArgs.push(`--allow-fs-read=${rp}`);
    }
    for (const wp of writeAllow) {
      nodeArgs.push(`--allow-fs-write=${wp}`);
    }

    const grantedNet = granted.network ?? [];
    if (grantedNet.length > 0) {
      nodeArgs.push("--allow-net");
      nodeArgs.push(`--import=${pathToFileURL(netPreloadPath).href}`);
    }

    nodeArgs.push(bootstrapPath, canonEntrypoint);

    const childEnv: Record<string, string> = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: canonExtDir,
      TZ: process.env.TZ || "UTC",
      AGENTS_CLOCK_EXT_ID: extensionId,
      AGENTS_CLOCK_TEST_MODE: process.env.AGENTS_CLOCK_TEST_MODE ?? "1",
    };
    if (process.env.AGENTS_CLOCK_NATIVE_DESKTOP_ALERTS) {
      childEnv.AGENTS_CLOCK_NATIVE_DESKTOP_ALERTS =
        process.env.AGENTS_CLOCK_NATIVE_DESKTOP_ALERTS;
    }
    if (grantedNet.length > 0) {
      childEnv.AGENTS_CLOCK_GRANTED_NET = JSON.stringify(grantedNet);
    }

    const child = spawn(process.execPath, nodeArgs, {
      cwd: canonExtDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });

    const workerState: WorkerState = {
      extensionId,
      child,
      pending: new Map(),
      stderrTail: "",
    };
    this.workers.set(extensionId, workerState);

    child.stderr?.on("data", (chunk: Buffer) => {
      workerState.stderrTail = (workerState.stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    child.on("message", (msg: unknown) => {
      void this.handleWorkerMessage(workerState, msg);
    });

    child.on("exit", (code, signal) => {
      const current = this.workers.get(extensionId);
      if (current === workerState) {
        this.workers.delete(extensionId);
      }
      const err = new ExtensionCrashedError(
        extensionId,
        `Worker exited unexpectedly (code=${code}, signal=${signal})${workerState.stderrTail ? `: ${workerState.stderrTail.trim()}` : ""}`
      );
      if (workerState.pending.size > 0) {
        this.recordFault(extensionId, "crash", {
          exitCode: code,
          signal,
          stderr: workerState.stderrTail.slice(-500),
        });
      }
      for (const [id, entry] of workerState.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
        workerState.pending.delete(id);
      }
      try {
        this.callbacks.onWorkerStopped?.(extensionId);
      } catch {
        // Ignore callback failure
      }
    });

    await this.sendRpc(
      workerState,
      "worker.handshake",
      {
        extensionId,
        coreApiVersion: CORE_EXTENSION_API_VERSION,
        grantedCapabilities: granted,
        dataSinkDir: this.dataSinkDir,
      },
      5000
    );

    return workerState;
  }

  private async handleWorkerMessage(worker: WorkerState, msg: unknown): Promise<void> {
    if (isJsonRpcResponse(msg)) {
      const entry = worker.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      worker.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(this.redactor.redactString(msg.error.message)) as Error & {
          code?: unknown;
        };
        err.code = msg.error.data?.code ?? msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (isJsonRpcNotification(msg)) {
      if (msg.method === "core.log") {
        const params = msg.params ?? {};
        this.audit.append({
          category: "extension",
          action: "extension.log",
          actor: `extension:${worker.extensionId}`,
          extensionId: worker.extensionId,
          details: {
            level: params.level ?? "info",
            message: String(params.message ?? ""),
            meta: params.meta ?? {},
          },
        });
      } else if (msg.method === "core.reportViolation") {
        const p = msg.params ?? {};
        this.recordViolation(
          worker.extensionId,
          String(p.capability ?? "unknown"),
          String(p.target ?? "unknown"),
          String(p.message ?? "Capability violation")
        );
      }
      return;
    }

    if (isJsonRpcRequest(msg)) {
      let result: unknown;
      let errPayload: { code: number; message: string; data?: Record<string, unknown> } | undefined;
      try {
        result = await this.handleCoreApiCall(
          worker.extensionId,
          msg.method,
          msg.params ?? {}
        );
      } catch (err) {
        const e = err as Error & { code?: string };
        errPayload = {
          code: -32000,
          message: this.redactor.redactString(e.message),
          data: { code: e.code },
        };
      }
      if (worker.child.connected) {
        worker.child.send({
          jsonrpc: "2.0",
          id: msg.id,
          ...(errPayload ? { error: errPayload } : { result }),
        });
      }
    }
  }

  private async handleCoreApiCall(
    extensionId: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const ext = this.getExtension(extensionId);
    if (!ext) throw new Error(`Extension "${extensionId}" not installed`);

    switch (method) {
      case "core.emitTrigger": {
        const triggerId = String(params.triggerId ?? "");
        const owner = this.triggerToExt.get(triggerId);
        if (!owner || owner.extensionId !== extensionId) {
          this.recordViolation(
            extensionId,
            "trigger",
            triggerId,
            `Extension "${extensionId}" attempted to emit unowned trigger "${triggerId}"`
          );
          throw new CapabilityDeniedError(
            `Trigger "${triggerId}" is not owned by "${extensionId}"`
          );
        }
        return await this.callbacks.onTriggerEmitted({
          extensionId,
          triggerId,
          payload: (params.payload as Record<string, unknown>) ?? {},
          idempotencyKey:
            typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined,
        });
      }

      case "core.resolveGrantedSecret": {
        const handleName = String(params.handleName ?? "");
        const grantedSecrets = ext.grantedCapabilities.secrets ?? [];
        if (!grantedSecrets.includes(handleName)) {
          this.recordViolation(
            extensionId,
            "secrets",
            handleName,
            `Extension "${extensionId}" attempted to resolve ungranted secret "${handleName}"`
          );
          throw new CapabilityDeniedError(
            `Secret handle "${handleName}" is not granted to "${extensionId}"`
          );
        }
        const val = this.secrets.getSecret(handleName);
        if (val === null) {
          throw new Error(`Secret "${handleName}" does not exist in secret store`);
        }
        this.redactor.register(handleName, val);
        return { value: val };
      }

      case "core.checkBrowserProfile": {
        const profile = String(params.profile ?? "default");
        const grantedProfiles = ext.grantedCapabilities.browserProfiles ?? [];
        if (!grantedProfiles.includes(profile)) {
          this.recordViolation(
            extensionId,
            "browserProfiles",
            profile,
            `Browser profile "${profile}" is not granted to "${extensionId}"`
          );
          throw new CapabilityDeniedError(
            `Browser profile "${profile}" is not granted to "${extensionId}"`
          );
        }
        return { allowed: true };
      }

      case "core.listTasks": {
        return this.callbacks.listTasks(
          params as { tag?: string; state?: string }
        );
      }

      case "core.getTask": {
        return this.callbacks.getTask(String(params.taskId ?? ""));
      }

      case "core.reportViolation": {
        this.recordViolation(
          extensionId,
          String(params.capability ?? "unknown"),
          String(params.target ?? "unknown"),
          String(params.message ?? "Capability violation")
        );
        return { recorded: true };
      }

      case "core.deliverDesktopAlert": {
        const hasNotifierContrib = (ext.manifest.contributions.notifiers ?? []).length > 0;
        if (!hasNotifierContrib) {
          this.recordViolation(
            extensionId,
            "notifier",
            "core.deliverDesktopAlert",
            `Extension "${extensionId}" called deliverDesktopAlert without contributing any notifier`
          );
          throw new CapabilityDeniedError(
            `Extension "${extensionId}" does not contribute a notifier`
          );
        }

        const nativeEnabled =
          process.env.AGENTS_CLOCK_NATIVE_DESKTOP_ALERTS === "1" &&
          process.env.AGENTS_CLOCK_TEST_MODE !== "1" &&
          process.platform === "darwin";

        if (!nativeEnabled) {
          return { executedNative: false };
        }

        const kind = params.kind === "alarm" ? "alarm" : "notification";
        const title = this.redactor.redactString(String(params.title ?? "Agents Clock"));
        const subtitle = this.redactor.redactString(String(params.subtitle ?? ""));
        const body = this.redactor.redactString(String(params.body ?? ""));

        if (kind === "alarm") {
          const soundFile =
            typeof params.soundFile === "string" && params.soundFile.endsWith(".aiff")
              ? params.soundFile
              : "/System/Library/Sounds/Sosumi.aiff";
          await new Promise<void>((resolve) => {
            execFile(
              "/usr/bin/afplay",
              [soundFile],
              { timeout: 5000 },
              () => resolve()
            );
          });
        }

        await new Promise<void>((resolve) => {
          execFile(
            "/usr/bin/osascript",
            [
              "-e",
              "on run argv",
              "-e",
              "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
              "-e",
              "end run",
              body,
              title,
              subtitle,
            ],
            { timeout: 5000 },
            () => resolve()
          );
        });

        return { executedNative: true };
      }

      default:
        throw new Error(`Unknown core API method "${method}"`);
    }
  }

  private sendRpc(
    worker: WorkerState,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (!worker.child.connected) {
      return Promise.reject(
        new ExtensionCrashedError(worker.extensionId, "Worker IPC is not connected")
      );
    }

    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.pending.delete(id);
        this.recordFault(worker.extensionId, "hang_timeout", {
          method,
          timeoutMs,
        });
        try {
          worker.child.kill("SIGKILL");
        } catch {
          // Ignore kill error
        }
        if (this.workers.get(worker.extensionId) === worker) {
          this.workers.delete(worker.extensionId);
        }
        reject(new ExtensionHangTimeoutError(worker.extensionId, method, timeoutMs));
      }, timeoutMs);

      worker.pending.set(id, { resolve, reject, timer });
      const req: JsonRpcRequest = {
        jsonrpc: "2.0",
        id,
        method,
        params,
      };
      worker.child.send(req);
    });
  }

  async pingWorker(extensionId: string, timeoutMs = 2000): Promise<boolean> {
    const worker = await this.ensureWorker(extensionId);
    const res = (await this.sendRpc(worker, "worker.ping", {}, timeoutMs)) as {
      ok?: boolean;
    };
    return Boolean(res?.ok);
  }

  async resolveContextSource(
    sourceId: string,
    params: {
      taskId: string;
      runId: string;
      config: Record<string, unknown>;
      bundle: ContextBundleView;
      nowIso: string;
      timezone: string;
    },
    timeoutMs?: number
  ): Promise<ContextSourceOutput> {
    const entry = this.contextSourceToExt.get(sourceId);
    if (!entry) throw new Error(`Unknown context source "${sourceId}"`);
    const ext = this.getExtension(entry.extensionId);
    if (!ext) throw new Error(`Extension "${entry.extensionId}" not installed`);

    if (typeof params.config.profile === "string") {
      const allowed = ext.grantedCapabilities.browserProfiles ?? [];
      if (!allowed.includes(params.config.profile)) {
        this.recordViolation(
          ext.id,
          "browserProfiles",
          params.config.profile,
          `Browser profile "${params.config.profile}" not granted`
        );
        throw new CapabilityDeniedError(
          `Browser profile "${params.config.profile}" is not granted to "${ext.id}"`
        );
      }
    }

    const worker = await this.ensureWorker(entry.extensionId);
    const out = (await this.sendRpc(
      worker,
      "contextSource.resolve",
      { sourceId, ...params },
      timeoutMs ?? this.defaultRpcTimeoutMs
    )) as ContextSourceOutput;
    return this.redactor.redactValue(out);
  }

  async evaluateComparator(
    comparatorId: string,
    params: {
      taskId: string;
      runId: string;
      config: Record<string, unknown>;
      bundle: ContextBundleView;
      nowIso: string;
      timezone: string;
    },
    timeoutMs?: number
  ): Promise<StepResult> {
    const entry = this.comparatorToExt.get(comparatorId);
    if (!entry) throw new Error(`Unknown comparator "${comparatorId}"`);
    const worker = await this.ensureWorker(entry.extensionId);
    const out = (await this.sendRpc(
      worker,
      "comparator.evaluate",
      { comparatorId, ...params },
      timeoutMs ?? this.defaultRpcTimeoutMs
    )) as StepResult;
    return this.redactor.redactValue(out);
  }

  /**
   * Executes an extension action with double-locked approval enforcement:
   * Any action declared `hasOutsideEffects: true` MUST present an unconsumed,
   * input-hash-matched approval record backed by `audit_log`.
   */
  async invokeAction(
    actionId: string,
    params: {
      taskId: string;
      runId: string;
      input: Record<string, unknown>;
      bundle: ContextBundleView;
      nowIso: string;
      timezone: string;
    },
    approvalProof?: ApprovalAuthProof,
    timeoutMs?: number
  ): Promise<StepResult> {
    const entry = this.actionToExt.get(actionId);
    if (!entry) throw new Error(`Unknown action "${actionId}"`);

    const ext = this.getExtension(entry.extensionId);
    if (!ext) throw new Error(`Extension "${entry.extensionId}" not installed`);

    if (entry.contrib.hasOutsideEffects) {
      if (!ext.grantedCapabilities.outsideEffects) {
        this.recordViolation(
          ext.id,
          "outsideEffects",
          actionId,
          `Extension "${ext.id}" lacks granted outsideEffects capability for "${actionId}"`
        );
        throw new CapabilityDeniedError(
          `Extension "${ext.id}" does not have outsideEffects capability granted`
        );
      }

      if (!approvalProof?.proposalId || !approvalProof?.approvalId) {
        this.recordViolation(
          ext.id,
          "approval",
          actionId,
          `Blocked unapproved outside-effect action "${actionId}"`
        );
        throw new ApprovalRequiredError(
          `Action "${actionId}" has outside effects and cannot run without human approval`
        );
      }

      const expectedHash = sha256(canonicalJson(params.input));
      const verified = this.db.transaction((): boolean => {
        const row = this.db
          .prepare(
            `SELECT a.id AS approval_id, a.decision, a.consumed_at_ms, a.input_sha256 AS approval_hash,
                    p.action_id, p.input_sha256 AS proposal_hash
             FROM approvals a
             JOIN proposed_actions p ON p.id = a.proposal_id
             WHERE a.id = ? AND a.proposal_id = ?`
          )
          .get(approvalProof.approvalId, approvalProof.proposalId) as
          | {
              approval_id: string;
              decision: string;
              consumed_at_ms: number | null;
              approval_hash: string;
              action_id: string;
              proposal_hash: string;
            }
          | undefined;

        if (!row) return false;
        if (row.decision !== "approved") return false;
        if (row.consumed_at_ms !== null) return false;
        if (row.action_id !== actionId) return false;
        if (row.approval_hash !== expectedHash || row.proposal_hash !== expectedHash) {
          return false;
        }

        const auditRow = this.db
          .prepare(
            "SELECT 1 FROM audit_log WHERE action = 'approval.granted' AND proposal_id = ? LIMIT 1"
          )
          .get(approvalProof.proposalId);
        if (!auditRow) return false;

        this.db
          .prepare("UPDATE approvals SET consumed_at_ms = ? WHERE id = ?")
          .run(this.clock.nowMs(), approvalProof.approvalId);
        return true;
      })();

      if (!verified) {
        this.recordViolation(
          ext.id,
          "approval",
          actionId,
          `Approval verification failed for "${actionId}" (proposal=${approvalProof.proposalId})`
        );
        throw new ApprovalRequiredError(
          `Invalid, consumed, or hash-mismatched approval for "${actionId}"`
        );
      }
    }

    const worker = await this.ensureWorker(entry.extensionId);
    const res = (await this.sendRpc(
      worker,
      "action.execute",
      { actionId, ...params, approvalProof },
      timeoutMs ?? this.defaultRpcTimeoutMs
    )) as StepResult;
    return this.redactor.redactValue(res);
  }

  async invokeNotifier(
    notifierId: string,
    payload: NotifierPayload,
    timeoutMs?: number
  ): Promise<NotifierDeliveryReceipt> {
    const entry = this.notifierToExt.get(notifierId);
    if (!entry) throw new Error(`Unknown notifier "${notifierId}"`);
    const worker = await this.ensureWorker(entry.extensionId);
    return (await this.sendRpc(
      worker,
      "notifier.deliver",
      { notifierId, payload: this.redactor.redactValue(payload) },
      timeoutMs ?? this.defaultRpcTimeoutMs
    )) as NotifierDeliveryReceipt;
  }

  async ingestTrigger(
    triggerId: string,
    params: {
      payload: Record<string, unknown>;
      headers?: Record<string, string>;
      rawBody?: string;
    },
    timeoutMs?: number
  ): Promise<{ matched: boolean; payload?: Record<string, unknown>; idempotencyKey?: string }> {
    const entry = this.triggerToExt.get(triggerId);
    if (!entry) throw new Error(`Unknown trigger "${triggerId}"`);
    const worker = await this.ensureWorker(entry.extensionId);
    return (await this.sendRpc(
      worker,
      "trigger.ingest",
      { triggerId, ...params },
      timeoutMs ?? this.defaultRpcTimeoutMs
    )) as { matched: boolean; payload?: Record<string, unknown>; idempotencyKey?: string };
  }

  async startTrigger(
    triggerId: string,
    taskId: string,
    config: Record<string, unknown>
  ): Promise<void> {
    const entry = this.triggerToExt.get(triggerId);
    if (!entry) throw new Error(`Unknown trigger "${triggerId}"`);
    const worker = await this.ensureWorker(entry.extensionId);
    await this.sendRpc(
      worker,
      "trigger.start",
      { triggerId, taskId, config },
      this.defaultRpcTimeoutMs
    );
  }

  async renderUiPanel(
    panelId: string,
    params: {
      task?: TaskSummaryView;
      bundle?: ContextBundleView;
      allTasks?: TaskSummaryView[];
      nowIso: string;
    }
  ): Promise<UiPanelView> {
    const entry = this.uiPanelToExt.get(panelId);
    if (!entry) throw new Error(`Unknown UI panel "${panelId}"`);
    const worker = await this.ensureWorker(entry.extensionId);
    return (await this.sendRpc(
      worker,
      "uiPanel.render",
      { panelId, ...params },
      this.defaultRpcTimeoutMs
    )) as UiPanelView;
  }

  async forwardEventToSubscribedExtensions(event: CoreEventEnvelope): Promise<void> {
    const exts = this.listExtensions();
    for (const ext of exts) {
      if (!ext.enabled || !ext.manifest.entrypoint) continue;
      const grantedEvents = ext.grantedCapabilities.events ?? [];
      if (grantedEvents.includes("*") || grantedEvents.includes(event.type)) {
        try {
          const worker = await this.ensureWorker(ext.id);
          await this.sendRpc(worker, "event.notify", { event }, 2000);
        } catch {
          // Do not fail core event emission if an extension fails to receive
        }
      }
    }
  }

  async stopWorker(extensionId: string): Promise<void> {
    const worker = this.workers.get(extensionId);
    if (!worker) return;
    this.workers.delete(extensionId);
    try {
      this.callbacks.onWorkerStopped?.(extensionId);
    } catch {
      // Ignore
    }
    for (const [id, entry] of worker.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Worker stopped"));
      worker.pending.delete(id);
    }
    try {
      if (worker.child.connected) {
        await Promise.race([
          new Promise<void>((resolve) => {
            worker.child.once("exit", () => resolve());
            try {
              worker.child.send({
                jsonrpc: "2.0",
                id: crypto.randomUUID(),
                method: "worker.shutdown",
                params: {},
              });
            } catch {
              resolve();
            }
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 400)),
        ]);
      }
    } finally {
      if (!worker.child.killed && worker.child.exitCode === null) {
        worker.child.kill("SIGKILL");
      }
    }
  }

  async shutdownAllWorkers(): Promise<void> {
    await Promise.all([...this.workers.keys()].map((id) => this.stopWorker(id)));
  }
}
