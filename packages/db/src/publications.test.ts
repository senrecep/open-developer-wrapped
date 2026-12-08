// Public pages: migration 0009 (`publication`), the query helpers, slug format and uniqueness, revocation that never
// reuses a slug, the one-live-publication-per-snapshot index, and the cascades from snapshot and developer deletes.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_FOLDER,
  createPublication,
  deleteEverything,
  deleteReportSnapshot,
  getLivePublicationByReport,
  getLivePublicationBySlug,
  insertReportSnapshot,
  isPublicationSlug,
  newPublicationSlug,
  openDatabase,
  revokePublication,
  runMigrations,
  updatePublicationOptions,
  type DatabaseHandle,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;
let reportA: string;
let reportB: string;

const OPTIONS = '{"activity":"auto","hideProviders":false,"hidePublicNames":false,"initials":false,"revealPrivateOrdinals":[],"revealPrivateOrgs":false,"roundCounts":false}';
const NOW = new Date('2026-07-01T10:00:00.000Z');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-pub-'));
  handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  handle.sqlite.exec(`
    insert into developer (id, display_name) values ('dev1', 'Dev One');
    insert into developer (id, display_name) values ('dev2', 'Dev Two');
  `);
  const snap = (developerId: string) =>
    insertReportSnapshot(handle.db, { developerId, kind: 'wrapped', periodStart: '2025-01-01', periodEnd: '2026-01-01', reportJson: '{}' }).id;
  reportA = snap('dev1');
  reportB = snap('dev1');
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const count = (sql: string): number => (handle.sqlite.prepare(sql).get() as { n: number }).n;

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}
const journal = (): Journal => JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as Journal;

describe('migration 0009_public_publication', () => {
  it('follows 0008 and creates only the publication table and its indexes', () => {
    const entries = journal().entries;
    const at = entries.findIndex((e) => e.tag === '0009_public_publication');
    expect(entries[at]).toMatchObject({ idx: 9 });
    expect(entries[at - 1]?.tag).toBe('0008_multi_connection_label');
    const sql = readFileSync(join(MIGRATIONS_FOLDER, '0009_public_publication.sql'), 'utf8');
    const statements = sql.split('--> statement-breakpoint').map((s) => s.trim().split('\n')[0]);
    expect(statements).toEqual([
      'CREATE TABLE `publication` (',
      'CREATE UNIQUE INDEX `publication_slug_unique` ON `publication` (`slug`);',
      'CREATE UNIQUE INDEX `publication_live_report_uq` ON `publication` (`report_snapshot_id`) WHERE "publication"."revoked_at" IS NULL;',
      'CREATE INDEX `publication_developer_idx` ON `publication` (`developer_id`);',
    ]);
  });

  it('upgrades a 0008 database in place', () => {
    const folder = join(dir, 'upto-0008');
    mkdirSync(join(folder, 'meta'), { recursive: true });
    const j = journal();
    j.entries = j.entries.filter((e) => e.idx <= 8);
    for (const e of j.entries) copyFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(j));
    const old = openDatabase(join(dir, 'odw-0008.db'));
    try {
      runMigrations(old.db, folder);
      expect(old.sqlite.prepare("select name from sqlite_master where name = 'publication'").get()).toBeUndefined();
      runMigrations(old.db);
      expect(old.sqlite.prepare("select name from sqlite_master where name = 'publication'").get()).toEqual({ name: 'publication' });
      expect((old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(journal().entries.length);
    } finally {
      old.close();
    }
  });

  it('rejects a non-canonical instant', () => {
    const row = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS, now: NOW });
    expect(() => handle.sqlite.prepare("update publication set revoked_at = 'yesterday' where id = ?").run(row.id)).toThrow(/CHECK/);
  });
});

