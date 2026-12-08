import fs from "node:fs";
import { ExtensionManifest, defineExtension } from "agent-cadence-sdk";

const manifest = JSON.parse(
  fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
) as ExtensionManifest;

export default defineExtension({
  manifest,
  actions: {
    "hello.greet": async ({ input, nowIso }) => {
      const target = String(input.name ?? "world");
      return {
        summary: `Hello, ${target}! (at ${nowIso})`,
        details: { target, nowIso },
        severity: "info",
        factsProduced: { "hello.lastGreeting": `Hello, ${target}!` },
      };
    },
  },
});
