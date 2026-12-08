import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("Zero-code template-only pack (release-notes-watch) installs, detects page changes, invokes Sonnet 5.5, notifies, and uninstalls without code", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");

  // Assert the pack truly contains zero JS/TS code files
  const packDir = extPath("extensions/packs/release-notes-watch");
  const files = fs.readdirSync(packDir);
  assert.equal(files.some((f) => f === "src" || f.endsWith(".ts") || f.endsWith(".js")), false);

  let pageVersion = "v1.0.0";
  const mockDocs = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(
      `<div id="latest-version">${pageVersion}</div><div id="release-notes">Notes for ${pageVersion}</div>`
    );
  });
  await new Promise<void>((r) => mockDocs.listen(0, "127.0.0.1", r));
  const port = (mockDocs.address() as { port: number }).port;

  try {
    await installCommonExtensions(h.core);
    await h.core.grantCapabilities("common.browser-reader", {
      network: [`127.0.0.1:${port}`],
      browserProfiles: ["default"],
    });
    await h.core.installExtension(packDir, { grantAllRequested: true });

    const rnExt = h.core.extensionHost.getExtension("pack.release-notes-watch")!;
    assert.equal(rnExt.manifest.entrypoint, undefined);

    const watchTask = h.core.instantiateTemplate("docs.page_change_watch", {
      title: "Runtime Release Notes",
      params: { targetUrl: `http://127.0.0.1:${port}/releases` },
    });

    await h.core.runNow(watchTask.id);
    assert.equal(h.core.getTaskLogs(watchTask.id).aiTranscripts.length, 0);

    pageVersion = "v1.1.0";
    await h.core.runNow(watchTask.id);
    const transcripts = h.core.getTaskLogs(watchTask.id).aiTranscripts;
    assert.equal(transcripts.length, 1);
    assert.equal(transcripts[0].model, "claude-sonnet-5-5");

    const notifs = h.core.queryAudit({ taskId: watchTask.id, action: "notification.sent" });
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].details.notifierId, "macos.notification");
    assert.equal(await h.core.uninstallExtension("pack.release-notes-watch"), true);
  } finally {
    await new Promise<void>((r) => mockDocs.close(() => r()));
    await h.cleanup();
  }
});
