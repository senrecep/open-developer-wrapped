// S7 spike: simulated `web` process. Open-loop (Poisson) arrivals of fast-lane cache-hit reads, cold-path writes,
// optional audit-only writes and optional erasure (delete + wal_checkpoint(TRUNCATE)). Latency is measured from the
// scheduled arrival time (includes queueing behind a blocked event loop) and as pure statement time.
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { errCode, nowIso, open, reportJson, rng, sleep, summary } from "./common.mjs";

const cfg = JSON.parse(process.env.S7_CONFIG);
const db = open(cfg.dbPath, cfg.webBusyMs);
const rand = rng(cfg.seed + 1);

const readStmt = db.prepare(
  "SELECT id, report_json, digest FROM report_snapshot WHERE developer_id = ? ORDER BY created_at DESC LIMIT 1",
);
const quotaStmt = db.prepare(
  "INSERT INTO lookup_quota(bucket, used, updated_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET used = used + 1, updated_at = excluded.updated_at",
);
const auditStmt = db.prepare("INSERT INTO audit_log(at, actor, action, phase, subject, detail_json) VALUES (?, ?, ?, ?, ?, ?)");
const snapStmt = db.prepare(
  "INSERT INTO report_snapshot(id, developer_id, kind, period_start, period_end, report_json, created_at, digest) VALUES (?, ?, 'wrapped', '2026-01-01', '2026-12-31', ?, ?, ?)",
);
const pickSnapStmt = db.prepare("SELECT id FROM report_snapshot WHERE developer_id = ? LIMIT 1");
const delSnapStmt = db.prepare("DELETE FROM report_snapshot WHERE id = ?");

const coldJson = reportJson(rand, cfg.reportBytes);
const dev = () => `dev-${Math.floor(rand() * cfg.developers)}`;

function newClass() {
  return { attempted: 0, ok: 0, busy: {}, other: 0, okSched: [], okStmt: [], allStmt: [] };
}
const stats = { read: newClass(), coldStart: newClass(), coldResult: newClass(), audit: newClass(), erase: newClass() };
const eraseCheckpoints = { busy: 0, notBusy: 0 };

let measuring = false;
function record(cls, sched, t0, t1, err) {
  if (!measuring) return;
  const c = stats[cls];
  c.attempted++;
  c.allStmt.push(t1 - t0);
  if (err === undefined) {
    c.ok++;
    c.okSched.push(t1 - sched);
    c.okStmt.push(t1 - t0);
  } else {
    const code = errCode(err);
    if (code.startsWith("SQLITE_BUSY")) c.busy[code] = (c.busy[code] ?? 0) + 1;
    else c.other++;
  }
}

/** Runs fn in a BEGIN IMMEDIATE transaction; returns the error or undefined. */
function tx(fn) {
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    return e;
  }
  try {
    fn();
    db.exec("COMMIT");
    return undefined;
  } catch (e) {
    if (db.inTransaction) db.exec("ROLLBACK");
    return e;
  }
}

function opRead(sched) {
  const t0 = performance.now();
  let err;
  try {
    const row = readStmt.get(dev());
    if (row) JSON.parse(row.report_json);
  } catch (e) {
    err = e;
  }
  record("read", sched, t0, performance.now(), err);
}

// Cold lookup: fail-closed `started` audit row + quota bump; then (after a simulated provider call, not measured)
// snapshot insert + result audit row. If the first write is BUSY the lookup is refused ("busy"); if the second is
// BUSY the snapshot is skipped and retried on a later request (plan §14.4).
function opCold(sched) {
  const d = dev();
  const t0 = performance.now();
  const err = tx(() => {
    quotaStmt.run(`day:${d}`, nowIso());
    auditStmt.run(nowIso(), d, "cold_lookup", "started", "octocat", "{}");
  });
  record("coldStart", sched, t0, performance.now(), err);
  if (err !== undefined) return;
  setTimeout(() => {
    const s2 = performance.now();
    const err2 = tx(() => {
      snapStmt.run(`snap-${process.pid}-${s2}-${rand()}`, d, coldJson, nowIso(), "digest");
      auditStmt.run(nowIso(), d, "cold_lookup", "succeeded", "octocat", "{}");
    });
    record("coldResult", s2, s2, performance.now(), err2);
  }, cfg.providerMs);
}

function opAudit(sched) {
  const t0 = performance.now();
  const err = tx(() => auditStmt.run(nowIso(), dev(), "login", "succeeded", null, "{}"));
  record("audit", sched, t0, performance.now(), err);
}

// Erasure as done today in packages/db/src/report-snapshots.ts: delete, then wal_checkpoint(TRUNCATE).
function opErase(sched) {
  const t0 = performance.now();
  let err;
  try {
    const row = pickSnapStmt.get(dev());
    if (row) delSnapStmt.run(row.id);
    const [cp] = db.pragma("wal_checkpoint(TRUNCATE)");
    if (measuring) cp.busy ? eraseCheckpoints.busy++ : eraseCheckpoints.notBusy++;
  } catch (e) {
    err = e;
  }
  record("erase", sched, t0, performance.now(), err);
}

const ops = [
  { rate: cfg.readRate, fn: opRead },
  { rate: cfg.coldRate, fn: opCold },
  { rate: cfg.auditRate, fn: opAudit },
  { rate: cfg.eraseRate, fn: opErase },
].filter((o) => o.rate > 0);

const eld = monitorEventLoopDelay({ resolution: 1 });

process.on("message", async (msg) => {
  if (msg.type !== "start") return;
  const { startAt, warmupMs, durationMs } = msg;
  await sleep(Math.max(0, startAt - Date.now()));
  const base = performance.now();
  const measureFrom = base + warmupMs;
  const end = measureFrom + durationMs;
  for (const o of ops) o.next = base + (-Math.log(1 - rand()) * 1000) / o.rate;
  eld.enable();
  let maxGap = 0;
  let last = performance.now();
  while (performance.now() < end) {
    const now = performance.now();
    if (!measuring && now >= measureFrom) {
      measuring = true;
      eld.reset();
      maxGap = 0;
    }
    if (measuring) maxGap = Math.max(maxGap, now - last);
    for (const o of ops) {
      while (o.next <= performance.now() && o.next < end) {
        o.fn(o.next);
        o.next += (-Math.log(1 - rand()) * 1000) / o.rate;
      }
    }
    last = performance.now();
    await sleep(1);
  }
  eld.disable();
  await sleep(cfg.providerMs + 50); // let in-flight cold results finish
  const out = {};
  for (const [k, c] of Object.entries(stats)) {
    if (c.attempted === 0) continue;
    out[k] = {
      attempted: c.attempted,
      ok: c.ok,
      busy: c.busy,
      other: c.other,
      okFromScheduled: summary(c.okSched),
      okStmt: summary(c.okStmt),
      allAttemptsStmt: summary(c.allStmt),
    };
  }
  const ns = (v) => Math.round(v / 1e4) / 100; // ns -> ms, 0.01 ms
  process.send({
    type: "result",
    role: "web",
    ops: out,
    eraseCheckpoints,
    eventLoop: { p50: ns(eld.percentile(50)), p99: ns(eld.percentile(99)), max: ns(eld.max), maxTickGapMs: Math.round(maxGap * 100) / 100 },
  });
  db.close();
  process.exit(0);
});
process.send({ type: "ready", role: "web" });
