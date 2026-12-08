#!/usr/bin/env node
// S7 spike orchestrator: seeds a synthetic SQLite DB in the OS temp dir, then for each scenario copies it, starts a
// `web` and (optionally) a `worker` OS process on the same file, and prints the measurements as JSON + a table.
// Usage: node scripts/spikes/s7-sqlite-two-process/run.mjs [--duration=40] [--warmup=3] [--scenarios=A,B,C,D]
//        [--web-busy=50] [--worker-busy=5000] [--keep]
import { fork } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso, open, reportJson, rng, SCHEMA } from "./common.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const durationS = Number(args.duration ?? 40);
const warmupS = Number(args.warmup ?? 3);
const webBusyMs = Number(args["web-busy"] ?? 50);
const workerBusyMs = Number(args["worker-busy"] ?? 5000);

const BASE = {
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
};

const SCENARIOS = {
  A: { name: "baseline: web only, no worker", worker: false },
  B: { name: "worker heavy: 1 page (100 rows) per tx, 2 ms gap" },
  C: { name: "worker heavy + web audit writes 20/s", auditRate: 20 },
  D: { name: "naive worker: 500 ms transactions + audit 20/s", chunkMs: 500, maxRowsPerTx: 1e9, auditRate: 20 },
  E: { name: "time-budget chunks: 40 ms body, no row cap, 10 ms gap + audit 20/s", chunkMs: 40, maxRowsPerTx: 1e9, gapMs: 10, auditRate: 20 },
  F: { name: "worker heavy + audit 20/s, web busy_timeout 1000 ms", auditRate: 20, webBusyMs: 1000 },
  H: { name: "mid-size pages: row cap tuned to ~35-45 ms hold, 10 ms gap + audit 20/s", chunkMs: 1e9, maxRowsPerTx: Number(process.env.S7_H_ROWS ?? 2000), gapMs: 10, auditRate: 20 },
  G: { name: "worker heavy + erase (delete + wal_checkpoint TRUNCATE) 0.5/s", eraseRate: 0.5 },
};
const picked = (args.scenarios ?? "A,B,C,D").split(",").map((s) => s.trim().toUpperCase());

const dir = mkdtempSync(join(tmpdir(), "odw-s7-"));
const template = join(dir, "template.db");

function seed() {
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

function child(file, cfg) {
  const p = fork(fileURLToPath(new URL(file, import.meta.url)), [], { env: { ...process.env, S7_CONFIG: JSON.stringify(cfg) } });
  const ready = new Promise((res, rej) => {
    p.on("message", (m) => m.type === "ready" && res());
    p.on("error", rej);
  });
  const result = new Promise((res, rej) => {
    p.on("message", (m) => m.type === "result" && res(m));
    p.on("exit", (code) => code !== 0 && rej(new Error(`${file} exited with ${code}`)));
  });
  return { p, ready, result };
}

async function runScenario(id) {
  const cfg = { ...BASE, ...SCENARIOS[id], dbPath: join(dir, `${id}.db`) };
  copyFileSync(template, cfg.dbPath);
  const procs = [child("./web.mjs", cfg)];
  if (cfg.worker) procs.push(child("./worker.mjs", cfg));
  await Promise.all(procs.map((x) => x.ready));
  const msg = { type: "start", startAt: Date.now() + 300, warmupMs: warmupS * 1000, durationMs: durationS * 1000 };
  for (const x of procs) x.p.send(msg);
  const [web, worker] = await Promise.all(procs.map((x) => x.result));
  const { name, ...params } = SCENARIOS[id];
  return { id, name, params: { ...params, maxRowsPerTx: cfg.maxRowsPerTx, webBusyMs: cfg.webBusyMs, workerBusyMs: cfg.workerBusyMs, chunkMs: cfg.chunkMs, gapMs: cfg.gapMs, readRate: cfg.readRate, coldRate: cfg.coldRate, auditRate: cfg.auditRate }, web, worker: worker ?? null };
}

const dbBytes = seed();
const meta = { node: process.version, platform: `${process.platform}-${process.arch}`, durationS, warmupS, dbBytes, reportBytes: BASE.reportBytes, at: nowIso() };
console.error(`seeded template DB: ${(dbBytes / 1e6).toFixed(1)} MB`);
const results = [];
for (const id of picked) {
  console.error(`scenario ${id}: ${SCENARIOS[id].name} (${durationS}s + ${warmupS}s warmup)`);
  results.push(await runScenario(id));
}

const fmt = (o) => (o ? `${o.p50}/${o.p95}/${o.p99}/${o.max}` : "-");
const busyN = (b) => Object.values(b ?? {}).reduce((a, x) => a + x, 0);
console.log("\n| Scenario | loop p99 / max ms | read sched p50/p95/p99/max | read BUSY | coldStart ok/att, sched p95 | coldResult ok/att, p95 | audit ok/att, p95 | worker hold p50/p95/p99/max | worker tx>50ms | worker BUSY |");
console.log("|---|---|---|---|---|---|---|---|---|---|");
for (const r of results) {
  const o = r.web.ops;
  const cls = (c, k = "okFromScheduled") => (c ? `${c.ok}/${c.attempted}, ${c[k].p95}` : "-");
  console.log(
    `| ${r.id} | ${r.web.eventLoop.p99} / ${r.web.eventLoop.max} | ${fmt(o.read?.okFromScheduled)} | ${busyN(o.read?.busy)} | ${cls(o.coldStart)} | ${cls(o.coldResult)} | ${cls(o.audit)} | ${r.worker ? fmt(r.worker.holdMs) : "-"} | ${r.worker ? `${r.worker.txOver50ms}/${r.worker.txOk}` : "-"} | ${r.worker ? busyN(r.worker.busy) : "-"} |`,
  );
}
const outFile = join(dir, "results.json");
writeFileSync(outFile, JSON.stringify({ meta, results }, null, 2));
console.log(`\n${JSON.stringify({ meta, results })}`);
if (args.keep !== "true") rmSync(dir, { recursive: true, force: true });
else console.error(`kept temp dir with DBs and results.json`);
