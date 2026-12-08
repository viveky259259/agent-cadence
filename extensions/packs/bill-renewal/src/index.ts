import fs from "node:fs";
import {
  ExtensionManifest,
  NextStepRequest,
  ProposedActionInput,
  Severity,
  UiPanelView,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

function parseDateOnlyUtcMs(isoDate: string): number {
  const datePart = isoDate.slice(0, 10);
  const [y, m, d] = datePart.split("-").map(Number);
  return Date.UTC(y, m - 1, d, 0, 0, 0);
}

export default defineExtension({
  manifest,
  comparators: {
    "billing.due_check": async ({ bundle, nowIso, timezone }) => {
      const f = bundle.facts;
      const vendor = String(f["bill.vendor"] ?? f["vendor"] ?? "Unknown Vendor");
      const amount = Number(f["bill.amount"] ?? f["amount"] ?? 0);
      const currency = String(f["bill.currency"] ?? f["currency"] ?? "USD");
      const dueDate = String(f["bill.dueDate"] ?? f["dueDate"] ?? "");
      const paid = Boolean(f["bill.paid"] === true);
      const remindDaysBefore = Number(f["bill.remindDaysBefore"] ?? 3);
      const ledgerPath =
        typeof f["bill.ledgerPath"] === "string" ? f["bill.ledgerPath"] : undefined;

      if (paid) {
        return {
          summary: `Bill for ${vendor} (${currency} ${amount}) is already marked paid`,
          details: { vendor, amount, dueDate, paid: true },
          severity: "info",
          factsProduced: { "bill.paid": true },
        };
      }

      if (!dueDate) {
        return {
          summary: `Bill for ${vendor} missing dueDate`,
          details: { vendor, amount },
          severity: "warn",
        };
      }

      const nowDayMs = parseDateOnlyUtcMs(nowIso);
      const dueDayMs = parseDateOnlyUtcMs(dueDate);
      const daysUntilDue = Math.round((dueDayMs - nowDayMs) / 86_400_000);

      const nextStepsRequested: NextStepRequest[] = [];
      const remindDayMs = dueDayMs - remindDaysBefore * 86_400_000;

      if (remindDayMs > nowDayMs) {
        const remindIso = new Date(remindDayMs + 9 * 3_600_000).toISOString();
        nextStepsRequested.push({
          kind: "add_task_schedule",
          dedupeKey: `bill-remind-${dueDate}`,
          schedule: {
            kind: "one_off",
            at: remindIso,
            timezone,
            catchUp: { mode: "run_once" },
          },
        });
      }

      if (dueDayMs > nowDayMs) {
        const dueIso = new Date(dueDayMs + 9 * 3_600_000).toISOString();
        nextStepsRequested.push({
          kind: "add_task_schedule",
          dedupeKey: `bill-due-${dueDate}`,
          schedule: {
            kind: "one_off",
            at: dueIso,
            timezone,
            catchUp: { mode: "run_once" },
          },
        });
      }

      let severity: Severity = "info";
      const proposedActions: ProposedActionInput[] = [];

      if (daysUntilDue <= 0) {
        severity = "critical";
      } else if (daysUntilDue <= remindDaysBefore) {
        severity = "warn";
      }

      if (daysUntilDue <= remindDaysBefore) {
        proposedActions.push({
          actionId: "billing.mark_paid",
          title: `Mark ${vendor} bill (${currency} ${amount}) as paid`,
          reason:
            daysUntilDue <= 0
              ? `Bill is due today/overdue (${dueDate})`
              : `Bill due in ${daysUntilDue} day(s) on ${dueDate}`,
          preview: {
            summary: `Record payment of ${currency} ${amount} to ${vendor} (due ${dueDate})`,
            target: ledgerPath ?? "bill-ledger",
            diffOrPayload: {
              vendor,
              amount,
              currency,
              dueDate,
              markPaid: true,
            },
          },
          input: {
            vendor,
            amount,
            currency,
            dueDate,
            ...(ledgerPath ? { ledgerPath } : {}),
          },
          idempotencyKey: `mark-paid:${vendor}:${dueDate}:${amount}`,
        });
      }

      return {
        summary:
          daysUntilDue <= 0
            ? `DUE TODAY/OVERDUE: ${vendor} ${currency} ${amount} (due ${dueDate})`
            : daysUntilDue <= remindDaysBefore
              ? `REMINDER (${daysUntilDue}d left): ${vendor} ${currency} ${amount} due ${dueDate}`
              : `Scheduled bill check for ${vendor} (${currency} ${amount}, due ${dueDate}, ${daysUntilDue}d left)`,
        details: { vendor, amount, currency, dueDate, daysUntilDue, remindDaysBefore },
        severity,
        factsProduced: {
          "bill.vendor": vendor,
          "bill.amount": amount,
          "bill.currency": currency,
          "bill.dueDate": dueDate,
          "bill.daysUntilDue": daysUntilDue,
          "bill.paid": false,
        },
        proposedActions,
        nextStepsRequested,
      };
    },
  },
  actions: {
    "billing.mark_paid": async ({ input, nowIso, approvalProof }) => {
      if (!approvalProof?.approvalId) {
        throw new Error("billing.mark_paid requires verified human approval");
      }
      const ledgerPath =
        typeof input.ledgerPath === "string" ? input.ledgerPath : undefined;
      const entry = {
        vendor: input.vendor,
        amount: input.amount,
        currency: input.currency ?? "USD",
        dueDate: input.dueDate,
        paidAt: nowIso,
        approvalId: approvalProof.approvalId,
      };
      if (ledgerPath) {
        fs.appendFileSync(ledgerPath, JSON.stringify(entry) + "\n", "utf8");
      }
      return {
        summary: `Marked ${String(input.vendor)} (${String(input.currency ?? "USD")} ${String(input.amount)}) as paid`,
        details: entry,
        severity: "info",
        factsProduced: {
          "bill.paid": true,
          "bill.paidAt": nowIso,
        },
      };
    },
  },
  uiPanels: {
    "billing.ledger_panel": async ({ bundle, nowIso }): Promise<UiPanelView> => {
      const f = bundle?.facts ?? {};
      const paid = f["bill.paid"] === true;
      const days = f["bill.daysUntilDue"];
      return {
        title: "Bill & Renewal Obligation",
        subtitle: String(f["bill.vendor"] ?? "Pending ingestion"),
        updatedAt: nowIso,
        sections: [
          {
            kind: "metric_strip",
            metrics: [
              { label: "Vendor", value: String(f["bill.vendor"] ?? "-") },
              {
                label: "Amount",
                value:
                  f["bill.amount"] !== undefined
                    ? `${String(f["bill.currency"] ?? "USD")} ${String(f["bill.amount"])}`
                    : "-",
              },
              { label: "Due Date", value: String(f["bill.dueDate"] ?? "-") },
              {
                label: "Status",
                value: paid ? "PAID" : days !== undefined && Number(days) <= 0 ? "DUE NOW" : "UNPAID",
                severity: paid ? "info" : days !== undefined && Number(days) <= 0 ? "critical" : "warn",
              },
            ],
          },
        ],
      };
    },
  },
});
