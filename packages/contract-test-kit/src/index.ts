import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AjvPkg from "ajv";
import addFormatsPkg from "ajv-formats";
import {
  CORE_EXTENSION_API_VERSION,
  ExtensionManifest,
  UiPanelView,
  assertCompatibleManifest,
} from "@agents-clock/extension-sdk";
import {
  CoreService,
  DeterministicLocalAiBackend,
  EncryptedVaultSecretStore,
  ManualSimulatedClock,
  SecretRedactor,
} from "@agents-clock/core";

type AjvCtorType = new (opts?: Record<string, unknown>) => {
  compile(schema: Record<string, unknown>): unknown;
};

const AjvCtor =
  (AjvPkg as unknown as { default?: AjvCtorType }).default ??
  (AjvPkg as unknown as AjvCtorType);
const addFormatsFn =
  (addFormatsPkg as unknown as { default?: (a: unknown) => void }).default ??
  (addFormatsPkg as unknown as (a: unknown) => void);

export interface ContractCheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface ContractTestReport {
  extensionDir: string;
  extensionId: string;
  version: string;
  passed: boolean;
  checks: ContractCheckResult[];
}

export async function runExtensionContractSuite(
  extensionDir: string
): Promise<ContractTestReport> {
  const absDir = path.resolve(extensionDir);
  const checks: ContractCheckResult[] = [];
  let manifest: ExtensionManifest | null = null;

  const pushCheck = (name: string, passed: boolean, detail?: string) => {
    checks.push({ name, passed, detail });
  };

  // 1. Manifest structure + core API version compatibility
  try {
    const manifestPath = path.join(absDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Missing manifest.json at ${manifestPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    manifest = assertCompatibleManifest(raw, CORE_EXTENSION_API_VERSION);
    pushCheck(
      "manifest.compatibility",
      true,
      `id=${manifest.id} version=${manifest.version} coreApi=${manifest.coreApiVersion}`
    );
  } catch (err) {
    pushCheck("manifest.compatibility", false, (err as Error).message);
    return {
      extensionDir: absDir,
      extensionId: "unknown",
      version: "0.0.0",
      passed: false,
      checks,
    };
  }

  // 2. JSON Schema compilation checks across all contributions
  try {
    const ajv = new AjvCtor({ allErrors: true, strict: false });
    addFormatsFn(ajv);
    const schemasToCompile: Array<{ label: string; schema?: Record<string, unknown> }> = [];
    for (const s of manifest.contributions.schemas ?? []) {
      schemasToCompile.push({ label: `schema:${s.id}`, schema: s.jsonSchema });
    }
    for (const a of manifest.contributions.actions ?? []) {
      schemasToCompile.push({ label: `action:${a.id}:input`, schema: a.inputSchema });
      schemasToCompile.push({ label: `action:${a.id}:output`, schema: a.outputSchema });
    }
    for (const t of manifest.contributions.triggers ?? []) {
      schemasToCompile.push({ label: `trigger:${t.id}:payload`, schema: t.payloadSchema });
      schemasToCompile.push({ label: `trigger:${t.id}:config`, schema: t.configSchema });
    }
    for (const cs of manifest.contributions.contextSources ?? []) {
      schemasToCompile.push({ label: `contextSource:${cs.id}:config`, schema: cs.configSchema });
      schemasToCompile.push({ label: `contextSource:${cs.id}:facts`, schema: cs.producedFactsSchema });
    }
    for (const cmp of manifest.contributions.comparators ?? []) {
      schemasToCompile.push({ label: `comparator:${cmp.id}:config`, schema: cmp.configSchema });
    }
    for (const not of manifest.contributions.notifiers ?? []) {
      schemasToCompile.push({ label: `notifier:${not.id}:config`, schema: not.configSchema });
    }
    for (const tpl of manifest.contributions.templates ?? []) {
      schemasToCompile.push({ label: `template:${tpl.id}:params`, schema: tpl.parametersSchema });
    }
    for (const item of schemasToCompile) {
      if (item.schema) {
        ajv.compile(item.schema);
      }
    }
    pushCheck(
      "schemas.valid_json_schema",
      true,
      `Compiled ${schemasToCompile.filter((x) => Boolean(x.schema)).length} schema(s)`
    );
  } catch (err) {
    pushCheck("schemas.valid_json_schema", false, (err as Error).message);
  }

  // 3. Security invariant: outside-effect actions cannot be exposed as AI tools
  try {
    for (const a of manifest.contributions.actions ?? []) {
      if (a.hasOutsideEffects && a.exposeAsAiTool) {
        throw new Error(`Outside-effect action "${a.id}" exposes itself as AI tool`);
      }
      if (a.hasOutsideEffects && !manifest.capabilities.outsideEffects) {
        throw new Error(
          `Action "${a.id}" has outside effects without capabilities.outsideEffects=true`
        );
      }
    }
    pushCheck("capabilities.security_invariants", true);
  } catch (err) {
    pushCheck("capabilities.security_invariants", false, (err as Error).message);
  }

  // 4. Template integrity check
  try {
    for (const tpl of manifest.contributions.templates ?? []) {
      if (!tpl.pipeline || tpl.pipeline.length === 0) {
        throw new Error(`Template "${tpl.id}" has an empty pipeline`);
      }
      for (const step of tpl.pipeline) {
        if (!step.id || !step.refId) {
          throw new Error(`Template "${tpl.id}" contains invalid pipeline step`);
        }
      }
    }
    pushCheck(
      "templates.well_formed",
      true,
      `${(manifest.contributions.templates ?? []).length} template(s)`
    );
  } catch (err) {
    pushCheck("templates.well_formed", false, (err as Error).message);
  }

  // 5. Sandboxed lifecycle, handshake, UI panel smoke render, and clean uninstall
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ac-contract-"));
  const clock = new ManualSimulatedClock("2026-12-07T10:00:00Z");
  const redactor = new SecretRedactor();
  const secretStore = new EncryptedVaultSecretStore(
    path.join(tempRoot, "core-private"),
    redactor,
    "contract-test-key"
  );
  const core = new CoreService({
    dataDir: tempRoot,
    clock,
    secretStore,
    aiBackend: new DeterministicLocalAiBackend(),
  });

  try {
    const installed = await core.installExtension(absDir, {
      grantAllRequested: true,
      actor: "contract-test-kit",
    });
    pushCheck("lifecycle.install", installed.id === manifest.id);

    if (manifest.entrypoint) {
      const pingOk = await core.extensionHost.pingWorker(manifest.id, 4000);
      pushCheck("worker.handshake_and_ping", pingOk);

      for (const panel of manifest.contributions.uiPanels ?? []) {
        const view: UiPanelView = await core.extensionHost.renderUiPanel(panel.id, {
          task: {
            id: "synthetic-task",
            title: "Synthetic Contract Task",
            owner: "contract-test",
            tags: [],
            state: "scheduled",
            schedules: [],
            createdAt: clock.nowIso(),
            updatedAt: clock.nowIso(),
          },
          bundle: {
            version: 1,
            freeText: "",
            attachments: [],
            urls: [],
            facts: {},
            schemaIds: [],
            earlierRuns: [],
          },
          nowIso: clock.nowIso(),
        });
        const validPanel =
          typeof view?.title === "string" &&
          typeof view?.updatedAt === "string" &&
          Array.isArray(view?.sections);
        pushCheck(`uiPanel.${panel.id}`, validPanel);
      }
    } else {
      pushCheck("worker.template_only_no_subprocess", true);
    }

    const uninstalled = await core.uninstallExtension(manifest.id, "contract-test-kit");
    pushCheck("lifecycle.uninstall", uninstalled);
  } catch (err) {
    pushCheck("lifecycle.runtime", false, (err as Error).message);
  } finally {
    await core.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  return {
    extensionDir: absDir,
    extensionId: manifest.id,
    version: manifest.version,
    passed: checks.every((c) => c.passed),
    checks,
  };
}
