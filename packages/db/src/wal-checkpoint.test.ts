import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpointTruncate, deleteReportSnapshot, insertReportSnapshot, openDatabase, runMigrations, type DatabaseHandle } from './index.js';

let dir: string;
let path: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-wal-checkpoint-test-'));
  path = join(dir, 'odw.db');
  handle = openDatabase(path);
  handle.sqlite.exec('CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

function walBytes(): number {
  try {
    return statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

/** A second connection with an open read transaction that has read a page: it pins the current WAL snapshot. */
function holdReader(): DatabaseHandle {
  const reader = openDatabase(path, { readonly: true });
  reader.sqlite.exec('BEGIN');
  reader.sqlite.prepare('SELECT count(*) AS n FROM note').get();
  return reader;
}

describe('checkpointTruncate', () => {
  it('copies the WAL back and truncates it', () => {
    handle.sqlite.prepare('INSERT INTO note (body) VALUES (?)').run('x'.repeat(10_000));
    expect(walBytes()).toBeGreaterThan(0);
    const r = checkpointTruncate(handle.sqlite);
    expect(r).toMatchObject({ ok: true, busy: 0, attempts: 1 });
    expect(r.log).toBe(r.checkpointed);
    expect(walBytes()).toBe(0);
  });

  it('retries while a reader blocks it, then reports busy without waiting for busy_timeout', () => {
    handle.sqlite.prepare('INSERT INTO note (body) VALUES (?)').run('before');
    const reader = holdReader();
    try {
      // Written after the reader's snapshot: the checkpoint cannot copy these frames back while the reader is open.
      handle.sqlite.prepare('INSERT INTO note (body) VALUES (?)').run('y'.repeat(10_000));
      const started = Date.now();
      const r = checkpointTruncate(handle.sqlite, { attempts: 3, delayMs: 5 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(r).toMatchObject({ ok: false, busy: 1, attempts: 3 });
      expect(walBytes()).toBeGreaterThan(0);
      // The connection's busy_timeout (5000 ms from openDatabase) is restored.
      expect(handle.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    // A later checkpoint, once the reader is gone, finishes the job.
    expect(checkpointTruncate(handle.sqlite, { delayMs: 1 })).toMatchObject({ ok: true, busy: 0, attempts: 1 });
    expect(walBytes()).toBe(0);
  });

  it('caps the attempts at one when asked and never waits', () => {
    handle.sqlite.prepare('INSERT INTO note (body) VALUES (?)').run('before');
    const reader = holdReader();
    try {
      handle.sqlite.prepare('INSERT INTO note (body) VALUES (?)').run('after');
      expect(checkpointTruncate(handle.sqlite, { attempts: 1 })).toMatchObject({ ok: false, busy: 1, attempts: 1 });
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
  });

  it('is ok for a database that is not in WAL mode', () => {
    const mem = openDatabase(':memory:');
    try {
      expect(checkpointTruncate(mem.sqlite).ok).toBe(true);
    } finally {
      mem.close();
    }
  });
});

describe('deleteReportSnapshot WAL checkpoint', () => {
  it('reports pending (not a silent success) when a reader blocks the checkpoint', () => {
    handle.close();
    handle = openDatabase(path);
    runMigrations(handle.db);
    handle.sqlite.exec(`INSERT INTO developer (id, display_name) VALUES ('dev1', 'Dev')`);
    const { id } = insertReportSnapshot(handle.db, {
      developerId: 'dev1',
      kind: 'wrapped',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      reportJson: '{}',
    });
    const reader = holdReader();
    try {
      const r = deleteReportSnapshot(handle.db, 'dev1', id);
      expect(r).not.toBe(false);
      if (r === false) return;
      expect(r.walCheckpoint).toBe('pending');
      expect(r.checkpoint).toMatchObject({ ok: false, busy: 1 });
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    expect(checkpointTruncate(handle.sqlite).ok).toBe(true);
    expect(walBytes()).toBe(0);
  });
});
