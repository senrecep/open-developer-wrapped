// P5: migration 0004 (report_snapshot config_json, schema_version, digest) and the report snapshot repository.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_FOLDER,
  REPORT_KINDS,
  deleteReportSnapshot,
  getReportSnapshot,
  insertReportSnapshot,
  isReportKind,
  listReportSnapshots,
  openDatabase,
  reportSnapshot,
  runMigrations,
  type DatabaseHandle,
  type NewReportSnapshot,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-p5-'));
  handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  handle.sqlite.exec(`
    insert into developer (id, display_name) values ('dev1', 'Dev One');
    insert into developer (id, display_name) values ('dev2', 'Dev Two');
  `);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Journal {
  entries: { idx: number; tag: string }[];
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

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

const reportColumns = (h: DatabaseHandle): ColumnInfo[] =>
  h.sqlite.prepare(`select name, type, "notnull", dflt_value from pragma_table_info('report_snapshot')`).all() as ColumnInfo[];

const P5_COLUMNS = [
  { name: 'config_json', type: 'TEXT', notnull: 1, dflt_value: "'{}'" },
  { name: 'schema_version', type: 'INTEGER', notnull: 1, dflt_value: '1' },
  { name: 'digest', type: 'TEXT', notnull: 1, dflt_value: "''" },
];

const snap = (o: Partial<NewReportSnapshot> = {}): NewReportSnapshot => ({
  developerId: 'dev1',
  kind: 'wrapped',
  periodStart: '2025-01-01',
  periodEnd: '2025-12-31',
  reportJson: JSON.stringify({ schemaVersion: 1, period: { label: '2025' } }),
  configJson: JSON.stringify({ year: 2025, basis: 'author', activity: 'all' }),
  schemaVersion: 1,
  digest: 'digest-1',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  ...o,
});

describe('migration 0004', () => {
  it('is journal entry 4, sorts before 0005, and the journal matches the SQL files', () => {
    const j = journal();
    expect(j.entries.map((e) => e.idx)).toEqual(j.entries.map((_, i) => i));
    const tags = j.entries.map((e) => e.tag);
    expect(tags[4]).toBe('0004_p5_report_snapshot');
    expect(tags.indexOf('0004_p5_report_snapshot')).toBeLessThan(tags.indexOf('0005_p8_hardening'));
    expect([...tags].sort()).toEqual(tags);
    for (const e of j.entries) expect(readFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), 'utf8').length).toBeGreaterThan(0);
    const meta = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '0004_snapshot.json'), 'utf8')) as {
      prevId: string;
      tables: Record<string, { columns: Record<string, unknown>; indexes: Record<string, unknown> }>;
    };
    const prev = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '0003_snapshot.json'), 'utf8')) as { id: string };
    expect(meta.prevId).toBe(prev.id);
    expect(Object.keys(meta.tables.report_snapshot?.columns ?? {})).toEqual(expect.arrayContaining(['config_json', 'schema_version', 'digest']));
    expect(Object.keys(meta.tables.report_snapshot?.indexes ?? {})).toEqual(['report_snapshot_developer_idx']);
  });

  it('adds the three columns with their defaults on a fresh database and keeps the index', () => {
    const cols = reportColumns(handle);
    for (const c of P5_COLUMNS) expect(cols).toContainEqual(c);
    expect(cols.map((c) => c.name)).toEqual(
      expect.arrayContaining(['id', 'developer_id', 'kind', 'period_start', 'period_end', 'report_json', 'created_at']),
    );
    const idx = handle.sqlite.prepare(`select name from pragma_index_list('report_snapshot') where origin = 'c'`).all() as { name: string }[];
    expect(idx.map((i) => i.name)).toContain('report_snapshot_developer_idx');
    const idxCols = handle.sqlite.prepare(`select name from pragma_index_info('report_snapshot_developer_idx')`).all() as { name: string }[];
    expect(idxCols.map((c) => c.name)).toEqual(['developer_id', 'created_at']);
    // A plain insert that names none of the new columns gets the defaults.
    handle.sqlite.exec(`insert into report_snapshot (id, developer_id, kind, period_start, period_end, report_json)
      values ('r-default', 'dev1', 'wrapped', '2025-01-01', '2025-12-31', '{}')`);
    expect(handle.sqlite.prepare(`select config_json as c, schema_version as v, digest as d from report_snapshot where id = 'r-default'`).get()).toEqual({
      c: '{}',
      v: 1,
      d: '',
    });
  });

  it('upgrades a 0003-era database holding a snapshot row in place, filling the defaults', () => {
    const old = openDatabase(join(dir, 'p4.db'));
    try {
      runMigrations(old.db, foldersUpTo('0003_p4_seen_provider_date'));
      expect(reportColumns(old).map((c) => c.name)).not.toContain('config_json');
      const frozen = JSON.stringify({ legacy: true, nested: { n: 1 } });
      old.sqlite.exec(`insert into developer (id, display_name) values ('dev1', 'Dev One');`);
      old.sqlite
        .prepare(
          `insert into report_snapshot (id, developer_id, kind, period_start, period_end, report_json, created_at)
           values ('r-old', 'dev1', 'wrapped', '2025-01-01', '2025-12-31', ?, '2026-01-02T03:04:05.000Z')`,
        )
        .run(frozen);
      runMigrations(old.db);
      const applied = old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
      expect(applied.n).toBe(journal().entries.length);
      for (const c of P5_COLUMNS) expect(reportColumns(old)).toContainEqual(c);
      expect(getReportSnapshot(old.db, 'dev1', 'r-old')).toEqual({
        id: 'r-old',
        developerId: 'dev1',
        kind: 'wrapped',
        periodStart: '2025-01-01',
        periodEnd: '2025-12-31',
        reportJson: frozen,
        configJson: '{}',
        schemaVersion: 1,
        digest: '',
        createdAt: '2026-01-02T03:04:05.000Z',
      });
      expect(old.sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(old.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      // Idempotent.
      runMigrations(old.db);
      expect((old.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number }).n).toBe(journal().entries.length);
    } finally {
      old.close();
    }
  });
});

