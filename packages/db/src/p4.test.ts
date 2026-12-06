import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asConnectionId } from '@odw/domain';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_FOLDER,
  bundledMigrationCount,
  connectionsRepo,
  disconnectConnection,
  getConnectionOptIns,
  openDatabase,
  providerConnection,
  runMigrations,
  setConnectionOptIn,
  type DatabaseHandle,
  type NewConnection,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-p4-'));
  handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const INSTANCE = 'https://api.example.test';

function newConn(id: string, externalAccountId: string, login: string): NewConnection {
  return {
    id: asConnectionId(id),
    provider: 'test-provider',
    instanceBaseUrl: INSTANCE,
    authMethodId: 'test_pat',
    externalAccountId,
    login,
    credentialScopeKey: 'default',
    scopes: ['repo:read'],
    writeCapable: false,
  };
}

/** A migrations folder holding only the migrations up to and including `lastTag`. */
function foldersUpTo(lastTag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const last = journal.entries.find((e) => e.tag === lastTag);
  if (last === undefined) throw new Error(`no migration ${lastTag}`);
  const folder = join(dir, `upto-${lastTag}`);
  mkdirSync(join(folder, 'meta'), { recursive: true });
  journal.entries = journal.entries.filter((e) => e.idx <= last.idx);
  for (const e of journal.entries) copyFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
  return folder;
}

const columns = (h: DatabaseHandle): string[] =>
  (h.sqlite.prepare(`select name from pragma_table_info('provider_connection')`).all() as { name: string }[]).map((c) => c.name);

