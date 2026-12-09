// S7 spike: shared helpers (schema, pragmas, stats). Spike-only code; not imported by app code, not part of CI.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// better-sqlite3 is a dependency of packages/db and is not hoisted to the repo root, so resolve it from there.
const require = createRequire(fileURLToPath(new URL("../../../packages/db/package.json", import.meta.url)));
export const Database = require("better-sqlite3");

/** Same connection pragmas as packages/db/src/database.ts (WAL, synchronous=NORMAL, foreign_keys, secure_delete). */
export function open(path, busyTimeoutMs) {
  const db = new Database(path);
  db.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("secure_delete = ON");
  // Optional override for experiments (SQLite default is 1000 pages). Litestream changes who checkpoints; not modelled.
  if (process.env.S7_WAL_AUTOCHECKPOINT) db.pragma(`wal_autocheckpoint = ${Number(process.env.S7_WAL_AUTOCHECKPOINT)}`);
  return db;
}

// Synthetic, trimmed shapes of the real tables in packages/db/src/schema.ts (developer, report_snapshot,
// commit_observation, sync_job, sync_checkpoint) plus the planned audit_log and lookup_quota tables (plan §14/§15).
export const SCHEMA = `
CREATE TABLE developer (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE report_snapshot (
  id TEXT PRIMARY KEY,
  developer_id TEXT NOT NULL REFERENCES developer(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
  report_json TEXT NOT NULL, created_at TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}', schema_version INTEGER NOT NULL DEFAULT 1, digest TEXT NOT NULL DEFAULT ''
);
CREATE INDEX report_snapshot_developer_idx ON report_snapshot(developer_id, created_at);
CREATE TABLE commit_observation (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL, repository_id TEXT NOT NULL, sha TEXT NOT NULL,
  author_email_norm TEXT, author_login TEXT, author_date TEXT, committer_date TEXT,
  provider_date TEXT NOT NULL, parent_shas_json TEXT NOT NULL,
  message_len INTEGER NOT NULL, additions INTEGER, deletions INTEGER, changed_files INTEGER,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX commit_observation_repo_sha_uq ON commit_observation(repository_id, sha);
CREATE INDEX commit_observation_author_idx ON commit_observation(author_email_norm, author_date);
CREATE TABLE sync_job (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, state TEXT NOT NULL, locked_by TEXT, lease_until TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
);
CREATE TABLE sync_checkpoint (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, cursor TEXT, pages INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT, action TEXT NOT NULL,
  phase TEXT NOT NULL, subject TEXT, detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_at_idx ON audit_log(at);
CREATE TABLE lookup_quota (bucket TEXT PRIMARY KEY, used INTEGER NOT NULL, updated_at TEXT NOT NULL);
`;

/** Deterministic PRNG so runs are comparable. */
export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Synthetic report JSON of roughly `bytes` size (shape loosely like a Wrapped view model). */
export function reportJson(rand, bytes) {
  const days = [];
  for (let i = 0; days.length * 40 < bytes; i++) days.push({ d: `2026-${String((i % 12) + 1).padStart(2, "0")}-01`, c: Math.floor(rand() * 40) });
  return JSON.stringify({ schemaVersion: 1, owner: "octocat", totals: { commits: 1234, prs: 56 }, days });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const nowIso = () => new Date().toISOString();

export function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** p50/p95/p99/max of a list of ms values, rounded to 0.01 ms. */
export function summary(values) {
  const s = Float64Array.from(values).sort();
  const r = (x) => (x === null ? null : Math.round(x * 100) / 100);
  return { n: s.length, p50: r(pct(s, 50)), p95: r(pct(s, 95)), p99: r(pct(s, 99)), max: r(s.length ? s[s.length - 1] : null) };
}

export const errCode = (e) => (e && typeof e.code === "string" ? e.code : "OTHER");
