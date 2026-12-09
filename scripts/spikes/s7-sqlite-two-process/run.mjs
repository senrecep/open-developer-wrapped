#!/usr/bin/env node
// S7 spike orchestrator: seeds a synthetic SQLite DB in the OS temp dir, then for each scenario copies it, starts a
// `web` and (optionally) a `worker` OS process on the same file, and prints the measurements as JSON + a table.
// Usage: node scripts/spikes/s7-sqlite-two-process/run.mjs [--duration=40] [--warmup=3] [--scenarios=A,B,C,D]
//        [--web-busy=50] [--worker-busy=5000] [--keep]
import { fork } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso } from "./common.mjs";
import { base, SCENARIOS, seed } from "./scenarios.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const durationS = Number(args.duration ?? 40);
const warmupS = Number(args.warmup ?? 3);
const BASE = base({ webBusyMs: Number(args["web-busy"] ?? 50), workerBusyMs: Number(args["worker-busy"] ?? 5000) });

const picked = (args.scenarios ?? "A,B,C,D").split(",").map((s) => s.trim().toUpperCase());

const dir = mkdtempSync(join(tmpdir(), "odw-s7-"));
const template = join(dir, "template.db");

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

const dbBytes = seed(template, BASE);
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
