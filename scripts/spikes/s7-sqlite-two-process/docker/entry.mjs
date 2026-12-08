// S7 spike, container entry point (image built by ./Dockerfile). Spike-only code.
// Roles:
//   seed          create /data/template.db once (same synthetic data as run.mjs)
//   prep          copy the template to /data/odw.db; wipe WAL/SHM, Litestream metadata, /replica and /data/ctl
//   web | worker  fork ../web.mjs or ../worker.mjs unchanged and replace fork IPC with a file barrier on the shared
//                 volume: write /data/ctl/<role>.ready, wait for every role in S7_ROLES, start both at the same instant
//                 (containers share one kernel clock), write the result to /data/ctl/<role>.json. SIGTERM is
//                 forwarded to the child so `docker compose stop` exercises worker.mjs's graceful stop.
//   check <path>  read-only integrity_check + consistency markers, JSON on stdout
//   results       print /data/ctl/*.json as one JSON object
//   replica       print the file count and byte size under /replica
import { fork } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database, sleep } from "../common.mjs";
import { base, seed } from "../scenarios.mjs";

const DATA = "/data";
const CTL = join(DATA, "ctl");
const TEMPLATE = join(DATA, "template.db");
const DB = join(DATA, "odw.db");
const role = process.argv[2];

const size = (p) => (existsSync(p) ? statSync(p).size : 0);
function walkSize(dir) {
  let files = 0;
  let bytes = 0;
  if (!existsSync(dir)) return { files, bytes };
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    files++;
    bytes += statSync(join(e.parentPath, e.name)).size;
  }
  return { files, bytes };
}

if (role === "seed") {
  if (!existsSync(TEMPLATE)) seed(TEMPLATE, base());
  const db = new Database(TEMPLATE, { readonly: true });
  console.log(JSON.stringify({ templateBytes: size(TEMPLATE), sqlite: db.prepare("select sqlite_version() v").get().v, node: process.version, arch: process.arch }));
  db.close();
} else if (role === "prep") {
  for (const f of readdirSync(DATA)) if (f.startsWith("odw.db") || f.startsWith(".odw.db")) rmSync(join(DATA, f), { recursive: true, force: true });
  rmSync(CTL, { recursive: true, force: true });
  mkdirSync(CTL, { recursive: true });
  if (existsSync("/replica")) for (const f of readdirSync("/replica")) rmSync(join("/replica", f), { recursive: true, force: true });
  copyFileSync(TEMPLATE, DB);
} else if (role === "web" || role === "worker") {
  const cfg = JSON.parse(process.env.S7_CONFIG);
  const roles = (process.env.S7_ROLES ?? "web,worker").split(",");
  const warmupMs = Number(process.env.S7_WARMUP_S ?? 3) * 1000;
  const durationMs = Number(process.env.S7_DURATION_S ?? 30) * 1000;
  mkdirSync(CTL, { recursive: true });
  const p = fork(fileURLToPath(new URL(`../${role}.mjs`, import.meta.url)), [], { env: { ...process.env, S7_CONFIG: JSON.stringify(cfg) } });
  process.on("SIGTERM", () => p.kill("SIGTERM"));
  p.on("message", async (m) => {
    if (m.type === "ready") {
      writeFileSync(join(CTL, `${role}.ready`), String(Date.now()));
      let stamps;
      for (;;) {
        stamps = roles.map((r) => join(CTL, `${r}.ready`)).filter(existsSync).map((f) => Number(readFileSync(f, "utf8")));
        if (stamps.length === roles.length && stamps.every((x) => x > 0)) break;
        await sleep(50);
      }
      p.send({ type: "start", startAt: Math.max(...stamps) + 1500, warmupMs, durationMs });
    } else if (m.type === "result") {
      const out = { ...m, walBytesAtEnd: size(`${DB}-wal`) };
      writeFileSync(join(CTL, `${role}.json`), JSON.stringify(out));
      console.log(`S7RESULT ${JSON.stringify(out)}`);
    }
  });
  p.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
} else if (role === "check") {
  const path = process.argv[3] ?? DB;
  const db = new Database(path, { readonly: true });
  const one = (sql) => Object.values(db.prepare(sql).get())[0];
  console.log(
    JSON.stringify({
      path,
      integrity: db.pragma("integrity_check").map((r) => r.integrity_check).join("; "),
      journalMode: one("pragma journal_mode"),
      checkpointPages: one("select pages from sync_checkpoint where id = 'cp-1'"),
      checkpointCursor: one("select cursor from sync_checkpoint where id = 'cp-1'"),
      commitRows: one("select count(*) from commit_observation"),
      commitMaxUpdated: one("select max(updated_at) from commit_observation"),
      auditRows: one("select count(*) from audit_log"),
      snapshotRows: one("select count(*) from report_snapshot"),
      dbBytes: size(path),
      walBytes: size(`${path}-wal`),
    }),
  );
  db.close();
} else if (role === "results") {
  const out = {};
  if (existsSync(CTL)) for (const f of readdirSync(CTL)) if (f.endsWith(".json")) out[f.slice(0, -5)] = JSON.parse(readFileSync(join(CTL, f), "utf8"));
  console.log(JSON.stringify(out));
} else if (role === "replica") {
  console.log(JSON.stringify(walkSize("/replica")));
} else {
  console.error(`unknown role ${role}`);
  process.exit(2);
}
