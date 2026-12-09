// Public lookup storage (P1 fast lane): resolution and snapshot expiry, the opt-out block (which deletes stored data and
// survives a data wipe), the restart-proof fixed-window counters, and the row caps.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, runMigrations, type DatabaseHandle } from './database.js';
import { LOOKUP_CAPS, createLookupStore, type LookupSnapshotRow } from './lookup.js';
import { deleteEverything } from './wipe.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function fresh(): { handle: DatabaseHandle; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lookup-'));
  const path = join(dir, 'odw.db');
  const handle = openDatabase(path);
  runMigrations(handle.db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => handle.close());
  return { handle, path };
}

const KEY = { provider: 'example', instance: 'https://api.example.test' };
const T0 = '2026-06-01T00:00:00.000Z';
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();

function snapshot(over: Partial<LookupSnapshotRow> = {}): LookupSnapshotRow {
  return {
    ...KEY,
    externalId: '583231',
    year: 2026,
    scope: 'aggregate',
    login: 'octocat',
    schemaVersion: 1,
    payloadJson: '{"v":1}',
    etag: '"abc"',
    fetchedAt: T0,
    freshUntil: at(6 * 3600_000),
    staleUntil: at(24 * 3600_000),
    ...over,
  };
}

describe('lookup store', () => {
  it('serves a login resolution until it expires, and keeps negative results', () => {
    const store = createLookupStore(fresh().handle.sqlite);
    store.putLogin({ ...KEY, login: 'octocat', kind: 'user', externalId: '583231', resolvedAt: T0, expiresAt: at(3600_000) });
    store.putLogin({ ...KEY, login: 'nobody-here', kind: 'unknown', externalId: null, resolvedAt: T0, expiresAt: at(3600_000) });
    expect(store.getLogin(KEY, 'octocat', at(1000))?.externalId).toBe('583231');
    expect(store.getLogin(KEY, 'nobody-here', at(1000))).toMatchObject({ kind: 'unknown', externalId: null });
    expect(store.getLogin(KEY, 'octocat', at(3600_000))).toBeNull();
  });

  it('rejects a login that is not lower-cased; only a user carries an account id', () => {
    const store = createLookupStore(fresh().handle.sqlite);
    expect(() => store.putLogin({ ...KEY, login: 'Octocat', kind: 'user', externalId: '1', resolvedAt: T0, expiresAt: at(1) })).toThrow();
    expect(() => store.putLogin({ ...KEY, login: 'x', kind: 'unknown', externalId: '1', resolvedAt: T0, expiresAt: at(1) })).toThrow();
    expect(() => store.putLogin({ ...KEY, login: 'x', kind: 'user', externalId: null, resolvedAt: T0, expiresAt: at(1) })).toThrow();
    expect(() => store.putLogin({ ...KEY, login: 'example-org', kind: 'organization', externalId: '1', resolvedAt: T0, expiresAt: at(1) })).toThrow();
    store.putLogin({ ...KEY, login: 'example-org', kind: 'organization', externalId: null, resolvedAt: T0, expiresAt: at(3600_000) });
    expect(store.getLogin(KEY, 'example-org', at(1000))).toMatchObject({ kind: 'organization', externalId: null });
  });

  it('serves a snapshot until stale_until and refuses an oversized or non-JSON payload', () => {
    const store = createLookupStore(fresh().handle.sqlite);
    store.putSnapshot(snapshot());
    expect(store.getSnapshot(KEY, '583231', 2026, at(23 * 3600_000))?.payloadJson).toBe('{"v":1}');
    expect(store.getSnapshot(KEY, '583231', 2026, at(24 * 3600_000))).toBeNull();
    expect(store.getSnapshot(KEY, '583231', 2025, T0)).toBeNull();
    expect(() => store.putSnapshot(snapshot({ payloadJson: 'not json' }))).toThrow();
    expect(() => store.putSnapshot(snapshot({ payloadJson: JSON.stringify({ x: 'a'.repeat(262_144) }) }))).toThrow();
  });

  it('block deletes the stored snapshot and resolutions of that account, by numeric id', () => {
    const store = createLookupStore(fresh().handle.sqlite);
    store.putSnapshot(snapshot());
    store.putLogin({ ...KEY, login: 'octocat', kind: 'user', externalId: '583231', resolvedAt: T0, expiresAt: at(3600_000) });
    expect(store.block(KEY, '583231', 'subject_request', T0)).toBe(true);
    expect(store.block(KEY, '583231', 'operator', T0)).toBe(false);
    expect(store.isBlocked(KEY, '583231')).toBe(true);
    expect(store.getSnapshot(KEY, '583231', 2026, T0)).toBeNull();
    expect(store.getLogin(KEY, 'octocat', T0)).toBeNull();
    expect(store.unblock(KEY, '583231')).toBe(true);
    expect(store.isBlocked(KEY, '583231')).toBe(false);
  });

  it('blocks lists the block list, of every lane or of one lane', () => {
    const store = createLookupStore(fresh().handle.sqlite);
    const other = { provider: `${KEY.provider}-other`, instance: KEY.instance };
    expect(store.blocks()).toEqual([]);
    store.block(KEY, '583231', 'subject_request', T0);
    store.block(KEY, '1', 'operator', at(1000));
    store.block(other, '{0f0e0d0c-0b0a-4908-8706-050403020100}', 'operator', T0);
    expect(store.blocks(KEY)).toEqual([
      { ...KEY, externalId: '1', reason: 'operator', createdAt: at(1000) },
      { ...KEY, externalId: '583231', reason: 'subject_request', createdAt: T0 },
    ]);
    expect(store.blocks().map((b) => [b.provider, b.externalId])).toEqual([
      [KEY.provider, '1'],
      [KEY.provider, '583231'],
      [other.provider, '{0f0e0d0c-0b0a-4908-8706-050403020100}'],
    ]);
  });

  it('every wipe keeps the block list (wiping the data must not undo an opt-out) and deletes the snapshots', () => {
    const { handle } = fresh();
    const store = createLookupStore(handle.sqlite);
    store.block(KEY, '583231', 'subject_request', T0);
    store.putSnapshot(snapshot({ externalId: '1' }));
    deleteEverything(handle, { scope: 'data' });
    expect(store.isBlocked(KEY, '583231')).toBe(true);
    expect(store.getSnapshot(KEY, '1', 2026, T0)).toBeNull();
    store.putSnapshot(snapshot({ externalId: '1' }));
    deleteEverything(handle, { scope: 'instance' });
    expect(store.isBlocked(KEY, '583231')).toBe(true);
    expect(store.getSnapshot(KEY, '1', 2026, T0)).toBeNull();
    deleteEverything(handle);
    expect(store.isBlocked(KEY, '583231')).toBe(true);
  });

  it('counts hits in a fixed window that survives reopening the database file', () => {
    const { handle, path } = fresh();
    const store = createLookupStore(handle.sqlite);
    expect(store.hit('ip:h1', T0, 60_000)).toEqual({ count: 1, resetAt: at(60_000) });
    expect(store.hit('ip:h1', at(10_000), 60_000).count).toBe(2);
    handle.close();
    const reopened = openDatabase(path);
    cleanups.push(() => reopened.close());
    const again = createLookupStore(reopened.sqlite);
    expect(again.peek('ip:h1', at(20_000))).toBe(2);
    expect(again.hit('ip:h1', at(30_000), 60_000).count).toBe(3);
    // The window ended: it starts over.
    expect(again.hit('ip:h1', at(60_000), 60_000)).toEqual({ count: 1, resetAt: at(120_000) });
    expect(again.peek('ip:other', T0)).toBe(0);
  });

  it('prune deletes expired rows and enforces the row caps', () => {
    const { handle } = fresh();
    const store = createLookupStore(handle.sqlite);
    store.hit('old', T0, 1000);
    store.hit('live', T0, 3600_000);
    store.putSnapshot(snapshot({ externalId: '9', staleUntil: at(1000) }));
    store.prune(at(5000));
    expect(store.peek('live', at(5000))).toBe(1);
    const count = (t: string): number => (handle.sqlite.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect(count('lookup_quota')).toBe(1);
    expect(count('lookup_snapshot')).toBe(0);

    const insert = handle.sqlite.prepare('INSERT INTO lookup_quota (key, window_start, count, expires_at) VALUES (?, ?, 1, ?)');
    handle.sqlite.transaction(() => {
      for (let i = 0; i < LOOKUP_CAPS.quota + 10; i++) insert.run(`k${i}`, T0, at(3600_000 + i));
    })();
    // The instance-wide counter expires soonest but is exempt from the cap (dropping it would reset the daily limit).
    store.hit('global', at(4000), 3000);
    store.prune(at(5000));
    expect(count('lookup_quota')).toBe(LOOKUP_CAPS.quota + 1);
    expect(store.peek('global', at(5000))).toBe(1);
    // The rows closest to expiry went first.
    expect(store.peek('k0', at(5000))).toBe(0);
    expect(store.peek(`k${LOOKUP_CAPS.quota + 9}`, at(5000))).toBe(1);
  });
});