describe('slugs', () => {
  it('are 22 base64url characters (128 bits)', () => {
    for (let i = 0; i < 50; i++) {
      const s = newPublicationSlug();
      expect(s).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Buffer.from(s, 'base64url')).toHaveLength(16);
    }
  });

  it('isPublicationSlug refuses anything but exactly 22 base64url characters', () => {
    expect(isPublicationSlug('A'.repeat(22))).toBe(true);
    for (const bad of ['', 'A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}=`, `${'A'.repeat(21)}/`, `${'A'.repeat(21)}.`, `${'A'.repeat(21)}%`, 42, null]) {
      expect(isPublicationSlug(bad)).toBe(false);
    }
  });

  it('are unique across 1,000 creations (publish, revoke, publish again)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const row = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS, now: NOW });
      expect(row.slug).toMatch(/^[A-Za-z0-9_-]{22}$/);
      seen.add(row.slug);
      expect(revokePublication(handle.db, 'dev1', reportA, NOW)).toBe(true);
    }
    expect(seen.size).toBe(1000);
    expect(count('select count(distinct slug) as n from publication')).toBe(1000);
  });

  it('a minted collision is retried, never stored twice', () => {
    const first = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS, slug: () => 'A'.repeat(22) });
    const queue = ['A'.repeat(22), 'B'.repeat(22)];
    const second = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportB, optionsJson: OPTIONS, slug: () => queue.shift() ?? 'C'.repeat(22) });
    expect(first.slug).toBe('A'.repeat(22));
    expect(second.slug).toBe('B'.repeat(22));
  });
});

describe('publication helpers', () => {
  it('create, look up by report and slug, update keeps the slug, revoke hides it', () => {
    const row = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS, now: NOW });
    expect(row).toMatchObject({ developerId: 'dev1', reportSnapshotId: reportA, createdAt: '2026-07-01T10:00:00.000Z', revokedAt: null });
    expect(getLivePublicationByReport(handle.db, 'dev1', reportA)).toEqual(row);
    expect(getLivePublicationByReport(handle.db, 'dev2', reportA)).toBeUndefined();
    expect(getLivePublicationBySlug(handle.db, row.slug)).toEqual(row);

    const later = new Date('2026-07-02T10:00:00.000Z');
    const updated = updatePublicationOptions(handle.db, row.id, '{"x":1}', later);
    expect(updated).toMatchObject({ slug: row.slug, optionsJson: '{"x":1}', updatedAt: '2026-07-02T10:00:00.000Z', createdAt: row.createdAt });

    expect(revokePublication(handle.db, 'dev1', reportA, later)).toBe(true);
    expect(revokePublication(handle.db, 'dev1', reportA, later)).toBe(false);
    expect(getLivePublicationBySlug(handle.db, row.slug)).toBeUndefined();
    expect(getLivePublicationByReport(handle.db, 'dev1', reportA)).toBeUndefined();
    expect(updatePublicationOptions(handle.db, row.id, OPTIONS)).toBeUndefined();
    // The revoked row stays, so its slug is never minted again.
    expect(count(`select count(*) as n from publication where revoked_at is not null`)).toBe(1);

    const again = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    expect(again.slug).not.toBe(row.slug);
  });

  it('allows one live publication per snapshot', () => {
    createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    expect(() => createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS })).toThrow(/UNIQUE/);
    createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportB, optionsJson: OPTIONS });
    expect(count('select count(*) as n from publication')).toBe(2);
  });

  it('refuses a malformed slug before any lookup', () => {
    expect(getLivePublicationBySlug(handle.db, "' or 1=1 --")).toBeUndefined();
    expect(getLivePublicationBySlug(handle.db, '')).toBeUndefined();
  });

  it('deleting the snapshot deletes its publications (live and revoked)', () => {
    const live = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    revokePublication(handle.db, 'dev1', reportA);
    createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    const other = createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportB, optionsJson: OPTIONS });
    expect(deleteReportSnapshot(handle.db, 'dev1', reportA)).toMatchObject({ walCheckpoint: 'done' });
    expect(getLivePublicationBySlug(handle.db, live.slug)).toBeUndefined();
    expect(count(`select count(*) as n from publication where report_snapshot_id = '${reportA}'`)).toBe(0);
    expect(getLivePublicationBySlug(handle.db, other.slug)).toEqual(other);
  });

  it('deleting the developer deletes its publications', () => {
    createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    handle.sqlite.prepare("delete from developer where id = 'dev1'").run();
    expect(count('select count(*) as n from publication')).toBe(0);
  });

  it('delete everything empties the table', () => {
    createPublication(handle.db, { developerId: 'dev1', reportSnapshotId: reportA, optionsJson: OPTIONS });
    deleteEverything(handle);
    expect(count('select count(*) as n from publication')).toBe(0);
  });
});
