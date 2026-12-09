// Read and prune helpers for Better Auth's tables (session, passkey, verification), and the ODW step-up token table
// (`step_up_token`) that sits next to them. Better Auth owns the writes to its tables; these queries serve the account
// security routes, the unauthenticated setup status and the maintenance job.
import type { DatabaseHandle } from './database.js';

type Sqlite = Pick<DatabaseHandle, 'sqlite'>;

/**
 * Deletes `verification` rows (sign-in and registration challenges) whose expiry is before `now`. Better Auth deletes a
 * row when it is used, but an abandoned ceremony leaves its row behind. Returns the number of deleted rows.
 */
export function pruneExpiredVerifications(handle: Sqlite, now: Date): number {
  return handle.sqlite.prepare('DELETE FROM verification WHERE expires_at < ?').run(now.getTime()).changes;
}

/** True when a `verification` row with this identifier exists and has not expired at `now`. */
export function verificationLive(handle: Sqlite, identifier: string, now: Date): boolean {
  return handle.sqlite.prepare('SELECT 1 FROM verification WHERE identifier = ? AND expires_at > ? LIMIT 1').get(identifier, now.getTime()) !== undefined;
}

/** Deletes every `verification` row with this identifier; returns the number deleted. */
export function deleteVerifications(handle: Sqlite, identifier: string): number {
  return handle.sqlite.prepare('DELETE FROM verification WHERE identifier = ?').run(identifier).changes;
}

/** True when at least one passkey is enrolled on the instance. */
export function anyPasskeyEnrolled(handle: Sqlite): boolean {
  return handle.sqlite.prepare('SELECT 1 FROM passkey LIMIT 1').get() !== undefined;
}

/** Unexpired sessions of `userId` other than `sessionId`. */
export function countOtherSessions(handle: Sqlite, userId: string, sessionId: string, now: Date): number {
  const row = handle.sqlite
    .prepare('SELECT count(*) AS n FROM session WHERE user_id = ? AND id <> ? AND expires_at > ?')
    .get(userId, sessionId, now.getTime()) as { n: number };
  return row.n;
}

// --- Step-up tokens (`step_up_token`, ACC-A8) ------------------------------------------------------------------

/** A stored step-up token, as returned when it is consumed. */
export interface StepUpTokenRow {
  sessionId: string;
  purpose: string;
  data: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface InsertStepUpToken {
  /** SHA-256 hex of the token; the token itself is never stored. */
  tokenHash: string;
  sessionId: string;
  purpose: string;
  data: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/**
 * Inserts a step-up token in one IMMEDIATE transaction: rows expired at `now` are deleted first, then the oldest rows
 * (by insertion order) until fewer than `maxTokens` remain, then the new row. The session must exist (foreign key).
 */
export function insertStepUpToken(handle: Sqlite, row: InsertStepUpToken, now: number, maxTokens: number): void {
  const { sqlite } = handle;
  sqlite
    .transaction(() => {
      sqlite.prepare('DELETE FROM step_up_token WHERE expires_at <= ?').run(now);
      const { n } = sqlite.prepare('SELECT count(*) AS n FROM step_up_token').get() as { n: number };
      const excess = n - Math.max(0, maxTokens - 1);
      if (excess > 0) {
        sqlite.prepare('DELETE FROM step_up_token WHERE rowid IN (SELECT rowid FROM step_up_token ORDER BY rowid LIMIT ?)').run(excess);
      }
      sqlite
        .prepare('INSERT INTO step_up_token (token_hash, session_id, purpose, data, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(row.tokenHash, row.sessionId, row.purpose, row.data, row.expiresAt);
    })
    .immediate();
}

/**
 * Deletes the row of `tokenHash` and returns it, in one statement: of two concurrent redemptions (in this process or
 * another one on the same database), at most one gets the row. Returns null when there is no such row. The caller
 * checks session, purpose and expiry; a row that fails those checks is gone all the same.
 */
export function takeStepUpToken(handle: Sqlite, tokenHash: string): StepUpTokenRow | null {
  const row = handle.sqlite
    .prepare('DELETE FROM step_up_token WHERE token_hash = ? RETURNING session_id AS sessionId, purpose, data, expires_at AS expiresAt')
    .get(tokenHash) as StepUpTokenRow | undefined;
  return row ?? null;
}

/** Deletes every step-up token (after a password change or "sign out other sessions"). Returns the number deleted. */
export function deleteAllStepUpTokens(handle: Sqlite): number {
  return handle.sqlite.prepare('DELETE FROM step_up_token').run().changes;
}

/** Deletes step-up tokens whose expiry is at or before `now`. Returns the number of deleted rows. */
export function pruneExpiredStepUpTokens(handle: Sqlite, now: Date): number {
  return handle.sqlite.prepare('DELETE FROM step_up_token WHERE expires_at <= ?').run(now.getTime()).changes;
}

/** Unexpired step-up tokens at `now` (epoch ms). */
export function countLiveStepUpTokens(handle: Sqlite, now: number): number {
  return (handle.sqlite.prepare('SELECT count(*) AS n FROM step_up_token WHERE expires_at > ?').get(now) as { n: number }).n;
}
