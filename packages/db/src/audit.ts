// Audit log storage (P1.5-d). `audit_events` is append-only: migration 0013's triggers reject every UPDATE except
// finalising a `started` row, every DELETE, and an INSERT that reuses an id. Two narrow exceptions are opened per
// connection through the application function `odw_audit_guard()`, which only this module sets and only for the
// duration of one synchronous call: anonymising deleted accounts, and the retention job's delete of rows older than its
// cutoff. A connection that never registered the function cannot update or delete audit rows at all ("no such function"
// when the statement is prepared), so the guard fails closed.
import type Database from 'better-sqlite3';
import type { AuditActorKind, AuditOutcome, AuditUserAgentClass } from './schema.js';

type GuardMode = 'anonymise' | `retain:${string}`;

/** Per-connection guard state read by `odw_audit_guard()`. */
const guardState = new WeakMap<object, { mode: GuardMode | null }>();

/** Registers `odw_audit_guard()` on `sqlite` (idempotent); openDatabase does this for every connection it opens. */
export function registerAuditGuard(sqlite: Database.Database): void {
  if (guardState.has(sqlite)) return;
  const state: { mode: GuardMode | null } = { mode: null };
  guardState.set(sqlite, state);
  sqlite.function('odw_audit_guard', { deterministic: false, varargs: false }, () => state.mode);
}

/** Runs `fn` with the guard set to `mode` on this connection, then clears it, also when `fn` throws. */
function withAuditGuard<T>(sqlite: Database.Database, mode: GuardMode, fn: () => T): T {
  registerAuditGuard(sqlite);
  const state = guardState.get(sqlite) as { mode: GuardMode | null };
  state.mode = mode;
  try {
    return fn();
  } finally {
    state.mode = null;
  }
}

export interface AuditEventInsert {
  id: string;
  ts: string;
  actorKind: AuditActorKind;
  actorId: string | null;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  outcome: AuditOutcome;
  /** Set for rows written already final (`record`); null for `started`. */
  finishedAt: string | null;
  requestId: string | null;
  ipHash: string | null;
  userAgentClass: AuditUserAgentClass;
  /** Already allow-listed JSON object text, or null. */
  detailJson: string | null;
  /** Raw client address, stored in `audit_ip_raw` in the same transaction; null to store none. */
  rawIp: string | null;
}

/** Inserts one audit row (and its raw address when given) in one transaction. Throws when the database refuses. */
export function insertAuditEvent(sqlite: Database.Database, e: AuditEventInsert): void {
  const tx = sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO audit_events (id, ts, actor_kind, actor_id, action, target_kind, target_id, outcome, finished_at,
           request_id, ip_hash, user_agent_class, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.id,
        e.ts,
        e.actorKind,
        e.actorId,
        e.action,
        e.targetKind,
        e.targetId,
        e.outcome,
        e.finishedAt,
        e.requestId,
        e.ipHash,
        e.userAgentClass,
        e.detailJson,
      );
    if (e.rawIp !== null) {
      sqlite.prepare('INSERT INTO audit_ip_raw (event_id, ts, ip) VALUES (?, ?, ?)').run(e.id, e.ts, e.rawIp);
    }
  });
  tx.immediate();
}

export interface AuditFinish {
  outcome: Exclude<AuditOutcome, 'started'>;
  finishedAt: string;
  /**
   * The actor, when it became known during the action (a login): fills actor_id when it was still NULL, and turns an
   * `anonymous` actor_kind into `owner`/`user`. The triggers reject any other change.
   */
  actor?: { kind: 'owner' | 'user'; id: string } | null;
  /** Fills target_id when it was still NULL and never anonymised (a tombstoned target stays anonymous). */
  targetId?: string | null;
}

/** Finalises a `started` row. Returns false when no such started row exists (already final, or never written). */
export function finishAuditEvent(sqlite: Database.Database, id: string, f: AuditFinish): boolean {
  return (
    sqlite
      .prepare(
        `UPDATE audit_events SET outcome = ?, finished_at = ?,
           actor_kind = CASE WHEN ? IS NOT NULL AND actor_kind = 'anonymous' AND actor_id IS NULL AND actor_tombstone IS NULL
             THEN ? ELSE actor_kind END,
           actor_id = CASE WHEN actor_id IS NULL AND actor_tombstone IS NULL AND actor_kind = 'anonymous' THEN ? ELSE actor_id END,
           target_id = CASE WHEN target_id IS NULL AND target_tombstone IS NULL THEN ? ELSE target_id END
         WHERE id = ? AND outcome = 'started'`,
      )
      .run(
        f.outcome,
        f.finishedAt,
        f.actor?.kind ?? null,
        f.actor?.kind ?? null,
        f.actor?.id ?? null,
        f.targetId ?? null,
        id,
      ).changes === 1
  );
}

