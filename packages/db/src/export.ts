// "Export my data" (report §11.6): a JSON document with every domain table. Authentication material (users, sessions,
// password hashes, passkeys, OAuth account tokens) and encrypted provider credentials are never exported.
import type { DatabaseHandle } from './database.js';

export interface OdwExport {
  format: 'odw-export';
  version: 1;
  /** Canonical InstantUtc of the export. */
  exportedAt: string;
  /** Rows in `__drizzle_migrations` (schema version of the exported data). */
  migrationCount: number;
  /** Table name to rows; BLOB values are base64 strings. */
  tables: Record<string, Record<string, unknown>[]>;
}

/**
 * Tables included in the export, with columns left out of each row. Every SQLite table of the schema is listed in
 * exactly one of {@link EXPORT_TABLES} and {@link EXPORT_EXCLUDED_TABLES} (a test enforces this, so a new table forces
 * a decision).
 */
/**
 * `app_settings` keys with this prefix are operational bookkeeping written by the process itself (e.g. the last
 * maintenance run), not owner settings: never exported, so the export stays the same across maintenance runs.
 */
export const OPERATIONAL_SETTING_PREFIX = 'maintenance.';

export const EXPORT_TABLES: Readonly<Record<string, { omitColumns: readonly string[]; omitKeyPrefix?: string }>> = {
  app_settings: { omitColumns: [], omitKeyPrefix: OPERATIONAL_SETTING_PREFIX },
  developer: { omitColumns: [] },
  identity_alias: { omitColumns: [] },
  provider_account: { omitColumns: [] },
  provider_connection: { omitColumns: [] },
  owner: { omitColumns: [] },
  canonical_repository: { omitColumns: [] },
  repository: { omitColumns: [] },
  repository_group: { omitColumns: [] },
  repository_group_member: { omitColumns: [] },
  canonical_commit: { omitColumns: [] },
  commit_observation: { omitColumns: [] },
  repo_seen_sha: { omitColumns: [] },
  commit_attribution: { omitColumns: [] },
  canonical_pull_request: { omitColumns: [] },
  pull_request: { omitColumns: [] },
  review: { omitColumns: [] },
  review_comment: { omitColumns: [] },
  pr_commit: { omitColumns: [] },
  language_stat: { omitColumns: [] },
  contribution_day: { omitColumns: [] },
  sync_run: { omitColumns: [] },
  /** The lease columns (P1.5) only describe which process runs a job right now: not exported. */
  sync_job: { omitColumns: ['lease_owner', 'lease_expires_at', 'heartbeat_at'] },
  sync_checkpoint: { omitColumns: [] },
  sync_issue: { omitColumns: [] },
  coverage_item: { omitColumns: [] },
  coverage_restricted: { omitColumns: [] },
  rate_bucket_state: { omitColumns: [] },
  report_snapshot: { omitColumns: [] },
  /** The owner's public pages (slug, options, revocation): owner data, exported like the snapshots they point at. */
  publication: { omitColumns: [] },
};

/**
 * Tables never exported: Better Auth state (users, sessions, credential accounts with password hashes and OAuth
 * tokens, verification values, passkeys, rate-limit counters), ODW step-up tokens, encrypted provider tokens, the
 * cross-process maintenance lock, migration bookkeeping, and the instance audit log (keyed IP hashes and raw addresses
 * of every client, not part of the account holder's own data), and the public lookup cache, block list and counters
 * (public provider data about other people and keyed client hashes, not the account holder's data), and public
 * users' claimed lookup reports (theirs, exported by `/api/me/export`, not the owner's).
 */
export const EXPORT_EXCLUDED_TABLES: readonly string[] = [
  '__drizzle_migrations',
  'user',
  'session',
  'account',
  'verification',
  'passkey',
  'rate_limit',
  'step_up_token',
  'provider_credential',
  'maintenance_lock',
  'audit_events',
  'audit_ip_raw',
  'lookup_login',
  'lookup_snapshot',
  'lookup_block',
  'lookup_quota',
  'lookup_claim',
  'lookup_claim_report',
];

/** Approximate size of one emitted chunk; rows are batched so the writer is not called once per row. */
const CHUNK_TARGET_CHARS = 64 * 1024;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function jsonValue(v: unknown): unknown {
  if (Buffer.isBuffer(v)) return v.toString('base64');
  if (typeof v === 'bigint') return v.toString();
  return v;
}

/** Number of applied migrations recorded in the database (0 before the first migration). */
export function appliedMigrationCount(handle: Pick<DatabaseHandle, 'sqlite'>): number {
  const exists = handle.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
  if (exists === undefined) return 0;
  const row = handle.sqlite.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get() as { n: number };
  return row.n;
}

/**
 * Yields the export document as JSON text chunks, reading each table with better-sqlite3 `iterate()` so a large
 * database is never held in memory as a whole. While the generator is suspended inside a table the connection has an
 * open statement; callers that await between chunks must pass a dedicated (read-only) connection.
 */
export function* domainExportChunks(handle: Pick<DatabaseHandle, 'sqlite'>, now: Date): Generator<string, void, undefined> {
  const { sqlite } = handle;
  const present = new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
  );
  const head = {
    format: 'odw-export',
    version: 1,
    exportedAt: now.toISOString(),
    migrationCount: appliedMigrationCount(handle),
  };
  let buf = `${JSON.stringify(head).slice(0, -1)},"tables":{`;
  let firstTable = true;
  for (const [table, { omitColumns, omitKeyPrefix }] of Object.entries(EXPORT_TABLES)) {
    if (!present.has(table)) continue;
    buf += `${firstTable ? '' : ','}${JSON.stringify(table)}:[`;
    firstTable = false;
    const omit = new Set(omitColumns);
    let firstRow = true;
    const rows = (
      omitKeyPrefix === undefined
        ? sqlite.prepare(`SELECT * FROM ${quoteIdent(table)}`).iterate()
        : sqlite.prepare(`SELECT * FROM ${quoteIdent(table)} WHERE substr("key", 1, ?) <> ?`).iterate(omitKeyPrefix.length, omitKeyPrefix)
    ) as IterableIterator<Record<string, unknown>>;
    for (const row of rows) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) if (!omit.has(k)) out[k] = jsonValue(v);
      buf += `${firstRow ? '' : ','}${JSON.stringify(out)}`;
      firstRow = false;
      if (buf.length >= CHUNK_TARGET_CHARS) {
        yield buf;
        buf = '';
      }
    }
    buf += ']';
  }
  buf += '}}';
  yield buf;
}

/** Writes the full export as valid JSON through `write`, synchronously. */
export function streamDomainExport(handle: Pick<DatabaseHandle, 'sqlite'>, now: Date, write: (chunk: string) => void): void {
  for (const chunk of domainExportChunks(handle, now)) write(chunk);
}
