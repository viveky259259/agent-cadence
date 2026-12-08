import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("E2E Portal Revision Rounds: detects regression on mock portal, raises critical alarm, spawns window-close follow-up, and blocks outside mutation until human approval", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");

  let portalState = {
    round: 1,
    status: "offered",
    tier: "Tier-1",
    fee: 1000,
    closesAt: "2026-12-07T18:00:00Z",
  };
  const receivedDecisions: Array<Record<string, unknown>> = [];

  const mockPortal = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/portal") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`
        <html><body>
          <div id="round-number">${portalState.round}</div>
          <div id="offer-status">${portalState.status}</div>
          <div id="offer-tier">${portalState.tier}</div>
          <div id="offer-fee">$${portalState.fee}</div>
          <div id="window-closes-at">${portalState.closesAt}</div>
        </body></html>
      `);
      return;
    }
    if (req.method === "POST" && req.url === "/decision") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      receivedDecisions.push(payload);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true, count: receivedDecisions.length }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockPortal.listen(0, "127.0.0.1", r));
  const port = (mockPortal.address() as { port: number }).port;
  const portalUrl = `http://127.0.0.1:${port}/portal`;
  const decisionUrl = `http://127.0.0.1:${port}/decision`;

  try {
    await installCommonExtensions(h.core);
    await h.core.installExtension(extPath("extensions/packs/portal-rounds"), {
      grants: {
        network: [`127.0.0.1:${port}`],
        outsideEffects: true,
      },
    });
    await h.core.grantCapabilities("common.browser-reader", {
      network: [`127.0.0.1:${port}`],
      browserProfiles: ["default"],
    });

    const task = h.core.instantiateTemplate("portal.revision_rounds", {
      title: "Mock Admissions Portal Watch",
      params: { portalUrl, decisionUrl },
      schedules: [
        {
          id: "round-poll",
          kind: "cron",
          expr: "0 */6 * * *",
          timezone: "UTC",
        },
      ],
    });

    // Round 1: Baseline capture (12:00Z)
    h.clock.setNowMs("2026-12-07T12:00:00Z");
    await h.core.tick();
    assert.equal(h.core.getTask(task.id)?.state, "scheduled");
    assert.equal(receivedDecisions.length, 0);
    assert.equal(h.core.listProposals({ taskId: task.id }).length, 0);
    assert.equal(h.core.getAttentionQueue().incidents.length, 0);

    // Round 2: Portal degrades tier, status, and fee!
    portalState = {
      round: 2,
      status: "conditional",
      tier: "Tier-2",
      fee: 1850,
      closesAt: "2026-12-07T18:00:00Z",
    };
    h.clock.setNowMs("2026-12-07T18:00:00Z");
    await h.core.tick();

    // Critical regression detected: alarm raised, task waiting ack, proposal queued, ZERO outside POSTs!
    assert.equal(receivedDecisions.length, 0, "Mock portal MUST NOT receive decision before approval");
    assert.equal(h.core.getTask(task.id)?.state, "waiting_for_acknowledgement");

    const alarms = h.core.queryAudit({ taskId: task.id, action: "notification.sent" });
    assert.ok(alarms.some((a) => a.details.notifierId === "macos.alarm"));

    const pendingProps = h.core.listProposals({ taskId: task.id, status: "pending" });
    assert.equal(pendingProps.length, 1);
    assert.equal(pendingProps[0].actionId, "portal.submit_decision");

    // Verify follow-up "Decide before the window closes" task was spawned
    const allTasks = h.core.listTasks();
    const followup = allTasks.find(
      (t) => t.parentTaskId === task.id && t.title === "Decide before the window closes"
    );
    assert.ok(followup, "Expected window-close follow-up task");
    assert.equal(followup.deadline?.dueAt, "2026-12-07T18:00:00Z");

    // Acknowledge alarm -> transitions cleanly to waiting_for_approval
    h.core.acknowledgeTask(task.id, "applicant", "Saw regression");
    assert.equal(h.core.getTask(task.id)?.state, "waiting_for_approval");
    assert.equal(receivedDecisions.length, 0);

    // Approve proposed decision -> executes POST exactly once
    await h.core.approveProposal(pendingProps[0].id, "applicant", "Send appeal");
    assert.equal(receivedDecisions.length, 1);
    assert.equal(receivedDecisions[0].decision, "appeal_regression");
    assert.equal(receivedDecisions[0].round, 2);
    assert.equal(h.core.getTask(task.id)?.state, "scheduled");

    // Extension UI panel renders round-by-round history
    const panels = await h.core.renderTaskPanels(task.id);
    const tablePanel = panels.find((p) => p.panelId === "portal.rounds_table");
    assert.ok(tablePanel);
    const tableSec = tablePanel.view.sections.find((s) => s.kind === "table");
    assert.equal(tableSec?.kind === "table" && tableSec.rows.length, 2);

    // Audit chain intact & clean pack uninstall
    assert.equal(h.core.verifyAuditChain().valid, true);
    assert.equal(await h.core.uninstallExtension("pack.portal-rounds"), true);
  } finally {
    await new Promise<void>((r) => mockPortal.close(() => r()));
    await h.cleanup();
  }
});
