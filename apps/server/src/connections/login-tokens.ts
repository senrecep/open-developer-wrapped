// Server-side read of a user's OAuth sign-in token (P1.5-e). The only place a sealed `account` token is opened; the
// plaintext goes to the caller's outbound provider request and is never logged, returned over HTTP or set in a cookie.
// Each read stamps `token_last_used_at`, which the 90-day unused-token sweep reads. No server code calls
// createLoginTokenReader yet (nothing makes provider requests with a sign-in token), so `token_last_used_at` stays
// unset on every row until a caller exists; the sweep then measures from the last write (`updated_at`, which each
// sign-in rewrites), i.e. a public user's tokens go after 90 days without a sign-in.
import {
  clearUnusedOAuthToken,
  listUnusedOAuthTokens,
  pageOAuthTokenRows,
  replaceOAuthTokens,
  touchOAuthTokenUse,
  type DatabaseHandle,
} from '@odw/db';
import { AuditUnavailableError, type AuditEntry, type AuditLog } from '../audit/audit-log.js';
import { openOAuthToken, rotateOAuthTokens, type Keyring } from '../secrets/index.js';

export interface LoginTokens {
  accessToken: string;
  refreshToken: string | null;
}

export interface LoginTokenReader {
  /** The user's tokens for sign-in provider `providerId`, or null when none is stored (never signed in, or swept). */
  read(userId: string, providerId: string): LoginTokens | null;
}

export function createLoginTokenReader(o: { sqlite: DatabaseHandle['sqlite']; keyring: Keyring; now: () => Date }): LoginTokenReader {
  const select = o.sqlite.prepare(
    'SELECT id, access_token AS accessToken, refresh_token AS refreshToken FROM account WHERE user_id = ? AND provider_id = ? AND access_token IS NOT NULL',
  );
  return {
    read(userId, providerId) {
      const row = select.get(userId, providerId) as { id: string; accessToken: string; refreshToken: string | null } | undefined;
      if (row === undefined) return null;
      // Fails closed (DecryptError) on a value no loaded key opens, plaintext included.
      const tokens: LoginTokens = {
        accessToken: openOAuthToken(o.keyring, 'access_token', row.accessToken),
        refreshToken: row.refreshToken === null ? null : openOAuthToken(o.keyring, 'refresh_token', row.refreshToken),
      };
      touchOAuthTokenUse(o.sqlite, row.id, o.now());
      return tokens;
    },
  };
}

/** Maintenance steps for stored sign-in tokens (jobs/maintenance.ts `oauthTokens`). */
export function createOAuthTokenUpkeep(o: { sqlite: DatabaseHandle['sqlite']; keyring: Keyring; audit: AuditLog }) {
  return {
    rotate: () =>
      rotateOAuthTokens(o.keyring, {
        page: (after, limit) => pageOAuthTokenRows(o.sqlite, after, limit),
        replace: (changes) => replaceOAuthTokens(o.sqlite, changes),
      }),
    /**
     * Deletes public users' tokens unused since `cutoff`, one audited row each (`connection.token_revoked`). With the
     * audit log on and unavailable, the row is left for the next run rather than deleted unrecorded.
     */
    revokeUnused(cutoff: Date): number {
      let revoked = 0;
      for (;;) {
        const batch = listUnusedOAuthTokens(o.sqlite, cutoff, 100);
        let progressed = false;
        for (const row of batch) {
          let entry: AuditEntry;
          try {
            entry = o.audit.begin({ action: 'connection.token_revoked', target: { kind: 'user', id: row.userId }, detail: { provider: row.providerId } });
          } catch (err) {
            if (err instanceof AuditUnavailableError) return revoked;
            throw err;
          }
          try {
            const cleared = clearUnusedOAuthToken(o.sqlite, row.accountRowId, cutoff);
            entry.finish(cleared ? 'ok' : 'denied');
            if (cleared) {
              revoked += 1;
              progressed = true;
            }
          } catch (err) {
            entry.finish('error');
            throw err;
          }
        }
        if (batch.length < 100 || !progressed) return revoked;
      }
    },
  };
}
