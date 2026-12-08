import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTestCore, extPath, installCommonExtensions } from "../helpers.js";

test("Bill & Renewal Pack (Email Trigger): reminds N days before, alarms on due day, renders panel, and gates mark_paid behind approval", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const maildir = path.join(h.tempDir, "maildir");
  const ledgerPath = path.join(h.tempDir, "paid-ledger.jsonl");
  fs.mkdirSync(maildir, { recursive: true });

  try {
    await installCommonExtensions(h.core);
    await h.core.grantCapabilities("common.email-trigger", {
      filesystem: { read: [maildir] },
    });
    await h.core.installExtension(extPath("extensions/packs/bill-renewal"), {
      grants: {
        filesystem: { read: [ledgerPath], write: [ledgerPath] },
        outsideEffects: true,
      },
    });

    const billTask = h.core.instantiateTemplate("billing.bill_due", {
      title: "Cloud Infrastructure Invoice",
      params: {
        "bill.remindDaysBefore": 3,
        "bill.ledgerPath": ledgerPath,
      },
    });

    const trigRes = await h.core.ingestWebhookTrigger("email.inbound_rule", {
      payload: {
        messageId: "msg-bill-001",
        from: "billing@cloudhost.local",
        subject: "Invoice #INV-99",
        body: "Vendor: CloudHost\nAmount: $149.50\nDue Date: 2026-12-10",
      },
    });
    assert.equal(trigRes.matched, true);
    assert.ok(trigRes.triggeredTasks.includes(billTask.id));

    const bundle = h.core.getLatestBundle(billTask.id)!;
    assert.equal(bundle.facts["bill.vendor"], "CloudHost");
    assert.equal(bundle.facts["bill.amount"], 149.5);
    assert.equal(bundle.facts["bill.dueDate"], "2026-12-10");

    const notifs = h.core.queryAudit({ taskId: billTask.id, action: "notification.sent" });
    assert.equal(notifs[0].details.notifierId, "macos.notification");
    assert.equal(fs.existsSync(ledgerPath), false);

    // Acknowledge reminder, then advance clock to due day (2026-12-10T09:05:00Z)
    h.core.acknowledgeTask(billTask.id, "payer");
    h.clock.setNowMs("2026-12-10T09:05:00Z");
    await h.core.tick();

    const dueNotifs = h.core.queryAudit({ taskId: billTask.id, action: "notification.sent" });
    assert.ok(dueNotifs.some((n) => n.details.notifierId === "macos.alarm"));
    assert.equal(fs.existsSync(ledgerPath), false);

    h.core.acknowledgeTask(billTask.id, "payer");
    const pending = h.core.listProposals({ taskId: billTask.id, status: "pending" });
    assert.equal(pending.length, 1);
    await h.core.approveProposal(pending[0].id, "payer", "Paid via bank");

    const ledgerLine = JSON.parse(fs.readFileSync(ledgerPath, "utf8").trim());
    assert.equal(ledgerLine.vendor, "CloudHost");
    assert.equal(ledgerLine.amount, 149.5);
    assert.equal(h.core.getLatestBundle(billTask.id)?.facts["bill.paid"], true);

    const panels = await h.core.renderTaskPanels(billTask.id);
    assert.ok(panels.some((p) => p.panelId === "billing.ledger_panel"));
    assert.equal(await h.core.uninstallExtension("pack.bill-renewal"), true);
  } finally {
    await h.cleanup();
  }
});

test("Bill & Renewal Pack (File Input): reads due date and amount from structured file and proposes mark_paid", async () => {
  const h = createTestCore("2026-12-07T10:00:00Z");
  const invoiceFile = path.join(h.tempDir, "renewal.json");
  const ledgerPath = path.join(h.tempDir, "renewal-ledger.jsonl");

  fs.writeFileSync(
    invoiceFile,
    JSON.stringify({
      "bill.vendor": "DomainRegistrar",
      "bill.amount": 42,
      "bill.dueDate": "2026-12-07",
    })
  );

  try {
    await installCommonExtensions(h.core);
    await h.core.grantCapabilities("common.file-watch", {
      filesystem: { read: [invoiceFile] },
    });
    await h.core.installExtension(extPath("extensions/packs/bill-renewal"), {
      grants: {
        filesystem: { read: [ledgerPath], write: [ledgerPath] },
        outsideEffects: true,
      },
    });

    const task = h.core.instantiateTemplate("billing.bill_due", {
      title: "Domain Renewal",
      params: {
        "bill.filePath": invoiceFile,
        "bill.ledgerPath": ledgerPath,
        "bill.remindDaysBefore": 5,
      },
    });

    await h.core.ingestWebhookTrigger("file.watch", {
      payload: { filePath: invoiceFile, mtimeMs: Date.now() },
    });

    assert.equal(h.core.getLatestBundle(task.id)?.facts["bill.vendor"], "DomainRegistrar");
    assert.equal(h.core.getLatestBundle(task.id)?.facts["bill.amount"], 42);
    const alarmNotifs = h.core.queryAudit({ taskId: task.id, action: "notification.sent" });
    assert.ok(alarmNotifs.some((n) => n.details.notifierId === "macos.alarm"));
    assert.equal(fs.existsSync(ledgerPath), false);

    h.core.acknowledgeTask(task.id, "payer");
    const prop = h.core.listProposals({ taskId: task.id, status: "pending" })[0];
    await h.core.approveProposal(prop.id, "payer");
    assert.ok(fs.existsSync(ledgerPath));
  } finally {
    await h.cleanup();
  }
});
