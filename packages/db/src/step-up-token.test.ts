// Migration 0007 (`step_up_token`, ACC-A8) and the helpers in auth-records.ts that the server's StepUpStore uses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  countLiveStepUpTokens,
  deleteAllStepUpTokens,
  insertStepUpToken,
  MIGRATIONS_FOLDER,
  openDatabase,
  pruneExpiredStepUpTokens,
  runMigrations,
  takeStepUpToken,
  type DatabaseHandle,
} from './index.js';

let dir: string;
const open: DatabaseHandle[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-step-up-'));
});

afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;
const hash = (c: string) => c.repeat(64);

function database(): DatabaseHandle {
  const h = openDatabase(join(dir, 'odw.db'));
  open.push(h);
  runMigrations(h.db);
  h.sqlite.prepare("INSERT INTO user (id, name, email) VALUES ('u1', 'Admin', 'admin@example.test')").run();
  for (const id of ['s1', 's2']) {
    h.sqlite.prepare("INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES (?, ?, ?, ?, 'u1')").run(id, NOW + 86_400_000, `t-${id}`, NOW);
  }
  return h;
}

function second(busyTimeoutMs?: number): DatabaseHandle {
  const h = openDatabase(join(dir, 'odw.db'), busyTimeoutMs === undefined ? {} : { busyTimeoutMs });
  open.push(h);
  return h;
}

type Sqlite = DatabaseHandle['sqlite'];
type Statement = ReturnType<Sqlite['prepare']>;
const EXECUTING = new Set<PropertyKey>(['get', 'run', 'all', 'iterate']);

/**
 * `handle`'s connection, wrapped so that `between` runs after every statement executed through it (prepared statement
 * or `exec`). A test uses it to place a competing operation, on another connection, at each point between the
 * statements of the function under test: the interleaving two processes could produce.
 */
function interleaved(handle: DatabaseHandle, between: () => void): Pick<DatabaseHandle, 'sqlite'> {
  const statement = (st: Statement): Statement => {
    const proxy: Statement = new Proxy(st, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          if (EXECUTING.has(key)) between();
          return result === target ? proxy : result;
        };
      },
    });
    return proxy;
  };
  const sqlite: Sqlite = new Proxy(handle.sqlite, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key === 'prepare') return (source: string) => statement(target.prepare(source));
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (key === 'exec') between();
        return result === target ? sqlite : result;
      };
    },
  });
  return { sqlite };
}

const row = (c: string, sessionId = 's1', expiresAt = NOW + 300_000) => ({ tokenHash: hash(c), sessionId, purpose: 'passkey-register', data: `data-${c}`, expiresAt });
const hashes = (h: DatabaseHandle) => (h.sqlite.prepare('SELECT token_hash AS t FROM step_up_token ORDER BY rowid').all() as Array<{ t: string }>).map((r) => r.t);

describe('migration 0007_acc_step_up_token', () => {
  it('follows 0006 and only creates the step_up_token table and its indexes', () => {
    const entries = (JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> }).entries;
    expect(entries.find((e) => e.tag === '0007_acc_step_up_token')).toMatchObject({ idx: 7 });
    expect(entries[6]).toMatchObject({ tag: '0006_p8_seen_author_is_bot' });
    const sql = readFileSync(join(MIGRATIONS_FOLDER, '0007_acc_step_up_token.sql'), 'utf8');
    const statements = sql.split('--> statement-breakpoint').map((st) => st.trim().split('\n')[0]);
    expect(statements).toEqual([
      'CREATE TABLE `step_up_token` (',
      'CREATE INDEX `step_up_token_session_idx` ON `step_up_token` (`session_id`);',
      'CREATE INDEX `step_up_token_expires_idx` ON `step_up_token` (`expires_at`);',
    ]);
  });

  it('refuses a plaintext-looking token, an unknown purpose and an unknown session', () => {
    const h = database();
    const insert = h.sqlite.prepare('INSERT INTO step_up_token (token_hash, session_id, purpose, data, expires_at) VALUES (?, ?, ?, ?, ?)');
    expect(() => insert.run('a'.repeat(43), 's1', 'passkey-register', 'd', NOW)).toThrow(/CHECK/);
    expect(() => insert.run(hash('a'), 's1', 'other-purpose', 'd', NOW)).toThrow(/CHECK/);
    expect(() => insert.run(hash('a'), 'no-such-session', 'passkey-register', 'd', NOW)).toThrow(/FOREIGN KEY/);
  });

  it('deletes the tokens of a deleted session (and of a deleted user) and keeps the others', () => {
    const h = database();
    insertStepUpToken(h, row('a', 's1'), NOW, 32);
    insertStepUpToken(h, row('b', 's2'), NOW, 32);
    h.sqlite.prepare("DELETE FROM session WHERE id = 's1'").run();
    expect(hashes(h)).toEqual([hash('b')]);
    h.sqlite.prepare("DELETE FROM user WHERE id = 'u1'").run();
    expect(hashes(h)).toEqual([]);
  });
});

