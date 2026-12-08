# Extension Author Guide

Extensions extend `agents-clock` without touching `@agents-clock/core`. An extension can either be **template-only** (pure `manifest.json`, zero code) or include a **sandboxed Node worker** importing only `@agents-clock/extension-sdk`.

## 1. Package Layout & Manifest

Every extension lives in a directory containing `manifest.json`:

```json
{
  "id": "example.hello",
  "name": "Hello Example Extension",
  "version": "1.0.0",
  "coreApiVersion": "^1.0.0",
  "description": "Minimal hello extension.",
  "entrypoint": "./dist/index.js",
  "capabilities": {},
  "contributions": {
    "actions": [],
    "templates": []
  }
}
```

- `coreApiVersion`: Semver range checked against Core's `1.0.0` API at install and worker handshake time.
- `capabilities`: Explicitly declares every privileged resource needed:
  - `network`: `["127.0.0.1:8080", "api.example.com:443"]`
  - `filesystem`: `{ "read": ["/path/to/dir"], "write": ["/path/to/file"] }`
  - `browserProfiles`: `["default"]`
  - `secrets`: `["webhook_hmac"]`
  - `outsideEffects`: `true` (required if any action has `hasOutsideEffects: true`)
  - `events`: `["run.finished", "result.critical"]` (or `["*"]`)

Nothing is granted implicitly unless the user passes `--grant-requested` or runs `agents-clock ext grant`.

## 2. Contribution Types

| Contribution | Handler Signature | Purpose |
|---|---|---|
| `triggers` | `{ start?, stop?, ingest? }` | Converts external/webhook/mail/file events into `task.due` |
| `contextSources` | `(params, ctx) => ContextSourceOutput` | Populates `facts`, `urls`, `attachments`, `freeTextAppend` |
| `comparators` | `(params, ctx) => StepResult` | Evaluates facts/snapshots and returns `info \| warn \| critical` |
| `actions` | `(params, ctx) => StepResult` | Executes read-only work or approval-gated mutations |
| `notifiers` | `(params, ctx) => NotifierDeliveryReceipt` | Delivers alerts (`supportsAlarmSound` for critical alarms) |
| `templates` | Declarative JSON in `manifest.json` | Ready-made schedule, context sources, pipeline, schemas, and escalation policy |
| `uiPanels` | `(params, ctx) => UiPanelView` | Returns declarative `metric_strip`, `table`, `timeline`, `kv_list`, `bar_chart`, `callout` |
| `schemas` | Declarative JSON Schema in `manifest.json` | Registers typed `bundle`, `facts`, or `result` schemas |

## 3. Minimal "Hello" Extension

See [examples/ext-hello](file:///Users/advait/Documents/Projects/agents-clock/examples/ext-hello/src/index.ts):

```ts
import fs from "node:fs";
import { ExtensionManifest, defineExtension } from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  actions: {
    "hello.greet": async ({ input, nowIso }) => {
      const target = String(input.name ?? "world");
      return {
        summary: `Hello, ${target}! (at ${nowIso})`,
        details: { target, nowIso },
        severity: "info",
        factsProduced: { "hello.lastGreeting": `Hello, ${target}!` },
      };
    },
  },
});
```

## 4. Template-Only Packs (Zero Code)

If your use case only composes already-installed common extensions (such as `browser.read`, `snapshot.diff`, `core.ai_run`, `macos.notification`), omit `entrypoint` from `manifest.json` and include only `schemas` and `templates`. Core never spawns a worker subprocess for template-only packs.

See [extensions/packs/release-notes-watch/manifest.json](file:///Users/advait/Documents/Projects/agents-clock/extensions/packs/release-notes-watch/manifest.json) for a full example, or scaffold one with:

```bash
agents-clock templates scaffold ./my-pack --id pack.my-watch --name "My Watch"
```

## 5. Testing with `@agents-clock/contract-test-kit`

Validate manifest compatibility, JSON Schemas, outside-effect safety invariants, sandboxed worker startup/handshake, UI panel output, and clean uninstall:

```bash
node packages/contract-test-kit/dist/cli.js ./examples/ext-hello
```
