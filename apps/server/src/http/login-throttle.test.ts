import { describe, expect, it } from 'vitest';
import { classifySignInResponse, LOGIN_EVICT_BATCH, LOGIN_MAX_CLIENTS, LOGIN_WINDOW_MS, LoginThrottle, type SignInOutcome } from './login-throttle.js';

function harness() {
  let now = 1_000_000;
  const throttle = new LoginThrottle(() => now);
  const attempt = (client: string, outcome: SignInOutcome) => {
    const d = throttle.begin(client);
    if (d.allowed) d.finish(outcome);
    return d.allowed ? 'allowed' : d.retryAfterSeconds;
  };
  return { throttle, attempt, advance: (ms: number) => (now += ms) };
}

describe('classifySignInResponse', () => {
  it('counts only credential failures', () => {
    expect(classifySignInResponse('password', 200, undefined)).toBe('success');
    expect(classifySignInResponse('password', 401, 'INVALID_EMAIL_OR_PASSWORD')).toBe('failure');
    expect(classifySignInResponse('passkey', 401, 'PASSKEY_NOT_FOUND')).toBe('failure');
    expect(classifySignInResponse('passkey', 401, 'AUTHENTICATION_FAILED')).toBe('failure');
    expect(classifySignInResponse('passkey', 400, 'AUTHENTICATION_FAILED')).toBe('failure');
    for (const [status, code] of [
      [400, 'VALIDATION_ERROR'],
      [400, undefined],
      [400, 'AUTHENTICATION_FAILED'],
      [403, undefined],
      [413, undefined],
      [415, undefined],
      [429, undefined],
      [500, undefined],
    ] as const) {
      expect(classifySignInResponse('password', status, code)).toBe('neutral');
    }
    expect(classifySignInResponse('passkey', 400, 'CHALLENGE_NOT_FOUND')).toBe('neutral');
    expect(classifySignInResponse('passkey', 429, undefined)).toBe('neutral');
  });
});

