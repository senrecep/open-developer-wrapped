// P8: migration 0005 (repo_seen_sha.co_authors_json) and the column contract the sync page upsert relies on.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, openDatabase, repoSeenSha, runMigrations, type DatabaseHandle } from './index.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-p8-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

const journal = (): Journal => JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as Journal;

/** A migrations folder holding only the migrations up to and including `lastTag`. */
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

const INSTANCE = 'https://api.example.test';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

/** One connection and repository, enough to hold repo_seen_sha rows. */
function seedRepository(h: DatabaseHandle): void {
  h.sqlite.exec(`
    insert into developer (id, display_name) values ('dev1', 'Dev');
    insert into provider_account (id, developer_id, provider, instance_base_url, external_account_id, username)
      values ('acc1', 'dev1', 'test-provider', '${INSTANCE}', '101', 'octocat');
    insert into provider_connection (id, developer_id, provider_account_id, provider, instance_base_url,
      external_account_id, credential_scope_key, auth_kind, auth_method_id, login)
      values ('c1', 'dev1', 'acc1', 'test-provider', '${INSTANCE}', '101', 'default', 'pat', 'pat', 'octocat');
    insert into canonical_repository (id, provider, instance_base_url, external_repository_id, full_name, visibility,
      is_fork_status, is_archived_status)
      values ('cr1', 'test-provider', '${INSTANCE}', 'r1', 'octocat/one', 'public', 'not_collected', 'not_collected');
    insert into repository (id, connection_id, external_repository_id, canonical_repository_id, name, full_name, source_json)
      values ('repo1', 'c1', 'r1', 'cr1', 'one', 'octocat/one', '{}');
  `);
}

/** The page upsert sync's storePage runs (packages/sync/src/handlers/commit-rows.ts), reduced to the co-author column. */
function upsert(h: DatabaseHandle, sha: string, coAuthorsJson: string | null): void {
  h.sqlite
    .prepare(
      `INSERT INTO repo_seen_sha (repository_id, sha, parents_json, co_authors_json) VALUES ('repo1', ?, '[]', ?)
       ON CONFLICT (repository_id, sha) DO UPDATE SET
         co_authors_json = COALESCE(excluded.co_authors_json, repo_seen_sha.co_authors_json)`,
    )
    .run(sha, coAuthorsJson);
}

const coAuthors = (h: DatabaseHandle, sha: string): unknown =>
  (h.sqlite.prepare(`select co_authors_json as c from repo_seen_sha where repository_id = 'repo1' and sha = ?`).get(sha) as { c: unknown }).c;

describe('migration 0005_p8_hardening', () => {
  it('is the last journal entry and sorts after 0004', () => {
    const entries = journal().entries;
    const last = entries[entries.length - 1];
    const prev = entries[entries.length - 2];
    expect(last?.tag).toBe('0005_p8_hardening');
    expect(prev?.tag).toBe('0004_p5_report_snapshot');
    expect(last!.when).toBeGreaterThan(prev!.when);
    expect(readFileSync(join(MIGRATIONS_FOLDER, '0005_p8_hardening.sql'), 'utf8').trim()).toBe(
      'ALTER TABLE `repo_seen_sha` ADD `co_authors_json` text;',
    );
  });

  it('upgrades a 0004 database holding seen rows in place, leaving co_authors_json NULL', () => {
    const old = openDatabase(join(dir, 'p5.db'));
    try {
      runMigrations(old.db, foldersUpTo('0004_p5_report_snapshot'));
      const before = (old.sqlite.prepare(`select name from pragma_table_info('repo_seen_sha')`).all() as { name: string }[]).map((c) => c.name);
      expect(before).not.toContain('co_authors_json');
      seedRepository(old);
      old.sqlite.prepare(`insert into repo_seen_sha (repository_id, sha, parents_json) values ('repo1', ?, '[]')`).run(SHA_A);
      runMigrations(old.db);
      expect((old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(journal().entries.length);
      const col = (old.sqlite.prepare(`select name, type, "notnull", dflt_value from pragma_table_info('repo_seen_sha') where name = 'co_authors_json'`).get()) as unknown;
      expect(col).toEqual({ name: 'co_authors_json', type: 'TEXT', notnull: 0, dflt_value: null });
      expect(coAuthors(old, SHA_A)).toBeNull();
      expect(old.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(old.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      // Idempotent.
      runMigrations(old.db);
      expect((old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(journal().entries.length);
    } finally {
      old.close();
    }
  });

  it('defaults new rows to NULL and keeps parsed data when a later upsert carries none', () => {
    const h = openDatabase(join(dir, 'odw.db'));
    try {
      runMigrations(h.db);
      seedRepository(h);
      upsert(h, SHA_A, null);
      expect(coAuthors(h, SHA_A)).toBeNull();
      const parsed = JSON.stringify([{ e: 'octo@example.test', u: null }, { e: null, u: 'ext-202' }]);
      upsert(h, SHA_A, parsed);
      expect(coAuthors(h, SHA_A)).toBe(parsed);
      // A page without co-author information (NULL) never erases what an earlier page parsed.
      upsert(h, SHA_A, null);
      expect(coAuthors(h, SHA_A)).toBe(parsed);
      // Parsed-and-empty is information: it replaces the earlier list.
      upsert(h, SHA_A, '[]');
      expect(coAuthors(h, SHA_A)).toBe('[]');
      upsert(h, SHA_A, null);
      expect(coAuthors(h, SHA_A)).toBe('[]');
      // The Drizzle column maps the same field.
      h.db.insert(repoSeenSha).values({ repositoryId: 'repo1', sha: SHA_B, parentsJson: '[]', coAuthorsJson: '[]' }).run();
      expect(h.db.select({ c: repoSeenSha.coAuthorsJson }).from(repoSeenSha).all().map((r) => r.c).sort()).toEqual(['[]', '[]']);
    } finally {
      h.close();
    }
  });
});
