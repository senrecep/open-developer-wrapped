import { openDatabase, type DatabaseHandle } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { busyAsValue, interleaved } from '../test-support/interleave.js';
import { tempDatabase } from '../test-support/seed.js';
import { STEP_UP_TTL_MS, StepUpStore, stepUpTokenHash } from './step-up.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const T0 = 1_800_000_000_000;

function database() {
  const db = tempDatabase();
  cleanups.push(() => db.dispose());
  db.sqlite.prepare("INSERT INTO user (id, name, email) VALUES ('u1', 'Admin', 'admin@example.test')").run();
  const addSession = (id: string) =>
    db.sqlite
      .prepare("INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES (?, ?, ?, ?, 'u1')")
      .run(id, T0 + 86_400_000, `token-of-${id}`, T0);
  addSession('session-a');
  addSession('session-b');
  return { db, addSession };
}

/** A second connection to the same database file, as another process or a restarted server would open it. */
function reopen(db: DatabaseHandle, busyTimeoutMs?: number): DatabaseHandle {
  const other = openDatabase(db.sqlite.name, busyTimeoutMs === undefined ? {} : { busyTimeoutMs });
  cleanups.push(() => other.close());
  return other;
}

function store(max?: number) {
  const { db, addSession } = database();
  let t = T0;
  const clock = () => t;
  const s = new StepUpStore(db, clock, STEP_UP_TTL_MS, max);
  return { db, s, clock, addSession, advance: (ms: number) => (t += ms) };
}

const rows = (db: DatabaseHandle) =>
  db.sqlite.prepare('SELECT token_hash, session_id, purpose, data, expires_at FROM step_up_token ORDER BY rowid').all() as Array<{
    token_hash: string;
    session_id: string;
    purpose: string;
    data: string;
    expires_at: number;
  }>;

