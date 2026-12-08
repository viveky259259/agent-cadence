import path from "node:path";
import { pathToFileURL } from "node:url";
import { ExtensionDefinition } from "../protocol.js";
import { ExtensionWorkerRuntime } from "../worker.js";

async function main(): Promise<void> {
  const entrypointArg = process.argv[2];
  if (!entrypointArg) {
    throw new Error("worker-bootstrap requires extension entrypoint path argument");
  }

  const resolvedEntry = path.resolve(entrypointArg);
  const mod = (await import(pathToFileURL(resolvedEntry).href)) as {
    default?: ExtensionDefinition;
    extension?: ExtensionDefinition;
  };
  const def = mod.default ?? mod.extension;
  if (!def || !def.manifest) {
    throw new Error(
      `Extension entrypoint "${resolvedEntry}" must export default ExtensionDefinition`
    );
  }

  const runtime = new ExtensionWorkerRuntime(def);
  runtime.start();
}

main().catch((err) => {
  const e = err as Error & { code?: string };
  if (typeof process.send === "function") {
    try {
      process.send({
        jsonrpc: "2.0",
        method: "core.log",
        params: {
          level: "error",
          message: `Worker bootstrap failure: ${e.message}`,
          meta: { code: e.code },
        },
      });
    } catch {
      // Ignore
    }
  }
  process.stderr.write((e.stack || e.message) + "\n");
  process.exit(1);
});
