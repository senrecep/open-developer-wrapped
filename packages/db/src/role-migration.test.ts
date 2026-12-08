// Migration 0011_owner_user_roles renames the user roles (admin -> owner, member -> user) by rebuilding the `user`
// table. drizzle runs every pending migration inside one transaction, where `PRAGMA foreign_keys=OFF` is ignored, so
// runMigrations switches enforcement off on the connection first. These tests upgrade a v1.2.5-shaped database (all
// migrations up to 0010) through the production runMigrations and check that nothing hanging off the user row is lost.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, MigrationForeignKeyError, openDatabase, runMigrations, type DatabaseHandle } from './index.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-roles-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

const journal = (): Journal => JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as Journal;

/** A copy of the bundled migrations truncated after `lastTag` (the schema an older release shipped). */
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

/** A v1.2.5 database: migrations 0000-0010, one admin with a session, a step-up token, a passkey, a password account and the primary developer. */
function v125(file = 'odw-v125.db'): DatabaseHandle {
  const h = openDatabase(join(dir, file));
  runMigrations(h.db, foldersUpTo('0010_fg_resource_owner'));
  h.sqlite.exec(`
    insert into "user" (id, name, email, email_verified, created_at, updated_at, role)
      values ('u-admin', 'Octo Cat', 'octocat@example.com', 0, ${T}, ${T}, 'admin');
    insert into session (id, expires_at, token, created_at, updated_at, user_id)
      values ('s1', ${T + 86_400_000}, 'session-token-1', ${T}, ${T}, 'u-admin');
    insert into step_up_token (token_hash, session_id, purpose, data, expires_at)
      values ('${'a'.repeat(64)}', 's1', 'passkey-register', '{}', ${T + 60_000});
    insert into passkey (id, name, public_key, user_id, credential_id, counter, device_type, backed_up, created_at)
      values ('pk1', 'Laptop', 'public-key-1', 'u-admin', 'cred-1', 7, 'singleDevice', 0, ${T});
    insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at)
      values ('a1', 'u-admin', 'credential', 'u-admin', 'hashed-password', ${T}, ${T});
    insert into developer (id, display_name, user_id) values ('dev1', 'Octo Cat', 'u-admin');
  `);
  return h;
}

