// Storage of the public lookup (P1 fast lane, ODW_PUBLIC_LOOKUP): login resolution, yearly aggregate snapshots, the
// opt-out block list and the fixed-window counters. Every table holds public provider data or keyed hashes only, and
// every table is bounded: rows expire and are pruned, and each table has a row cap enforced on write.
import type Database from 'better-sqlite3';
import type { LookupBlockReason, LookupLoginKind } from './schema.js';

/** Row caps (oldest rows go first once a cap is reached; the `global` quota row is exempt). */
export const LOOKUP_CAPS = { snapshots: 5_000, logins: 20_000, quota: 50_000 } as const;

export interface LookupSubjectKey {
  provider: string;
  instance: string;
}

export interface LookupLoginRow extends LookupSubjectKey {
  login: string;
  kind: LookupLoginKind;
  externalId: string | null;
  resolvedAt: string;
  expiresAt: string;
}

export interface LookupSnapshotRow extends LookupSubjectKey {
  externalId: string;
  year: number;
  scope: 'aggregate';
  login: string;
  schemaVersion: number;
  payloadJson: string;
  etag: string;
  fetchedAt: string;
  freshUntil: string;
  staleUntil: string;
}

export interface LookupQuotaHit {
  /** Count in the current window, this hit included. */
  count: number;
  /** End of the current window (InstantUtc). */
  resetAt: string;
}

export interface LookupBlockRow extends LookupSubjectKey {
  externalId: string;
  reason: LookupBlockReason;
  createdAt: string;
}

export interface LookupStore {
  /** The unexpired resolution of `login` (lower-cased by the caller), or null. */
  getLogin(key: LookupSubjectKey, login: string, now: string): LookupLoginRow | null;
  putLogin(row: LookupLoginRow): void;
  /** The snapshot unless past `stale_until`, or null. */
  getSnapshot(key: LookupSubjectKey, externalId: string, year: number, now: string): LookupSnapshotRow | null;
  putSnapshot(row: LookupSnapshotRow): void;
  isBlocked(key: LookupSubjectKey, externalId: string): boolean;
  /**
   * Blocks an account and deletes its stored snapshots and login resolutions in the same transaction. Returns false
   * when it was already blocked (the stored data is deleted either way). An operator or subject-request block replaces
   * a `self` block (and returns true), so the account holder cannot lift it; a `self` block never replaces another.
   */
  block(key: LookupSubjectKey, externalId: string, reason: LookupBlockReason, now: string): boolean;
  /** Lifts a block; returns false when there was none. */
  unblock(key: LookupSubjectKey, externalId: string): boolean;
  /** The block list (of one lane when `key` is given), ordered by provider, instance and account id. */
  blocks(key?: LookupSubjectKey): LookupBlockRow[];
  /** Counts one hit in a fixed window of `windowMs` (one atomic upsert); a window that ended starts over. */
  hit(key: string, now: string, windowMs: number): LookupQuotaHit;
  /** Count in the current window without counting a hit (0 when none). */
  peek(key: string, now: string): number;
  /** Deletes expired rows, then enforces {@link LOOKUP_CAPS}. */
  prune(now: string): void;
}

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