describe('migration 0002', () => {
  it('adds opt_ins_json on a fresh database with the {} default', () => {
    expect(columns(handle)).toContain('opt_ins_json');
    const info = handle.sqlite
      .prepare(`select type, "notnull" as nn, dflt_value as d from pragma_table_info('provider_connection') where name = 'opt_ins_json'`)
      .get() as { type: string; nn: number; d: string };
    expect(info).toEqual({ type: 'TEXT', nn: 1, d: "'{}'" });
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    expect(handle.db.select({ o: providerConnection.optInsJson }).from(providerConnection).where(eq(providerConnection.id, c.id)).get()).toEqual({
      o: '{}',
    });
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({});
  });

  it('adds nullable provider_date and provider_date_kind to repo_seen_sha (migration 0003)', () => {
    const h = openDatabase(join(dir, 'p4-seen.db'));
    try {
      runMigrations(h.db);
      const cols = (h.sqlite.prepare('pragma table_info(repo_seen_sha)').all() as { name: string; notnull: number }[])
        .filter((c) => c.name === 'provider_date' || c.name === 'provider_date_kind')
        .map((c) => [c.name, c.notnull]);
      expect(cols).toEqual([
        ['provider_date', 0],
        ['provider_date_kind', 0],
      ]);
    } finally {
      h.close();
    }
  });

  it('upgrades a database at 0001 in place, defaulting existing connections to {}', () => {
    const p2 = openDatabase(join(dir, 'p2.db'));
    try {
      runMigrations(p2.db, foldersUpTo('0001_p2_sync'));
      expect(columns(p2)).not.toContain('opt_ins_json');
      p2.sqlite.exec(`
        insert into developer (id, display_name) values ('dev1', 'Dev');
        insert into provider_account (id, developer_id, provider, instance_base_url, external_account_id, username)
          values ('acc1', 'dev1', 'test-provider', '${INSTANCE}', '101', 'octocat');
        insert into provider_connection (id, developer_id, provider_account_id, provider, instance_base_url,
          external_account_id, credential_scope_key, auth_kind, auth_method_id, login)
          values ('c1', 'dev1', 'acc1', 'test-provider', '${INSTANCE}', '101', 'default', 'pat', 'pat', 'octocat');
      `);
      runMigrations(p2.db);
      const applied = p2.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
      expect(applied.n).toBe(bundledMigrationCount());
      expect(columns(p2)).toContain('opt_ins_json');
      expect(p2.sqlite.prepare(`select opt_ins_json as o from provider_connection where id = 'c1'`).get()).toEqual({ o: '{}' });
      expect(getConnectionOptIns(p2.db, asConnectionId('c1'))).toEqual({});
      expect(connectionsRepo.get(p2.db, asConnectionId('c1'))).toMatchObject({ login: 'octocat', status: 'active' });
      expect(p2.sqlite.pragma('foreign_key_check')).toEqual([]);
      // Idempotent: a second run applies nothing.
      runMigrations(p2.db);
      expect((p2.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(bundledMigrationCount());
    } finally {
      p2.close();
    }
  });
});

describe('connection opt-ins', () => {
  it('round-trips, merges keys and bumps updated_at', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    const t1 = '2026-06-01T10:00:00.000Z';
    expect(setConnectionOptIn(handle.db, c.id, 'commitStats', true, t1)).toBe(true);
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({ commitStats: true });
    expect(handle.db.select({ u: providerConnection.updatedAt }).from(providerConnection).where(eq(providerConnection.id, c.id)).get()).toEqual({
      u: t1,
    });
    setConnectionOptIn(handle.db, c.id, 'otherCapability', true, new Date('2026-06-02T10:00:00.000Z'));
    setConnectionOptIn(handle.db, c.id, 'commitStats', false, '2026-06-03T10:00:00.000Z');
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({ commitStats: false, otherCapability: true });
    expect(handle.db.select({ u: providerConnection.updatedAt }).from(providerConnection).where(eq(providerConnection.id, c.id)).get()).toEqual({
      u: '2026-06-03T10:00:00.000Z',
    });
  });

  it('keeps connections apart', () => {
    const a = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    const b = connectionsRepo.create(handle.db, newConn('c2', '202', 'hubot'));
    setConnectionOptIn(handle.db, a.id, 'commitStats', true, '2026-06-01T10:00:00.000Z');
    expect(getConnectionOptIns(handle.db, a.id)).toEqual({ commitStats: true });
    expect(getConnectionOptIns(handle.db, b.id)).toEqual({});
  });

  it('gives {} and writes nothing for an unknown connection', () => {
    expect(getConnectionOptIns(handle.db, asConnectionId('missing'))).toEqual({});
    expect(setConnectionOptIn(handle.db, asConnectionId('missing'), 'commitStats', true, '2026-06-01T10:00:00.000Z')).toBe(false);
    expect(handle.db.select().from(providerConnection).all()).toEqual([]);
  });

  it('tolerates a corrupt or non-object column value', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    for (const raw of ['not json', '[true]', 'null', '"x"', '{"commitStats":"yes","ok":true}']) {
      handle.db.update(providerConnection).set({ optInsJson: raw }).where(eq(providerConnection.id, c.id)).run();
      expect(getConnectionOptIns(handle.db, c.id)).toEqual(raw.startsWith('{') ? { ok: true } : {});
    }
    handle.db.update(providerConnection).set({ optInsJson: 'not json' }).where(eq(providerConnection.id, c.id)).run();
    setConnectionOptIn(handle.db, c.id, 'commitStats', true, '2026-06-01T10:00:00.000Z');
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({ commitStats: true });
  });

  it('stores a __proto__ key as plain data', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    setConnectionOptIn(handle.db, c.id, '__proto__', true, '2026-06-01T10:00:00.000Z');
    const got = getConnectionOptIns(handle.db, c.id);
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.keys(got)).toEqual(['__proto__']);
  });

  it('rejects empty and over-long capability keys', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    expect(() => setConnectionOptIn(handle.db, c.id, '', true, '2026-06-01T10:00:00.000Z')).toThrow(RangeError);
    expect(() => setConnectionOptIn(handle.db, c.id, 'x'.repeat(65), true, '2026-06-01T10:00:00.000Z')).toThrow(RangeError);
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({});
  });

  it('goes away with the connection', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    setConnectionOptIn(handle.db, c.id, 'commitStats', true, '2026-06-01T10:00:00.000Z');
    disconnectConnection(handle.db, c.id, 'delete_data');
    expect(getConnectionOptIns(handle.db, c.id)).toEqual({});
  });
});

describe('sync_issue connection-level key (migration 0002)', () => {
  const ins = (id: string, stream: string, code: string, detail: string): void => {
    handle.sqlite
      .prepare(
        `insert into sync_issue (id, connection_id, repository_id, run_id, stream, code, detail_json, first_seen_at, last_seen_at)
         values (?, 'c1', null, null, ?, ?, ?, '2026-06-01T10:00:00.000Z', '2026-06-01T10:00:00.000Z')`,
      )
      .run(id, stream, code, detail);
  };

  it('keeps one open issue per owner, and one per code when there is no owner', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    ins('i1', 'repositories', 'workspace_scope', '{"owner":"ws-a"}');
    ins('i2', 'repositories', 'workspace_scope', '{"owner":"ws-b"}');
    expect(() => ins('i3', 'repositories', 'workspace_scope', '{"owner":"ws-b"}')).toThrow(/UNIQUE/);
    ins('i4', 'repositories', 'partial_listing', '{"reason":"x"}');
    expect(() => ins('i5', 'repositories', 'partial_listing', '{"reason":"y"}')).toThrow(/UNIQUE/);
    expect(() => ins('i6', 'repositories', 'partial_listing', '{}')).toThrow(/UNIQUE/);
  });
});

