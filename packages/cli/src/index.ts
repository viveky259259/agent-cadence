#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { CapabilitySpec } from "agent-cadence-sdk";
import {
  CoreService,
  DaemonInfo,
  DaemonSupervisor,
  generateLaunchdPlist,
  inspectExistingDaemon,
} from "agent-cadence-core";
import { getUiAssetsDir } from "agent-cadence-ui";

function defaultDataDir(): string {
  return (
    process.env.AGENT_CADENCE_DATA_DIR ||
    process.env.AGENTS_CLOCK_DATA_DIR ||
    path.join(os.homedir(), ".agent-cadence")
  );
}

function collectList(val: string, prev: string[]): string[] {
  return [...prev, val];
}

function parseKeyValues(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of pairs) {
    const eq = item.indexOf("=");
    if (eq === -1) {
      throw new Error(`Expected key=value, got "${item}"`);
    }
    const key = item.slice(0, eq).trim();
    const rawVal = item.slice(eq + 1).trim();
    if (rawVal === "true") out[key] = true;
    else if (rawVal === "false") out[key] = false;
    else if (rawVal !== "" && !Number.isNaN(Number(rawVal))) out[key] = Number(rawVal);
    else out[key] = rawVal;
  }
  return out;
}

async function detectRunningDaemon(dataDir: string): Promise<DaemonInfo | null> {
  const res = await inspectExistingDaemon(path.join(path.resolve(dataDir), "core-private"));
  return res.status === "alive" && res.info?.baseUrl ? res.info : null;
}

