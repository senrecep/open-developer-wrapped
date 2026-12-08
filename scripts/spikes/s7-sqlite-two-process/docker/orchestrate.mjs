#!/usr/bin/env node
// S7 spike, container orchestration (runs on the Docker host, drives compose.yaml). Spike-only code.
// For each run: stop Litestream, reset /data/odw.db from the template, optionally start Litestream and wait for its
// initial snapshot, start `web` and `worker` as two containers on the shared volume, collect their result JSON.
// Then a graceful-stop / hard-kill test of the worker and a Litestream restore into a fresh volume.
// Usage: node scripts/spikes/s7-sqlite-two-process/docker/orchestrate.mjs [--duration=30] [--warmup=3]
//        [--plan=B:on:3,H:on:3,D:on,G:on,G:off,B:off] [--no-stop-test] [--out=results.json]
// Ends with `docker compose down -v` unless --keep.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { base, SCENARIOS } from "../scenarios.mjs";

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? "true"]; }));
const durationS = Number(args.duration ?? 30);
const warmupS = Number(args.warmup ?? 3);
const plan = (args.plan ?? "B:on:3,H:on:3,D:on,G:on,G:off,B:off").split(",").flatMap((p) => {
  const [id, ls, n] = p.split(":");
  return Array.from({ length: Number(n ?? 1) }, () => ({ id: id.toUpperCase(), litestream: ls !== "off" }));
});
const cwd = fileURLToPath(new URL(".", import.meta.url));
const log = (...m) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dc(cmdArgs, env = {}, opts = {}) {
  return execFileSync("docker", ["compose", ...cmdArgs], { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", opts.stderr ?? "pipe"], maxBuffer: 64 << 20 });
}
const tools = (...a) => JSON.parse(dc(["run", "--rm", "-T", "tools", ...a]).trim().split("\n").pop());
const lsUp = () => dc(["--profile", "litestream", "up", "-d", "litestream"]);
const lsDown = () => dc(["--profile", "litestream", "rm", "-sf", "litestream"]);
const lsLogs = () => dc(["--profile", "litestream", "logs", "--no-log-prefix", "litestream"]);
const state = (svc) => {
  const id = dc(["ps", "-aq", svc]).trim();
  return id ? execFileSync("docker", ["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", id], { encoding: "utf8" }).trim().split(" ") : ["missing", "-1"];
};

async function waitReplica() {
  let prev = -1;
  for (let i = 0; i < 60; i++) {
    const r = tools("replica");
    if (r.files > 0 && r.bytes === prev) return r;
    prev = r.bytes;
    await sleep(1000);
  }
  throw new Error("litestream: no stable initial snapshot after 60 s");
}

async function reset(litestream) {
  lsDown();
  dc(["rm", "-sf", "web", "worker"]);
  dc(["run", "--rm", "-T", "tools", "prep"]);
  if (!litestream) return null;
  lsUp();
  return waitReplica();
}

async function waitExit(svcs, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (svcs.every((s) => state(s)[0] === "exited")) return svcs.map((s) => state(s)[1]);
    await sleep(500);
  }
  throw new Error(`${svcs} did not exit within ${timeoutMs} ms`);
}

async function scenario(id, litestream) {
  const cfg = { ...base(), ...SCENARIOS[id], dbPath: "/data/odw.db" };
  const replicaStart = await reset(litestream);
  const env = { S7_CONFIG: JSON.stringify(cfg), S7_ROLES: cfg.worker ? "web,worker" : "web", S7_WARMUP_S: String(warmupS), S7_DURATION_S: String(durationS) };
  const svcs = cfg.worker ? ["web", "worker"] : ["web"];
  dc(["up", "-d", "--no-deps", "--force-recreate", ...svcs], env);
  const codes = await waitExit(svcs, (warmupS + durationS + 60) * 1000);
  const res = tools("results");
  let ls = null;
  if (litestream) {
    const logs = lsLogs();
    ls = { replicaStart, replicaEnd: tools("replica"), logErrorLines: logs.split("\n").filter((l) => /level=(ERROR|WARN)|error/i.test(l)).slice(0, 5) };
  }
  return { id, litestream, exitCodes: codes, cfg: { maxRowsPerTx: cfg.maxRowsPerTx, chunkMs: cfg.chunkMs, gapMs: cfg.gapMs, auditRate: cfg.auditRate, eraseRate: cfg.eraseRate }, web: res.web, worker: res.worker ?? null, litestreamInfo: ls };
}

async function stopAndRestoreTest() {
  const out = {};
  await reset(true);
  const cfg = { ...base(), ...SCENARIOS.B, dbPath: "/data/odw.db" };
  const env = { S7_CONFIG: JSON.stringify(cfg), S7_ROLES: "worker", S7_WARMUP_S: "1", S7_DURATION_S: "300" };
  // 1) graceful: SIGTERM via `compose stop` (stop_grace_period 10s) while the worker is writing.
  dc(["up", "-d", "--no-deps", "--force-recreate", "worker"], env);
  await sleep(8000);
  const before = tools("check");
  let t0 = Date.now();
  dc(["stop", "worker"]);
  out.graceful = { stopMs: Date.now() - t0, exit: state("worker"), pagesWhileRunning: before.checkpointPages, worker: tools("results").worker, after: tools("check") };
  // 2) hard kill mid-write (SIGKILL, no chance to finish the transaction).
  dc(["run", "--rm", "-T", "--entrypoint", "rm", "tools", "-f", "/data/ctl/worker.ready", "/data/ctl/worker.json"]);
  dc(["up", "-d", "--no-deps", "--force-recreate", "worker"], env);
  await sleep(6000);
  t0 = Date.now();
  dc(["kill", "-s", "SIGKILL", "worker"]);
  await sleep(500);
  out.hardKill = { exit: state("worker"), after: tools("check") };
  // 3) restore: writers are stopped; give Litestream time to ship the tail, stop it, restore into a fresh volume.
  await sleep(5000);
  out.sourceBeforeRestore = tools("check");
  out.replica = tools("replica");
  lsDown();
  dc(["run", "--rm", "-T", "--entrypoint", "sh", "tools", "-c", "rm -rf /restore/*"]);
  t0 = Date.now();
  out.restoreLog = dc(["--profile", "tools", "run", "--rm", "-T", "restore"], {}, { stderr: "pipe" }).trim().split("\n").slice(-3);
  out.restoreMs = Date.now() - t0;
  out.restored = tools("check", "/restore/odw.db");
  const keys = ["checkpointPages", "checkpointCursor", "commitRows", "commitMaxUpdated", "auditRows", "snapshotRows"];
  out.restoredMatchesSource = keys.every((k) => out.restored[k] === out.sourceBeforeRestore[k]);
  return out;
}

const meta = { at: new Date().toISOString(), durationS, warmupS, docker: execFileSync("docker", ["info", "--format", "{{.OperatingSystem}} | kernel {{.KernelVersion}} | {{.NCPU}} cpu | {{.MemTotal}} B"], { encoding: "utf8" }).trim() };
log("build + seed");
dc(["build", "web"]);
meta.image = tools("seed");
meta.fs = dc(["run", "--rm", "-T", "--entrypoint", "sh", "tools", "-c", "df -T /data | tail -1 | awk '{print $2}'"]).trim();
const runs = [];
let stopTest = null;
try {
  for (const [i, p] of plan.entries()) {
    log(`run ${i + 1}/${plan.length}: ${p.id} litestream=${p.litestream ? "on" : "off"}`);
    runs.push(await scenario(p.id, p.litestream));
    if (args.out) writeFileSync(args.out, JSON.stringify({ meta, runs }, null, 2));
  }
  if (args["no-stop-test"] !== "true") {
    log("graceful stop / hard kill / restore test");
    stopTest = await stopAndRestoreTest();
  }
} finally {
  if (args.out) writeFileSync(args.out, JSON.stringify({ meta, runs, stopTest }, null, 2));
  if (args.keep !== "true") {
    log("docker compose down -v");
    dc(["--profile", "tools", "--profile", "litestream", "down", "-v", "--remove-orphans"]);
  }
}

const f = (o, k = ["p50", "p95", "p99", "max"]) => (o ? k.map((x) => o[x]).join("/") : "-");
const sum = (b) => Object.values(b ?? {}).reduce((a, x) => a + x, 0);
console.log(`\n${JSON.stringify(meta)}`);
console.log("| Run | LS | loop p99/max | read p50/p95/p99/max | read BUSY | cold start ok/att p95 | cold result ok/att p95 | audit ok/att p95 | web other err | worker hold p50/p95/p99/max | commit p95/max | tx>50ms | worker BUSY/other | erase TRUNCATE busy | WAL end MB |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of runs) {
  const o = r.web.ops;
  const c = (x) => (x ? `${x.ok}/${x.attempted}, ${x.okFromScheduled.p95}` : "-");
  const other = Object.values(o).reduce((a, x) => a + x.other, 0);
  const w = r.worker;
  const ec = r.web.eraseCheckpoints;
  console.log(`| ${r.id} | ${r.litestream ? "on" : "off"} | ${r.web.eventLoop.p99}/${r.web.eventLoop.max} | ${f(o.read.okFromScheduled)} | ${sum(o.read.busy)} | ${c(o.coldStart)} | ${c(o.coldResult)} | ${c(o.audit)} | ${other} | ${w ? f(w.holdMs) : "-"} | ${w ? f(w.commitMs, ["p95", "max"]) : "-"} | ${w ? `${w.txOver50ms}/${w.txOk}` : "-"} | ${w ? `${sum(w.busy)}/${w.other}` : "-"} | ${ec.busy + ec.notBusy ? `${ec.busy}/${ec.busy + ec.notBusy}` : "-"} | ${(r.web.walBytesAtEnd / 1e6).toFixed(1)} |`);
}
if (stopTest) {
  const s = stopTest;
  console.log(`\nstop test: graceful stopMs=${s.graceful.stopMs} exit=${s.graceful.exit} stoppedBySignal=${s.graceful.worker?.stoppedBySignal} txOk=${s.graceful.worker?.txOk} integrity=${s.graceful.after.integrity} pages ${s.graceful.pagesWhileRunning}->${s.graceful.after.checkpointPages}`);
  console.log(`hard kill: exit=${s.hardKill.exit} integrity=${s.hardKill.after.integrity} pages=${s.hardKill.after.checkpointPages}`);
  console.log(`restore: ms=${s.restoreMs} integrity=${s.restored.integrity} matchesSource=${s.restoredMatchesSource} source pages=${s.sourceBeforeRestore.checkpointPages} restored pages=${s.restored.checkpointPages} replica=${JSON.stringify(s.replica)}`);
}
