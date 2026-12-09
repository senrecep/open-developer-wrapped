// P1.5 cross-process maintenance lock: two handles on one database file stand in for two processes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, runMigrations, type DatabaseHandle } from './database.js';
import { currentDbLock, newLockOwnerId, releaseDbLock, renewDbLock, tryAcquireDbLock } from './db-lock.js';

const T0 = new Date('2026-06-01T00:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function twoProcesses(): [DatabaseHandle, DatabaseHandle] {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lock-'));
  const a = openDatabase(join(dir, 'odw.db'));
  runMigrations(a.db);
  const b = openDatabase(join(dir, 'odw.db'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => a.close(), () => b.close());
  return [a, b];
}

describe('database maintenance lock', () => {
  it('only one process holds it; release is fenced on the owner', () => {
    const [a, b] = twoProcesses();
    expect(tryAcquireDbLock(a.sqlite, { holder: 'maintenance', owner: 'pa', ttlMs: 60_000, now: T0 })).toBe(true);
    expect(tryAcquireDbLock(b.sqlite, { holder: 'backup', owner: 'pb', ttlMs: 60_000, now: at(1_000) })).toBe(false);
    expect(currentDbLock(b.sqlite, at(1_000))).toEqual({
      holder: 'maintenance',
      owner: 'pa',
      expiresAt: at(60_000).toISOString(),
    });
    releaseDbLock(b.sqlite, 'pb'); // not B's lock: nothing happens
    expect(currentDbLock(a.sqlite, at(1_000))?.owner).toBe('pa');
    releaseDbLock(a.sqlite, 'pa');
    expect(currentDbLock(a.sqlite, at(1_000))).toBeNull();
    expect(tryAcquireDbLock(b.sqlite, { holder: 'backup', owner: 'pb', ttlMs: 60_000, now: at(2_000) })).toBe(true);
  });

  it('an expired lock (its holder died) is taken over; the old holder can neither renew nor release it', () => {
    const [a, b] = twoProcesses();
    expect(tryAcquireDbLock(a.sqlite, { holder: 'wipe', owner: 'pa', ttlMs: 60_000, now: T0 })).toBe(true);
    expect(tryAcquireDbLock(b.sqlite, { holder: 'maintenance', owner: 'pb', ttlMs: 60_000, now: at(59_999) })).toBe(false);
    expect(tryAcquireDbLock(b.sqlite, { holder: 'maintenance', owner: 'pb', ttlMs: 60_000, now: at(60_000) })).toBe(true);
    expect(renewDbLock(a.sqlite, { owner: 'pa', ttlMs: 60_000, now: at(60_001) })).toBe(false);
    releaseDbLock(a.sqlite, 'pa');
    expect(currentDbLock(a.sqlite, at(60_001))).toMatchObject({ holder: 'maintenance', owner: 'pb' });
    expect(renewDbLock(b.sqlite, { owner: 'pb', ttlMs: 60_000, now: at(100_000) })).toBe(true);
    expect(currentDbLock(a.sqlite, at(150_000))?.owner).toBe('pb');
  });

  it('owner ids are random and opaque', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newLockOwnerId('w')));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^w-[A-Za-z0-9_-]{12}$/);
  });

  it('a database without the table (not migrated yet) has nothing to exclude', () => {
    const raw = new Database(':memory:');
    cleanups.push(() => raw.close());
    expect(tryAcquireDbLock(raw, { holder: 'backup', owner: 'p', ttlMs: 1_000, now: T0 })).toBe(true);
    expect(currentDbLock(raw, T0)).toBeNull();
    releaseDbLock(raw, 'p');
  });
});