/**
 * Replaces account ids with tombstones on every row that names one: `actor_id` always, `target_id` where
 * `target_kind = 'user'`. `userId` null anonymises every account (used by "Delete everything"); otherwise only that
 * account's rows. `tombstone` must be a keyed, non-reversible hash. Returns the number of rows changed.
 */
export function anonymiseAuditAccounts(
  sqlite: Database.Database,
  userId: string | null,
  tombstone: (accountId: string) => string,
): number {
  return withAuditGuard(sqlite, 'anonymise', () => {
    const actorRows = (
      userId === null
        ? sqlite.prepare('SELECT DISTINCT actor_id AS id FROM audit_events WHERE actor_id IS NOT NULL').all()
        : sqlite.prepare('SELECT DISTINCT actor_id AS id FROM audit_events WHERE actor_id = ?').all(userId)
    ) as Array<{ id: string }>;
    const targetRows = (
      userId === null
        ? sqlite.prepare("SELECT DISTINCT target_id AS id FROM audit_events WHERE target_kind = 'user' AND target_id IS NOT NULL").all()
        : sqlite.prepare("SELECT DISTINCT target_id AS id FROM audit_events WHERE target_kind = 'user' AND target_id = ?").all(userId)
    ) as Array<{ id: string }>;
    let changed = 0;
    const actor = sqlite.prepare('UPDATE audit_events SET actor_id = NULL, actor_tombstone = ? WHERE actor_id = ?');
    const target = sqlite.prepare(
      "UPDATE audit_events SET target_id = NULL, target_tombstone = ? WHERE target_kind = 'user' AND target_id = ?",
    );
    for (const r of actorRows) changed += actor.run(tombstone(r.id), r.id).changes;
    for (const r of targetRows) changed += target.run(tombstone(r.id), r.id).changes;
    return changed;
  });
}

/** Retention: deletes audit rows older than `cutoffIso` (the only DELETE the triggers allow). Returns rows deleted. */
export function pruneAuditEvents(sqlite: Database.Database, cutoffIso: string): number {
  return withAuditGuard(sqlite, `retain:${cutoffIso}`, () =>
    sqlite.prepare('DELETE FROM audit_events WHERE ts < ?').run(cutoffIso).changes,
  );
}

/** Deletes raw client addresses stored before `cutoffIso`. Returns rows deleted. */
export function pruneAuditIpRaw(sqlite: Database.Database, cutoffIso: string): number {
  return sqlite.prepare('DELETE FROM audit_ip_raw WHERE ts < ?').run(cutoffIso).changes;
}

export interface AuditEventRow {
  id: string;
  ts: string;
  actorKind: AuditActorKind;
  actorId: string | null;
  actorTombstone: string | null;
  action: string;
  targetKind: string | null;
  targetId: string | null;
  targetTombstone: string | null;
  outcome: AuditOutcome;
  finishedAt: string | null;
  requestId: string | null;
  ipHash: string | null;
  userAgentClass: AuditUserAgentClass;
  detailJson: string | null;
}

export interface ListAuditEventsQuery {
  action?: string;
  outcome?: AuditOutcome;
  /** Inclusive lower bound on ts. */
  from?: string;
  /** Exclusive upper bound on ts. */
  to?: string;
  /** Keyset cursor: rows strictly after (older than) this (ts, id). */
  before?: { ts: string; id: string };
  limit: number;
}

/** Newest first, ordered by (ts, id) descending. */
export function listAuditEvents(sqlite: Database.Database, q: ListAuditEventsQuery): AuditEventRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.action !== undefined) {
    where.push('action = ?');
    args.push(q.action);
  }
  if (q.outcome !== undefined) {
    where.push('outcome = ?');
    args.push(q.outcome);
  }
  if (q.from !== undefined) {
    where.push('ts >= ?');
    args.push(q.from);
  }
  if (q.to !== undefined) {
    where.push('ts < ?');
    args.push(q.to);
  }
  if (q.before !== undefined) {
    where.push('(ts < ? OR (ts = ? AND id < ?))');
    args.push(q.before.ts, q.before.ts, q.before.id);
  }
  args.push(Math.trunc(q.limit));
  return sqlite
    .prepare(
      `SELECT id, ts, actor_kind AS actorKind, actor_id AS actorId, actor_tombstone AS actorTombstone, action,
         target_kind AS targetKind, target_id AS targetId, target_tombstone AS targetTombstone, outcome,
         finished_at AS finishedAt, request_id AS requestId, ip_hash AS ipHash, user_agent_class AS userAgentClass,
         detail_json AS detailJson
       FROM audit_events ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ts DESC, id DESC LIMIT ?`,
    )
    .all(...args) as AuditEventRow[];
}
