import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTestCore, extPath } from "../helpers.js";

test("Escalation repeats, escalates stages, handles snooze & ack, and enforces quiet hours with critical override", async () => {
  // Start at 23:00 America/New_York (inside quiet hours 22:00 - 07:00) -> 2026-12-08T04:00:00Z
  const h = createTestCore("2026-12-08T04:00:00Z");
  const sinkLog = path.join(h.tempDir, "alerts.jsonl");

  try {
    await h.core.installExtension(extPath("extensions/common/macos-notifier"), {
      grants: { filesystem: { write: [sinkLog] } },
    });
    await h.core.installExtension(extPath("extensions/common/alarm-notifier"), {
      grants: { filesystem: { write: [sinkLog] } },
    });

    // Build a tiny helper comparator that returns configured severity
    const cmpDir = path.join(h.tempDir, "sev-cmp");
    fs.mkdirSync(cmpDir, { recursive: true });
    fs.writeFileSync(
      path.join(cmpDir, "manifest.json"),
      JSON.stringify({
        id: "test.sev",
        name: "Severity Test",
        version: "1.0.0",
        coreApiVersion: "^1.0.0",
        description: "Returns severity from input",
        entrypoint: "./index.mjs",
        capabilities: {},
        contributions: {
          comparators: [{ id: "test.sev_emit", name: "Sev Emit", description: "Emits severity" }],
        },
      })
    );
    fs.writeFileSync(
      path.join(cmpDir, "index.mjs"),
      `import fs from "node:fs";
import { defineExtension } from "@agents-clock/extension-sdk";
const manifest = JSON.parse(fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
export default defineExtension({
  manifest,
  comparators: {
    "test.sev_emit": async ({ config }) => ({
      summary: "Alert level " + String(config.severity),
      details: {},
      severity: config.severity || "info",
    }),
  },
});`
    );
    await h.core.installExtension(cmpDir);

    // 1. Warn alert during quiet hours (23:00 NY) is deferred until 07:00 NY (12:00Z)
    const warnTask = h.core.createTask({
      title: "Quiet Hours Warn Task",
      pipeline: [
        { id: "c1", kind: "comparator", refId: "test.sev_emit", input: { severity: "warn" } },
      ],
      escalationPolicy: {
        triggerOnSeverity: "warn",
        requireAcknowledgement: true,
        quietHours: {
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timezone: "America/New_York",
          criticalOverride: true,
        },
        stages: [
          {
            afterMinutes: 0,
            repeatEveryMinutes: 10,
            maxRepeats: 2,
            notifierId: "macos.notification",
            recipient: "primary",
            config: { sinkPath: sinkLog },
          },
          {
            afterMinutes: 15,
            notifierId: "macos.alarm",
            recipient: "lead",
            config: { sinkPath: sinkLog },
          },
        ],
      },
    });

    await h.core.runNow(warnTask.id);
    assert.equal(h.core.getTask(warnTask.id)?.state, "waiting_for_acknowledgement");
    assert.equal(fs.existsSync(sinkLog), false, "Warn alert must be suppressed during quiet hours");
    assert.ok(
      h.core.queryAudit({ taskId: warnTask.id, action: "notification.deferred_quiet_hours" }).length === 1
    );

    // Advance past quiet hours end (07:05 NY = 12:05Z -> +8h5m) -> deferred alert delivers!
    h.clock.advanceByMs((8 * 60 + 5) * 60_000);
    await h.core.tick();
    let lines = fs.readFileSync(sinkLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].channel, "macos.alarm");
    assert.equal(lines[0].recipient, "lead"); // > 15m elapsed since openedAt -> escalated to Stage 1!

    // Acknowledge closes incident
    h.core.acknowledgeTask(warnTask.id, "advait", "Handled");
    assert.equal(h.core.getTask(warnTask.id)?.state, "done");

    // 2. Critical alert during quiet hours overrides immediately + tests snooze/wake
    h.clock.setNowMs("2026-12-09T04:00:00Z"); // 23:00 NY next night
    const critTask = h.core.createTask({
      title: "Critical Override Task",
      pipeline: [
        { id: "c2", kind: "comparator", refId: "test.sev_emit", input: { severity: "critical" } },
      ],
      escalationPolicy: {
        triggerOnSeverity: "warn",
        requireAcknowledgement: true,
        quietHours: {
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timezone: "America/New_York",
          criticalOverride: true,
        },
        stages: [
          {
            afterMinutes: 0,
            repeatEveryMinutes: 5,
            maxRepeats: 2,
            notifierId: "macos.notification",
            recipient: "oncall-1",
            config: { sinkPath: sinkLog },
          },
          {
            afterMinutes: 10,
            notifierId: "macos.alarm",
            recipient: "oncall-2",
            config: { sinkPath: sinkLog },
          },
        ],
      },
    });

    await h.core.runNow(critTask.id);
    lines = fs.readFileSync(sinkLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2, "Critical alert must override quiet hours immediately");
    assert.equal(lines[1].recipient, "oncall-1");
    assert.ok(
      h.core.queryAudit({ taskId: critTask.id, action: "notification.critical_override" }).length === 1
    );

    // Snooze for 3 minutes -> state becomes 'snoozed', no repeat fires during snooze
    h.core.snoozeTask(critTask.id, "3 minutes", "advait");
    assert.equal(h.core.getTask(critTask.id)?.state, "snoozed");

    // Advance 12 minutes -> snooze expires -> wakes & escalates to stage 1 ('oncall-2' alarm)!
    h.clock.advanceByMs(12 * 60_000);
    await h.core.tick();
    assert.equal(h.core.getTask(critTask.id)?.state, "waiting_for_acknowledgement");
    lines = fs.readFileSync(sinkLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[lines.length - 1].channel, "macos.alarm");
    assert.equal(lines[lines.length - 1].recipient, "oncall-2");
  } finally {
    await h.cleanup();
  }
});