describe('StepUpStore', () => {
  it('redeems a token once, for its session and purpose, before it expires', () => {
    const { s, advance } = store();
    const token = s.mint('session-a', 'passkey-register', 'data-1');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    advance(STEP_UP_TTL_MS - 1);
    expect(s.consume(token, 'session-a', 'passkey-register')).toBe('data-1');
    expect(s.consume(token, 'session-a', 'passkey-register')).toBeNull();
  });

  it('burns a token presented by another session or after expiry', () => {
    const { db, s, advance } = store();
    const a = s.mint('session-a', 'passkey-register', 'data-a');
    expect(s.consume(a, 'session-b', 'passkey-register')).toBeNull();
    expect(s.consume(a, 'session-a', 'passkey-register')).toBeNull();
    const b = s.mint('session-a', 'passkey-register', 'data-b');
    advance(STEP_UP_TTL_MS);
    expect(s.size()).toBe(0);
    expect(s.consume(b, 'session-a', 'passkey-register')).toBeNull();
    expect(rows(db)).toEqual([]);
  });

  it('refuses malformed tokens, keeps at most the configured number and clears on demand', () => {
    const { db, s } = store(2);
    for (const bad of [undefined, null, 42, '', 'x'.repeat(129)]) expect(s.consume(bad, 'session-a', 'passkey-register')).toBeNull();
    const first = s.mint('session-a', 'passkey-register', '1');
    const second = s.mint('session-a', 'passkey-register', '2');
    const third = s.mint('session-a', 'passkey-register', '3');
    expect(s.size()).toBe(2);
    expect(rows(db).map((r) => r.data)).toEqual(['2', '3']);
    expect(s.consume(first, 'session-a', 'passkey-register')).toBeNull();
    s.clear();
    expect(rows(db)).toEqual([]);
    expect(s.consume(second, 'session-a', 'passkey-register')).toBeNull();
    expect(s.consume(third, 'session-a', 'passkey-register')).toBeNull();
  });

  it('drops expired rows before it evicts live ones for the cap', () => {
    const { db, s, advance } = store(2);
    s.mint('session-a', 'passkey-register', 'old');
    advance(STEP_UP_TTL_MS);
    const live = s.mint('session-a', 'passkey-register', 'live');
    const newest = s.mint('session-a', 'passkey-register', 'newest');
    expect(rows(db).map((r) => r.data)).toEqual(['live', 'newest']);
    expect(s.consume(live, 'session-a', 'passkey-register')).toBe('live');
    expect(s.consume(newest, 'session-a', 'passkey-register')).toBe('newest');
  });

  it('stores only the SHA-256 hash of a token, with its session, purpose and expiry', () => {
    const { db, s } = store();
    const token = s.mint('session-a', 'passkey-register', 'challenge-cookie-value');
    expect(rows(db)).toEqual([
      { token_hash: stepUpTokenHash(token), session_id: 'session-a', purpose: 'passkey-register', data: 'challenge-cookie-value', expires_at: T0 + STEP_UP_TTL_MS },
    ]);
    expect(stepUpTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    const dump = JSON.stringify(db.sqlite.prepare('SELECT * FROM step_up_token').all());
    expect(dump).not.toContain(token);
  });

  it('survives a new store on a new connection to the same database, and is still single-use there', () => {
    const { db, s, clock } = store();
    const token = s.mint('session-a', 'passkey-register', 'data-1');
    const restarted = new StepUpStore(reopen(db), clock);
    expect(restarted.size()).toBe(1);
    expect(restarted.consume(token, 'session-a', 'passkey-register')).toBe('data-1');
    expect(restarted.consume(token, 'session-a', 'passkey-register')).toBeNull();
    expect(s.consume(token, 'session-a', 'passkey-register')).toBeNull();
  });

  it('redeems a token at most once across two connections, whichever asks first (one after the other)', () => {
    const { db, s, clock } = store();
    const other = new StepUpStore(reopen(db), clock);
    for (const [first, second] of [
      [s, other],
      [other, s],
    ] as const) {
      const token = s.mint('session-a', 'passkey-register', 'data');
      const results = [first.consume(token, 'session-a', 'passkey-register'), second.consume(token, 'session-a', 'passkey-register')];
      expect(results).toEqual(['data', null]);
    }
  });

  it('redeems a token at most once when another connection redeems it between any two statements of the redemption', () => {
    const { db, s, clock } = store();
    // No busy wait: a competitor meeting a lock held by this thread reports SQLITE_BUSY instead of waiting for it.
    const other = new StepUpStore(reopen(db, 0), clock);
    const token = s.mint('session-a', 'passkey-register', 'data');
    const competing: Array<string | null> = [];
    const racing = new StepUpStore(
      interleaved(db, () => {
        const r = busyAsValue(() => other.consume(token, 'session-a', 'passkey-register'));
        competing.push(r === 'busy' ? null : r);
      }),
      clock,
    );
    const mine = racing.consume(token, 'session-a', 'passkey-register');
    expect(competing.length).toBeGreaterThan(0);
    expect([mine, ...competing].filter((r) => r !== null)).toEqual(['data']);
    expect(rows(db)).toEqual([]);
  });

  it('expires after five minutes on another connection as well (expiry is stored, not kept in memory)', () => {
    const { db, s, clock, advance } = store();
    const token = s.mint('session-a', 'passkey-register', 'data');
    const restarted = new StepUpStore(reopen(db), clock);
    advance(STEP_UP_TTL_MS);
    expect(restarted.consume(token, 'session-a', 'passkey-register')).toBeNull();
    expect(rows(db)).toEqual([]);
  });

  it('is deleted with its session, and cannot be minted for a session that does not exist', () => {
    const { db, s } = store();
    const a = s.mint('session-a', 'passkey-register', 'data-a');
    const b = s.mint('session-b', 'passkey-register', 'data-b');
    db.sqlite.prepare("DELETE FROM session WHERE id = 'session-a'").run();
    expect(rows(db).map((r) => r.session_id)).toEqual(['session-b']);
    expect(s.consume(a, 'session-a', 'passkey-register')).toBeNull();
    expect(s.consume(b, 'session-b', 'passkey-register')).toBe('data-b');
    expect(() => s.mint('no-such-session', 'passkey-register', 'x')).toThrow(/FOREIGN KEY/);
    expect(rows(db)).toEqual([]);
  });
});
