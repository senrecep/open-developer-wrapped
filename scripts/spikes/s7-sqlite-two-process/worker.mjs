// S7 spike: simulated `worker` process doing owner deep sync writes. Each "page" is one BEGIN IMMEDIATE transaction
// that upserts commit_observation rows (bounded key space, so the DB does not grow without limit) until the hold-time
// budget `chunkMs` is spent (or `maxRowsPerTx`), then bumps the sync_checkpoint cursor and the sync_job lease.
// Between transactions it waits `gapMs` (a stand-in for the provider page fetch).
import { performance } from "node:perf_hooks";
import { errCode, nowIso, open, rng, sleep, summary } from "./common.mjs";

const cfg = JSON.parse(process.env.S7_CONFIG);
const db = open(cfg.dbPath, cfg.workerBusyMs);
const rand = rng(cfg.seed + 2);

const upsert = db.prepare(`INSERT INTO commit_observation(id, connection_id, repository_id, sha, author_email_norm, author_login,
  author_date, committer_date, provider_date, parent_shas_json, message_len, additions, deletions, changed_files, updated_at)
  VALUES (@id, 'conn-1', @repo, @sha, @email, 'octocat', @date, @date, @date, @parents, @len, @add, @del, @files, @now)
  ON CONFLICT(id) DO UPDATE SET additions = excluded.additions, deletions = excluded.deletions, updated_at = excluded.updated_at`);
const cursorStmt = db.prepare("UPDATE sync_checkpoint SET cursor = ?, pages = pages + 1, updated_at = ? WHERE id = 'cp-1'");
const leaseStmt = db.prepare("UPDATE sync_job SET lease_until = ?, updated_at = ? WHERE id = 'job-1'");

const hex = () => Math.floor(rand() * 0xffffffff).toString(16).padStart(8, "0");

let measuring = false;
// Graceful stop (docker compose stop -> SIGTERM forwarded by docker/entry.mjs): finish the current transaction,
// leave the loop, report and close the DB. Without this handler SIGTERM kills the process mid-transaction.
let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});
const hold = [];
const wait = [];
const commit = [];
const busy = {};
let other = 0;
let txOk = 0;
let rows = 0;

function page() {
  const t0 = performance.now();
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    if (measuring) {
      const c = errCode(e);
      c.startsWith("SQLITE_BUSY") ? (busy[c] = (busy[c] ?? 0) + 1) : other++;
    }
    return;
  }
  const tAcq = performance.now();
  let n = 0;
  let tBody = tAcq;
  try {
    const now = nowIso();
    while (n < cfg.maxRowsPerTx) {
      for (let i = 0; i < 25; i++, n++) {
        const k = Math.floor(rand() * cfg.commitKeySpace);
        upsert.run({
          id: `co-${k}`,
          repo: `repo-${k % 500}`,
          sha: `${hex()}${hex()}${hex()}${hex()}${hex()}`.slice(0, 40) + k,
          email: `dev${k % 50}@example.com`,
          date: now,
          parents: JSON.stringify([`${hex()}${hex()}`]),
          len: Math.floor(rand() * 300),
          add: Math.floor(rand() * 500),
          del: Math.floor(rand() * 200),
          files: Math.floor(rand() * 20),
          now,
        });
      }
      if (performance.now() - tAcq >= cfg.chunkMs) break;
    }
    cursorStmt.run(`cursor-${n}-${tAcq}`, now);
    leaseStmt.run(new Date(Date.now() + 60_000).toISOString(), now);
    tBody = performance.now();
    db.exec("COMMIT");
  } catch (e) {
    if (db.inTransaction) db.exec("ROLLBACK");
    if (measuring) {
      const c = errCode(e);
      c.startsWith("SQLITE_BUSY") ? (busy[c] = (busy[c] ?? 0) + 1) : other++;
    }
    return;
  }
  const t1 = performance.now();
  if (measuring) {
    txOk++;
    rows += n;
    hold.push(t1 - tAcq);
    wait.push(tAcq - t0);
    commit.push(t1 - tBody);
  }
}

process.on("message", async (msg) => {
  if (msg.type !== "start") return;
  const { startAt, warmupMs, durationMs } = msg;
  await sleep(Math.max(0, startAt - Date.now()));
  const base = performance.now();
  const end = base + warmupMs + durationMs;
  while (performance.now() < end && !stopping) {
    if (!measuring && performance.now() >= base + warmupMs) measuring = true;
    page();
    if (cfg.gapMs > 0) await sleep(cfg.gapMs);
    else await new Promise((r) => setImmediate(r));
  }
  process.send({
    type: "result",
    role: "worker",
    txOk,
    rows,
    rowsPerSec: Math.round(rows / (durationMs / 1000)),
    busy,
    other,
    holdMs: summary(hold),
    lockWaitMs: summary(wait),
    commitMs: summary(commit),
    txOver50ms: hold.filter((h) => h > 50).length,
    stoppedBySignal: stopping,
  });
  db.close();
  process.exit(0);
});
process.send({ type: "ready", role: "worker" });
