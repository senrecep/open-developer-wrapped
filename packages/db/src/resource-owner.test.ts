// Migration 0010 (provider_connection.resource_owner) and the repository side of several fine-grained tokens per
// account: a connection is keyed per resource owner, and reconnect can re-key a connection stored under the earlier
// owner-less key while keeping its id and synced rows.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asConnectionId } from '@odw/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  connectionsRepo,
  DuplicateConnectionError,
  MIGRATIONS_FOLDER,
  openDatabase,
  runMigrations,
  type DatabaseHandle,
  type NewConnection,
} from './index.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-owner-'));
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

function conn(id: string, over: Partial<NewConnection> = {}): NewConnection {
  return {
    id: asConnectionId(id),
    provider: 'test-provider',
    instanceBaseUrl: CLOUD,
    authMethodId: 'pat',
    externalAccountId: '101',
    login: 'octocat',
    credentialScopeKey: 'fg:octocat',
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

describe('migration 0010_fg_resource_owner', () => {
  it('is the journal entry after 0009 and only adds the nullable resource_owner column', () => {
    const entries = journal().entries;
    const at = entries.findIndex((e) => e.tag === '0010_fg_resource_owner');
    expect(entries[at]).toMatchObject({ idx: 10 });
    expect(entries[at - 1]?.tag).toBe('0009_public_publication');
    expect(entries[at]!.when).toBeGreaterThan(entries[at - 1]!.when);
    expect(readFileSync(join(MIGRATIONS_FOLDER, '0010_fg_resource_owner.sql'), 'utf8').trim()).toBe(
      'ALTER TABLE `provider_connection` ADD `resource_owner` text;',
    );
  });

  it('upgrades a 0009 database in place: existing connections keep their key and get no owner', () => {
    const old = openDatabase(join(dir, 'odw-0009.db'));
    try {
      runMigrations(old.db, foldersUpTo('0009_public_publication'));
      old.sqlite.exec(`
        insert into developer (id, display_name) values ('dev1', 'Dev');
        insert into provider_account (id, developer_id, provider, instance_base_url, external_account_id, username)
          values ('acc1', 'dev1', 'test-provider', '${CLOUD}', '101', 'octocat');
        insert into provider_connection (id, developer_id, provider_account_id, provider, instance_base_url,
          external_account_id, credential_scope_key, auth_kind, auth_method_id, login)
          values ('c1', 'dev1', 'acc1', 'test-provider', '${CLOUD}', '101', 'fg:octocat', 'pat', 'pat', 'octocat');
      `);
      runMigrations(old.db);
      const col = old.sqlite.prepare(`select type, "notnull", dflt_value from pragma_table_info('provider_connection') where name = 'resource_owner'`).get();
      expect(col).toEqual({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(connectionsRepo.get(old.db, asConnectionId('c1'))).toMatchObject({ credentialScopeKey: 'fg:octocat', resourceOwner: null });
    } finally {
      old.close();
    }
  });
});

describe('connections keyed per resource owner', () => {
  it('stores the owner; two owners of one account are two connections', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('c1', { credentialScopeKey: 'fg:octocat:octocat', resourceOwner: 'octocat' }));
      connectionsRepo.create(h.db, conn('c2', { credentialScopeKey: 'fg:octocat:example-org', resourceOwner: 'example-org' }));
      expect(connectionsRepo.list(h.db).map((c) => [c.id, c.resourceOwner])).toEqual([
        ['c1', 'octocat'],
        ['c2', 'example-org'],
      ]);
    } finally {
      h.close();
    }
  });

  it('reconnect from a legacy key re-keys the same row and keeps its synced data', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('legacy'));
      h.sqlite.exec(`
        insert into coverage_item (connection_id, full_name, source, status, last_checked_at)
          values ('legacy', 'example-org/app', 'membership', 'reachable', '2026-01-01T00:00:00.000Z');
      `);
      connectionsRepo.setStatus(h.db, asConnectionId('legacy'), 'needs_reauth');
      const next = conn('ignored', { credentialScopeKey: 'fg:octocat:octocat', resourceOwner: 'octocat' });
      const out = connectionsRepo.reconnect(h.db, next, 'fg:octocat');
      expect(out?.previousStatus).toBe('needs_reauth');
      expect(out?.connection).toMatchObject({ id: 'legacy', status: 'active', credentialScopeKey: 'fg:octocat:octocat', resourceOwner: 'octocat' });
      expect(connectionsRepo.list(h.db)).toHaveLength(1);
      expect((h.sqlite.prepare(`select count(*) as n from coverage_item where connection_id = 'legacy'`).get() as { n: number }).n).toBe(1);
      // The legacy key is gone: a second re-key finds nothing.
      expect(connectionsRepo.reconnect(h.db, next, 'fg:octocat')).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it('re-keying onto a key another connection holds throws DuplicateConnectionError and changes nothing', () => {
    const h = fresh();
    try {
      connectionsRepo.create(h.db, conn('legacy'));
      connectionsRepo.create(h.db, conn('owned', { credentialScopeKey: 'fg:octocat:octocat', resourceOwner: 'octocat' }));
      expect(() => connectionsRepo.reconnect(h.db, conn('x', { credentialScopeKey: 'fg:octocat:octocat', resourceOwner: 'octocat' }), 'fg:octocat')).toThrow(
        DuplicateConnectionError,
      );
      expect(connectionsRepo.get(h.db, asConnectionId('legacy'))?.credentialScopeKey).toBe('fg:octocat');
    } finally {
      h.close();
    }
  });
});