describe('report snapshot repository', () => {
  it('stores a snapshot under a random UUID and reads it back byte for byte', () => {
    const reportJson = '{"b":1,  "a":"ü\\u00e9"}';
    const { id, createdAt } = insertReportSnapshot(handle.db, snap({ reportJson }));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(createdAt).toBe('2026-12-01T10:00:00.000Z');
    expect(getReportSnapshot(handle.db, 'dev1', id)).toEqual({
      id,
      developerId: 'dev1',
      kind: 'wrapped',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      reportJson,
      configJson: JSON.stringify({ year: 2025, basis: 'author', activity: 'all' }),
      schemaVersion: 1,
      digest: 'digest-1',
      createdAt,
    });
    const second = insertReportSnapshot(handle.db, snap());
    expect(second.id).not.toBe(id);
  });

  it('applies the defaults for optional fields', () => {
    const { configJson: _c, schemaVersion: _v, digest: _d, createdAt: _t, ...rest } = snap();
    const { id, createdAt } = insertReportSnapshot(handle.db, rest);
    expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(getReportSnapshot(handle.db, 'dev1', id)).toMatchObject({ configJson: '{}', schemaVersion: 1, digest: '' });
  });

  it('validates the kind and the schema version in code', () => {
    expect(REPORT_KINDS).toEqual(['wrapped', 'monthly']);
    expect(isReportKind('wrapped')).toBe(true);
    expect(isReportKind('monthly')).toBe(true);
    expect(isReportKind('weekly')).toBe(false);
    expect(isReportKind(1)).toBe(false);
    expect(() => insertReportSnapshot(handle.db, snap({ kind: 'weekly' as never }))).toThrow(TypeError);
    for (const v of [0, -1, 1.5, Number.NaN]) expect(() => insertReportSnapshot(handle.db, snap({ schemaVersion: v }))).toThrow(RangeError);
    expect(handle.db.select().from(reportSnapshot).all()).toEqual([]);
    insertReportSnapshot(handle.db, snap({ kind: 'monthly' }));
    expect(listReportSnapshots(handle.db, 'dev1').map((r) => r.kind)).toEqual(['monthly']);
  });

  it('rejects a snapshot for a developer that does not exist (foreign key)', () => {
    expect(() => insertReportSnapshot(handle.db, snap({ developerId: 'nobody' }))).toThrow();
  });

  it('lists newest first, breaks same-instant ties by insertion order, and keeps developers apart', () => {
    const a = insertReportSnapshot(handle.db, snap({ createdAt: new Date('2026-12-01T10:00:00.000Z') }));
    const b = insertReportSnapshot(handle.db, snap({ createdAt: new Date('2026-12-03T10:00:00.000Z'), periodStart: '2024-01-01', periodEnd: '2024-12-31' }));
    const c = insertReportSnapshot(handle.db, snap({ createdAt: new Date('2026-12-03T10:00:00.000Z') }));
    const d = insertReportSnapshot(handle.db, snap({ createdAt: new Date('2026-12-02T10:00:00.000Z') }));
    const other = insertReportSnapshot(handle.db, snap({ developerId: 'dev2', createdAt: new Date('2026-12-04T10:00:00.000Z') }));
    const list = listReportSnapshots(handle.db, 'dev1');
    expect(list.map((r) => r.id)).toEqual([c.id, b.id, d.id, a.id]);
    expect(list[1]).toEqual({ id: b.id, kind: 'wrapped', periodStart: '2024-01-01', periodEnd: '2024-12-31', periodLabel: '2025', createdAt: '2026-12-03T10:00:00.000Z' });
    expect(listReportSnapshots(handle.db, 'dev2').map((r) => r.id)).toEqual([other.id]);
    expect(listReportSnapshots(handle.db, 'nobody')).toEqual([]);
  });

  it('filters by kind', () => {
    const w = insertReportSnapshot(handle.db, snap({ kind: 'wrapped' }));
    const m = insertReportSnapshot(handle.db, snap({ kind: 'monthly' }));
    expect(listReportSnapshots(handle.db, 'dev1', { kind: 'wrapped' }).map((r) => r.id)).toEqual([w.id]);
    expect(listReportSnapshots(handle.db, 'dev1', { kind: 'monthly' }).map((r) => r.id)).toEqual([m.id]);
  });

  it('reads the label only when the stored JSON has a string one, and survives malformed JSON', () => {
    const none = insertReportSnapshot(handle.db, snap({ reportJson: '{"period":{}}', createdAt: new Date('2026-12-01T10:00:00.000Z') }));
    const num = insertReportSnapshot(handle.db, snap({ reportJson: '{"period":{"label":7}}', createdAt: new Date('2026-12-02T10:00:00.000Z') }));
    const bad = insertReportSnapshot(handle.db, snap({ reportJson: 'not json', createdAt: new Date('2026-12-03T10:00:00.000Z') }));
    expect(listReportSnapshots(handle.db, 'dev1').map((r) => [r.id, r.periodLabel])).toEqual([
      [bad.id, null],
      [num.id, null],
      [none.id, null],
    ]);
  });

  it('hides rows whose kind is unknown (written outside this module)', () => {
    handle.sqlite.exec(`insert into report_snapshot (id, developer_id, kind, period_start, period_end, report_json)
      values ('r-weird', 'dev1', 'weekly', '2025-01-01', '2025-12-31', '{}')`);
    expect(listReportSnapshots(handle.db, 'dev1')).toEqual([]);
    expect(getReportSnapshot(handle.db, 'dev1', 'r-weird')).toBeUndefined();
  });

  it("does not read or delete another developer's snapshot", () => {
    const mine = insertReportSnapshot(handle.db, snap());
    const theirs = insertReportSnapshot(handle.db, snap({ developerId: 'dev2' }));
    expect(getReportSnapshot(handle.db, 'dev1', theirs.id)).toBeUndefined();
    expect(getReportSnapshot(handle.db, 'dev1', 'missing')).toBeUndefined();
    expect(deleteReportSnapshot(handle.db, 'dev1', theirs.id)).toBe(false);
    expect(getReportSnapshot(handle.db, 'dev2', theirs.id)).toBeDefined();
    expect(deleteReportSnapshot(handle.db, 'dev1', mine.id)).toMatchObject({ walCheckpoint: 'done' });
    expect(deleteReportSnapshot(handle.db, 'dev1', mine.id)).toBe(false);
    expect(getReportSnapshot(handle.db, 'dev1', mine.id)).toBeUndefined();
  });

  it.each([
    ['still in the WAL', false],
    ['already checkpointed into the database file', true],
  ])('a deleted snapshot leaves neither odw.db nor odw.db-wal when it was %s (P5-R3-SEC-01)', (_name, checkpointFirst) => {
    const marker = 'octocat-example/zz-private-marker-repo';
    const path = join(dir, 'odw.db');
    const count = (file: string): number => {
      try {
        return readFileSync(file).toString('latin1').split(marker).length - 1;
      } catch {
        return 0;
      }
    };
    const { id } = insertReportSnapshot(handle.db, snap({ reportJson: JSON.stringify({ top: marker }), digest: JSON.stringify({ top: marker }) }));
    if (checkpointFirst) handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    expect(count(path) + count(`${path}-wal`)).toBe(2);
    expect(deleteReportSnapshot(handle.db, 'dev1', id)).toMatchObject({ walCheckpoint: 'done' });
    expect(count(path)).toBe(0);
    expect(count(`${path}-wal`)).toBe(0);
  });

  it('goes away with the developer (cascade)', () => {
    insertReportSnapshot(handle.db, snap({ developerId: 'dev2' }));
    handle.sqlite.exec(`delete from developer where id = 'dev2'`);
    expect(listReportSnapshots(handle.db, 'dev2')).toEqual([]);
  });
});
