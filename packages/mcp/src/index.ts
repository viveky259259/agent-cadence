#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  PipelineStepSpec,
  QueueOverflowPolicy,
  ScheduleSpec,
  TaskInvocationSpec,
  TaskState,
} from "agent-cadence-sdk";
import { CoreService } from "agent-cadence-core";
import { AutoRoutingMcpBackend, InProcessMcpBackend, McpBackend } from "./backend.js";

export * from "./backend.js";

function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errJson(err: unknown) {
  const e = err as Error & { code?: string; status?: number };
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            error: e.message || String(err),
            ...(e.code ? { code: e.code } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}

function wrapTool<Args>(
  fn: (args: Args) => Promise<unknown>
): (args: Args) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errJson>> {
  return async (args: Args) => {
    try {
      const res = await fn(args);
      return okJson(res);
    } catch (err) {
      return errJson(err);
    }
  };
}

function isCoreService(target: CoreService | McpBackend): target is CoreService {
  return typeof (target as CoreService).createTask === "function" && "tasksRepo" in target;
}

/**
 * Exposes task scheduling, context attachment, queue inspection, triggers, and
 * human-gated triage over MCP. Intentionally omits approval/rejection mutation
 * tools so outside-effect proposals can only be approved by a human via CLI or UI.
 */
export function createAgentsClockMcpServer(
  target: CoreService | McpBackend
): McpServer {
  const backend: McpBackend = isCoreService(target)
    ? new InProcessMcpBackend(target)
    : target;

  const server = new McpServer({
    name: "agent-cadence",
    version: "1.1.0",
  });

  // 1. list_extensions
  server.registerTool(
    "list_extensions",
    {
      title: "List Installed Extensions",
      description: "List installed extensions, versions, contributions, and granted capabilities.",
      annotations: { readOnlyHint: true },
    },
    wrapTool(async () => await backend.listExtensions())
  );

  // 2. list_templates
  server.registerTool(
    "list_templates",
    {
      title: "List Extension Templates",
      description: "List installed extension task templates and their parameter schemas.",
      annotations: { readOnlyHint: true },
    },
    wrapTool(async () => await backend.listTemplates())
  );

  // 2b. list_invocation_options
  server.registerTool(
    "list_invocation_options",
    {
      title: "List Built-In Invocation Options",
      description:
        "List inbuilt task invocation options (agentic runners: claude-sdk, claude-cli, codex-cli, gemini-cli, http-agent, custom-cli; plus http, shell, notify, extension, pipeline) and their required/optional fields.",
      annotations: { readOnlyHint: true },
    },
    wrapTool(async () => await backend.listBuiltinInvocations())
  );

  // 3. create_task (ad-hoc tasks with typed invocation, NL schedule, dependencies, deadline, queue policy, or legacy AI step)
  server.registerTool(
    "create_task",
    {
      title: "Create Task",
      description:
        "Create a scheduled, relative, or event-driven task. Provide `invocation` to specify how the task executes: kind='agentic' (with runner: claude-sdk|claude-cli|codex-cli|gemini-cli|http-agent|custom-cli, prompt, model, cwd, permissionMode, secretEnv, etc.), kind='http', kind='shell', kind='notify', kind='extension', or kind='pipeline'. Call list_invocation_options to inspect schemas.",
      inputSchema: {
        title: z.string(),
        invocation: z.record(z.string(), z.unknown()).optional(),
        naturalSchedule: z.string().optional(),
        schedules: z.array(z.record(z.string(), z.unknown())).optional(),
        timezone: z.string().optional(),
        facts: z.record(z.string(), z.unknown()).optional(),
        freeText: z.string().optional(),
        urls: z
          .array(z.object({ url: z.string(), label: z.string().optional() }))
          .optional(),
        tags: z.array(z.string()).optional(),
        afterTaskIds: z.array(z.string()).optional(),
        dueBefore: z.string().optional(),
        countdownMinutes: z.array(z.number()).optional(),
        aiPrompt: z.string().optional(),
        aiModel: z.string().optional(),
        maxConcurrency: z.number().int().positive().optional(),
        maxQueued: z.number().int().positive().optional(),
        queueOverflowPolicy: z
          .enum(["queue", "coalesce", "drop_oldest", "reject"])
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      let invocation = args.invocation as TaskInvocationSpec | undefined;
      const pipeline: PipelineStepSpec[] = [];
      if (!invocation && args.aiPrompt) {
        invocation = {
          kind: "agentic",
          runner: "claude-sdk",
          prompt: args.aiPrompt,
          ...(args.aiModel ? { model: args.aiModel } : {}),
        };
      }
      const task = await backend.createTask({
        title: args.title,
        invocation,
        naturalSchedule: args.naturalSchedule,
        schedules: args.schedules as ScheduleSpec[] | undefined,
        timezone: args.timezone,
        facts: args.facts,
        freeText: args.freeText,
        urls: args.urls,
        tags: args.tags,
        dependencies: args.afterTaskIds?.map((taskId) => ({
          taskId,
          mode: "after_completion" as const,
        })),
        deadline: args.dueBefore
          ? {
              dueAt: args.dueBefore,
              timezone: args.timezone ?? "UTC",
              countdownMinutes: args.countdownMinutes ?? [60, 15, 5],
            }
          : undefined,
        pipeline: invocation ? undefined : pipeline,
        maxConcurrency: args.maxConcurrency,
        maxQueued: args.maxQueued,
        queueOverflowPolicy: args.queueOverflowPolicy as QueueOverflowPolicy | undefined,
        actor: "mcp-agent",
      });
      return {
        taskId: task.id,
        title: task.title,
        taskType: task.taskType,
        invocation: task.invocation,
        state: task.state,
        schedules: task.schedules,
        deadline: task.deadline,
        maxConcurrency: task.maxConcurrency,
        maxQueued: task.maxQueued,
        queueOverflowPolicy: task.queueOverflowPolicy,
      };
    })
  );

  // 4. create_task_from_template
  server.registerTool(
    "create_task_from_template",
    {
      title: "Instantiate Template Task",
      description: "Instantiate a new scheduled or event-driven task from an installed template.",
      inputSchema: {
        templateId: z.string(),
        title: z.string().optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        naturalSchedule: z.string().optional(),
        timezone: z.string().optional(),
        tags: z.array(z.string()).optional(),
        afterTaskIds: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      const task = await backend.instantiateTemplate(args.templateId, {
        title: args.title,
        params: args.params,
        naturalSchedule: args.naturalSchedule,
        timezone: args.timezone,
        tags: args.tags,
        dependencies: args.afterTaskIds?.map((taskId) => ({
          taskId,
          mode: "after_completion" as const,
        })),
        actor: "mcp-agent",
      });
      return {
        taskId: task.id,
        title: task.title,
        state: task.state,
        schedules: task.schedules,
        deadline: task.deadline,
      };
    })
  );

  // 5. attach_task_context
  server.registerTool(
    "attach_task_context",
    {
      title: "Attach Task Context",
      description:
        "Attach free text, structured facts, or URLs to an existing task's versioned context bundle.",
      inputSchema: {
        taskId: z.string(),
        appendFreeText: z.string().optional(),
        facts: z.record(z.string(), z.unknown()).optional(),
        urls: z
          .array(
            z.object({
              url: z.string(),
              label: z.string().optional(),
            })
          )
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      const updated = await backend.attachContext(args.taskId, {
        appendFreeText: args.appendFreeText,
        facts: args.facts,
        urls: args.urls,
        actor: "mcp-agent",
      });
      return {
        taskId: args.taskId,
        version: updated.version,
        facts: updated.facts,
      };
    })
  );

  // 6. list_tasks
  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description: "List tasks optionally filtered by state or tag.",
      inputSchema: {
        state: z.string().optional(),
        tag: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(
      async (args) =>
        await backend.listTasks({
          state: args.state as TaskState | undefined,
          tag: args.tag,
        })
    )
  );

  // 7. trigger_task_run
  server.registerTool(
    "trigger_task_run",
    {
      title: "Trigger Task Run",
      description:
        "Enqueue an immediate task run. Set wait=false to return immediately with the queued run ID, or wait=true (default) to wait up to waitTimeoutMs.",
      inputSchema: {
        taskId: z.string(),
        triggerReason: z.string().optional(),
        triggerPayload: z.record(z.string(), z.unknown()).optional(),
        idempotencyKey: z.string().optional(),
        wait: z.boolean().optional(),
        waitTimeoutMs: z.number().int().positive().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      const run = await backend.triggerTaskRun(args.taskId, {
        triggerReason: args.triggerReason ?? "mcp_manual",
        triggerPayload: args.triggerPayload,
        idempotencyKey: args.idempotencyKey,
        wait: args.wait ?? true,
        waitTimeoutMs: args.waitTimeoutMs ?? 15_000,
      });
      return { run };
    })
  );

  // 8. get_run_status
  server.registerTool(
    "get_run_status",
    {
      title: "Get Run Status",
      description:
        "Inspect a run's status, step results, queue position, and heldReason (optionally long-polling with waitMs).",
      inputSchema: {
        runId: z.string(),
        waitMs: z.number().int().nonnegative().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(
      async (args) => await backend.getRunStatus(args.runId, { waitMs: args.waitMs })
    )
  );

  // 9. query_task_results
  server.registerTool(
    "query_task_results",
    {
      title: "Query Task Results",
      description:
        "Query a task's current state, latest context bundle, recent runs, step outputs, proposals, and AI transcripts.",
      inputSchema: {
        taskId: z.string(),
      },
      annotations: { readOnlyHint: true },
    },
    wrapTool(async (args) => {
      const res = await backend.getTaskResults(args.taskId);
      if (!res) {
        throw new Error(`Task "${args.taskId}" not found`);
      }
      return res;
    })
  );

  // 10. get_attention_queue
  server.registerTool(
    "get_attention_queue",
    {
      title: "Get Needs-Attention Queue",
      description:
        "List open/snoozed escalation incidents and pending human-approval proposals (read-only).",
      annotations: { readOnlyHint: true },
    },
    wrapTool(async () => await backend.getAttentionQueue())
  );

  // 11. get_timeline_and_queue
  server.registerTool(
    "get_timeline_and_queue",
    {
      title: "Get Timeline & Queue",
      description:
        "Return upcoming scheduled occurrences, approaching deadlines, active runs, and queued runs with queue positions.",
      annotations: { readOnlyHint: true },
    },
    wrapTool(async () => await backend.getTimelineAndQueue())
  );

  // 12. snooze_task
  server.registerTool(
    "snooze_task",
    {
      title: "Snooze Task",
      description: "Snooze a task or incident for a duration (e.g. '15m', '1h') or until an ISO timestamp.",
      inputSchema: {
        taskId: z.string(),
        durationOrIso: z.union([z.string(), z.number()]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      const task = await backend.snoozeTask(
        args.taskId,
        args.durationOrIso,
        "mcp-agent"
      );
      return { ok: true, task };
    })
  );

  // 13. acknowledge_task
  server.registerTool(
    "acknowledge_task",
    {
      title: "Acknowledge Task Incident",
      description: "Acknowledge open escalation incidents for a task.",
      inputSchema: {
        taskId: z.string(),
        note: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      return await backend.acknowledgeTask(args.taskId, "mcp-agent", args.note);
    })
  );

  // 14. cancel_task_or_run
  server.registerTool(
    "cancel_task_or_run",
    {
      title: "Cancel Task or Run",
      description: "Cancel a specific queued/running run by runId, or an entire task by taskId.",
      inputSchema: {
        taskId: z.string().optional(),
        runId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    wrapTool(async (args) => {
      if (!args.taskId && !args.runId) {
        throw new Error("Provide either taskId or runId");
      }
      if (args.runId) {
        const run = await backend.cancelRun(args.runId, "mcp-agent");
        return { cancelledRun: run };
      }
      const task = await backend.cancelTask(args.taskId!, "mcp-agent");
      return { cancelledTask: task };
    })
  );

  // 15. emit_trigger
  server.registerTool(
    "emit_trigger",
    {
      title: "Emit Extension Trigger",
      description: "Deliver a trigger event payload (e.g., webhook or file/email event) to matching event-driven tasks.",
      inputSchema: {
        triggerId: z.string(),
        payload: z.record(z.string(), z.unknown()),
        headers: z.record(z.string(), z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    wrapTool(async (args) => {
      return await backend.emitTrigger(args.triggerId, {
        payload: args.payload,
        headers: args.headers,
      });
    })
  );

  // MCP Resources
  server.registerResource(
    "timeline",
    "clock://timeline",
    {
      title: "Agents Clock Timeline",
      description: "Upcoming schedules, deadlines, and recent runs",
      mimeType: "application/json",
    },
    async (uri) => {
      const data = await backend.getTimelineAndQueue();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(data.timeline, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "attention",
    "clock://attention",
    {
      title: "Needs Attention Queue",
      description: "Open incidents and pending human-approval proposals",
      mimeType: "application/json",
    },
    async (uri) => {
      const data = await backend.getAttentionQueue();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "queue",
    "clock://queue",
    {
      title: "Execution Queue Snapshot",
      description: "Active and queued task runs with queue positions and hold reasons",
      mimeType: "application/json",
    },
    async (uri) => {
      const data = await backend.getTimelineAndQueue();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(data.queue, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "templates",
    "clock://templates",
    {
      title: "Installed Templates",
      description: "Task templates contributed by installed extensions",
      mimeType: "application/json",
    },
    async (uri) => {
      const data = await backend.listTemplates();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    "task",
    new ResourceTemplate("clock://tasks/{taskId}", { list: undefined }),
    {
      title: "Task Detail & Results",
      description: "Task metadata, versioned context bundle, runs, and proposals",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      const taskId = String(vars.taskId ?? "");
      const data = await backend.getTaskResults(taskId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(data ?? { error: `Task "${taskId}" not found` }, null, 2),
          },
        ],
      };
    }
  );

  // MCP Prompts
  server.registerPrompt(
    "triage_attention_queue",
    {
      title: "Triage Needs-Attention Queue",
      description:
        "Inspect open incidents and pending proposals, summarize urgency, and remind the human which CLI/UI approval commands to run.",
    },
    async () => {
      const [attention, tq] = await Promise.all([
        backend.getAttentionQueue(),
        backend.getTimelineAndQueue(),
      ]);
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Review the current Agents Clock attention queue and active run queue.",
                "Summarize open incidents, queue backpressure, and any pending proposals requiring human CLI/UI approval (never auto-approve).",
                "",
                JSON.stringify({ attention, queue: tq.queue }, null, 2),
              ].join("\n"),
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "schedule_task_with_context",
    {
      title: "Schedule Task With Context",
      description: "Guide scheduling a task or template with timezone, facts, and deadlines.",
      argsSchema: {
        goal: z.string(),
        timezone: z.string().optional(),
      },
    },
    async (args) => {
      const templates = await backend.listTemplates();
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Goal: ${args.goal}`,
                `Timezone: ${args.timezone ?? "UTC"}`,
                "Choose a matching template below via create_task_from_template or create a custom task via create_task, then attach any extra context with attach_task_context.",
                "",
                JSON.stringify(
                  templates.map((t) => ({
                    id: t.id,
                    name: t.name,
                    description: t.description,
                    parametersSchema: t.parametersSchema,
                  })),
                  null,
                  2
                ),
              ].join("\n"),
            },
          },
        ],
      };
    }
  );

  return server;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const dataDir =
    process.env.AGENT_CADENCE_DATA_DIR ||
    process.env.AGENTS_CLOCK_DATA_DIR ||
    path.join(os.homedir(), ".agent-cadence");
  const backend = new AutoRoutingMcpBackend(dataDir);
  const server = createAgentsClockMcpServer(backend);
  const transport = new StdioServerTransport();
  server
    .connect(transport)
    .then(() => {
      process.on("SIGINT", () => {
        void backend.close().then(() => process.exit(0));
      });
      process.on("SIGTERM", () => {
        void backend.close().then(() => process.exit(0));
      });
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
