import fs from "node:fs";
import { ExtensionManifest, defineExtension } from "@agents-clock/extension-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  notifiers: {
    "macos.alarm": async ({ payload }, ctx) => {
      const soundFile =
        typeof payload.config?.soundFile === "string"
          ? payload.config.soundFile
          : "/System/Library/Sounds/Sosumi.aiff";
      const timestamp = new Date().toISOString();

      const desktopRes = ctx.coreApi.deliverDesktopAlert
        ? await ctx.coreApi.deliverDesktopAlert({
            kind: "alarm",
            title: payload.title,
            subtitle: `Recipient: ${payload.recipient}`,
            body: payload.body,
            soundFile,
          })
        : { executedNative: false };

      const sinkPath =
        typeof payload.config?.sinkPath === "string" ? payload.config.sinkPath : undefined;

      if (sinkPath) {
        fs.appendFileSync(
          sinkPath,
          JSON.stringify({
            channel: "macos.alarm",
            soundFile,
            timestamp,
            ...payload,
          }) + "\n",
          "utf8"
        );
      }

      return {
        delivered: true,
        channel: "macos.alarm",
        recipient: payload.recipient,
        timestamp,
        metadata: {
          alarmSound: true,
          soundFile,
          executedNative: desktopRes.executedNative,
          afplayCommand: { bin: "/usr/bin/afplay", args: [soundFile] },
          title: payload.title,
          body: payload.body,
          severity: payload.severity,
        },
      };
    },
  },
});