describe('step-up token helpers', () => {
  it('takeStepUpToken returns the row once and deletes it, on whichever connection asks first (one after the other)', () => {
    const h = database();
    const other = second();
    insertStepUpToken(h, row('a'), NOW, 32);
    expect(takeStepUpToken(other, hash('a'))).toEqual({ sessionId: 's1', purpose: 'passkey-register', data: 'data-a', expiresAt: NOW + 300_000 });
    expect(takeStepUpToken(h, hash('a'))).toBeNull();
    expect(takeStepUpToken(other, hash('a'))).toBeNull();
  });

  it('takeStepUpToken is atomic: a redemption on another connection between any two of its statements finds nothing', () => {
    const h = database();
    // Without a wait, the competing connection reports SQLITE_BUSY instead of blocking on a lock held by this thread.
    const other = second(0);
    insertStepUpToken(h, row('a'), NOW, 32);
    const competing: Array<ReturnType<typeof takeStepUpToken> | 'busy'> = [];
    const mine = takeStepUpToken(
      interleaved(h, () => {
        try {
          competing.push(takeStepUpToken(other, hash('a')));
        } catch (err) {
          if (!String((err as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw err;
          competing.push('busy');
        }
      }),
      hash('a'),
    );
    // The competitor ran at least once, after the statement that took the row, and got nothing.
    expect(competing.length).toBeGreaterThan(0);
    const redeemed = [mine, ...competing].filter((r) => r !== null && r !== 'busy');
    expect(redeemed).toEqual([{ sessionId: 's1', purpose: 'passkey-register', data: 'data-a', expiresAt: NOW + 300_000 }]);
    expect(hashes(h)).toEqual([]);
  });

  it('insertStepUpToken drops expired rows, then the oldest live rows down to the cap, in one transaction', () => {
    const h = database();
    insertStepUpToken(h, row('a', 's1', NOW), NOW - 1, 3);
    insertStepUpToken(h, row('b'), NOW, 3);
    insertStepUpToken(h, row('c'), NOW, 3);
    // 'a' expired at NOW: dropped first, so 'b' and 'c' stay.
    insertStepUpToken(h, row('d'), NOW, 3);
    expect(hashes(h)).toEqual([hash('b'), hash('c'), hash('d')]);
    insertStepUpToken(h, row('e'), NOW, 3);
    expect(hashes(h)).toEqual([hash('c'), hash('d'), hash('e')]);
    // A failing insert (unknown session) evicts nothing.
    expect(() => insertStepUpToken(h, row('f', 'no-such-session'), NOW, 3)).toThrow(/FOREIGN KEY/);
    expect(hashes(h)).toEqual([hash('c'), hash('d'), hash('e')]);
  });

  it('pruneExpiredStepUpTokens deletes rows expired at or before now; count and delete-all agree', () => {
    const h = database();
    insertStepUpToken(h, row('a', 's1', NOW), NOW - 10, 32);
    insertStepUpToken(h, row('b', 's1', NOW - 5), NOW - 10, 32);
    insertStepUpToken(h, row('c', 's2', NOW + 1), NOW - 10, 32);
    expect(countLiveStepUpTokens(h, NOW)).toBe(1);
    expect(pruneExpiredStepUpTokens(h, new Date(NOW))).toBe(2);
    expect(hashes(h)).toEqual([hash('c')]);
    expect(deleteAllStepUpTokens(h)).toBe(1);
    expect(hashes(h)).toEqual([]);
  });
});
