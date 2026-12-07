// P8-A31: migration 0008 (provider_connection.label) and the repository contract for several connections of one
// provider: two accounts on one instance, and one account id on two instances, are separate connections, accounts
// and identity aliases; a name is set and cleared per connection.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asConnectionId } from '@odw/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectionsRepo, MIGRATIONS_FOLDER, openDatabase, runMigrations, type DatabaseHandle, type NewConnection } from './index.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-multi-'));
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

const CLOUD = 'https://api.example.test';
const GHES = 'https://ghe.example.test';

function conn(id: string, over: Partial<NewConnection> = {}): NewConnection {
  return {
    id: asConnectionId(id),
    provider: 'test-provider',
    instanceBaseUrl: CLOUD,
    authMethodId: 'pat',
    externalAccountId: '101',
    login: 'octocat',
    credentialScopeKey: 'default',
    scopes: [],
    writeCapable: false,
    ...over,
  };
}

function fresh(): DatabaseHandle {
  const h = openDatabase(join(dir, 'odw.db'));
  runMigrations(h.db);
  return h;
}

describe('migration 0008_multi_connection_label', () => {
  it('is the journal entry after 0007 and only adds the nullable label column', () => {
    const entries = journal().entries;
    const at = entries.findIndex((e) => e.tag === '0008_multi_connection_label');
    const self = entries[at];
    const prev = entries[at - 1];
    expect(self).toMatchObject({ idx: 8, tag: '0008_multi_connection_label' });
    expect(prev?.tag).toBe('0007_acc_step_up_token');
    expect(self!.when).toBeGreaterThan(prev!.when);
    expect(readFileSync(join(MIGRATIONS_FOLDER, '0008_multi_connection_label.sql'), 'utf8').trim()).toBe(
      'ALTER TABLE `provider_connection` ADD `label` text;',
    );
  });

  it('upgrades a 0007 database in place: existing connections keep every column and get no name', () => {
    const old = openDatabase(join(dir, 'odw-0007.db'));
    try {
      runMigrations(old.db, foldersUpTo('0007_acc_step_up_token'));
      old.sqlite.exec(`
        insert into developer (id, display_name) values ('dev1', 'Dev');
        insert into provider_account (id, developer_id, provider, instance_base_url, external_account_id, username)
          values ('acc1', 'dev1', 'test-provider', '${CLOUD}', '101', 'octocat');
        insert into provider_connection (id, developer_id, provider_account_id, provider, instance_base_url,
          external_account_id, credential_scope_key, auth_kind, auth_method_id, login)
          values ('c1', 'dev1', 'acc1', 'test-provider', '${CLOUD}', '101', 'default', 'pat', 'pat', 'octocat');
      `);
      runMigrations(old.db);
      expect((old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(journal().entries.length);
      const col = old.sqlite.prepare(`select type, "notnull", dflt_value from pragma_table_info('provider_connection') where name = 'label'`).get();
      expect(col).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(connectionsRepo.get(old.db, asConnectionId('c1'))).toMatchObject({ login: 'octocat', instanceBaseUrl: CLOUD, label: null });
    } finally {
      old.close();
    }
  });
});

describe('several connections of one provider', () => {
  it('keeps two accounts on one instance apart: one connection, account and confirmed alias each', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('c1'));
      connectionsRepo.create(h.db, conn('c2', { externalAccountId: '202', login: 'hubot' }));
      expect(connectionsRepo.list(h.db).map((c) => [c.id, c.externalAccountId, c.login])).toEqual([
        ['c1', '101', 'octocat'],
        ['c2', '202', 'hubot'],
      ]);
      expect(h.sqlite.prepare('select count(*) as n from provider_account').get()).toEqual({ n: 2 });
      const aliases = h.sqlite
        .prepare(`select external_user_id, instance_base_url, status from identity_alias where kind = 'provider_account' order by external_user_id`)
        .all();
      expect(aliases).toEqual([
        { external_user_id: '101', instance_base_url: CLOUD, status: 'confirmed' },
        { external_user_id: '202', instance_base_url: CLOUD, status: 'confirmed' },
      ]);
    } finally {
      h.close();
    }
  });

  it('never merges one external account id seen on two instances', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('c1'));
      connectionsRepo.create(h.db, conn('c2', { instanceBaseUrl: GHES }));
      expect(connectionsRepo.list(h.db).map((c) => c.instanceBaseUrl)).toEqual([CLOUD, GHES]);
      expect(h.sqlite.prepare('select count(distinct id) as n from provider_account').get()).toEqual({ n: 2 });
      const aliases = h.sqlite
        .prepare(`select instance_base_url from identity_alias where kind = 'provider_account' and external_user_id = '101' order by instance_base_url`)
        .all();
      expect(aliases).toEqual([{ instance_base_url: CLOUD }, { instance_base_url: GHES }]);
    } finally {
      h.close();
    }
  });

  it('sets, keeps across a reconnect and clears the name of one connection only', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('c1'));
      connectionsRepo.create(h.db, conn('c2', { externalAccountId: '202', login: 'hubot' }));
      expect(connectionsRepo.setLabel(h.db, asConnectionId('c1'), 'Work')).toBe(true);
      expect(connectionsRepo.get(h.db, asConnectionId('c1'))?.label).toBe('Work');
      expect(connectionsRepo.get(h.db, asConnectionId('c2'))?.label).toBeNull();
      // Re-authorizing in place (same natural key) keeps the name.
      connectionsRepo.reconnect(h.db, conn('c1-new', { login: 'octocat-renamed' }));
      expect(connectionsRepo.get(h.db, asConnectionId('c1'))).toMatchObject({ login: 'octocat-renamed', label: 'Work' });
      expect(connectionsRepo.setLabel(h.db, asConnectionId('c1'), null)).toBe(true);
      expect(connectionsRepo.get(h.db, asConnectionId('c1'))?.label).toBeNull();
      expect(connectionsRepo.setLabel(h.db, asConnectionId('missing'), 'x')).toBe(false);
    } finally {
      h.close();
    }
  });
});
