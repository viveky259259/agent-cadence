import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runExtensionContractSuite } from "@agents-clock/contract-test-kit";
import { IncompatibleApiVersionError } from "@agents-clock/extension-sdk";
import { createTestCore, extPath } from "../helpers.js";

const ALL_EXTENSIONS = [
  "extensions/common/snapshot-diff",
  "extensions/common/browser-reader",
  "extensions/common/email-trigger",
  "extensions/common/webhook",
  "extensions/common/file-watch",
  "extensions/common/macos-notifier",
  "extensions/common/alarm-notifier",
  "extensions/packs/portal-rounds",
  "extensions/packs/bill-renewal",
  "extensions/packs/deploy-watch",
  "extensions/packs/release-notes-watch",
  "examples/ext-hello",
];

test("Contract-test kit passes for every common extension, reference pack, template-only pack, and hello example", async () => {
  for (const rel of ALL_EXTENSIONS) {
    const report = await runExtensionContractSuite(extPath(rel));
    assert.equal(
      report.passed,
      true,
      `Contract test failed for ${rel}: ${JSON.stringify(report.checks)}`
    );
  }
});

test("Incompatible coreApiVersion is rejected cleanly at install time", async () => {
  const h = createTestCore();
  const badDir = path.join(h.tempDir, "bad-ver-ext");
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(
    path.join(badDir, "manifest.json"),
    JSON.stringify({
      id: "test.future-api",
      name: "Future API",
      version: "1.0.0",
      coreApiVersion: "^2.0.0",
      description: "Requires incompatible core v2",
      capabilities: {},
      contributions: {},
    })
  );
  try {
    await assert.rejects(
      () => h.core.installExtension(badDir),
      (err) => err instanceof IncompatibleApiVersionError
    );
  } finally {
    await h.cleanup();
  }
});
