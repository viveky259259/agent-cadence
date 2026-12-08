# Agents Clock

A local-first macOS task-and-timing engine whose **core knows nothing about any particular use case**.

The core manages tasks, versioned context bundles, IANA/DST schedules and sleep catch-up, durable step runs, human approval gates, escalation/acknowledgement policies, deadlines/dependencies, encrypted SQLite storage, Keychain-backed secrets, and local HTTP/CLI/MCP interfaces. Domain workflows live completely outside the core in **common extensions** and **use-case packs** built only against `@agents-clock/extension-sdk`.

## Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│ Use-Case Packs  (extensions/packs/*)                                 │
│   pack-portal-rounds · pack-bill-renewal · pack-deploy-watch ·       │
│   pack-release-notes-watch (zero-code template-only pack)            │
├──────────────────────────────────────────────────────────────────────┤
│ Common Extensions  (extensions/common/*)                             │
│   snapshot-diff · browser-reader · email-trigger · webhook ·         │
│   file-watch · macos-notifier · alarm-notifier                       │
├──────────────────────────────────────────────────────────────────────┤
│ Core & Public Contracts  (packages/*)                                │
│   extension-sdk · core · contract-test-kit · cli · mcp · ui          │
│   Zero references to any pack or domain schema                       │
└──────────────────────────────────────────────────────────────────────┘
```

## Quick Start

Requires **Node.js >= 26** (built and verified on macOS `darwin/arm64` with native `Temporal` and `--permission` sandboxing).

```bash
npm install
bash scripts/verify.sh
```

### Run the Daemon & Local Web UI

```bash
# Start daemon on http://127.0.0.1:4873
node packages/cli/dist/index.js daemon start --port 4873

# Install common extensions + a reference pack
node packages/cli/dist/index.js ext install extensions/common/snapshot-diff --grant-requested
node packages/cli/dist/index.js ext install extensions/common/browser-reader --grant-requested
node packages/cli/dist/index.js ext install extensions/common/macos-notifier --grant-requested
node packages/cli/dist/index.js ext install extensions/common/alarm-notifier --grant-requested
node packages/cli/dist/index.js ext install extensions/packs/portal-rounds --grant-requested

# Create a task from a template or natural-language schedule
node packages/cli/dist/index.js tasks add --title "Check status" --schedule "every weekday at 09:00 America/New_York"

# Inspect queue, acknowledge alerts, approve outside-effect proposals
node packages/cli/dist/index.js tasks list
node packages/cli/dist/index.js tasks queue
node packages/cli/dist/index.js tasks run-now <taskId> --no-wait
node packages/cli/dist/index.js tasks cancel-run <runId>
node packages/cli/dist/index.js tasks ack <taskId>
node packages/cli/dist/index.js tasks approve <proposalId>
```

### macOS `launchd` Agent & Menu Bar Companion

Generate a `launchd` user agent plist:

```bash
node packages/cli/dist/index.js daemon launchd-plist > ~/Library/LaunchAgents/com.agentsclock.daemon.plist
launchctl load ~/Library/LaunchAgents/com.agentsclock.daemon.plist
```

Optional native Swift menu-bar indicator:

```bash
swiftc scripts/macos-menubar.swift -o agents-clock-menubar && ./agents-clock-menubar
```

### MCP Server for Coding Agents

Generate a ready-to-paste `mcpServers` JSON snippet for your MCP client:

```bash
node packages/cli/dist/index.js mcp-config
```

Or run the stdio MCP server directly (`AutoRoutingMcpBackend` automatically proxies to a live daemon over HTTP when running, and falls back to an isolated local `CoreService` with crash/restart recovery when offline):

```bash
node packages/mcp/dist/index.js
```

Coding agents connected via MCP can discover extensions/templates, create tasks, attach context mid-session, inspect active queues, emit triggers, snooze/acknowledge incidents, and query results — while outside-effect approvals remain strictly human-only via CLI or UI.

## Reference Extensions

1. **[extensions/packs/portal-rounds](file:///Users/advait/Documents/Projects/agents-clock/extensions/packs/portal-rounds/manifest.json)**: Tracks multi-round portal offers via `browser.read` + `snapshot.diff`, flags tier/fee/status regressions (`critical`), triggers `macos.alarm`, creates a `"Decide before the window closes"` follow-up task with countdown deadlines, uses `core.ai_run` (`claude-opus-5-5`) to propose next moves, and gates `portal.submit_decision` behind human approval.
2. **[extensions/packs/bill-renewal](file:///Users/advait/Documents/Projects/agents-clock/extensions/packs/bill-renewal/manifest.json)**: Extracts vendor, amount, and due date from `email.inbound_rule` or `file.watch`, schedules `N`-days-before `macos.notification` reminders, raises `macos.alarm` on the due day, and proposes `billing.mark_paid` for human approval.
3. **[extensions/packs/deploy-watch](file:///Users/advait/Documents/Projects/agents-clock/extensions/packs/deploy-watch/manifest.json)**: Subscribes to `webhook.inbound` pipeline events, triages failures with `core.ai_run` (`claude-opus-5-5`), proposes `ops.rerun_pipeline` for approval, and escalates unacknowledged alerts across stages.
4. **[extensions/packs/release-notes-watch](file:///Users/advait/Documents/Projects/agents-clock/extensions/packs/release-notes-watch/manifest.json)**: Zero-code template-only pack (`manifest.json` only) monitoring web page updates and summarizing diffs with `claude-sonnet-5-5`.

## Documentation

- [Design Note: Core/Extension Boundary & Trade-offs](file:///Users/advait/Documents/Projects/agents-clock/docs/design-note.md)
- [Extension Author Guide](file:///Users/advait/Documents/Projects/agents-clock/docs/extension-author-guide.md)
- [Public API Reference](file:///Users/advait/Documents/Projects/agents-clock/docs/api-reference.md)
