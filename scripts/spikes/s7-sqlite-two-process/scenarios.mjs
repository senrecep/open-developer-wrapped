// S7 spike: scenario definitions and template seeding, shared by run.mjs (host processes) and docker/ (containers).
import { statSync } from "node:fs";
import { nowIso, open, reportJson, rng, SCHEMA } from "./common.mjs";

/** Fixed load shared by all scenarios. */
export const base = ({ webBusyMs = 50, workerBusyMs = 5000 } = {}) => ({
  seed: 7,
  developers: 2000,
  reportBytes: 20_000,
  commitKeySpace: 200_000,
  webBusyMs,
  workerBusyMs,
  readRate: 200, // fast-lane cache-hit reads per second
  coldRate: 3, // cold lookups per second (started + result writes)
  auditRate: 0, // audit-only writes per second
  eraseRate: 0, // delete + wal_checkpoint(TRUNCATE) per second
  providerMs: 50,
  worker: true,
  chunkMs: 40, // worker body time budget per transaction (the commit comes on top)
  maxRowsPerTx: 100, // one provider page (GraphQL first:100) per transaction, plan §14.4
  gapMs: 2, // worker pause between transactions (stand-in for the page fetch; real fetches are ~100s of ms)
});

export const SCENARIOS = {
  A: { name: "baseline: web only, no worker", worker: false },
  B: { name: "worker heavy: 1 page (100 rows) per tx, 2 ms gap" },
  C: { name: "worker heavy + web audit writes 20/s", auditRate: 20 },
  D: { name: "naive worker: 500 ms transactions + audit 20/s", chunkMs: 500, maxRowsPerTx: 1e9, auditRate: 20 },
  E: { name: "time-budget chunks: 40 ms body, no row cap, 10 ms gap + audit 20/s", chunkMs: 40, maxRowsPerTx: 1e9, gapMs: 10, auditRate: 20 },
  F: { name: "worker heavy + audit 20/s, web busy_timeout 1000 ms", auditRate: 20, webBusyMs: 1000 },
  H: { name: "mid-size pages: row cap tuned to ~35-45 ms hold, 10 ms gap + audit 20/s", chunkMs: 1e9, maxRowsPerTx: Number(process.env.S7_H_ROWS ?? 2000), gapMs: 10, auditRate: 20 },
  G: { name: "worker heavy + erase (delete + wal_checkpoint TRUNCATE) 0.5/s", eraseRate: 0.5 },
};

/** Seeds the synthetic template DB at `template`; returns its size in bytes. */
export function seed(template, BASE) {
  const db = open(template, 5000);
  db.exec(SCHEMA);
  const rand = rng(BASE.seed);
  const now = nowIso();
  db.transaction(() => {
    const d = db.prepare("INSERT INTO developer VALUES (?, 'octocat', ?)");
    const s = db.prepare(
      "INSERT INTO report_snapshot(id, developer_id, kind, period_start, period_end, report_json, created_at, digest) VALUES (?, ?, 'wrapped', '2026-01-01', '2026-12-31', ?, ?, 'd')",
    );
    const json = reportJson(rand, BASE.reportBytes);
    for (let i = 0; i < BASE.developers; i++) {
      d.run(`dev-${i}`, now);
      s.run(`seed-${i}`, `dev-${i}`, json, now);
    }
    const c = db.prepare(`INSERT INTO commit_observation(id, connection_id, repository_id, sha, author_email_norm, author_login,
      author_date, committer_date, provider_date, parent_shas_json, message_len, additions, deletions, changed_files, updated_at)
      VALUES (?, 'conn-1', ?, ?, ?, 'octocat', ?, ?, ?, '[]', 10, 1, 1, 1, ?)`);
    for (let k = 0; k < BASE.commitKeySpace; k++) c.run(`co-${k}`, `repo-${k % 500}`, `seed${k}`, `dev${k % 50}@example.com`, now, now, now, now);
    db.prepare("INSERT INTO sync_job VALUES ('job-1', 'deep_sync', 'running', 'worker-1', ?, '{}', ?)").run(now, now);
    db.prepare("INSERT INTO sync_checkpoint VALUES ('cp-1', 'job-1', NULL, 0, ?)").run(now);
  })();
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  return statSync(template).size;
}
