# Design Note: Core/Extension Boundary & Architectural Trade-offs

## 1. Where the Core/Extension Boundary Sits

The core owns **only** domain-neutral orchestration, durability, timing, and security enforcement:
- **Timing & causality:** IANA/DST schedule evaluation (`one_off`, `cron`, `rrule`, `explicit_list`, `relative`, `event`), sleep/restart catch-up (`skip`, `run_once`, `run_all`, `within_window`), dependency graphs (`B after A`), and deadline countdowns (`deadline.approaching`, `deadline.missed`).
- **Execution & state:** Versioned opaque `ContextBundle`s, durable `RunEngine` queues with retries/backoff/timeouts/idempotency/concurrency limits, structured `StepResult`s, and the escalation/acknowledgement/quiet-hours state machine.
- **Safety boundaries:** Encrypted SQLite storage (`better-sqlite3-multiple-ciphers` ChaCha20), append-only hash-chained `audit_log` + `ai_transcripts` protected by SQLite `BEFORE UPDATE`/`BEFORE DELETE` triggers, macOS Keychain secret handles with automatic output redaction, `core.ai_run` read-only sandboxing, and **double-locked approval enforcement**.

Extensions own **everything domain-shaped**: how external events are parsed (`email.inbound_rule`, `webhook.inbound`, `file.watch`), how external context is fetched (`browser.read`, `file.read_structured`), what constitutes a regression or threshold violation (`snapshot.diff`, `portal.regression_check`, `billing.due_check`, `ops.pipeline_status_check`), what outside-effect actions exist (`portal.submit_decision`, `billing.mark_paid`, `ops.rerun_pipeline`), and how task history should be visualized (`UiPanelView` data structures rendered generically by `agent-cadence-ui`).

## 2. Out-of-Process Isolation & Capability Enforcement

- **Choice:** Each code-bearing extension runs in its own Node.js v26 subprocess spawned with `--permission` and communicates exclusively over Node IPC (`JSON-RPC 2.0`), rather than running in-process or in `worker_threads`.
- **Why:**
  1. **Fault & CPU hang containment:** An extension entering an infinite loop or crashing cannot block or crash the scheduler daemon; Core enforces RPC timeouts and terminates hung workers with `SIGKILL`.
  2. **Filesystem & DB boundary:** Core isolates private files (`core.sqlite`, `secrets.vault`, `daemon.json`) under `<dataDir>/core-private/`, which is never added to any worker's `--allow-fs-read` or `--allow-fs-write`. Workers cannot read the database or other extensions (`ERR_ACCESS_DENIED`).
  3. **Per-host network containment:** Node's `--allow-net` flag is coarse-grained (boolean). When an extension has no granted hosts, Core omits `--allow-net` completely (C++-level block). When specific hosts/ports are granted, Core enables `--allow-net` paired with an ESM `--import` preload (`net-guard-preload.js`) that enforces `host:port` patterns across `fetch`, `http`, `https`, `tls`, and `net.Socket.prototype.connect` prior to connection, reporting violations back over IPC.
- **Trade-off:** Subprocess IPC adds ~2–5ms serialization latency per step and keeps workers alive across calls until revoked/stopped. For a local minute/hour-scale scheduler this overhead is negligible and far outweighed by hard memory, DB, and network isolation.

## 3. Double-Locked Outside-Effect Approvals

- **Choice:** Declaring `hasOutsideEffects: true` on an `ActionContribution` locks three separate layers:
  1. **Manifest & AI exclusion:** `validateManifest` rejects `exposeAsAiTool: true` on outside-effect actions, and `core.ai_run` passes `disallowedTools: BUILTIN_TOOL_NAMES` to `@anthropic-ai/claude-agent-sdk` plus a `canUseTool` guard that only allows SDK-sourced read-only MCP tools.
  2. **RunEngine auto-staging:** If a pipeline step references an outside-effect action directly, `RunEngine` converts it into a `ProposedAction` rather than executing it.
  3. **ExtensionHost atomic consumption:** `ExtensionHost.invokeAction` refuses any outside-effect call unless presented with an unconsumed `approvalId` + `proposalId` whose `input_sha256` matches `sha256(canonicalJson(input))` and has a matching `approval.granted` row in `audit_log`, marking `consumed_at_ms` inside a SQLite transaction.

## 4. Declarative UI Panels vs Arbitrary Code Injection

- **Choice:** Extension UI panels return structured `UiPanelView` JSON (`metric_strip`, `table`, `timeline`, `kv_list`, `bar_chart`, `callout`) rather than raw HTML or JavaScript bundles.
- **Why:** The local web UI renders any extension's panel safely with `textContent` DOM nodes (zero XSS surface, zero bundle toolchain required for packs, and zero domain components in `agent-cadence-ui`).
- **Trade-off:** Panels are constrained to the supported generic visual primitives rather than bespoke custom canvases.

## 5. Schedule Math & Sleep Catch-Up

- **Choice:** Use built-in `globalThis.Temporal` (`Node 26`) for IANA timezone wall-clock arithmetic and DST disambiguation (`compatible`), paired with floating local UTC component mapping around `rrule` and `cron-parser`.
- **Why:** Naive `Date` + `rrule` shifts recurrences by 1 hour across DST transitions. Mapping `RRULE` occurrences through `Temporal.PlainDateTime.toZonedDateTime(tz)` guarantees wall-clock stability across spring-forward and fall-back boundaries, while persisting `last_evaluated_at_ms` in SQLite lets the daemon apply each task's `CatchUpPolicy` deterministically after machine sleep or process restarts.

## 6. Queue Backpressure, Crash Recovery & MCP Daemon Coordination

- **Bounded queues & atomic slot claims:** `RunEngine` claims launchable queued runs inside a SQLite `IMMEDIATE` transaction (`claimLaunchableRuns`), enforcing global `maxConcurrentRuns`, per-task `maxConcurrency`, dependency readiness, and `snoozed` holds while skipping cancelled tasks. Tasks configure `maxQueued` and `QueueOverflowPolicy` (`queue`, `coalesce`, `drop_oldest`, `reject` -> HTTP `429` `ERR_QUEUE_FULL`) plus `concurrencyGroup` limits to contain burst traffic.
- **Daemon lock & crash recovery:** `DaemonSupervisor` acquires an exclusive `daemon.lock` (`O_CREAT | O_EXCL`) and probes any existing PID + HTTP `/api/v1/health` endpoint before startup, throwing `DaemonAlreadyRunningError` against live daemons and cleaning up stale locks (`daemon.recovered_stale_lock`). On restart, `CoreService.recoverAndTick()` re-queues interrupted runs up to a poison-pill crash cap (`recovery_count` -> `run.poison_pill_aborted`), reconciles orphaned `running` task states, auto-restarts active event triggers if a worker exits unexpectedly, and preserves `last_evaluated_at_ms` across backward NTP clock jumps (`clock.backward_skew_detected`).
- **Safe outside-effect recovery:** Interrupted `approved` proposals (`executed_at_ms IS NULL`) are **never** blindly re-executed after a crash; `recoverInterruptedProposals` marks them `failed` with `details.interruptedByRestart = true` and `details.dispatchedBeforeCrash` (`proposal.interrupted_by_restart`), requiring explicit human review.
- **Split-brain-free MCP routing:** `AutoRoutingMcpBackend` proxies over HTTP whenever a live daemon is healthy and closes any offline local `CoreService` SQLite handle before switching modes, ensuring coding agents never hold competing DB/schedule locks alongside the daemon.