const count = (h: DatabaseHandle, table: string): number => (h.sqlite.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
const schemaOf = (h: DatabaseHandle, table: string) =>
  h.sqlite.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? ORDER BY type, name").all(table);

describe('migration 0011_owner_user_roles', () => {
  it('is the journal entry after 0010', () => {
    const entries = journal().entries;
    const at = entries.findIndex((e) => e.tag === '0011_owner_user_roles');
    expect(entries[at]).toMatchObject({ idx: 11 });
    expect(entries[at - 1]?.tag).toBe('0010_fg_resource_owner');
    expect(entries[at]!.when).toBeGreaterThan(entries[at - 1]!.when);
  });

  it('upgrades a v1.2.5 database: the admin becomes owner and its session, passkey, account and developer link survive', () => {
    const h = v125();
    try {
      const before = Object.fromEntries(['session', 'step_up_token', 'passkey', 'account'].map((t) => [t, h.sqlite.prepare(`SELECT * FROM "${t}"`).all()]));
      runMigrations(h.db);

      expect(h.sqlite.prepare('SELECT id, role FROM "user"').all()).toEqual([{ id: 'u-admin', role: 'owner' }]);
      // 0014 adds `account.token_last_used_at` (null on every existing row); everything else is unchanged.
      const withoutTokenUse = (rows: unknown[]) => rows.map((r) => Object.fromEntries(Object.entries(r as object).filter(([k]) => k !== 'token_last_used_at')));
      for (const [t, rows] of Object.entries(before)) expect(withoutTokenUse(h.sqlite.prepare(`SELECT * FROM "${t}"`).all()), t).toEqual(rows);
      expect(h.sqlite.prepare('SELECT DISTINCT token_last_used_at AS t FROM account').all()).toEqual([{ t: null }]);
      expect(count(h, 'session')).toBe(1);
      expect(count(h, 'passkey')).toBe(1);
      expect(h.sqlite.prepare("SELECT user_id FROM developer WHERE id = 'dev1'").get()).toEqual({ user_id: 'u-admin' });
      expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
      // Enforcement is back on for the connection.
      expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      h.close();
    }
  });

  it('enforces the new CHECK and defaults new rows to user', () => {
    const h = v125();
    try {
      runMigrations(h.db);
      const insert = (id: string, role: string) =>
        h.sqlite.prepare('INSERT INTO "user" (id, name, email, role) VALUES (?, ?, ?, ?)').run(id, 'X', `${id}@example.com`, role);
      expect(() => insert('u2', 'admin')).toThrow(/CHECK constraint failed/);
      expect(() => insert('u3', 'member')).toThrow(/CHECK constraint failed/);
      expect(() => insert('u4', 'root')).toThrow(/CHECK constraint failed/);
      insert('u5', 'user');
      h.sqlite.prepare('INSERT INTO "user" (id, name, email) VALUES (?, ?, ?)').run('u6', 'Y', 'u6@example.com');
      expect(h.sqlite.prepare("SELECT role FROM \"user\" WHERE id = 'u6'").get()).toEqual({ role: 'user' });
    } finally {
      h.close();
    }
  });

  it('maps member to user', () => {
    const h = v125();
    try {
      h.sqlite.prepare('INSERT INTO "user" (id, name, email, role) VALUES (?, ?, ?, ?)').run('u-member', 'Member', 'member@example.com', 'member');
      runMigrations(h.db);
      expect(h.sqlite.prepare('SELECT id, role FROM "user" ORDER BY id').all()).toEqual([
        { id: 'u-admin', role: 'owner' },
        { id: 'u-member', role: 'user' },
      ]);
    } finally {
      h.close();
    }
  });

  it('leaves the user table and its index exactly as a fresh install creates them', () => {
    const upgraded = v125();
    const fresh = openDatabase(join(dir, 'fresh.db'));
    try {
      runMigrations(upgraded.db);
      runMigrations(fresh.db);
      expect(schemaOf(upgraded, 'user')).toEqual(schemaOf(fresh, 'user'));
      expect(schemaOf(upgraded, 'user').map((r) => (r as { name: string }).name)).toEqual(['sqlite_autoindex_user_1', 'user_email_unique', 'user']);
      const ddl = (upgraded.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user'").get() as { sql: string }).sql;
      expect(ddl).toContain("`role` text DEFAULT 'user' NOT NULL");
      expect(ddl).toContain("IN ('owner','user')");
    } finally {
      upgraded.close();
      fresh.close();
    }
  });

  it('a table rebuild under drizzle would cascade-delete sessions without the connection-level switch', () => {
    // Guards the reason runMigrations exists: the same statements in a transaction with enforcement on lose the rows.
    const h = v125();
    try {
      const sql = readFileSync(join(MIGRATIONS_FOLDER, '0011_owner_user_roles.sql'), 'utf8').split('--> statement-breakpoint');
      h.sqlite.exec('BEGIN');
      for (const stmt of sql) h.sqlite.exec(stmt);
      expect(count(h, 'session')).toBe(0);
      expect(count(h, 'passkey')).toBe(0);
      h.sqlite.exec('ROLLBACK');
      expect(count(h, 'session')).toBe(1);
    } finally {
      h.close();
    }
  });

  it('keeps pre-existing foreign key violations from blocking boot, but restores enforcement', () => {
    const h = v125();
    try {
      // A legacy orphan (enforcement was off when it was written).
      h.sqlite.pragma('foreign_keys = OFF');
      h.sqlite.prepare('INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES (?, ?, ?, ?, ?)').run('orphan', T, 'orphan-token', T, 'gone');
      h.sqlite.pragma('foreign_keys = ON');
      expect(() => runMigrations(h.db)).not.toThrow();
      expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(count(h, 'session')).toBe(2);
    } finally {
      h.close();
    }
  });

  it('refuses to run inside an open transaction, where the switch would be ignored', () => {
    const h = v125();
    try {
      h.sqlite.exec('BEGIN');
      expect(() => runMigrations(h.db)).toThrow(/could not be switched off/);
      h.sqlite.exec('ROLLBACK');
      expect(h.sqlite.prepare("SELECT role FROM \"user\" WHERE id = 'u-admin'").get()).toEqual({ role: 'admin' });
    } finally {
      h.close();
    }
  });

  it('fails loudly when a migration leaves a new foreign key violation', () => {
    const h = openDatabase(join(dir, 'bad.db'));
    try {
      const folder = foldersUpTo('0010_fg_resource_owner');
      runMigrations(h.db, folder);
      h.sqlite.exec(`insert into "user" (id, name, email, role) values ('u1', 'X', 'x@example.com', 'admin');
        insert into session (id, expires_at, token, updated_at, user_id) values ('s1', ${T}, 't', ${T}, 'u1');`);
      // A broken migration that drops the parent without recreating it.
      const j = journal();
      j.entries = j.entries.filter((e) => e.idx <= 10);
      j.entries.push({ idx: 11, tag: '0011_broken', when: j.entries.at(-1)!.when + 1 } as Journal['entries'][number]);
      writeFileSync(join(folder, '0011_broken.sql'), 'DELETE FROM `user`;');
      writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(j));
      expect(() => runMigrations(h.db, folder)).toThrow(MigrationForeignKeyError);
      expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      h.close();
    }
  });
});
