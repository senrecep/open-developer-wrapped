// Server-side read of a user's OAuth sign-in token (P1.5-e). The only place a sealed `account` token is opened; the
// plaintext goes to the caller's outbound provider request and is never logged, returned over HTTP or set in a cookie.
// Each read stamps `token_last_used_at`, which the 90-day unused-token sweep reads.
import { touchOAuthTokenUse, type DatabaseHandle } from '@odw/db';
import { openOAuthToken, type Keyring } from '../secrets/index.js';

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
