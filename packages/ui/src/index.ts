import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Returns the filesystem directory containing static assets for the local web UI.
 */
export function getUiAssetsDir(): string {
  return path.resolve(__dirname, "../public");
}
