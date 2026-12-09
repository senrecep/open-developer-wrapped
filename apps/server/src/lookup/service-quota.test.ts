// Operations signals of a lookup lane (P6): the token quota alarm (ODW_LOOKUP_QUOTA_ALARM), the breaker open/close
// transition logs and the owner-only status snapshot. Real migrated database, fake provider client and analytics
// sink; no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLookupStore, openDatabase, runMigrations } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, describe, expect, it } from 'vitest';
import type { ForwardedEvent } from '../analytics/events.js';
import { createAuditLog } from '../audit/audit-log.js';
import { createLogger } from '../logger.js';
import { createTestClock, type TestClock } from '../test-support/clock.js';
import { fakeLookupHttp, lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp } from '../test-support/fixtures/lookup.js';
import { createLookupService, LOOKUP_LIMITS, type LookupServiceDeps } from './service.js';
import type { LookupRequest, LookupService } from './types.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

interface Env {
  clock: TestClock;
  http: FakeLookupHttp;
  logs: string[];
  events: ForwardedEvent[];
  service: LookupService;
}

function setup(over: Partial<LookupServiceDeps> = {}, withSink = true): Env {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lookup-quota-'));
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  const clock = createTestClock();
  const http = fakeLookupHttp();
  const logs: string[] = [];
  const events: ForwardedEvent[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const service = createLookupService({
    store: createLookupStore(handle.sqlite),
    http,
    token: SYNTHETIC_LOOKUP_TOKEN,
    turnstile: null,
    dailyLimit: 1000,
    clientHash: (k) => `h-${k}`,
    audit: createAuditLog({ sqlite: handle.sqlite, logger, now: () => clock.now() }),
    logger,
    now: () => clock.now(),
    limits: { cooldownMs: 0 },
    quotaAlarm: { percent: 30 },
    ...(withSink ? { analytics: { forward: (e) => void events.push(e), close: async () => {} } } : {}),
    ...over,
  });
  cleanups.push(() => {
    service.close();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { clock, http, logs, events, service };
}

/** A user's own sign-in token (synthetic). */
const OWN_TOKEN = 'synthetic-own-token-4711';
const req = (login: string): LookupRequest => ({ login, year: 2026, clientKey: '192.0.2.1', challenge: undefined });
const lines = (e: Env, event: string) => e.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === event);
/** Answers every login with a user whose response reports `remaining` of 5000, resetting at `resetAt`. */
const budget = (e: Env, remaining: number, resetAt = '2026-06-01T01:00:00Z') =>
  e.http.answer((login) => ({ bodyText: lookupUserBody(login, Number(OCTOCAT_ID), { limit: 5000, remaining, resetAt }) }));

describe('lookup quota alarm', () => {
  it('warns once per reset window when the instance budget drops below the threshold, with no token in the log', async () => {
    const e = setup();
    budget(e, 4000);
    expect((await e.service.lookup(req('octocat'))).kind).toBe('ok');
    expect(lines(e, 'lookup.quota_low')).toHaveLength(0);
    // 1499 < 30 % of 5000: the crossing warns, once.
    budget(e, 1499);
    expect((await e.service.lookup(req('q1'))).kind).toBe('ok');
    budget(e, 1400);
    expect((await e.service.lookup(req('q2'))).kind).toBe('ok');
    // A late answer of the same window that reports more remaining does not re-arm the alarm.
    budget(e, 1600);
    expect((await e.service.lookup(req('q3'))).kind).toBe('ok');
    budget(e, 1300);
    expect((await e.service.lookup(req('q4'))).kind).toBe('ok');
    const warned = lines(e, 'lookup.quota_low');
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ level: 'warn', provider: LOOKUP_PROVIDER.provider, remaining: 1499, limit: 5000, resetAt: '2026-06-01T01:00:00.000Z' });
    expect(e.events).toEqual([{ name: 'provider_quota', provider: LOOKUP_PROVIDER.provider, remaining: 1499 }]);
    expect(e.logs.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
  });

  it('re-arms after the reset: the next window that drops below the threshold warns again', async () => {
    const e = setup();
    budget(e, 1000);
    await e.service.lookup(req('octocat'));
    expect(lines(e, 'lookup.quota_low')).toHaveLength(1);
    // The budget floor (20 %) pauses cold lookups until the reset; nothing more is observed, nothing more is logged.
    budget(e, 900);
    expect((await e.service.lookup(req('r1'))).kind).toBe('ok');
    expect((await e.service.lookup(req('r2'))).kind).toBe('unavailable');
    e.clock.advance(60 * 60_000);
    budget(e, 1200, '2026-06-01T02:00:00Z');
    expect((await e.service.lookup(req('r3'))).kind).toBe('ok');
    const warned = lines(e, 'lookup.quota_low');
    expect(warned.map((w) => [w['remaining'], w['resetAt']])).toEqual([
      [1000, '2026-06-01T01:00:00.000Z'],
      [1200, '2026-06-01T02:00:00.000Z'],
    ]);
    expect(e.events).toHaveLength(2);
  });

  it('without a reset time, re-arms only once the budget is back above the threshold', async () => {
    const e = setup();
    budget(e, 1400, 'not-a-date');
    await e.service.lookup(req('octocat'));
    budget(e, 1300, 'not-a-date');
    await e.service.lookup(req('n1'));
    expect(lines(e, 'lookup.quota_low')).toHaveLength(1);
    budget(e, 4000, 'not-a-date');
    await e.service.lookup(req('n2'));
    budget(e, 1400, 'not-a-date');
    await e.service.lookup(req('n3'));
    expect(lines(e, 'lookup.quota_low')).toHaveLength(2);
  });

  it('an absolute threshold counts remaining requests; off logs nothing; no sink means no analytics call', async () => {
    const abs = setup({ quotaAlarm: { remaining: 100 } }, false);
    budget(abs, 1150);
    await abs.service.lookup(req('octocat'));
    expect(lines(abs, 'lookup.quota_low')).toHaveLength(0);
    // A lane whose limit is 500: 99 remaining is below 100.
    abs.http.answer((login) => ({ bodyText: lookupUserBody(login, Number(OCTOCAT_ID), { limit: 500, remaining: 99, resetAt: '2026-06-01T01:00:00Z' }) }));
    await abs.service.lookup(req('a1'));
    expect(lines(abs, 'lookup.quota_low')).toHaveLength(1);
    expect(abs.events).toEqual([]);

    const off = setup({ quotaAlarm: null });
    budget(off, 10);
    await off.service.lookup(req('octocat'));
    expect(lines(off, 'lookup.quota_low')).toHaveLength(0);
    expect(off.events).toEqual([]);
    expect(off.service.status?.().quota).toMatchObject({ remaining: 10, limit: 5000, low: false });
  });

  it('own-token refreshes never feed the alarm or the reported quota', async () => {
    const e = setup();
    budget(e, 10);
    expect((await e.service.fetchOwn({ token: OWN_TOKEN, login: 'octocat', year: 2026, externalId: OCTOCAT_ID })).kind).toBe('ok');
    expect(lines(e, 'lookup.quota_low')).toHaveLength(0);
    expect(e.events).toEqual([]);
    expect(e.service.status?.().quota).toBeNull();
    expect(e.logs.join('\n')).not.toContain(OWN_TOKEN);
  });
});

describe('lookup breaker transitions and status', () => {
  it('logs open and close once each, with the reason; the status shows the breaker and the last-seen quota', async () => {
    const e = setup({ limits: { cooldownMs: 0, breakerFailures: 2 } });
    budget(e, 4200);
    await e.service.lookup(req('octocat'));
    expect(e.service.status?.()).toEqual({
      provider: LOOKUP_PROVIDER.provider,
      instance: LOOKUP_PROVIDER.instance,
      quota: { remaining: 4200, limit: 5000, resetAt: '2026-06-01T01:00:00.000Z', observedAt: '2026-06-01T00:00:00.000Z', low: false },
      breaker: { state: 'closed', openUntil: null },
      ownBreaker: { state: 'closed', openUntil: null },
    });
    e.http.answer(() => ({ status: 502 }));
    for (const login of ['b1', 'b2']) expect((await e.service.lookup(req(login))).kind).toBe('unavailable');
    // Refusals while open add no further open line.
    for (const login of ['b3', 'b4']) expect((await e.service.lookup(req(login))).kind).toBe('unavailable');
    expect(lines(e, 'lookup.breaker_open')).toEqual([
      expect.objectContaining({ level: 'warn', provider: LOOKUP_PROVIDER.provider, reason: 'failures', openUntil: '2026-06-01T00:01:00.000Z' }),
    ]);
    expect(e.service.status?.().breaker).toEqual({ state: 'open', openUntil: '2026-06-01T00:01:00.000Z' });
    expect(lines(e, 'lookup.breaker_closed')).toHaveLength(0);

    e.clock.advance(LOOKUP_LIMITS.breakerOpenMs);
    expect(e.service.status?.().breaker).toEqual({ state: 'closed', openUntil: null });
    budget(e, 4100);
    expect((await e.service.lookup(req('b5'))).kind).toBe('ok');
    expect(lines(e, 'lookup.breaker_closed')).toEqual([expect.objectContaining({ level: 'info', provider: LOOKUP_PROVIDER.provider, closedAt: '2026-06-01T00:01:00.000Z' })]);

    // A rate limit opens it again (a new transition, logged once more); extending it while open logs nothing.
    e.http.answer(() => ({ status: 429, headers: { 'retry-after': '120' } }));
    await e.service.lookup(req('b6'));
    expect(lines(e, 'lookup.breaker_open').map((l) => l['reason'])).toEqual(['failures', 'rate_limited']);
    expect(e.logs.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
  });

  it('a refused token opens the breaker with reason unauthorized', async () => {
    const e = setup();
    e.http.answer(() => ({ status: 401 }));
    await e.service.lookup(req('octocat'));
    expect(lines(e, 'lookup.breaker_open')).toEqual([expect.objectContaining({ reason: 'unauthorized', openUntil: '2026-06-01T00:05:00.000Z' })]);
  });

  it('the own-token breaker logs its own open and close transitions', async () => {
    const e = setup({ limits: { breakerFailures: 2 } });
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    const own = (externalId: string) => ({ token: OWN_TOKEN, login: 'octocat', year: 2026, externalId });
    await e.service.fetchOwn(own('1'));
    await e.service.fetchOwn(own('2'));
    await e.service.fetchOwn(own('3'));
    expect(lines(e, 'lookup.own_breaker_open')).toHaveLength(1);
    expect(e.service.status?.().ownBreaker).toEqual({ state: 'open', openUntil: '2026-06-01T00:01:00.000Z' });
    expect(e.service.status?.().breaker.state).toBe('closed');
    e.clock.advance(LOOKUP_LIMITS.breakerOpenMs);
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await e.service.fetchOwn(own(OCTOCAT_ID))).kind).toBe('ok');
    expect(lines(e, 'lookup.own_breaker_closed')).toHaveLength(1);
    expect(e.service.status?.().ownBreaker).toEqual({ state: 'closed', openUntil: null });
    expect(e.logs.join('\n')).not.toContain(OWN_TOKEN);
  });
});
