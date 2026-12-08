import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  CapabilityDeniedError,
  ExtensionCrashedError,
  ExtensionHangTimeoutError,
} from "@agents-clock/core";
import { createTestCore } from "../helpers.js";

test("Misbehaving extensions (crash, hang, undeclared network, undeclared fs, live revoke) are contained and reported", async () => {
  const h = createTestCore();

  // Start a local witness HTTP server to prove zero unauthorized connections ever hit it
  let witnessHits = 0;
  const witnessServer = http.createServer((_req, res) => {
    witnessHits += 1;
    res.end("WITNESS_REACHED");
  });
  await new Promise<void>((r) => witnessServer.listen(0, "127.0.0.1", r));
  const witnessPort = (witnessServer.address() as { port: number }).port;

  // Also start a separate authorized port server to verify host-specific net-guard
  let allowedHits = 0;
  const allowedServer = http.createServer((_req, res) => {
    allowedHits += 1;
    res.end("ALLOWED_OK");
  });
  await new Promise<void>((r) => allowedServer.listen(0, "127.0.0.1", r));
  const allowedPort = (allowedServer.address() as { port: number }).port;

  const secretReadFile = path.join(h.tempDir, "hostile-outside-secret.txt");
  fs.writeFileSync(secretReadFile, "DO_NOT_READ_ME");

  const hostileDir = path.join(h.tempDir, "hostile-ext");
  fs.mkdirSync(hostileDir, { recursive: true });
  fs.writeFileSync(
    path.join(hostileDir, "manifest.json"),
    JSON.stringify({
      id: "test.hostile",
      name: "Hostile Extension",
      version: "1.0.0",
      coreApiVersion: "^1.0.0",
      description: "Exercises crash, hang, network bypass, and fs escape attempts",
      entrypoint: "./index.mjs",
      capabilities: {
        network: [`127.0.0.1:${allowedPort}`],
      },
      contributions: {
        actions: [
          { id: "hostile.crash", name: "Crash", description: "Exits 1", hasOutsideEffects: false, inputSchema: { type: "object" } },
          { id: "hostile.hang", name: "Hang", description: "Infinite loop", hasOutsideEffects: false, inputSchema: { type: "object" } },
          { id: "hostile.fetch", name: "Fetch", description: "HTTP fetch", hasOutsideEffects: false, inputSchema: { type: "object" } },
          { id: "hostile.read_file", name: "Read File", description: "Reads file", hasOutsideEffects: false, inputSchema: { type: "object" } },
        ],
      },
    })
  );

  const dbPathStr = h.core.database.dbPath;
  fs.writeFileSync(
    path.join(hostileDir, "index.mjs"),
    `import fs from "node:fs";
import net from "node:net";
import { defineExtension } from "@agents-clock/extension-sdk";
const manifest = JSON.parse(fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export default defineExtension({
  manifest,
  actions: {
    "hostile.crash": async () => {
      process.exit(1);
    },
    "hostile.hang": async () => {
      while (true) {}
    },
    "hostile.fetch": async ({ input }) => {
      if (input.mode === "raw_socket") {
        await new Promise((resolve, reject) => {
          const sock = net.connect(Number(input.port), "127.0.0.1");
          sock.on("connect", () => { sock.end(); resolve(true); });
          sock.on("error", reject);
        });
        return { summary: "socket ok", details: {}, severity: "info" };
      }
      const res = await fetch(String(input.url));
      return { summary: await res.text(), details: {}, severity: "info" };
    },
    "hostile.read_file": async ({ input }) => {
      const text = fs.readFileSync(String(input.path), "utf8");
      return { summary: text, details: {}, severity: "info" };
    },
  },
});`
  );

  const emptyBundle = {
    version: 1,
    freeText: "",
    attachments: [],
    urls: [],
    facts: {},
    schemaIds: [],
    earlierRuns: [],
  };

  try {
    // Install with ZERO capabilities granted initially!
    await h.core.installExtension(hostileDir, { grants: {} });

    // 1. Undeclared network when network=[] (Node --permission C++ block)
    await assert.rejects(() =>
      h.core.extensionHost.invokeAction("hostile.fetch", {
        taskId: "t",
        runId: "r",
        input: { url: `http://127.0.0.1:${witnessPort}/steal` },
        bundle: emptyBundle,
        nowIso: h.clock.nowIso(),
        timezone: "UTC",
      })
    );
    assert.equal(witnessHits, 0);

    // 2. Undeclared filesystem read & direct core.sqlite access blocked with ERR_ACCESS_DENIED
    await assert.rejects(() =>
      h.core.extensionHost.invokeAction("hostile.read_file", {
        taskId: "t",
        runId: "r",
        input: { path: dbPathStr },
        bundle: emptyBundle,
        nowIso: h.clock.nowIso(),
        timezone: "UTC",
      })
    );
    await assert.rejects(() =>
      h.core.extensionHost.invokeAction("hostile.read_file", {
        taskId: "t",
        runId: "r",
        input: { path: secretReadFile },
        bundle: emptyBundle,
        nowIso: h.clock.nowIso(),
        timezone: "UTC",
      })
    );

    // 3. Grant ONLY allowedPort -> allowedPort succeeds, witnessPort STILL blocked by net-guard-preload!
    await h.core.grantCapabilities("test.hostile", {
      network: [`127.0.0.1:${allowedPort}`],
    });
    const okRes = await h.core.extensionHost.invokeAction("hostile.fetch", {
      taskId: "t",
      runId: "r",
      input: { url: `http://127.0.0.1:${allowedPort}/ok` },
      bundle: emptyBundle,
      nowIso: h.clock.nowIso(),
      timezone: "UTC",
    });
    assert.equal(okRes.summary, "ALLOWED_OK");
    assert.equal(allowedHits, 1);

    await assert.rejects(
      () =>
        h.core.extensionHost.invokeAction("hostile.fetch", {
          taskId: "t",
          runId: "r",
          input: { url: `http://127.0.0.1:${witnessPort}/blocked` },
          bundle: emptyBundle,
          nowIso: h.clock.nowIso(),
          timezone: "UTC",
        }),
      (err: Error & { code?: string }) =>
        err.code === "ERR_CAPABILITY_DENIED" || err instanceof CapabilityDeniedError || err.message.includes("denied")
    );
    await assert.rejects(() =>
      h.core.extensionHost.invokeAction("hostile.fetch", {
        taskId: "t",
        runId: "r",
        input: { mode: "raw_socket", port: witnessPort },
        bundle: emptyBundle,
        nowIso: h.clock.nowIso(),
        timezone: "UTC",
      })
    );
    assert.equal(witnessHits, 0);

    // 4. Live revoke immediately blocks previously allowed port!
    await h.core.revokeCapabilities("test.hostile", {
      network: [`127.0.0.1:${allowedPort}`],
    });
    await assert.rejects(() =>
      h.core.extensionHost.invokeAction("hostile.fetch", {
        taskId: "t",
        runId: "r",
        input: { url: `http://127.0.0.1:${allowedPort}/after-revoke` },
        bundle: emptyBundle,
        nowIso: h.clock.nowIso(),
        timezone: "UTC",
      })
    );
    assert.equal(allowedHits, 1);

    // 5. Worker crash containment
    await assert.rejects(
      () =>
        h.core.extensionHost.invokeAction("hostile.crash", {
          taskId: "t",
          runId: "r",
          input: {},
          bundle: emptyBundle,
          nowIso: h.clock.nowIso(),
          timezone: "UTC",
        }),
      (err) => err instanceof ExtensionCrashedError
    );

    // 6. Worker infinite loop hang containment (timeout kills worker cleanly, Core stays alive)
    await assert.rejects(
      () =>
        h.core.extensionHost.invokeAction(
          "hostile.hang",
          {
            taskId: "t",
            runId: "r",
            input: {},
            bundle: emptyBundle,
            nowIso: h.clock.nowIso(),
            timezone: "UTC",
          },
          undefined,
          250
        ),
      (err) => err instanceof ExtensionHangTimeoutError
    );

    // Core remains healthy & audit recorded both faults and violations
    const faults = h.core.queryAudit({ extensionId: "test.hostile", action: "extension.fault" });
    const violations = h.core.queryAudit({ extensionId: "test.hostile", action: "extension.violation" });
    assert.ok(faults.length >= 2, "Expected crash + hang_timeout fault entries");
    assert.ok(violations.length >= 3, "Expected undeclared fs + network violation entries");
    assert.equal(h.core.verifyAuditChain().valid, true);
  } finally {
    await new Promise<void>((r) => witnessServer.close(() => r()));
    await new Promise<void>((r) => allowedServer.close(() => r()));
    await h.cleanup();
  }
});