async function apiJson<T = unknown>(
  baseUrl: string,
  route: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`${baseUrl}${route}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

async function withCore<T>(
  dataDir: string,
  fn: (core: CoreService) => Promise<T>
): Promise<T> {
  const core = new CoreService({ dataDir });
  try {
    return await fn(core);
  } finally {
    await core.close();
  }
}

function printOut(asJson: boolean, data: unknown, fallbackText?: string): void {
  if (asJson || !fallbackText) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(fallbackText);
  }
}

function parseCapabilitiesFlags(opts: {
  network: string[];
  fsRead: string[];
  fsWrite: string[];
  browserProfile: string[];
  secret: string[];
  outsideEffects?: boolean;
  event: string[];
}): Partial<CapabilitySpec> {
  const cap: Partial<CapabilitySpec> = {};
  if (opts.network.length > 0) cap.network = opts.network;
  if (opts.fsRead.length > 0 || opts.fsWrite.length > 0) {
    cap.filesystem = {
      ...(opts.fsRead.length > 0 ? { read: opts.fsRead } : {}),
      ...(opts.fsWrite.length > 0 ? { write: opts.fsWrite } : {}),
    };
  }
  if (opts.browserProfile.length > 0) cap.browserProfiles = opts.browserProfile;
  if (opts.secret.length > 0) cap.secrets = opts.secret;
  if (opts.outsideEffects) cap.outsideEffects = true;
  if (opts.event.length > 0) cap.events = opts.event;
  return cap;
}

export function buildCliProgram(): Command {
  const program = new Command();
  program
    .name("agent-cadence")
    .description("General local-first task-and-timing engine with pluggable use cases")
    .version("1.0.0")
    .option("--data-dir <dir>", "Data directory path", defaultDataDir())
    .option("--json", "Output JSON", false);

  const getOpts = () => program.opts<{ dataDir: string; json: boolean }>();

  // --- tasks ---
  const tasksCmd = program.command("tasks").description("Manage tasks");

  tasksCmd
    .command("add")
    .requiredOption("--title <title>", "Task title")
    .option("--schedule <expr>", "Natural language, cron, or RRULE schedule")
    .option("--timezone <tz>", "IANA timezone", "UTC")
    .option("--template <templateId>", "Instantiate from template")
    .option("--param <kv>", "Template parameter key=value", collectList, [])
    .option("--fact <kv>", "Initial context fact key=value", collectList, [])
    .option("--tag <tag>", "Task tag", collectList, [])
    .option("--after <taskId>", "Dependency task ID (runs after completion)", collectList, [])
    .option("--due-before <iso>", "Deadline timestamp (ISO)")
    .option("--countdown <mins>", "Countdown minutes before deadline", collectList, [])
    .action(async (cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const params = parseKeyValues(cmdOpts.param);
      const facts = parseKeyValues(cmdOpts.fact);
      const dependencies = (cmdOpts.after as string[]).map((id) => ({
        taskId: id,
        mode: "after_completion" as const,
      }));
      const deadline = cmdOpts.dueBefore
        ? {
            dueAt: cmdOpts.dueBefore as string,
            timezone: cmdOpts.timezone as string,
            countdownMinutes:
              cmdOpts.countdown.length > 0
                ? (cmdOpts.countdown as string[]).map(Number)
                : [60, 15, 5],
          }
        : undefined;

      if (daemon) {
        if (cmdOpts.template) {
          const task = await apiJson(
            daemon.baseUrl,
            `/api/v1/templates/${encodeURIComponent(cmdOpts.template)}/instantiate`,
            {
              method: "POST",
              body: JSON.stringify({
                title: cmdOpts.title,
                params: { ...params, ...facts },
                naturalSchedule: cmdOpts.schedule,
                timezone: cmdOpts.timezone,
                tags: cmdOpts.tag,
                dependencies,
              }),
            }
          );
          return printOut(json, task);
        }
        const task = await apiJson(daemon.baseUrl, "/api/v1/tasks", {
          method: "POST",
          body: JSON.stringify({
            title: cmdOpts.title,
            naturalSchedule: cmdOpts.schedule,
            timezone: cmdOpts.timezone,
            facts,
            tags: cmdOpts.tag,
            dependencies,
            deadline,
          }),
        });
        return printOut(json, task);
      }

      const task = await withCore(dataDir, async (core) => {
        if (cmdOpts.template) {
          return core.instantiateTemplate(cmdOpts.template, {
            title: cmdOpts.title,
            params: { ...params, ...facts },
            naturalSchedule: cmdOpts.schedule,
            timezone: cmdOpts.timezone,
            tags: cmdOpts.tag,
            dependencies,
          });
        }
        return core.createTask({
          title: cmdOpts.title,
          naturalSchedule: cmdOpts.schedule,
          timezone: cmdOpts.timezone,
          facts,
          tags: cmdOpts.tag,
          dependencies,
          deadline,
        });
      });
      printOut(json, task);
    });

  tasksCmd
    .command("list")
    .option("--state <state>", "Filter by state")
    .option("--tag <tag>", "Filter by tag")
    .action(async (cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const q = new URLSearchParams();
      if (cmdOpts.state) q.set("state", cmdOpts.state);
      if (cmdOpts.tag) q.set("tag", cmdOpts.tag);
      const list = daemon
        ? await apiJson(daemon.baseUrl, `/api/v1/tasks?${q.toString()}`)
        : await withCore(dataDir, async (core) =>
            core.listTasks({ state: cmdOpts.state, tag: cmdOpts.tag })
          );
      printOut(json, list);
    });

  tasksCmd
    .command("show <taskId>")
    .action(async (taskId: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(daemon.baseUrl, `/api/v1/tasks/${encodeURIComponent(taskId)}`)
        : await withCore(dataDir, async (core) => ({
            task: core.getTask(taskId),
            bundle: core.getLatestBundle(taskId),
          }));
      printOut(json, res);
    });

  tasksCmd
    .command("snooze <taskId> <duration>")
    .action(async (taskId: string, duration: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/tasks/${encodeURIComponent(taskId)}/snooze`,
            { method: "POST", body: JSON.stringify({ until: duration, actor: "cli" }) }
          )
        : await withCore(dataDir, async (core) => {
            core.snoozeTask(taskId, duration, "cli");
            return { ok: true, task: core.getTask(taskId) };
          });
      printOut(json, res);
    });

  tasksCmd
    .command("ack <taskId>")
    .option("--by <actor>", "Actor name", "cli-user")
    .option("--note <note>", "Acknowledgement note")
    .action(async (taskId: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/tasks/${encodeURIComponent(taskId)}/ack`,
            {
              method: "POST",
              body: JSON.stringify({ actor: cmdOpts.by, note: cmdOpts.note }),
            }
          )
        : await withCore(dataDir, async (core) => ({
            acknowledged: core.acknowledgeTask(taskId, cmdOpts.by, cmdOpts.note),
            task: core.getTask(taskId),
          }));
      printOut(json, res);
    });

  tasksCmd
    .command("approve <proposalId>")
    .option("--by <actor>", "Approver name", "cli-user")
    .option("--note <note>", "Approval note")
    .action(async (proposalId: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/proposals/${encodeURIComponent(proposalId)}/approve`,
            {
              method: "POST",
              body: JSON.stringify({ approver: cmdOpts.by, note: cmdOpts.note }),
            }
          )
        : await withCore(dataDir, async (core) =>
            core.approveProposal(proposalId, cmdOpts.by, cmdOpts.note)
          );
      printOut(json, res);
    });

  tasksCmd
    .command("reject <proposalId>")
    .option("--by <actor>", "Approver name", "cli-user")
    .option("--note <note>", "Rejection note")
    .action(async (proposalId: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/proposals/${encodeURIComponent(proposalId)}/reject`,
            {
              method: "POST",
              body: JSON.stringify({ approver: cmdOpts.by, note: cmdOpts.note }),
            }
          )
        : await withCore(dataDir, async (core) =>
            core.rejectProposal(proposalId, cmdOpts.by, cmdOpts.note)
          );
      printOut(json, res);
    });

  tasksCmd
    .command("cancel <taskId>")
    .action(async (taskId: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`,
            { method: "POST", body: JSON.stringify({ actor: "cli" }) }
          )
        : await withCore(dataDir, async (core) => core.cancelTask(taskId, "cli"));
      printOut(json, res);
    });

  tasksCmd
    .command("run-now <taskId>")
    .option("--no-wait", "Return immediately once queued instead of waiting for completion")
    .option("--wait-timeout-ms <ms>", "Maximum time to wait for completion in ms", "30000")
    .action(async (taskId: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const runOpts = {
        wait: cmdOpts.wait !== false,
        waitTimeoutMs: Number(cmdOpts.waitTimeoutMs),
      };
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/tasks/${encodeURIComponent(taskId)}/run-now`,
            { method: "POST", body: JSON.stringify(runOpts) }
          )
        : await withCore(dataDir, async (core) => ({
            run: await core.runNow(taskId, runOpts),
          }));
      printOut(json, res);
    });

  tasksCmd.command("queue").action(async () => {
    const { dataDir, json } = getOpts();
    const daemon = await detectRunningDaemon(dataDir);
    const res = daemon
      ? await apiJson(daemon.baseUrl, "/api/v1/queue")
      : await withCore(dataDir, async (core) => core.getQueueSnapshot());
    printOut(json, res);
  });

  tasksCmd
    .command("cancel-run <runId>")
    .action(async (runId: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/runs/${encodeURIComponent(runId)}/cancel`,
            { method: "POST", body: JSON.stringify({ actor: "cli" }) }
          )
        : await withCore(dataDir, async (core) => core.cancelRun(runId, "cli"));
      printOut(json, res);
    });

  tasksCmd
    .command("logs <taskId>")
    .action(async (taskId: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/tasks/${encodeURIComponent(taskId)}/logs`
          )
        : await withCore(dataDir, async (core) => core.getTaskLogs(taskId));
      printOut(json, res);
    });

  // --- templates ---
  const tplCmd = program.command("templates").description("Manage extension templates");

  tplCmd.command("list").action(async () => {
    const { dataDir, json } = getOpts();
    const daemon = await detectRunningDaemon(dataDir);
    const res = daemon
      ? await apiJson(daemon.baseUrl, "/api/v1/templates")
      : await withCore(dataDir, async (core) => core.listTemplates());
    printOut(json, res);
  });

  tplCmd
    .command("new <templateId>")
    .option("--title <title>", "Task title")
    .option("--param <kv>", "Parameter key=value", collectList, [])
    .option("--schedule <expr>", "Override schedule")
    .option("--timezone <tz>", "IANA timezone", "UTC")
    .action(async (templateId: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const params = parseKeyValues(cmdOpts.param);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/templates/${encodeURIComponent(templateId)}/instantiate`,
            {
              method: "POST",
              body: JSON.stringify({
                title: cmdOpts.title,
                params,
                naturalSchedule: cmdOpts.schedule,
                timezone: cmdOpts.timezone,
              }),
            }
          )
        : await withCore(dataDir, async (core) =>
            core.instantiateTemplate(templateId, {
              title: cmdOpts.title,
              params,
              naturalSchedule: cmdOpts.schedule,
              timezone: cmdOpts.timezone,
            })
          );
      printOut(json, res);
    });

  tplCmd
    .command("scaffold <targetDir>")
    .requiredOption("--id <id>", "Pack ID")
    .requiredOption("--name <name>", "Pack name")
    .action((targetDir: string, cmdOpts) => {
      const abs = path.resolve(targetDir);
      fs.mkdirSync(abs, { recursive: true });
      const manifest = {
        id: cmdOpts.id,
        name: cmdOpts.name,
        version: "1.0.0",
        coreApiVersion: "^1.0.0",
        description: `Template-only pack ${cmdOpts.name}`,
        capabilities: {},
        contributions: {
          templates: [
            {
              id: `${cmdOpts.id}.default`,
              name: cmdOpts.name,
              description: "Template created with agent-cadence templates scaffold",
              schedules: [{ kind: "cron", expr: "0 9 * * *", timezone: "UTC" }],
              contextSources: [{ sourceId: "browser.read", config: {} }],
              pipeline: [
                {
                  id: "ai-check",
                  kind: "action",
                  refId: "core.ai_run",
                  input: { model: "claude-sonnet-5-5", prompt: "Summarize updates." },
                },
              ],
            },
          ],
        },
      };
      fs.writeFileSync(path.join(abs, "manifest.json"), JSON.stringify(manifest, null, 2));
      printOut(getOpts().json, { scaffolded: abs });
    });

  // --- extensions ---
  const extCmd = program.command("ext").description("Manage extensions and capabilities");

  extCmd
    .command("install <dir>")
    .option("--grant-requested", "Grant all requested capabilities on install", false)
    .action(async (dir: string, cmdOpts) => {
      const { dataDir, json } = getOpts();
      const abs = path.resolve(dir);
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(daemon.baseUrl, "/api/v1/extensions/install", {
            method: "POST",
            body: JSON.stringify({
              sourceDir: abs,
              grantAllRequested: cmdOpts.grantRequested,
              actor: "cli",
            }),
          })
        : await withCore(dataDir, async (core) =>
            core.installExtension(abs, {
              grantAllRequested: cmdOpts.grantRequested,
              actor: "cli",
            })
          );
      printOut(json, res);
    });

  extCmd
    .command("uninstall <extensionId>")
    .action(async (extensionId: string) => {
      const { dataDir, json } = getOpts();
      const daemon = await detectRunningDaemon(dataDir);
      const res = daemon
        ? await apiJson(
            daemon.baseUrl,
            `/api/v1/extensions/${encodeURIComponent(extensionId)}`,
            { method: "DELETE" }
          )
        : await withCore(dataDir, async (core) => ({
            uninstalled: await core.uninstallExtension(extensionId, "cli"),
          }));
      printOut(json, res);
    });

  extCmd.command("list").action(async () => {
    const { dataDir, json } = getOpts();
    const daemon = await detectRunningDaemon(dataDir);
    const res = daemon
      ? await apiJson(daemon.baseUrl, "/api/v1/extensions")
      : await withCore(dataDir, async (core) => core.listExtensions());
    printOut(json, res);
  });

  for (const op of ["grant", "revoke"] as const) {
    extCmd
      .command(`${op} <extensionId>`)
      .option("--network <hostPort>", "Network host:port pattern", collectList, [])
      .option("--fs-read <path>", "Filesystem read path", collectList, [])
      .option("--fs-write <path>", "Filesystem write path", collectList, [])
      .option("--browser-profile <profile>", "Browser profile name", collectList, [])
      .option("--secret <name>", "Secret handle name", collectList, [])
      .option("--outside-effects", "Outside effects capability", false)
      .option("--event <type>", "Event subscription type", collectList, [])
      .action(async (extensionId: string, cmdOpts) => {
        const { dataDir, json } = getOpts();
        const cap = parseCapabilitiesFlags(cmdOpts);
        const daemon = await detectRunningDaemon(dataDir);
        const res = daemon
          ? await apiJson(
              daemon.baseUrl,
              `/api/v1/extensions/${encodeURIComponent(extensionId)}/${op}`,
              { method: "POST", body: JSON.stringify(cap) }
            )
          : await withCore(dataDir, async (core) =>
              op === "grant"
                ? core.grantCapabilities(extensionId, cap, "cli")
                : core.revokeCapabilities(extensionId, cap, "cli")
            );
        printOut(json, res);
      });
  }

  // --- secrets ---
  const secCmd = program.command("secrets").description("Manage Keychain secrets");
  secCmd.command("set <name> <value>").action(async (name: string, value: string) => {
    const { dataDir, json } = getOpts();
    const res = await withCore(dataDir, async (core) => ({
      handle: core.setSecret(name, value, "cli"),
    }));
    printOut(json, res);
  });
  secCmd.command("list").action(async () => {
    const { dataDir, json } = getOpts();
    const res = await withCore(dataDir, async (core) => ({
      names: core.listSecretNames(),
    }));
    printOut(json, res);
  });
  secCmd.command("delete <name>").action(async (name: string) => {
    const { dataDir, json } = getOpts();
    const res = await withCore(dataDir, async (core) => ({
      deleted: core.deleteSecret(name, "cli"),
    }));
    printOut(json, res);
  });

  // --- audit ---
  const auditCmd = program.command("audit").description("Inspect & verify append-only audit log");
  auditCmd.command("list").action(async () => {
    const { dataDir, json } = getOpts();
    const res = await withCore(dataDir, async (core) => core.queryAudit());
    printOut(json, res);
  });
  auditCmd.command("verify").action(async () => {
    const { dataDir, json } = getOpts();
    const res = await withCore(dataDir, async (core) => core.verifyAuditChain());
    printOut(json, res);
  });

  // --- daemon ---
  const daemonCmd = program.command("daemon").description("Manage background daemon");
  daemonCmd
    .command("start")
    .option("--port <port>", "Local HTTP API port", "4873")
    .option("--host <host>", "Local HTTP API host", "127.0.0.1")
    .option("--tick-ms <ms>", "Scheduler tick interval ms", "1000")
    .action(async (cmdOpts) => {
      const { dataDir } = getOpts();
      const core = new CoreService({ dataDir });
      const sup = new DaemonSupervisor(core, {
        port: Number(cmdOpts.port),
        host: cmdOpts.host,
        tickIntervalMs: Number(cmdOpts.tickMs),
        uiAssetsDir: getUiAssetsDir(),
      });
      const info = await sup.start();
      console.log(JSON.stringify({ event: "daemon.started", ...info }));

      const shutdown = async () => {
        await sup.stop();
        process.exit(0);
      };
      process.on("SIGTERM", () => void shutdown());
      process.on("SIGINT", () => void shutdown());
    });

  daemonCmd.command("status").action(async () => {
    const { dataDir, json } = getOpts();
    const daemon = await detectRunningDaemon(dataDir);
    printOut(json, daemon ?? { running: false });
  });

  daemonCmd.command("stop").action(async () => {
    const { dataDir, json } = getOpts();
    const daemon = await detectRunningDaemon(dataDir);
    if (!daemon) {
      printOut(json, { stopped: false, reason: "Daemon not running" });
      return;
    }
    process.kill(daemon.pid, "SIGTERM");
    printOut(json, { stopped: true, pid: daemon.pid });
  });

  daemonCmd
    .command("launchd-plist")
    .option("--port <port>", "Daemon port", "4873")
    .option("--label <label>", "launchd label", "com.agentsclock.daemon")
    .action((cmdOpts) => {
      const { dataDir } = getOpts();
      const cliScript = fileURLToPath(import.meta.url);
      console.log(
        generateLaunchdPlist({
          label: cmdOpts.label,
          cliScriptPath: cliScript,
          dataDir: path.resolve(dataDir),
          port: Number(cmdOpts.port),
        })
      );
    });

  program
    .command("mcp-config")
    .description("Print ready-to-paste MCP client configuration JSON for agent-cadence")
    .action(() => {
      const { dataDir } = getOpts();
      let mcpEntry = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../mcp/dist/index.js"
      );
      if (!fs.existsSync(mcpEntry)) {
        try {
          const req = createRequire(import.meta.url);
          mcpEntry = req.resolve("agent-cadence-mcp");
        } catch {
          // Keep default monorepo relative path fallback
        }
      }
      const config = {
        mcpServers: {
          "agent-cadence": {
            command: process.execPath,
            args: [mcpEntry],
            env: {
              AGENT_CADENCE_DATA_DIR: path.resolve(dataDir),
              AGENTS_CLOCK_DATA_DIR: path.resolve(dataDir),
            },
          },
        },
      };
      console.log(JSON.stringify(config, null, 2));
    });

  return program;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  buildCliProgram()
    .parseAsync(process.argv)
    .catch((err) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}
