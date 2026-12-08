import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, createTestCore } from "../helpers.js";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(p));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".js") || entry.name.endsWith(".html")) {
      out.push(p);
    }
  }
  return out;
}

test("Core & packages contain zero references to reference packs or domain concepts", () => {
  const forbidden = /\b(portal-rounds|bill-renewal|deploy-watch|offer\.status|offer\.tier|offer\.fee|mark_paid|rerun_pipeline|submit_decision)\b/i;
  const pkgFiles = walkTsFiles(path.join(REPO_ROOT, "packages"));
  assert.ok(pkgFiles.length > 10);
  for (const file of pkgFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      forbidden.test(content),
      false,
      `Forbidden domain/pack reference found in ${file}`
    );
    assert.equal(
      /extensions\/(?:common|packs)|@(?:agent-cadence|agents-clock)\/(?:common|pack)-/.test(content),
      false,
      `Forbidden import from extensions/ found in ${file}`
    );
  }
});

test("Core runs standalone with zero extensions, SQLite is encrypted at rest, and audit log is append-only", async () => {
  const h = createTestCore();
  try {
    assert.equal(h.core.listExtensions().length, 0);

    const uniqueSecretTitle = "ULTRA_CONFIDENTIAL_TASK_TITLE_9911";
    const task = h.core.createTask({
      title: uniqueSecretTitle,
      naturalSchedule: "in 5 minutes",
      facts: { secretCheck: "CONFIDENTIAL_FACT_VALUE_8822" },
    });

    h.clock.advanceByMs(6 * 60_000);
    const tick = await h.core.tick();
    assert.equal(tick.completed.length, 1);
    assert.equal(h.core.getTask(task.id)?.state, "done");

    // Checkpoint WAL so encrypted bytes are on disk
    h.core.database.db.pragma("wal_checkpoint(TRUNCATE)");
    const dbPath = h.core.database.dbPath;
    const rawBytes = fs.readFileSync(dbPath).toString("utf8");
    assert.equal(rawBytes.includes(uniqueSecretTitle), false);
    assert.equal(rawBytes.includes("CONFIDENTIAL_FACT_VALUE_8822"), false);

    // Unencrypted /usr/bin/sqlite3 cannot read core.sqlite
    assert.throws(() => {
      execFileSync("/usr/bin/sqlite3", [dbPath, "SELECT count(*) FROM sqlite_master;"], {
        stdio: "pipe",
      });
    });

    // Append-only triggers block UPDATE & DELETE on audit_log and ai_transcripts
    assert.throws(() => {
      h.core.database.db.prepare("UPDATE audit_log SET action = 'tampered' WHERE seq = 1").run();
    }, /append-only/);
    assert.throws(() => {
      h.core.database.db.prepare("DELETE FROM audit_log WHERE seq = 1").run();
    }, /append-only/);

    const chainCheck = h.core.verifyAuditChain();
    assert.equal(chainCheck.valid, true);
    assert.ok(chainCheck.count >= 3);
  } finally {
    await h.cleanup();
  }
});
