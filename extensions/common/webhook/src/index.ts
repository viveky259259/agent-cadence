import crypto from "node:crypto";
import fs from "node:fs";
import {
  ExtensionManifest,
  defineExtension,
} from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  triggers: {
    "webhook.inbound": {
      async ingest(params, ctx) {
        const headers = params.headers ?? {};
        const secretHandleName = headers["x-webhook-secret-handle"];
        if (secretHandleName) {
          const sigHeader = headers["x-hub-signature-256"] || headers["x-signature-sha256"] || "";
          const { value: secret } = await ctx.coreApi.resolveGrantedSecret({
            handleName: secretHandleName,
          });
          const bodyStr = params.rawBody ?? JSON.stringify(params.payload);
          const expected =
            "sha256=" +
            crypto.createHmac("sha256", secret).update(bodyStr).digest("hex");
          if (sigHeader !== expected) {
            return { matched: false };
          }
        }

        const idempotencyKey =
          headers["x-delivery-id"] ||
          (typeof params.payload.deliveryId === "string"
            ? params.payload.deliveryId
            : undefined);

        return {
          matched: true,
          payload: params.payload,
          idempotencyKey,
        };
      },
    },
  },
  actions: {
    "http.get": async ({ input }) => {
      const url = String(input.url);
      const res = await fetch(url, {
        method: "GET",
        headers: (input.headers as Record<string, string>) ?? {},
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Keep text
      }
      return {
        summary: `HTTP GET ${url} -> ${res.status}`,
        details: { status: res.status, body: parsed },
        severity: res.ok ? "info" : "warn",
      };
    },
    "http.mutate": async ({ input, approvalProof }) => {
      if (!approvalProof?.approvalId) {
        throw new Error("http.mutate requires approvalProof");
      }
      const url = String(input.url);
      const method = String(input.method || "POST");
      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...((input.headers as Record<string, string>) ?? {}),
        },
        body: input.body ? JSON.stringify(input.body) : undefined,
      });
      const text = await res.text();
      return {
        summary: `HTTP ${method} ${url} -> ${res.status}`,
        details: { status: res.status, response: text },
        severity: res.ok ? "info" : "critical",
      };
    },
  },
});
