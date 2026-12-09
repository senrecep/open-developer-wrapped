// OAuth login tokens at rest (plan §5 "token store", P1.5-e). Better Auth stores the access and refresh token of a
// social sign-in in its `account` table; ODW never turns on Better Auth's own `encryptOAuthTokens` (unversioned,
// keyed by the session secret, no rotation, S5 §2). Instead a database hook seals every token with the master keyring
// before the row is written, as a key-versioned envelope:
//
//   odw$v1$<keyId>$<nonce>$<ciphertext>
//
// `$` is outside the base64url alphabet of the three fields, so the envelope splits unambiguously. The AES-256-GCM
// key is the keyring key's `oauthToken` sub-key (HKDF purpose separation from provider credentials and sessions); the
// AAD binds the column (access or refresh token) and the key id. Better Auth's update hook does not receive the row
// id, so the AAD cannot name the row: a ciphertext copied to another row's same column by someone who can already
// write the database would still open (docs/security.md). Decryption happens only server-side and fails closed: a
// value that is not an envelope (plaintext included), an unknown key id or a failed tag is an error.
import { DecryptError, open, seal, type AadContext, type Keyring } from './aead.js';

export const OAUTH_TOKEN_ENVELOPE_PREFIX = 'odw$v1$';
export type OAuthTokenField = 'access_token' | 'refresh_token';
export const OAUTH_TOKEN_FIELDS: readonly OAuthTokenField[] = ['access_token', 'refresh_token'];

const B64URL_FIELD = /^[A-Za-z0-9_-]+$/;

function aad(field: OAuthTokenField): AadContext {
  return { connectionId: 'better-auth-account', provider: 'oauth-login', field };
}

/** Seals `plaintext` under the keyring's active key. */
export function sealOAuthToken(keyring: Keyring, field: OAuthTokenField, plaintext: string): string {
  const s = seal(keyring, aad(field), plaintext, 'oauthToken');
  return `${OAUTH_TOKEN_ENVELOPE_PREFIX}${s.keyId}$${s.nonce}$${s.ciphertext}`;
}

/** The parts of an envelope, or null when `value` is not one. */
export function parseOAuthTokenEnvelope(value: string): { keyId: string; nonce: string; ciphertext: string } | null {
  if (!value.startsWith(OAUTH_TOKEN_ENVELOPE_PREFIX)) return null;
  const parts = value.slice(OAUTH_TOKEN_ENVELOPE_PREFIX.length).split('$');
  if (parts.length !== 3) return null;
  const [keyId, nonce, ciphertext] = parts as [string, string, string];
  if (!B64URL_FIELD.test(keyId) || !B64URL_FIELD.test(nonce) || !B64URL_FIELD.test(ciphertext)) return null;
  return { keyId, nonce, ciphertext };
}

/** Opens an envelope written for `field`. Throws {@link DecryptError} for anything else; never returns its input. */
export function openOAuthToken(keyring: Keyring, field: OAuthTokenField, value: string): string {
  const env = parseOAuthTokenEnvelope(value);
  if (env === null) throw new DecryptError('malformed');
  return open(keyring, env, aad(field), 'oauthToken');
}

/** Seal/open pair handed to Better Auth's database hooks (auth.ts may not import this module, rule R11). */
export interface OAuthTokenCipher {
  seal(field: OAuthTokenField, plaintext: string): string;
  open(field: OAuthTokenField, value: string): string;
}

export function oauthTokenCipher(keyring: Keyring): OAuthTokenCipher {
  return {
    seal: (field, plaintext) => sealOAuthToken(keyring, field, plaintext),
    open: (field, value) => openOAuthToken(keyring, field, value),
  };
}

export interface OAuthTokenRotationResult {
  /** Rows whose tokens were re-sealed under the active key (older key, or a stray plaintext value). */
  rotated: number;
  /** Tokens left as they are because no loaded key opens them (unknown key id, failed tag). */
  failed: number;
}

export interface OAuthTokenRow {
  id: string;
  access_token: string | null;
  refresh_token: string | null;
}

export interface OAuthTokenChange {
  id: string;
  old: Record<OAuthTokenField, string | null>;
  next: Record<OAuthTokenField, string | null>;
}

/** What rotation needs from the database: id-ordered pages of token rows and a compare-and-set write. */
export interface OAuthTokenStore {
  /** Up to `limit` rows holding a token, ordered by id, with id greater than `afterId`. */
  page(afterId: string, limit: number): OAuthTokenRow[];
  /** Writes `next` only where both columns still hold `old`, in one transaction; returns the rows written. */
  replace(changes: readonly OAuthTokenChange[]): number;
}

/** Rows per transaction (S7: about 100 rows keeps a write short enough for the web process). */
export const ROTATION_BATCH = 100;

/**
 * Re-encrypts every stored OAuth token that is not sealed under the keyring's active key: an older envelope is opened
 * with its (still loaded) key and sealed again; a non-envelope value, which only a hook bypass could have written, is
 * sealed as is. Writes are compare-and-set per row in batches of {@link ROTATION_BATCH}, so a sign-in that rewrote a
 * token in between wins. `updated_at` is left alone: the unused-token sweep reads it.
 */
export function rotateOAuthTokens(keyring: Keyring, store: OAuthTokenStore): OAuthTokenRotationResult {
  const result: OAuthTokenRotationResult = { rotated: 0, failed: 0 };
  let after = '';
  for (;;) {
    const rows = store.page(after, ROTATION_BATCH);
    if (rows.length === 0) return result;
    after = rows[rows.length - 1]!.id;
    const changes: OAuthTokenChange[] = [];
    for (const row of rows) {
      const old = { access_token: row.access_token, refresh_token: row.refresh_token };
      const next = { ...old };
      let changed = false;
      for (const field of OAUTH_TOKEN_FIELDS) {
        const v = row[field];
        if (v === null) continue;
        const env = parseOAuthTokenEnvelope(v);
        if (env !== null && env.keyId === keyring.active.keyId) continue;
        try {
          next[field] = sealOAuthToken(keyring, field, env === null ? v : openOAuthToken(keyring, field, v));
          changed = true;
        } catch (err) {
          if (!(err instanceof DecryptError)) throw err;
          result.failed += 1;
        }
      }
      if (changed) changes.push({ id: row.id, old, next });
    }
    if (changes.length > 0) result.rotated += store.replace(changes);
  }
}
