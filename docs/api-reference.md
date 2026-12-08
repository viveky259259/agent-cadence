# Public API Reference

## 1. Local HTTP & SSE API (`127.0.0.1:4873`)

### Tasks & Context
- `GET /api/v1/health` — Daemon health, PID, queue counts (`activeRuns`, `queuedRuns`), and clock timestamp.
- `GET /api/v1/timeline` — Upcoming due schedules, deadlines, and recent runs.
- `GET /api/v1/queue` — Active and queued run snapshot (`activeCount`, `queuedCount`, `maxConcurrentRuns`, `queued`, `running`).
- `GET /api/v1/attention` — Open acknowledgement incidents and pending approval proposals.
- `GET /api/v1/tasks?state=&tag=` — List tasks.
- `POST /api/v1/tasks` — Create task (`title`, `naturalSchedule`, `schedules`, `timezone`, `facts`, `dependencies`, `deadline`, `pipeline`, `escalationPolicy`, `maxQueued`, `queueOverflowPolicy`: `queue` | `coalesce` | `drop_oldest` | `reject`).
- `GET /api/v1/tasks/:id` — Fetch task and latest `ContextBundleView`.
- `POST /api/v1/tasks/:id/context` — Append `facts`, `urls`, `attachments`, or `appendFreeText` (creates bundle `version + 1`).
- `POST /api/v1/tasks/:id/run-now` — Trigger immediate execution (`{ wait, waitTimeoutMs }`; returns `200` when completed or `202` queued/in-progress; returns `429` with `ERR_QUEUE_FULL` when `queueOverflowPolicy` is `reject` at capacity).
- `GET /api/v1/runs/:runId?waitMs=` — Inspect run status/results (or wait up to `waitMs` for terminal state).
- `POST /api/v1/runs/:runId/cancel` — Cancel a queued or running run (`{ actor }`) and release its concurrency slot.
- `POST /api/v1/tasks/:id/snooze` — Snooze (`{ until, minutes, actor }`).
- `POST /api/v1/tasks/:id/ack` — Acknowledge open escalation incident (`{ actor, note }`).
- `POST /api/v1/tasks/:id/cancel` — Cancel task and abort active runs.
- `GET /api/v1/tasks/:id/logs` — Runs, step results, bundle versions, proposals, audit log entries, and AI transcripts.
- `GET /api/v1/tasks/:id/panels` — Render matching extension `uiPanels`.

### Proposals & Approvals
- `GET /api/v1/proposals?status=` — List proposed outside-effect actions.
- `POST /api/v1/proposals/:id/approve` — Record human approval and execute the proposed action (`{ approver, note }`).
- `POST /api/v1/proposals/:id/reject` — Reject proposed action (`{ approver, note }`).

### Templates, Extensions, Triggers & Secrets
- `GET /api/v1/templates` — List installed templates.
- `POST /api/v1/templates/:id/instantiate` — Create task from template (`{ title, params, naturalSchedule, timezone }`).
- `GET /api/v1/extensions` — List installed extensions and granted capabilities.
- `POST /api/v1/extensions/install` — Install extension from directory (`{ sourceDir, grantAllRequested, grants }`).
- `DELETE /api/v1/extensions/:id` — Uninstall extension cleanly.
- `POST /api/v1/extensions/:id/grant` — Grant capabilities (`network`, `filesystem`, `browserProfiles`, `secrets`, `outsideEffects`, `events`).
- `POST /api/v1/extensions/:id/revoke` — Revoke capabilities and restart worker immediately.
- `POST /api/v1/triggers/:triggerId` — Dispatch webhook/trigger payload to matching extension trigger.
- `GET /api/v1/secrets` / `POST /api/v1/secrets` / `DELETE /api/v1/secrets/:name` — Manage Keychain secret handles.
- `GET /api/v1/audit` / `GET /api/v1/audit/verify` — Query and hash-verify append-only audit chain.
- `GET /api/v1/events/stream` — Server-Sent Events stream of live core events.

## 2. CLI (`agents-clock`)

Global flags: `--data-dir <dir>`, `--json`.

- `tasks add --title <t> [--schedule <expr>] [--timezone <tz>] [--template <id>] [--param k=v] [--fact k=v] [--after <taskId>] [--due-before <iso>]`
- `tasks list [--state <s>] [--tag <t>]`
- `tasks show <taskId>`
- `tasks snooze <taskId> <durationOrIso>`
- `tasks ack <taskId> [--by <actor>] [--note <n>]`
- `tasks approve <proposalId> [--by <actor>] [--note <n>]`
- `tasks reject <proposalId> [--by <actor>] [--note <n>]`
- `tasks cancel <taskId>`
- `tasks run-now <taskId> [--no-wait] [--wait-timeout-ms <ms>]`
- `tasks queue`
- `tasks cancel-run <runId>`
- `tasks logs <taskId>`
- `templates list | new <templateId> | scaffold <dir>`
- `ext install <dir> [--grant-requested] | uninstall <id> | list | grant <id> [...] | revoke <id> [...]`
- `secrets set <name> <val> | list | delete <name>`
- `audit list | verify`
- `daemon start [--port <p>] | stop | status | launchd-plist`
- `mcp-config`

## 3. MCP Server (`@agents-clock/mcp`)

Runs over stdio with `AutoRoutingMcpBackend` (routes over HTTP when the daemon is live, or runs against a local `CoreService` with automatic recovery when offline and closes its local SQLite handle before switching). Intentionally omits `approve_proposal` / `reject_proposal` so outside effects remain strictly human-approved via CLI/UI.

Tools (15):
- `list_extensions`
- `list_templates`
- `create_task`
- `create_task_from_template`
- `attach_task_context`
- `list_tasks`
- `trigger_task_run` (supports `wait` and `waitTimeoutMs`)
- `get_run_status` (supports `waitMs`)
- `query_task_results`
- `get_attention_queue`
- `get_timeline_and_queue`
- `snooze_task`
- `acknowledge_task`
- `cancel_task_or_run`
- `emit_trigger`

Resources (5):
- `clock://timeline`
- `clock://attention`
- `clock://queue`
- `clock://templates`
- `clock://tasks/{taskId}`

Prompts (2):
- `triage_attention_queue`
- `schedule_task_with_context`

## 4. Extension SDK (`@agents-clock/extension-sdk`)

- `CORE_EXTENSION_API_VERSION = "1.0.0"`
- `defineExtension(def)`
- `validateManifest(raw)` / `assertCompatibleManifest(raw, coreVersion)`
- `QueueOverflowPolicy`: `"queue" | "coalesce" | "drop_oldest" | "reject"`
- `ExtensionExecutionContext.coreApi`: `emitTrigger`, `resolveGrantedSecret`, `checkBrowserProfile`, `listTasks`, `getTask`, `reportViolation`, optional `deliverDesktopAlert`.
