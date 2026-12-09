// P1.5: the maintenance lock, backed by the database row lock, excludes maintenance and "Delete everything" across
// processes (two handles on one file), and without a database it behaves exactly as the v1.2.5 in-process lock.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDbLock, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { MaintenanceLock } from './maintenance-lock.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function twoHandles(): [DatabaseHandle, DatabaseHandle] {
  const dir = mkdtempSync(join(tmpdir(), 'odw-mlock-'));
  const a = openDatabase(join(dir, 'odw.db'));
  runMigrations(a.db);
  const b = openDatabase(join(dir, 'odw.db'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => a.close(), () => b.close());
  return [a, b];
}

describe('MaintenanceLock', () => {
  it('in-process only (role all): one holder, exports block a wipe, a wipe blocks exports', () => {
    const lock = new MaintenanceLock();
    const endExport = lock.beginExport();
    expect(lock.tryAcquire('wipe')).toBeNull();
    endExport?.();
    const release = lock.tryAcquire('wipe');
    expect(release).not.toBeNull();
    expect(lock.beginExport()).toBeNull();
    expect(lock.tryAcquire('maintenance')).toBeNull();
    release?.();
    expect(lock.isHeld()).toBe(false);
  });

  it('database-backed (split roles): worker maintenance and a web wipe exclude each other', () => {
    const [web, worker] = twoHandles();
    const now = () => new Date('2026-06-01T00:00:00.000Z');
    const webLock = new MaintenanceLock({ sqlite: web.sqlite, owner: 'web-1', now });
    const workerLock = new MaintenanceLock({ sqlite: worker.sqlite, owner: 'worker-1', now });

    const maintenance = workerLock.tryAcquire('maintenance');
    expect(maintenance).not.toBeNull();
    expect(currentDbLock(web.sqlite, now())).toMatchObject({ holder: 'maintenance', owner: 'worker-1' });
    expect(webLock.tryAcquire('wipe')).toBeNull();
    expect(webLock.isHeld()).toBe(false);
    maintenance?.();
    expect(currentDbLock(web.sqlite, now())).toBeNull();

    const wipe = webLock.tryAcquire('wipe');
    expect(wipe).not.toBeNull();
    expect(workerLock.tryAcquire('maintenance')).toBeNull();
    wipe?.();
    wipe?.(); // idempotent
    expect(workerLock.tryAcquire('maintenance')).not.toBeNull();
  });
});
