// Read and prune helpers for Better Auth's tables (session, passkey, verification). Better Auth owns the writes; these
// queries serve the account security routes, the unauthenticated setup status and the maintenance job.
import type { DatabaseHandle } from './database.js';

type Sqlite = Pick<DatabaseHandle, 'sqlite'>;

/**
 * Deletes `verification` rows (sign-in and registration challenges) whose expiry is before `now`. Better Auth deletes a
 * row when it is used, but an abandoned ceremony leaves its row behind. Returns the number of deleted rows.
 */
export function pruneExpiredVerifications(handle: Sqlite, now: Date): number {
  return handle.sqlite.prepare('DELETE FROM verification WHERE expires_at < ?').run(now.getTime()).changes;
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