export function createLookupStore(sqlite: Database.Database): LookupStore {
  const getLogin = sqlite.prepare(
    `SELECT provider, instance, login, kind, external_id AS externalId, resolved_at AS resolvedAt, expires_at AS expiresAt
       FROM lookup_login WHERE provider = ? AND instance = ? AND login = ? AND expires_at > ?`,
  );
  const putLogin = sqlite.prepare(
    `INSERT INTO lookup_login (provider, instance, login, kind, external_id, resolved_at, expires_at)
     VALUES (@provider, @instance, @login, @kind, @externalId, @resolvedAt, @expiresAt)
     ON CONFLICT (provider, instance, login) DO UPDATE SET kind = excluded.kind, external_id = excluded.external_id,
       resolved_at = excluded.resolved_at, expires_at = excluded.expires_at`,
  );
  const getSnapshot = sqlite.prepare(
    `SELECT provider, instance, external_id AS externalId, year, scope, login, schema_version AS schemaVersion,
            payload_json AS payloadJson, etag, fetched_at AS fetchedAt, fresh_until AS freshUntil, stale_until AS staleUntil
       FROM lookup_snapshot
      WHERE provider = ? AND instance = ? AND external_id = ? AND year = ? AND scope = 'aggregate' AND stale_until > ?`,
  );
  const putSnapshot = sqlite.prepare(
    `INSERT INTO lookup_snapshot (provider, instance, external_id, year, scope, login, schema_version, payload_json, etag,
                                  fetched_at, fresh_until, stale_until)
     VALUES (@provider, @instance, @externalId, @year, @scope, @login, @schemaVersion, @payloadJson, @etag, @fetchedAt,
             @freshUntil, @staleUntil)
     ON CONFLICT (provider, instance, external_id, year, scope) DO UPDATE SET login = excluded.login,
       schema_version = excluded.schema_version, payload_json = excluded.payload_json, etag = excluded.etag,
       fetched_at = excluded.fetched_at, fresh_until = excluded.fresh_until, stale_until = excluded.stale_until`,
  );
  const isBlocked = sqlite.prepare('SELECT 1 FROM lookup_block WHERE provider = ? AND instance = ? AND external_id = ?');
  const blockColumns = 'provider, instance, external_id AS externalId, reason, created_at AS createdAt';
  const allBlocks = sqlite.prepare(`SELECT ${blockColumns} FROM lookup_block ORDER BY provider, instance, external_id`);
  const laneBlocks = sqlite.prepare(`SELECT ${blockColumns} FROM lookup_block WHERE provider = ? AND instance = ? ORDER BY external_id`);
  const insertBlock = sqlite.prepare(
    `INSERT INTO lookup_block (provider, instance, external_id, reason, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (provider, instance, external_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at
     WHERE lookup_block.reason = 'self' AND excluded.reason <> 'self'`,
  );
  const deleteSnapshots = sqlite.prepare('DELETE FROM lookup_snapshot WHERE provider = ? AND instance = ? AND external_id = ?');
  const deleteLogins = sqlite.prepare('DELETE FROM lookup_login WHERE provider = ? AND instance = ? AND external_id = ?');
  const deleteBlock = sqlite.prepare('DELETE FROM lookup_block WHERE provider = ? AND instance = ? AND external_id = ?');
  // A window that ended (expires_at <= now) starts over at 1. The right-hand sides all read the old row.
  const hit = sqlite.prepare(
    `INSERT INTO lookup_quota (key, window_start, count, expires_at) VALUES (@key, @now, 1, @expires)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN lookup_quota.expires_at <= excluded.window_start THEN 1 ELSE lookup_quota.count + 1 END,
       window_start = CASE WHEN lookup_quota.expires_at <= excluded.window_start THEN excluded.window_start ELSE lookup_quota.window_start END,
       expires_at = CASE WHEN lookup_quota.expires_at <= excluded.window_start THEN excluded.expires_at ELSE lookup_quota.expires_at END
     RETURNING count, expires_at AS resetAt`,
  );
  const peek = sqlite.prepare('SELECT count FROM lookup_quota WHERE key = ? AND expires_at > ?');
  const pruneQuota = sqlite.prepare('DELETE FROM lookup_quota WHERE expires_at <= ?');
  const pruneLogins = sqlite.prepare('DELETE FROM lookup_login WHERE expires_at <= ?');
  const pruneSnapshots = sqlite.prepare('DELETE FROM lookup_snapshot WHERE stale_until <= ?');
  // The instance-wide counter (`global`) is never dropped by the cap: dropping it would reset the daily limit.
  const capQuota = sqlite.prepare(
    `DELETE FROM lookup_quota WHERE key IN (SELECT key FROM lookup_quota WHERE key <> 'global' ORDER BY expires_at DESC LIMIT -1 OFFSET ?)`,
  );
  const capLogins = sqlite.prepare(
    `DELETE FROM lookup_login WHERE rowid IN (SELECT rowid FROM lookup_login ORDER BY resolved_at DESC LIMIT -1 OFFSET ?)`,
  );
  const capSnapshots = sqlite.prepare(
    `DELETE FROM lookup_snapshot WHERE rowid IN (SELECT rowid FROM lookup_snapshot ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)`,
  );

  const blockTx = sqlite.transaction((key: LookupSubjectKey, externalId: string, reason: LookupBlockReason, now: string) => {
    const created = insertBlock.run(key.provider, key.instance, externalId, reason, now).changes > 0;
    deleteSnapshots.run(key.provider, key.instance, externalId);
    deleteLogins.run(key.provider, key.instance, externalId);
    return created;
  });
  const pruneTx = sqlite.transaction((now: string) => {
    pruneQuota.run(now);
    pruneLogins.run(now);
    pruneSnapshots.run(now);
    capQuota.run(LOOKUP_CAPS.quota);
    capLogins.run(LOOKUP_CAPS.logins);
    capSnapshots.run(LOOKUP_CAPS.snapshots);
  });

  return {
    getLogin: (key, login, now) => (getLogin.get(key.provider, key.instance, login, now) as LookupLoginRow | undefined) ?? null,
    putLogin: (row) => {
      putLogin.run(row);
      capLogins.run(LOOKUP_CAPS.logins);
    },
    getSnapshot: (key, externalId, year, now) =>
      (getSnapshot.get(key.provider, key.instance, externalId, year, now) as LookupSnapshotRow | undefined) ?? null,
    putSnapshot: (row) => {
      putSnapshot.run(row);
      capSnapshots.run(LOOKUP_CAPS.snapshots);
    },
    isBlocked: (key, externalId) => isBlocked.get(key.provider, key.instance, externalId) !== undefined,
    block: (key, externalId, reason, now) => blockTx(key, externalId, reason, now),
    unblock: (key, externalId) => deleteBlock.run(key.provider, key.instance, externalId).changes > 0,
    blocks: (key) => (key === undefined ? allBlocks.all() : laneBlocks.all(key.provider, key.instance)) as LookupBlockRow[],
    hit: (key, now, windowMs) => hit.get({ key, now, expires: plusMs(now, windowMs) }) as LookupQuotaHit,
    peek: (key, now) => (peek.get(key, now) as { count: number } | undefined)?.count ?? 0,
    prune: (now) => pruneTx(now),
  };
}
