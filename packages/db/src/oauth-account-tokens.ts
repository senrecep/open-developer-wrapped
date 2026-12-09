// OAuth login tokens in Better Auth's `account` table (P1.5-e). The values are envelopes sealed by the server
// (apps/server/src/secrets/oauth-token.ts); this module only reads and writes them as opaque text. Raw SQL on purpose:
// rotation and the unused-token sweep must not bump `updated_at` (drizzle's $onUpdate would).
import type Database from 'better-sqlite3';

/** Prefix of a sealed token: `odw$v1$<keyId>$...`. The key id starts right after it. */
const ENVELOPE_PREFIX = 'odw$v1$';

/** Account rows Better Auth writes for a password; they never hold an OAuth token. */
const CREDENTIAL_PROVIDER = 'credential';

/**
 * Distinct key ids referenced by sealed OAuth tokens (boot check §11.3 step 2: a missing key fails startup instead of
 * a fresh key being generated over existing ciphertext).
 */
export function listOAuthTokenKeyIds(sqlite: Database.Database): string[] {
  const start = ENVELOPE_PREFIX.length + 1;
  const keyOf = (col: string) =>
    `SELECT substr(${col}, ${start}, instr(substr(${col}, ${start}), '$') - 1) AS k FROM account WHERE ${col} LIKE 'odw$v1$%'`;
  const rows = sqlite.prepare(`SELECT DISTINCT k FROM (${keyOf('access_token')} UNION ${keyOf('refresh_token')}) WHERE k <> '' ORDER BY k`).all() as {
    k: string;
  }[];
  return rows.map((r) => r.k);
}

export interface OAuthTokenRowRecord {
  id: string;
  access_token: string | null;
  refresh_token: string | null;
}

/** Up to `limit` account rows holding a token, ordered by id, after `afterId` (rotation pages). */
export function pageOAuthTokenRows(sqlite: Database.Database, afterId: string, limit: number): OAuthTokenRowRecord[] {
  return sqlite
    .prepare('SELECT id, access_token, refresh_token FROM account WHERE id > ? AND (access_token IS NOT NULL OR refresh_token IS NOT NULL) ORDER BY id LIMIT ?')
    .all(afterId, limit) as OAuthTokenRowRecord[];
}

export interface OAuthTokenReplace {
  id: string;
  old: { access_token: string | null; refresh_token: string | null };
  next: { access_token: string | null; refresh_token: string | null };
}

/** Compare-and-set of both token columns per row, one transaction for the batch. Returns the rows written. */
export function replaceOAuthTokens(sqlite: Database.Database, changes: readonly OAuthTokenReplace[]): number {
  const stmt = sqlite.prepare(
    'UPDATE account SET access_token = ?, refresh_token = ? WHERE id = ? AND access_token IS ? AND refresh_token IS ?',
  );
  return sqlite.transaction(() => {
    let n = 0;
    for (const c of changes) n += stmt.run(c.next.access_token, c.next.refresh_token, c.id, c.old.access_token, c.old.refresh_token).changes;
    return n;
  })();
}

/** Records that ODW used the stored token of account row `accountRowId` (the unused-token sweep reads it). */
export function touchOAuthTokenUse(sqlite: Database.Database, accountRowId: string, at: Date): void {
  sqlite.prepare('UPDATE account SET token_last_used_at = ? WHERE id = ?').run(at.getTime(), accountRowId);
}

export interface UnusedOAuthToken {
  accountRowId: string;
  userId: string;
  providerId: string;
}

const UNUSED_WHERE = `u.role = 'user' AND a.provider_id <> ? AND (a.access_token IS NOT NULL OR a.refresh_token IS NOT NULL)
  AND max(coalesce(a.token_last_used_at, 0), a.updated_at) < ?`;

/**
 * Stored OAuth tokens of public `user` accounts neither used nor written (a sign-in rewrites them) since `cutoff`
 * (plan decision #14: 90 days). The owner's rows and password rows never match. `token_last_used_at` stays null until
 * the server has a caller of `createLoginTokenReader` (apps/server login-tokens.ts); until then only `updated_at`, the
 * last write, counts.
 */
export function listUnusedOAuthTokens(sqlite: Database.Database, cutoff: Date, limit = 100): UnusedOAuthToken[] {
  return sqlite
    .prepare(`SELECT a.id AS accountRowId, a.user_id AS userId, a.provider_id AS providerId FROM account a JOIN "user" u ON u.id = a.user_id WHERE ${UNUSED_WHERE} ORDER BY a.id LIMIT ?`)
    .all(CREDENTIAL_PROVIDER, cutoff.getTime(), limit) as UnusedOAuthToken[];
}

/**
 * Deletes the stored tokens of account row `accountRowId` if it still matches {@link listUnusedOAuthTokens} (a sign-in
 * or a use in between wins). The account row stays, so the user can sign in again and gets a new token. Local deletion
 * only: provider calls are read-only, so the grant itself is not revoked at the provider. Returns whether it cleared.
 */
export function clearUnusedOAuthToken(sqlite: Database.Database, accountRowId: string, cutoff: Date): boolean {
  return (
    sqlite
      .prepare(
        `UPDATE account SET access_token = NULL, refresh_token = NULL, id_token = NULL, access_token_expires_at = NULL, refresh_token_expires_at = NULL
         WHERE id = ? AND id IN (SELECT a.id FROM account a JOIN "user" u ON u.id = a.user_id WHERE ${UNUSED_WHERE})`,
      )
      .run(accountRowId, CREDENTIAL_PROVIDER, cutoff.getTime()).changes > 0
  );
}
