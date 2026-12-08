// OAuth login token envelopes (P1.5-e): round trip, key rotation, fail-closed decryption and CAS rotation batches.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listOAuthTokenKeyIds, openDatabase, pageOAuthTokenRows, replaceOAuthTokens, runMigrations, type DatabaseHandle } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKeyring, DecryptError, MasterKey } from './index.js';
import { openOAuthToken, parseOAuthTokenEnvelope, ROTATION_BATCH, rotateOAuthTokens, sealOAuthToken, type OAuthTokenStore } from './oauth-token.js';

const key = () => new MasterKey(randomBytes(32), 'file', null);

describe('OAuth token envelope', () => {
  it('round-trips and carries the key id in a parseable prefix', () => {
    const k = key();
    const ring = createKeyring(k);
    const sealed = sealOAuthToken(ring, 'access_token', 'gho_example-access-token');
    expect(sealed.startsWith(`odw$v1$${k.keyId}$`)).toBe(true);
    expect(sealed).not.toContain('gho_example-access-token');
    expect(parseOAuthTokenEnvelope(sealed)?.keyId).toBe(k.keyId);
    expect(openOAuthToken(ring, 'access_token', sealed)).toBe('gho_example-access-token');
  });

  it('opens a token sealed under an older key that is still loaded', () => {
    const old = key();
    const sealed = sealOAuthToken(createKeyring(old), 'refresh_token', 'refresh-example');
    const rotated = createKeyring(key(), [old]);
    expect(openOAuthToken(rotated, 'refresh_token', sealed)).toBe('refresh-example');
  });

  it('fails closed on an unknown key, a swapped column, a tampered value and plaintext', () => {
    const ring = createKeyring(key());
    const sealed = sealOAuthToken(ring, 'access_token', 'example');
    expect(() => openOAuthToken(createKeyring(key()), 'access_token', sealed)).toThrow(DecryptError);
    expect(() => openOAuthToken(ring, 'refresh_token', sealed)).toThrow(DecryptError);
    const tampered = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');
    expect(() => openOAuthToken(ring, 'access_token', tampered)).toThrow(DecryptError);
    expect(() => openOAuthToken(ring, 'access_token', 'gho_plaintext')).toThrow(DecryptError);
    expect(() => openOAuthToken(ring, 'access_token', 'odw$v1$a$b')).toThrow(DecryptError);
  });
});

describe('rotateOAuthTokens', () => {
  it('re-seals old-key and stray plaintext values under the active key, skips unknown keys, writes in batches', () => {
    const old = key();
    const lost = key();
    const active = key();
    const ring = createKeyring(active, [old]);
    const rows = Array.from({ length: ROTATION_BATCH + 5 }, (_, i) => ({
      id: `a${String(i).padStart(4, '0')}`,
      access_token: sealOAuthToken(createKeyring(old), 'access_token', `access-${i}`) as string | null,
      refresh_token: null as string | null,
    }));
    rows[0]!.access_token = 'stray-plaintext';
    rows[1]!.access_token = sealOAuthToken(createKeyring(lost), 'access_token', 'unrecoverable');
    rows[2]!.access_token = sealOAuthToken(ring, 'access_token', 'already-current');
    const batches: number[] = [];
    const store: OAuthTokenStore = {
      page: (after, limit) => rows.filter((r) => r.id > after).slice(0, limit).map((r) => ({ ...r })),
      replace(changes) {
        batches.push(changes.length);
        for (const c of changes) Object.assign(rows.find((r) => r.id === c.id)!, c.next);
        return changes.length;
      },
    };
    const result = rotateOAuthTokens(ring, store);
    expect(result).toEqual({ rotated: ROTATION_BATCH + 5 - 2, failed: 1 });
    expect(batches.every((n) => n <= ROTATION_BATCH)).toBe(true);
    expect(openOAuthToken(createKeyring(active), 'access_token', rows[0]!.access_token!)).toBe('stray-plaintext');
    expect(openOAuthToken(createKeyring(active), 'access_token', rows[50]!.access_token!)).toBe('access-50');
    expect(parseOAuthTokenEnvelope(rows[1]!.access_token!)?.keyId).toBe(lost.keyId);
  });

  describe('against SQLite', () => {
    let dir: string | undefined;
    let h: DatabaseHandle | undefined;
    afterEach(() => {
      h?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it('lists envelope key ids for the boot check and writes compare-and-set', () => {
      dir = mkdtempSync(join(tmpdir(), 'odw-oauth-rot-'));
      h = openDatabase(join(dir, 'odw.db'));
      runMigrations(h.db);
      const old = key();
      const active = key();
      const now = Date.now();
      h.sqlite.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)').run('u1', 'octocat', 'octocat@example.com', now, now, 'user');
      const insert = h.sqlite.prepare(
        'INSERT INTO account (id, account_id, provider_id, user_id, access_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run('r1', '1', 'oauth-a', 'u1', sealOAuthToken(createKeyring(old), 'access_token', 'one'), now, now);
      insert.run('r2', '2', 'oauth-b', 'u1', sealOAuthToken(createKeyring(old), 'access_token', 'two'), now, now);
      expect(listOAuthTokenKeyIds(h.sqlite)).toEqual([old.keyId]);

      // A concurrent sign-in rewrote r2 between the page read and the write: the stale change is skipped.
      const sqlite = h.sqlite;
      const store: OAuthTokenStore = {
        page: (after, limit) => pageOAuthTokenRows(sqlite, after, limit),
        replace: (changes) => {
          sqlite.prepare("UPDATE account SET access_token = 'newer' WHERE id = 'r2'").run();
          return replaceOAuthTokens(sqlite, changes);
        },
      };
      const result = rotateOAuthTokens(createKeyring(active, [old]), store);
      expect(result.rotated).toBe(1);
      const r2 = sqlite.prepare("SELECT access_token AS t, updated_at AS u FROM account WHERE id = 'r2'").get() as { t: string; u: number };
      expect(r2.t).toBe('newer');
      expect(r2.u).toBe(now);
      expect(listOAuthTokenKeyIds(sqlite)).toEqual([active.keyId]);
    });
  });
});
