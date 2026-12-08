import fs from "node:fs";
import { ExtensionManifest, defineExtension } from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  notifiers: {
    "macos.notification": async ({ payload }, ctx) => {
      const appleScriptArgs = [
        "-e",
        "on run argv",
        "-e",
        "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
        "-e",
        "end run",
        payload.body,
        payload.title,
        `Recipient: ${payload.recipient}`,
      ];

      const desktopRes = ctx.coreApi.deliverDesktopAlert
        ? await ctx.coreApi.deliverDesktopAlert({
            kind: "notification",
            title: payload.title,
            subtitle: `Recipient: ${payload.recipient}`,
            body: payload.body,
          })
        : { executedNative: false };

      const sinkPath =
        typeof payload.config?.sinkPath === "string" ? payload.config.sinkPath : undefined;
      const timestamp = new Date().toISOString();

      if (sinkPath) {
        fs.appendFileSync(
          sinkPath,
          JSON.stringify({
            channel: "macos.notification",
            timestamp,
            ...payload,
          }) + "\n",
          "utf8"
        );
      }

      return {
        delivered: true,
        channel: "macos.notification",
        recipient: payload.recipient,
        timestamp,
        metadata: {
          title: payload.title,
          body: payload.body,
          severity: payload.severity,
          stageIndex: payload.stageIndex,
          repeatNumber: payload.repeatNumber,
          executedNative: desktopRes.executedNative,
          osascriptCommand: { bin: "/usr/bin/osascript", args: appleScriptArgs },
        },
      };
    },
  },
});
