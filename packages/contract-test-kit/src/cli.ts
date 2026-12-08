#!/usr/bin/env node
import { runExtensionContractSuite } from "./index.js";

async function main(): Promise<void> {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error("Usage: agents-clock-contract-test <extension-dir> [...]");
    process.exit(2);
  }

  let allPassed = true;
  for (const dir of dirs) {
    const report = await runExtensionContractSuite(dir);
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) allPassed = false;
  }
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
