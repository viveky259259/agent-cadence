import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("Deploy / CI Watch Pack: webhook failure triggers AI log summary, rerun proposal, unacknowledged escalation, UI panel, and approval-gated rerun", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");

  let rerunCount = 0;
  const mockCiServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/ci/rerun") {
      rerunCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rerunStarted: true, count: rerunCount }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mockCiServer.listen(0, "127.0.0.1", r));
  const port = (mockCiServer.address() as { port: number }).port;

  try {
    await installCommonExtensions(h.core);
    await h.core.installExtension(extPath("extensions/packs/deploy-watch"), {
      grants: {
        network: [`127.0.0.1:${port}`],
        outsideEffects: true,
      },
    });

    const ciTask = h.core.instantiateTemplate("ops.deploy_watch", {
      title: "API Gateway CI Watch",
      params: { source: "ci" },
    });

    await h.core.ingestWebhookTrigger("webhook.inbound", {
      payload: {
        source: "ci",
        deliveryId: "deliv-101",
        service: "api-gateway",
        pipelineId: "pipe-42",
        commit: "abc1234",
        status: "failed",
        logSnippet: "FATAL: worker heap out of memory in step integration-tests",
        rerunUrl: `http://127.0.0.1:${port}/ci/rerun`,
      },
    });

    assert.equal(rerunCount, 0, "CI rerun must not happen before approval");
    assert.equal(h.core.getTask(ciTask.id)?.state, "waiting_for_acknowledgement");
    assert.equal(h.core.getTaskLogs(ciTask.id).aiTranscripts.length, 1);

    h.clock.advanceByMs(16 * 60_000);
    await h.core.tick();
    const escalations = h.core.queryAudit({
      taskId: ciTask.id,
      action: "escalation.escalated",
    });
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0].details.recipient, "oncall-lead");
    assert.equal(escalations[0].details.notifierId, "macos.alarm");

    h.core.acknowledgeTask(ciTask.id, "oncall-lead");
    const prop = h.core.listProposals({ taskId: ciTask.id, status: "pending" })[0];
    assert.equal(prop.actionId, "ops.rerun_pipeline");
    await h.core.approveProposal(prop.id, "oncall-lead", "Retry after transient OOM");
    assert.equal(rerunCount, 1);

    const panels = await h.core.renderTaskPanels(ciTask.id);
    assert.ok(panels.some((p) => p.panelId === "ops.incident_timeline"));
    assert.equal(await h.core.uninstallExtension("pack.deploy-watch"), true);
  } finally {
    await new Promise<void>((r) => mockCiServer.close(() => r()));
    await h.cleanup();
  }
});
