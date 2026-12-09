// Migration 0014_account_oauth_hardening adds UNIQUE(provider_id, account_id) on Better Auth's `account` table (two
// concurrent OAuth callbacks for one external account must not create two rows) and the ODW `token_last_used_at`
// column. It must upgrade a v1.2.5 database (migrations 0000-0010, the shipped schema) without losing a row, and a
// database that already holds a duplicate pair must still migrate.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, openDatabase, runMigrations, type DatabaseHandle } from './index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-account-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}
const journal = (): Journal => JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as Journal;

function foldersUpTo(lastTag: string): string {
  const j = journal();
  const last = j.entries.find((e) => e.tag === lastTag);
  if (last === undefined) throw new Error(`no migration ${lastTag}`);
  const folder = join(dir, `upto-${lastTag}`);
  mkdirSync(join(folder, 'meta'), { recursive: true });
  j.entries = j.entries.filter((e) => e.idx <= last.idx);
  for (const e of j.entries) copyFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(j));
  return folder;
}

const T = 1_796_000_000_000;

/** A v1.2.5-shaped database (0000-0010): one admin with a session and a password account. */
function v125(): DatabaseHandle {
  const h = openDatabase(join(dir, 'odw-v125.db'));
  runMigrations(h.db, foldersUpTo('0010_fg_resource_owner'));
  h.sqlite.exec(`
    insert into "user" (id, name, email, email_verified, created_at, updated_at, role)
      values ('u-admin', 'Octo Cat', 'octocat@example.com', 0, ${T}, ${T}, 'admin');
    insert into session (id, expires_at, token, created_at, updated_at, user_id)
      values ('s1', ${T + 86_400_000}, 'session-token-1', ${T}, ${T}, 'u-admin');
    insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at)
      values ('a1', 'u-admin', 'credential', 'u-admin', 'hashed-password', ${T}, ${T});
  `);
  return h;
}

describe('migration 0014_account_oauth_hardening', () => {
  it('is the journal entry after 0013', () => {
    const entries = journal().entries;
    const at = entries.findIndex((e) => e.tag === '0014_account_oauth_hardening');
    expect(entries[at]).toMatchObject({ idx: 14 });
    expect(entries[at - 1]?.tag).toBe('0013_audit_events');
    expect(entries[at]!.when).toBeGreaterThan(entries[at - 1]!.when);
  });

  it('upgrades a v1.2.5 database without losing the password account, and adds the unique index', () => {
    const h = v125();
    try {
      runMigrations(h.db);
      expect(h.sqlite.prepare('SELECT id, user_id FROM session').all()).toEqual([{ id: 's1', user_id: 'u-admin' }]);
      const rows = h.sqlite.prepare('SELECT id, provider_id, account_id, password, token_last_used_at FROM account').all();
      expect(rows).toEqual([{ id: 'a1', provider_id: 'credential', account_id: 'u-admin', password: 'hashed-password', token_last_used_at: null }]);
      const idx = h.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'account_provider_account_unique'").get() as { sql: string };
      expect(idx.sql).toMatch(/UNIQUE INDEX/);
      expect(() =>
        h.sqlite.exec(`insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a2', 'u-admin', 'credential', 'u-admin', ${T}, ${T})`),
      ).toThrow(/UNIQUE/);
      // Another provider account id, or the same id at another provider, is still accepted.
      h.sqlite.exec(`insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a3', '583231', 'example-oauth', 'u-admin', ${T}, ${T})`);
      h.sqlite.exec(`insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('a4', '583231', 'other-oauth', 'u-admin', ${T}, ${T})`);
    } finally {
      h.close();
    }
  });

  it('still migrates a database that holds a duplicate external account, keeping the newest row', () => {
    const h = openDatabase(join(dir, 'dup.db'));
    try {
      runMigrations(h.db, foldersUpTo('0013_audit_events'));
      h.sqlite.exec(`
        insert into "user" (id, name, email, email_verified, created_at, updated_at, role)
          values ('u1', 'Octo Cat', 'octocat@example.com', 0, ${T}, ${T}, 'user');
        insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('old', '583231', 'example-oauth', 'u1', ${T}, ${T});
        insert into account (id, account_id, provider_id, user_id, created_at, updated_at) values ('new', '583231', 'example-oauth', 'u1', ${T + 1}, ${T + 1});
        insert into session (id, expires_at, token, created_at, updated_at, user_id)
          values ('s1', ${T + 86_400_000}, 'session-token-1', ${T}, ${T}, 'u1');
        insert into passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up, created_at)
          values ('pk1', 'public-key', 'u1', 'credential-1', 0, 'singleDevice', 0, ${T});
      `);
      runMigrations(h.db);
      expect(h.sqlite.prepare('SELECT id FROM account').all()).toEqual([{ id: 'new' }]);
      // Sessions and passkeys hang off the user, not the account row: dropping the duplicate account keeps them.
      expect(h.sqlite.prepare('SELECT id, user_id FROM session').all()).toEqual([{ id: 's1', user_id: 'u1' }]);
      expect(h.sqlite.prepare('SELECT id, user_id FROM passkey').all()).toEqual([{ id: 'pk1', user_id: 'u1' }]);
    } finally {
      h.close();
    }
  });
});