describe('LoginThrottle', () => {
  it('locks after 5 failures until the oldest leaves the 15-minute window', () => {
    const h = harness();
    for (let i = 0; i < 5; i++) {
      expect(h.attempt('a', 'failure')).toBe('allowed');
      h.advance(60_000);
    }
    // Failures at t0..t0+4min; now t0+5min: locked until t0+15min.
    expect(h.attempt('a', 'success')).toBe(10 * 60);
    expect(h.throttle.lockedFor('a')).toBe(10 * 60);
    h.advance(10 * 60_000 - 1000);
    expect(h.throttle.lockedFor('a')).toBe(1);
    h.advance(1000);
    // The first failure left the window: one more attempt is allowed, and failing it locks again until the second
    // failure leaves (a sliding 5-per-15-minutes budget, no escalation).
    expect(h.throttle.lockedFor('a')).toBe(0);
    expect(h.attempt('a', 'failure')).toBe('allowed');
    expect(h.throttle.lockedFor('a')).toBe(60);
  });

  it('never escalates: repeated lockouts each last at most one window', () => {
    const h = harness();
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 5; i++) expect(h.attempt('a', 'failure')).toBe('allowed');
      expect(h.throttle.lockedFor('a')).toBe(LOGIN_WINDOW_MS / 1000);
      h.advance(LOGIN_WINDOW_MS);
      expect(h.throttle.lockedFor('a')).toBe(0);
    }
  });

  it('does not count neutral outcomes and resets on success', () => {
    const h = harness();
    for (let i = 0; i < 20; i++) expect(h.attempt('a', 'neutral')).toBe('allowed');
    for (let i = 0; i < 4; i++) h.attempt('a', 'failure');
    expect(h.attempt('a', 'success')).toBe('allowed');
    for (let i = 0; i < 4; i++) expect(h.attempt('a', 'failure')).toBe('allowed');
    expect(h.throttle.lockedFor('a')).toBe(0);
  });

  it('keeps clients apart', () => {
    const h = harness();
    for (let i = 0; i < 5; i++) h.attempt('attacker', 'failure');
    expect(h.throttle.lockedFor('attacker')).toBeGreaterThan(0);
    expect(h.throttle.lockedFor('admin')).toBe(0);
    expect(h.attempt('admin', 'success')).toBe('allowed');
  });

  it('counts attempts in flight, so parallel requests cannot exceed the limit', () => {
    const h = harness();
    const open = Array.from({ length: 5 }, () => h.throttle.begin('a'));
    expect(open.every((d) => d.allowed)).toBe(true);
    expect(h.throttle.begin('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    // Neutral outcomes free their slots.
    for (const d of open.slice(0, 2)) if (d.allowed) d.finish('neutral');
    expect(h.throttle.begin('a').allowed).toBe(true);
    for (const d of open.slice(2)) if (d.allowed) d.finish('failure');
    // finish is idempotent.
    for (const d of open.slice(2)) if (d.allowed) d.finish('failure');
    expect(h.throttle.lockedFor('a')).toBe(0);
  });

  it(`stays bounded to ${LOGIN_MAX_CLIENTS} clients`, () => {
    const h = harness();
    for (let i = 0; i < LOGIN_MAX_CLIENTS + 50; i++) h.attempt(`c${i}`, 'neutral');
    // Neutral-only clients hold no state worth keeping; the map never grows past the bound.
    expect(h.throttle.size).toBeLessThanOrEqual(LOGIN_MAX_CLIENTS);
    // A locked-out client survives eviction.
    const h2 = harness();
    for (let i = 0; i < 5; i++) h2.attempt('locked', 'failure');
    for (let i = 0; i < LOGIN_MAX_CLIENTS + 50; i++) h2.attempt(`c${i}`, 'failure');
    expect(h2.throttle.lockedFor('locked')).toBeGreaterThan(0);
  });

  it('never evicts in-window failures: a fresh client is still locked after 5 failures when the map is full', () => {
    const h = harness();
    for (let i = 0; i < LOGIN_MAX_CLIENTS; i++) h.attempt(`k${i}`, 'failure');
    for (let i = 0; i < 4; i++) expect(h.attempt('fresh', 'failure')).toBe('allowed');
    expect(h.attempt('fresh', 'failure')).toBe('allowed');
    expect(h.throttle.lockedFor('fresh')).toBeGreaterThan(0);
    expect(typeof h.attempt('fresh', 'success')).toBe('number');
    // The map grew rather than dropping anyone, and the sole-admin case is not refused when full.
    expect(h.throttle.size).toBeGreaterThan(LOGIN_MAX_CLIENTS);
    expect(h.attempt('another-new-client', 'neutral')).toBe('allowed');
  });

  it('key cycling cannot reset failure counts: every key ends locked after 5 rounds', () => {
    const h = harness();
    const n = LOGIN_MAX_CLIENTS + 100;
    for (let round = 0; round < 5; round++) for (let i = 0; i < n; i++) h.attempt(`k${i}`, 'failure');
    for (let i = 0; i < n; i++) expect(h.throttle.lockedFor(`k${i}`)).toBeGreaterThan(0);
  });

  it('shrinks back to the bound once failures expire', () => {
    const h = harness();
    for (let i = 0; i < LOGIN_MAX_CLIENTS + 50; i++) h.attempt(`k${i}`, 'failure');
    h.advance(LOGIN_WINDOW_MS);
    h.attempt('later', 'neutral');
    expect(h.throttle.size).toBeLessThanOrEqual(LOGIN_MAX_CLIENTS);
  });

  it('eviction over the cap is amortized, not a full scan per new client', () => {
    const h = harness();
    // A map full of active clients (in-window failures): nothing can be evicted.
    for (let i = 0; i < LOGIN_MAX_CLIENTS + 1; i++) h.attempt(`k${i}`, 'failure');
    const before = h.throttle.evictVisits;
    const fresh = 2_000;
    for (let i = 0; i < fresh; i++) expect(h.attempt(`n${i}`, 'neutral')).toBe('allowed');
    expect(h.throttle.evictVisits - before).toBeLessThanOrEqual(fresh * LOGIN_EVICT_BATCH);
    // Nobody's failures were dropped.
    for (let i = 0; i < LOGIN_MAX_CLIENTS + 1; i += 997) {
      for (let j = 0; j < 4; j++) h.attempt(`k${i}`, 'failure');
      expect(h.throttle.lockedFor(`k${i}`)).toBeGreaterThan(0);
    }
    // Once the failures expire, later inserts shrink the map back to the bound.
    h.advance(LOGIN_WINDOW_MS);
    for (let i = 0; i < 1_000 && h.throttle.size > LOGIN_MAX_CLIENTS; i++) h.attempt(`later${i}`, 'neutral');
    expect(h.throttle.size).toBeLessThanOrEqual(LOGIN_MAX_CLIENTS);
  });
});
