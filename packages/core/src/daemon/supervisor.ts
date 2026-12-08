import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CoreService } from "../core-service.js";
import { HttpApiServer } from "../api/http-server.js";

export interface DaemonInfo {
  pid: number;
  instanceId: string;
  host: string;
  port: number;
  baseUrl: string;
  startedAt: string;
}

export class DaemonAlreadyRunningError extends Error {
  public readonly code = "ERR_DAEMON_ALREADY_RUNNING";
  constructor(
    public readonly existingPid: number,
    public readonly baseUrl: string
  ) {
    super(
      `Another agents-clock daemon is already running (pid=${existingPid}, url=${baseUrl})`
    );
    this.name = "DaemonAlreadyRunningError";
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists under another owner; ESRCH means dead
    return code === "EPERM";
  }
}

export async function inspectExistingDaemon(
  corePrivateDir: string
): Promise<{ status: "none" | "alive" | "stale"; info?: DaemonInfo }> {
  const infoPath = path.join(corePrivateDir, "daemon.json");
  const lockPath = path.join(corePrivateDir, "daemon.lock");

  if (!fs.existsSync(infoPath) && !fs.existsSync(lockPath)) {
    return { status: "none" };
  }

  let info: DaemonInfo | undefined;
  if (fs.existsSync(infoPath)) {
    try {
      info = JSON.parse(fs.readFileSync(infoPath, "utf8")) as DaemonInfo;
    } catch {
      return { status: "stale" };
    }
  } else if (fs.existsSync(lockPath)) {
    try {
      const lockObj = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        pid: number;
        instanceId?: string;
        startedAt?: string;
      };
      if (!isPidAlive(lockObj.pid)) {
        return {
          status: "stale",
          info: {
            pid: lockObj.pid,
            instanceId: lockObj.instanceId ?? "",
            host: "127.0.0.1",
            port: 0,
            baseUrl: "",
            startedAt: lockObj.startedAt ?? "",
          },
        };
      }
      // Process exists while lock is held (startup in progress)
      return {
        status: "alive",
        info: {
          pid: lockObj.pid,
          instanceId: lockObj.instanceId ?? "",
          host: "127.0.0.1",
          port: 0,
          baseUrl: "",
          startedAt: lockObj.startedAt ?? "",
        },
      };
    } catch {
      return { status: "stale" };
    }
  }

  if (!info || !isPidAlive(info.pid)) {
    return { status: "stale", info };
  }

  if (info.baseUrl) {
    try {
      const res = await fetch(`${info.baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(600),
      });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean; pid?: number };
        if (body.ok && (!body.pid || body.pid === info.pid)) {
          return { status: "alive", info };
        }
      }
    } catch {
      return { status: "stale", info };
    }
  }

  return { status: "stale", info };
}

export class DaemonSupervisor {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private lastWallMs = 0;
  private readonly instanceId = crypto.randomUUID();
  private readonly infoPath: string;
  private readonly lockPath: string;
  public readonly httpServer: HttpApiServer;
  private readonly tickIntervalMs: number;

  constructor(
    public readonly core: CoreService,
    opts?: {
      port?: number;
      host?: string;
      tickIntervalMs?: number;
      uiAssetsDir?: string;
    }
  ) {
    this.infoPath = path.join(this.core.corePrivateDir, "daemon.json");
    this.lockPath = path.join(this.core.corePrivateDir, "daemon.lock");
    this.httpServer = new HttpApiServer(this.core, {
      port: opts?.port ?? 4873,
      host: opts?.host ?? "127.0.0.1",
      uiAssetsDir: opts?.uiAssetsDir,
    });
    this.tickIntervalMs = opts?.tickIntervalMs ?? 1000;
  }

  async start(): Promise<DaemonInfo> {
    if (this.running) {
      return this.readDaemonInfo()!;
    }

    fs.mkdirSync(this.core.corePrivateDir, { recursive: true, mode: 0o700 });

    const existing = await inspectExistingDaemon(this.core.corePrivateDir);
    if (existing.status === "alive" && existing.info) {
      throw new DaemonAlreadyRunningError(existing.info.pid, existing.info.baseUrl);
    }

    if (existing.status === "stale") {
      try {
        if (fs.existsSync(this.infoPath)) fs.unlinkSync(this.infoPath);
      } catch {
        // Ignore
      }
      try {
        if (fs.existsSync(this.lockPath)) fs.unlinkSync(this.lockPath);
      } catch {
        // Ignore
      }
      this.core.audit.append({
        category: "daemon",
        action: "daemon.recovered_stale_lock",
        actor: "daemon",
        details: {
          stalePid: existing.info?.pid ?? null,
          staleStartedAt: existing.info?.startedAt ?? null,
        },
      });
    }

    // Acquire exclusive atomic lock before mutating recovery state
    try {
      const fd = fs.openSync(
        this.lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      fs.writeSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          instanceId: this.instanceId,
          startedAt: this.core.clock.nowIso(),
        })
      );
      fs.closeSync(fd);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EEXIST") {
        const raceInfo = await inspectExistingDaemon(this.core.corePrivateDir);
        throw new DaemonAlreadyRunningError(
          raceInfo.info?.pid ?? 0,
          raceInfo.info?.baseUrl ?? ""
        );
      }
      throw err;
    }

    this.running = true;

    try {
      // Recover interrupted runs/proposals/tasks and catch up missed schedules
      const recovery = await this.core.recoverAndTick();
      if (recovery.missedGapMs > this.tickIntervalMs * 3) {
        this.core.audit.append({
          category: "daemon",
          action: "daemon.started_after_downtime",
          actor: "daemon",
          details: {
            missedGapMs: recovery.missedGapMs,
            requeuedInterrupted: recovery.requeuedInterrupted,
            poisonPillAborted: recovery.poisonPillAborted,
            reconciledTasks: recovery.reconciledTasks,
            interruptedProposals: recovery.interruptedProposals,
            caughtUpRuns: recovery.enqueued,
          },
        });
      }

      const address = await this.httpServer.start();
      const info: DaemonInfo = {
        pid: process.pid,
        instanceId: this.instanceId,
        host: address.host,
        port: address.port,
        baseUrl: `http://${address.host}:${address.port}`,
        startedAt: this.core.clock.nowIso(),
      };
      fs.writeFileSync(this.infoPath, JSON.stringify(info, null, 2), { mode: 0o600 });

      this.lastWallMs = this.core.clock.nowMs();
      this.timer = setInterval(() => {
        void this.onTick();
      }, this.tickIntervalMs);

      return info;
    } catch (err) {
      this.running = false;
      this.releaseLocksIfOwned();
      throw err;
    }
  }

  private async onTick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      const nowMs = this.core.clock.nowMs();
      const elapsed = nowMs - this.lastWallMs;
      if (elapsed > Math.max(5000, this.tickIntervalMs * 5)) {
        this.core.audit.append({
          category: "daemon",
          action: "daemon.wake_from_sleep",
          actor: "daemon",
          details: { sleepGapMs: elapsed },
        });
        this.core.events.emit("daemon.wake_from_sleep", { sleepGapMs: elapsed });
      }
      this.lastWallMs = nowMs;
      await this.core.tick();
    } finally {
      this.ticking = false;
    }
  }

  readDaemonInfo(): DaemonInfo | null {
    if (!fs.existsSync(this.infoPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.infoPath, "utf8")) as DaemonInfo;
    } catch {
      return null;
    }
  }

  private releaseLocksIfOwned(): void {
    try {
      if (fs.existsSync(this.infoPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.infoPath, "utf8")) as Partial<DaemonInfo>;
        if (!parsed.instanceId || parsed.instanceId === this.instanceId) {
          fs.unlinkSync(this.infoPath);
        }
      }
    } catch {
      // Ignore cleanup race
    }
    try {
      if (fs.existsSync(this.lockPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.lockPath, "utf8")) as {
          instanceId?: string;
        };
        if (!parsed.instanceId || parsed.instanceId === this.instanceId) {
          fs.unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Ignore cleanup race
    }
  }

  async stop(opts?: { drainTimeoutMs?: number }): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.ticking) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await this.httpServer.stop();
    await this.core.close({ drainTimeoutMs: opts?.drainTimeoutMs ?? 5000 });
    this.releaseLocksIfOwned();
  }
}
