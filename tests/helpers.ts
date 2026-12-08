import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CoreService,
  DeterministicLocalAiBackend,
  EncryptedVaultSecretStore,
  ManualSimulatedClock,
  SecretRedactor,
} from "agent-cadence-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = fs.existsSync(
  path.resolve(__dirname, "..", "package.json")
)
  ? path.resolve(__dirname, "..")
  : path.resolve(__dirname, "../..");

export function extPath(rel: string): string {
  return path.join(REPO_ROOT, rel);
}

export interface TestHarness {
  tempDir: string;
  clock: ManualSimulatedClock;
  aiBackend: DeterministicLocalAiBackend;
  core: CoreService;
  cleanup: () => Promise<void>;
}

export function createTestCore(
  initialIso = "2026-12-07T10:00:00Z",
  opts?: {
    dataDir?: string;
    maxConcurrentRuns?: number;
    defaultRpcTimeoutMs?: number;
  }
): TestHarness {
  const tempDir = opts?.dataDir
    ? fs.realpathSync(opts.dataDir)
    : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agents-clock-test-")));
  const clock = new ManualSimulatedClock(initialIso);
  const redactor = new SecretRedactor();
  const secretStore = new EncryptedVaultSecretStore(
    path.join(tempDir, "core-private"),
    redactor,
    "test-suite-vault-passphrase"
  );
  const aiBackend = new DeterministicLocalAiBackend();
  const core = new CoreService({
    dataDir: tempDir,
    clock,
    redactor,
    secretStore,
    aiBackend,
    maxConcurrentRuns: opts?.maxConcurrentRuns,
    defaultRpcTimeoutMs: opts?.defaultRpcTimeoutMs ?? 4000,
    normalTickGraceMs: 60_000,
  });

  return {
    tempDir,
    clock,
    aiBackend,
    core,
    cleanup: async () => {
      await core.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export async function installCommonExtensions(core: CoreService): Promise<void> {
  const commons = [
    "extensions/common/snapshot-diff",
    "extensions/common/browser-reader",
    "extensions/common/email-trigger",
    "extensions/common/webhook",
    "extensions/common/file-watch",
    "extensions/common/macos-notifier",
    "extensions/common/alarm-notifier",
  ];
  for (const rel of commons) {
    await core.installExtension(extPath(rel), {
      grantAllRequested: true,
      actor: "test-setup",
    });
  }
}
