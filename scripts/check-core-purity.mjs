import fs from "node:fs";
import path from "node:path";

const repoRoot = process.cwd();
const packagesDir = path.join(repoRoot, "packages");
const forbiddenDomainRe =
  /\b(portal-rounds|bill-renewal|deploy-watch|offer\.status|offer\.tier|offer\.fee|mark_paid|rerun_pipeline|submit_decision)\b/i;
const forbiddenImportRe =
  /extensions\/(?:common|packs)|@(?:agent-cadence|agents-clock)\/(?:common|pack)-/;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|js|html|css|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = walk(packagesDir);
const violations = [];
for (const f of files) {
  const txt = fs.readFileSync(f, "utf8");
  if (forbiddenDomainRe.test(txt)) {
    violations.push(`Domain reference in ${path.relative(repoRoot, f)}`);
  }
  if (forbiddenImportRe.test(txt)) {
    violations.push(`Extension import in ${path.relative(repoRoot, f)}`);
  }
}

if (violations.length > 0) {
  console.error("Core boundary purity check FAILED:\n" + violations.join("\n"));
  process.exit(1);
}
console.log(`Checked ${files.length} files in packages/*: 0 domain or extension references found.`);
