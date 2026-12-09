// The public lookup service over a real migrated database and fake provider/Turnstile clients: cache and TTLs, stale
// fallback, fail-closed challenge, DB quotas that survive a restart, cooldown, single flight, breaker, upstream
// budget, the bounded gate, opt-out blocks and the audit rows. No network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLookupStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditUnavailableError, createAuditLog } from '../audit/audit-log.js';
import { createLogger } from '../logger.js';
import { auditRows, blockAuditInserts } from '../test-support/audit.js';
import { createTestClock, type TestClock } from '../test-support/clock.js';
import { fakeLookupHttp, fakeVerifier, lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp, type FakeVerifier } from '../test-support/fixtures/lookup.js';
import { BoundedGate, createLookupService, LOOKUP_LIMITS, lookupEtag, OWN_BUSY_RETRY_SECONDS, type LookupServiceDeps } from './service.js';
import type { LookupOutcome, LookupRequest, LookupService } from './types.js';

const HOUR = 3_600_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

interface Env {
  handle: DatabaseHandle;
  clock: TestClock;
  http: FakeLookupHttp;
  verifier: FakeVerifier;
  logs: string[];
  service: LookupService;
  /** A second service over the same database (a restart). */
  restart(over?: Partial<LookupServiceDeps>): LookupService;
}

function setup(over: Partial<LookupServiceDeps> & { challenge?: boolean } = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lookup-'));
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  cleanups.push(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const clock = createTestClock();
  const http = fakeLookupHttp();
  const verifier = fakeVerifier();
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const build = (more: Partial<LookupServiceDeps> = {}) => {
    const { challenge, ...rest } = over;
    const s = createLookupService({
      store: createLookupStore(handle.sqlite),
      http,
      token: SYNTHETIC_LOOKUP_TOKEN,
      turnstile: challenge === false ? null : { siteKey: '1x00000000000000000000AA', verifier },
      dailyLimit: 1000,
      clientHash: (k) => `h-${k}`,
      audit: createAuditLog({ sqlite: handle.sqlite, logger, now: () => clock.now() }),
      logger,
      now: () => clock.now(),
      ...rest,
      ...more,
    });
    cleanups.push(() => s.close());
    return s;
  };
  return { handle, clock, http, verifier, logs, service: build(), restart: build };
}

const req = (over: Partial<LookupRequest> = {}): LookupRequest => ({ login: 'octocat', year: 2026, clientKey: '192.0.2.1', challenge: 'token-ok', ...over });

function report(out: LookupOutcome): Record<string, unknown> {
  if (out.kind !== 'ok') throw new Error(`expected ok, got ${out.kind}`);
  return JSON.parse(out.payloadJson) as Record<string, unknown>;
}

describe('lookup service: cold path and cache', () => {
  it('fetches once, stores the allow-listed view model, then serves the cache without the provider or a challenge', async () => {
    const e = setup();
    const first = await e.service.lookup(req());
    expect(first).toMatchObject({ kind: 'ok', stale: false });
    const view = report(first);
    expect(view).toMatchObject({ lane: 'aggregate', account: { login: 'octocat' }, year: 2026 });
    // Private repositories never reach the payload.
    expect(JSON.stringify(view)).not.toContain('private-thing');
    expect(first.kind === 'ok' && first.etag).toBe(lookupEtag(first.kind === 'ok' ? first.payloadJson : ''));
    expect(e.http.sent).toHaveLength(1);
    expect(e.verifier.tokens).toEqual(['token-ok']);

    const again = await e.service.lookup(req({ challenge: undefined }));
    expect(again).toEqual(first);
    expect(e.http.sent).toHaveLength(1);
    expect(e.verifier.tokens).toHaveLength(1);
  });

  it('caches an unknown login and an organization for an hour (no second provider call)', async () => {
    const e = setup();
    expect(await e.service.lookup(req({ login: 'nobody-here' }))).toEqual({ kind: 'not_found' });
    expect(await e.service.lookup(req({ login: 'example-org' }))).toEqual({ kind: 'organization' });
    expect(await e.service.lookup(req({ login: 'nobody-here', challenge: undefined }))).toEqual({ kind: 'not_found' });
    expect(await e.service.lookup(req({ login: 'example-org', challenge: undefined }))).toEqual({ kind: 'organization' });
    expect(e.http.logins).toEqual(['nobody-here', 'example-org']);
    e.clock.advance(LOOKUP_LIMITS.loginMs + 1);
    expect(await e.service.lookup(req({ login: 'nobody-here', challenge: undefined }))).toEqual({ kind: 'challenge_required' });
  });

  it('serves the current year fresh for 6 h; a stale copy is served only while the login mapping is still valid', async () => {
    const e = setup();
    const first = await e.service.lookup(req());
    // A lookup of another year 5 h later renews the login mapping (a fresh resolution).
    e.clock.advance(5 * HOUR);
    await e.service.lookup(req({ year: 2025 }));
    e.clock.advance(LOOKUP_LIMITS.currentFreshMs - 5 * HOUR + 1);
    // No challenge: the stale copy is served, marked stale, without a provider call.
    expect(await e.service.lookup(req({ challenge: undefined }))).toMatchObject({ kind: 'ok', stale: true, etag: first.kind === 'ok' ? first.etag : '' });
    // Provider down: still the stale copy.
    e.http.answer(() => ({ status: 502 }));
    expect(await e.service.lookup(req())).toMatchObject({ kind: 'ok', stale: true });
    // Past the stale window nothing is served from the cache.
    e.clock.advance(LOOKUP_LIMITS.currentStaleMs);
    expect(await e.service.lookup(req({ challenge: undefined }))).toEqual({ kind: 'challenge_required' });
  });

  it('keeps a past year snapshot for 30 days, but its login mapping only for the fresh window', async () => {
    const e = setup();
    await e.service.lookup(req({ year: 2025 }));
    e.clock.advance(LOOKUP_LIMITS.currentFreshMs - 1);
    expect(await e.service.lookup(req({ year: 2025, challenge: undefined }))).toMatchObject({ kind: 'ok', stale: false });
    expect(e.http.sent).toHaveLength(1);
    e.clock.advance(2);
    expect(await e.service.lookup(req({ year: 2025, challenge: undefined }))).toEqual({ kind: 'challenge_required' });
    expect(e.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_snapshot').get()).toEqual({ n: 1 });
  });

  it('re-resolves an expired login mapping: a login now held by another account does not serve the old snapshot', async () => {
    const e = setup();
    const first = await e.service.lookup(req());
    expect(first.kind).toBe('ok');
    // The login was renamed away and reused by another account.
    e.http.answer((login) => ({ bodyText: lookupUserBody(login, 999_001) }));
    e.clock.advance(LOOKUP_LIMITS.currentFreshMs + 1);
    // Mapping expired: no cache hit, not even the stale copy of the old account.
    expect(await e.service.lookup(req({ challenge: undefined }))).toEqual({ kind: 'challenge_required' });
    const second = await e.service.lookup(req());
    expect(second).toMatchObject({ kind: 'ok', stale: false });
    expect(report(second)).toMatchObject({ account: { login: 'octocat' } });
    expect(first.kind === 'ok' && second.kind === 'ok' && second.etag).not.toBe(first.kind === 'ok' ? first.etag : '');
    expect(e.http.sent).toHaveLength(2);
    expect(createLookupStore(e.handle.sqlite).getLogin(LOOKUP_PROVIDER, 'octocat', e.clock.now().toISOString())?.externalId).toBe('999001');
  });
});

describe('lookup service: challenge (fail-closed)', () => {
  it('requires a plausible token before any provider call and refuses an invalid one', async () => {
    const e = setup();
    expect(await e.service.lookup(req({ challenge: undefined }))).toEqual({ kind: 'challenge_required' });
    expect(await e.service.lookup(req({ challenge: 'bad token with spaces' }))).toEqual({ kind: 'challenge_required' });
    expect(await e.service.lookup(req({ challenge: 'x'.repeat(2049) }))).toEqual({ kind: 'challenge_required' });
    e.verifier.verdict = 'invalid';
    expect(await e.service.lookup(req())).toEqual({ kind: 'challenge_failed' });
    e.verifier.verdict = 'unavailable';
    expect(await e.service.lookup(req())).toEqual({ kind: 'unavailable', retryAfterSeconds: 10 });
    expect(e.http.sent).toHaveLength(0);
  });

  it('with ODW_TURNSTILE=off no challenge is asked', async () => {
    const e = setup({ challenge: false });
    expect(e.service.turnstileSiteKey).toBeNull();
    expect(await e.service.lookup(req({ challenge: undefined }))).toMatchObject({ kind: 'ok' });
  });
});

describe('lookup service: abuse controls', () => {
  it('per-client daily quota is stored in the database and survives a restart', async () => {
    const e = setup({ limits: { perClientPerDay: 2, cooldownMs: 0 } });
    expect((await e.service.lookup(req({ login: 'a1' }))).kind).toBe('not_found');
    expect((await e.service.lookup(req({ login: 'a2' }))).kind).toBe('not_found');
    expect(await e.service.lookup(req({ login: 'a3' }))).toMatchObject({ kind: 'rate_limited' });
    const restarted = e.restart();
    const out = await restarted.lookup(req({ login: 'a4' }));
    expect(out.kind).toBe('rate_limited');
    expect(out.kind === 'rate_limited' && out.retryAfterSeconds).toBeGreaterThan(0);
    // Another client is not affected.
    expect((await restarted.lookup(req({ login: 'a5', clientKey: '192.0.2.2' }))).kind).toBe('not_found');
    expect(e.http.logins).toEqual(['a1', 'a2', 'a5']);
  });

  it('the global daily limit answers 503-style unavailable with a retry time', async () => {
    const e = setup({ dailyLimit: 1, limits: { cooldownMs: 0 } });
    expect((await e.service.lookup(req({ login: 'a1' }))).kind).toBe('not_found');
    const out = await e.service.lookup(req({ login: 'a2', clientKey: '192.0.2.9' }));
    expect(out.kind).toBe('unavailable');
    expect(out.kind === 'unavailable' && out.retryAfterSeconds).toBeGreaterThan(3000);
  });

  it('a request joining a lookup in flight still counts against its client quota', async () => {
    const e = setup({ limits: { perClientPerDay: 2 } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.answer(async () => {
      await hold;
      return { bodyText: lookupUserBody() };
    });
    const leader = e.service.lookup(req({ clientKey: '192.0.2.50' }));
    await new Promise((r) => setTimeout(r, 10));
    const joiners = [1, 2, 3].map(() => e.service.lookup(req({ clientKey: '192.0.2.51' })));
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect((await leader).kind).toBe('ok');
    expect((await Promise.all(joiners)).map((o) => o.kind)).toEqual(['ok', 'ok', 'rate_limited']);
    expect(e.http.sent).toHaveLength(1);
    expect(e.handle.sqlite.prepare("SELECT count FROM lookup_quota WHERE key = 'client:h-192.0.2.51'").get()).toEqual({ count: 3 });
  });

  it('the global quota counts only lookups that reach the provider, not gate or breaker refusals', async () => {
    const e = setup({ dailyLimit: 100, limits: { concurrency: 1, queue: 0, cooldownMs: 0, breakerFailures: 1 } });
    const global = () => e.handle.sqlite.prepare("SELECT count FROM lookup_quota WHERE key = 'global'").get();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.answer(async () => {
      await hold;
      return { status: 502 };
    });
    const first = e.service.lookup(req({ login: 'q1' }));
    await new Promise((r) => setTimeout(r, 10));
    // Gate full: refused without touching the provider or the global counter.
    expect(await e.service.lookup(req({ login: 'q2' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 5 });
    expect(global()).toEqual({ count: 1 });
    release();
    expect((await first).kind).toBe('unavailable');
    // The breaker is open now: refused without counting.
    expect((await e.service.lookup(req({ login: 'q3' }))).kind).toBe('unavailable');
    expect(global()).toEqual({ count: 1 });
    expect(e.http.sent).toHaveLength(1);
  });

  it('per-login cooldown: one cold lookup per login and year per minute, whoever asks', async () => {
    const e = setup();
    e.http.answer(() => ({ status: 502 }));
    expect((await e.service.lookup(req())).kind).toBe('unavailable');
    expect(await e.service.lookup(req({ clientKey: '192.0.2.7' }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 60 });
    e.clock.advance(LOOKUP_LIMITS.cooldownMs);
    expect((await e.service.lookup(req())).kind).toBe('unavailable');
    expect(e.http.sent).toHaveLength(2);
  });

  it('single flight: concurrent lookups of one login share one provider request', async () => {
    const e = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    e.http.answer(async () => {
      await gate;
      return { bodyText: lookupUserBody() };
    });
    const all = Promise.all([e.service.lookup(req()), e.service.lookup(req({ clientKey: '192.0.2.3' })), e.service.lookup(req({ clientKey: '192.0.2.4' }))]);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const outs = await all;
    expect(outs.map((o) => o.kind)).toEqual(['ok', 'ok', 'ok']);
    expect(e.http.sent).toHaveLength(1);
  });

  it('circuit breaker: consecutive failures pause cold lookups; a cached snapshot is still served', async () => {
    const e = setup({ limits: { cooldownMs: 0, breakerFailures: 3 } });
    await e.service.lookup(req({ year: 2025 }));
    e.http.answer(() => ({ status: 502 }));
    for (const login of ['b1', 'b2', 'b3']) expect((await e.service.lookup(req({ login }))).kind).toBe('unavailable');
    const sent = e.http.sent.length;
    expect(await e.service.lookup(req({ login: 'b4' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 60 });
    expect(e.http.sent).toHaveLength(sent);
    expect(await e.service.lookup(req({ year: 2025, challenge: undefined }))).toMatchObject({ kind: 'ok' });
    e.clock.advance(LOOKUP_LIMITS.breakerOpenMs);
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await e.service.lookup(req())).kind).toBe('ok');
  });

  it('an upstream rate limit opens the breaker for its retry time; a refused token for five minutes, without logging the token', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    e.http.answer(() => ({ status: 429, headers: { 'retry-after': '120' } }));
    expect(await e.service.lookup(req({ login: 'c1' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 120 });
    expect(await e.service.lookup(req({ login: 'c2' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 120 });
    e.clock.advance(120_000);
    e.http.answer(() => ({ status: 401 }));
    expect(await e.service.lookup(req({ login: 'c3' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 300 });
    expect(e.logs.join('\n')).toContain('lookup.token_refused');
    expect(e.http.logins).toEqual(['c1', 'c3']);
  });

  it('a token with OAuth scopes: the answer is discarded unread, the breaker opens for five minutes, nothing is stored', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    e.http.answer(() => ({ headers: { 'x-oauth-scopes': 'repo, read:org' }, bodyText: lookupUserBody() }));
    expect(await e.service.lookup(req())).toEqual({ kind: 'unavailable', retryAfterSeconds: 300 });
    expect(await e.service.lookup(req({ login: 'c4' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 300 });
    expect(e.http.logins).toEqual(['octocat']);
    for (const t of ['lookup_snapshot', 'lookup_login']) {
      expect((e.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n, t).toBe(0);
    }
    const logs = e.logs.join('\n');
    expect(logs).toContain('lookup.token_scoped');
    expect(logs).not.toContain('lookup.token_refused');
    expect(logs).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    // A token without scopes (empty header) is used.
    e.clock.advance(LOOKUP_LIMITS.unauthorizedOpenMs);
    e.http.answer(() => ({ headers: { 'x-oauth-scopes': '' }, bodyText: lookupUserBody() }));
    expect((await e.service.lookup(req())).kind).toBe('ok');
  });

  it('refused requests use up neither the daily limit nor a siteverify call', async () => {
    const e = setup({ dailyLimit: 2, limits: { perClientPerDay: 1 } });
    e.http.answer(() => ({ status: 502 }));
    expect((await e.service.lookup(req())).kind).toBe('unavailable');
    // Cooldown refusals from other clients do not count against the instance's daily limit.
    for (const ip of ['192.0.2.20', '192.0.2.21', '192.0.2.22']) expect((await e.service.lookup(req({ clientKey: ip }))).kind).toBe('rate_limited');
    expect(e.http.sent).toHaveLength(1);
    expect(e.handle.sqlite.prepare("SELECT count FROM lookup_quota WHERE key = 'global'").get()).toEqual({ count: 1 });
    // The first client has used its quota: it is refused before Turnstile is asked.
    const asked = e.verifier.tokens.length;
    expect((await e.service.lookup(req({ login: 'other' }))).kind).toBe('rate_limited');
    expect(e.verifier.tokens).toHaveLength(asked);
  });

  it('upstream budget: below 20 % of the limit no cold lookup starts until the reset', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    e.http.answer((login) => ({ bodyText: lookupUserBody(login, Number(OCTOCAT_ID), { limit: 5000, remaining: 900, resetAt: '2026-06-01T00:10:00Z' }) }));
    expect((await e.service.lookup(req())).kind).toBe('ok');
    expect(await e.service.lookup(req({ login: 'd1' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 600 });
    e.clock.advance(600_000);
    expect((await e.service.lookup(req({ login: 'd1' }))).kind).toBe('ok');
  });

  it('bounded gate: a full queue answers unavailable at once', async () => {
    const e = setup({ limits: { concurrency: 1, queue: 0, cooldownMs: 0 } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.answer(async () => {
      await hold;
      return { bodyText: lookupUserBody() };
    });
    const first = e.service.lookup(req());
    await new Promise((r) => setTimeout(r, 10));
    expect(await e.service.lookup(req({ login: 'e1' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 5 });
    release();
    expect((await first).kind).toBe('ok');
  });

  it('BoundedGate times out a waiter', async () => {
    const gate = new BoundedGate(1, 1, 20);
    let release!: () => void;
    const running = gate.run(() => new Promise<void>((r) => (release = r)));
    await expect(gate.run(async () => 1)).rejects.toThrow();
    release();
    await running;
    expect(await gate.run(async () => 2)).toBe(2);
  });
});

describe('lookup service: opt-out and audit', () => {
  it('a blocked account answers not_found exactly like an unknown login, its data is deleted, and no cold lookup stores it again', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    expect((await e.service.lookup(req())).kind).toBe('ok');
    const store = createLookupStore(e.handle.sqlite);
    expect(store.block(LOOKUP_PROVIDER, OCTOCAT_ID, 'subject_request', e.clock.now().toISOString())).toBe(true);
    expect(e.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_snapshot').get()).toEqual({ n: 0 });
    expect(await e.service.lookup(req())).toEqual({ kind: 'not_found' });
    const sent = e.http.sent.length;
    expect(await e.service.lookup(req({ challenge: undefined }))).toEqual({ kind: 'not_found' });
    expect(e.http.sent).toHaveLength(sent);
    expect(await e.service.lookup(req())).toEqual(await e.service.lookup(req({ login: 'nobody-here' })));
    expect(e.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_snapshot').get()).toEqual({ n: 0 });
    store.unblock(LOOKUP_PROVIDER, OCTOCAT_ID);
    expect((await e.service.lookup(req())).kind).toBe('ok');
  });

  it('audits every cold lookup (fail-closed) and never the login or the token', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    await e.service.lookup(req());
    await e.service.lookup(req({ login: 'nobody-here' }));
    const rows = auditRows(e.handle).filter((r) => r['action'] === 'lookup.cold');
    expect(rows.map((r) => [r['outcome'], r['target_kind'], r['target_id']]).sort()).toEqual([
      ['denied', 'lookup_subject', null],
      ['ok', 'lookup_subject', OCTOCAT_ID],
    ]);
    const dump = JSON.stringify(auditRows(e.handle));
    expect(dump).not.toContain('nobody-here');
    expect(dump).not.toContain(SYNTHETIC_LOOKUP_TOKEN);

    const unblock = blockAuditInserts(e.handle);
    await expect(e.service.lookup(req({ login: 'f1' }))).rejects.toBeInstanceOf(AuditUnavailableError);
    unblock();
    expect(e.http.logins).not.toContain('f1');
  });

  it('the token goes only into the authorization header: never into logs, snapshots or payloads', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    await e.service.lookup(req());
    e.http.answer(() => ({ status: 401 }));
    await e.service.lookup(req({ login: 'g1' }));
    expect(e.http.sent[0]?.headers['authorization']).toBe(`Bearer ${SYNTHETIC_LOOKUP_TOKEN}`);
    expect(e.logs.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    const db = JSON.stringify(e.handle.sqlite.prepare('SELECT * FROM lookup_snapshot').all());
    expect(db).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
  });
});

describe('lookup service: refresh with the own token (fetchOwn)', () => {
  const own = (login = 'octocat') => ({ token: 'own-token', login, year: 2026, externalId: OCTOCAT_ID });

  it('an unavailable provider answer leaves a short backoff instead of the full cooldown', async () => {
    const e = setup();
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'unavailable' });
    // A second refresh right after is throttled by the short backoff, without a provider call.
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'rate_limited', retryAfterSeconds: 10 });
    expect(e.http.sent).toHaveLength(1);
    e.clock.advance(10_000);
    e.http.answer(() => new Error('socket hang up'));
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'unavailable' });
    expect((await e.service.fetchOwn(own())).kind).toBe('rate_limited');
    e.clock.advance(10_000);
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    // A served refresh keeps the full cooldown.
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'rate_limited', retryAfterSeconds: LOOKUP_LIMITS.cooldownMs / 1000 });
    expect(e.http.sent).toHaveLength(3);
  });

  it('own-token failures open only their own breaker, never the one that gates anonymous lookups', async () => {
    const e = setup({ limits: { breakerFailures: 2 } });
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    // Different accounts, so each counts once toward the own-token breaker.
    expect(await e.service.fetchOwn({ ...own(), externalId: '1' })).toEqual({ kind: 'unavailable' });
    expect(await e.service.fetchOwn({ ...own(), externalId: '2' })).toEqual({ kind: 'unavailable' });
    const sent = e.http.sent.length;
    // Open: no provider call for any account's refresh.
    expect(await e.service.fetchOwn({ ...own(), externalId: '3' })).toEqual({ kind: 'unavailable' });
    expect(e.http.sent).toHaveLength(sent);
    // A cold lookup is unaffected.
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await e.service.lookup(req())).kind).toBe('ok');
    // It closes again after the breaker window.
    e.clock.advance(LOOKUP_LIMITS.breakerOpenMs);
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
  });

  it('one account counts at most once per breaker window, and only genuine provider failures count', async () => {
    const e = setup({ limits: { breakerFailures: 2, cooldownMs: 0 } });
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    for (let i = 0; i < 5; i += 1) expect(await e.service.fetchOwn({ ...own(), externalId: '9' })).toEqual({ kind: 'unavailable' });
    // Answers that do not parse, or carry a GraphQL error, are tied to the request rather than the provider: not counted.
    e.http.answer(() => ({ bodyText: JSON.stringify({ data: { repositoryOwner: null }, errors: [{ type: 'SOMETHING' }] }) }));
    expect(await e.service.fetchOwn({ ...own(), externalId: '10' })).toEqual({ kind: 'unavailable' });
    e.http.answer(() => ({ bodyText: 'not json' }));
    expect(await e.service.fetchOwn({ ...own(), externalId: '11' })).toEqual({ kind: 'unavailable' });
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    const sent = e.http.sent.length;
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    expect(e.http.sent.length).toBeGreaterThan(sent);
  });

  it('one account failing once per window, window after window, never opens the own-token breaker alone', async () => {
    const e = setup({ limits: { breakerFailures: 2 } });
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) e.clock.advance(LOOKUP_LIMITS.breakerOpenMs);
      expect(await e.service.fetchOwn({ ...own(), externalId: '9' })).toEqual({ kind: 'unavailable' });
    }
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    const sent = e.http.sent.length;
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    expect(e.http.sent.length).toBeGreaterThan(sent);
  });

  it('cold-lookup failures do not stop own-token refreshes (a separate breaker)', async () => {
    const f = setup({ limits: { cooldownMs: 0, breakerFailures: 2 } });
    f.http.answer(() => ({ status: 502 }));
    for (const login of ['b1', 'b2']) expect((await f.service.lookup(req({ login }))).kind).toBe('unavailable');
    expect(await f.service.lookup(req({ login: 'b3' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 60 });
    f.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await f.service.fetchOwn(own())).kind).toBe('ok');
  });

  it('runs inside the bounded gate shared with cold lookups: a full gate answers busy without a provider call', async () => {
    const e = setup({ limits: { concurrency: 1, queue: 0, cooldownMs: 0 } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.answer(async () => {
      await hold;
      return { bodyText: lookupUserBody() };
    });
    const first = e.service.fetchOwn(own());
    await new Promise((r) => setTimeout(r, 10));
    expect(await e.service.fetchOwn({ ...own(), externalId: '2' })).toEqual({ kind: 'busy', retryAfterSeconds: OWN_BUSY_RETRY_SECONDS });
    expect(await e.service.lookup(req({ login: 'e1' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 5 });
    expect(e.http.sent).toHaveLength(1);
    release();
    expect((await first).kind).toBe('ok');
  });

  it('own-token refreshes use at most a quarter of the gate: a 3rd concurrent one is busy (5 s, no cooldown) while a cold lookup still runs', async () => {
    const e = setup({ limits: { concurrency: 8, queue: 0 } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.answer(async (login) => {
      if (login !== 'octocat') return { bodyText: lookupUserBody(login) };
      await hold;
      return { bodyText: lookupUserBody() };
    });
    const a = e.service.fetchOwn(own());
    const b = e.service.fetchOwn({ ...own(), externalId: '2' });
    await new Promise((r) => setTimeout(r, 10));
    expect(await e.service.fetchOwn({ ...own(), externalId: '3' })).toEqual({ kind: 'busy', retryAfterSeconds: OWN_BUSY_RETRY_SECONDS });
    expect((await e.service.lookup(req({ login: 'cold1' }))).kind).toBe('ok');
    release();
    expect((await a).kind).toBe('ok');
    await b;
    // The full gate was not the user's doing: no cooldown is left, the retry is served.
    expect((await e.service.fetchOwn({ ...own(), externalId: '3' })).kind).not.toBe('rate_limited');
  });

  it('our own timeout or abort is not counted toward the own breaker', async () => {
    const e = setup({ limits: { breakerFailures: 2, cooldownMs: 0, providerTimeoutMs: 1 } });
    // The timeout fires while the request hangs; the transport then fails, but the failure is ours, not the provider's.
    e.http.answer(async () => {
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('The operation was aborted');
    });
    for (const id of ['1', '2', '3']) await e.service.fetchOwn({ ...own(), externalId: id });
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    const sent = e.http.sent.length;
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    expect(e.http.sent.length).toBeGreaterThan(sent);
  });

  it('a successful refresh resets the failure count', async () => {
    const e = setup({ limits: { breakerFailures: 2, cooldownMs: 0 } });
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    expect(await e.service.fetchOwn({ ...own(), externalId: '1' })).toEqual({ kind: 'unavailable' });
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    e.http.answer(() => ({ status: 502, bodyText: '' }));
    expect(await e.service.fetchOwn({ ...own(), externalId: '3' })).toEqual({ kind: 'unavailable' });
    // Only one failure since the success: the breaker is still closed.
    e.http.answer(() => ({ bodyText: lookupUserBody() }));
    const sent = e.http.sent.length;
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    expect(e.http.sent.length).toBeGreaterThan(sent);
  });

  it('after a provider rename it resolves the current login by the numeric account id and refreshes under it', async () => {
    const e = setup();
    e.http.answer((login) =>
      login === ''
        ? { bodyText: JSON.stringify({ login: 'Octocat-Renamed', id: Number(OCTOCAT_ID), type: 'User' }) }
        : login === 'octocat-renamed'
          ? { bodyText: lookupUserBody('octocat-renamed') }
          : { bodyText: JSON.stringify({ data: { repositoryOwner: null }, errors: [{ type: 'NOT_FOUND' }] }) },
    );
    const out = await e.service.fetchOwn(own('octocat'));
    expect(out).toMatchObject({ kind: 'ok', login: 'octocat-renamed' });
    const urls = e.http.sent.map((r) => `${r.method} ${new URL(r.url).pathname}`);
    expect(urls).toEqual(['POST /graphql', `GET /user/${OCTOCAT_ID}`, 'POST /graphql']);
    expect(e.http.sent.every((r) => r.headers['authorization'] === 'Bearer own-token')).toBe(true);
  });

  it('the old login now held by another account is not this account: it resolves by id, never serves the other one', async () => {
    const e = setup();
    e.http.answer((login) =>
      login === '' ? { bodyText: JSON.stringify({ login: 'octocat-renamed', id: Number(OCTOCAT_ID), type: 'User' }) } : { bodyText: lookupUserBody(login, login === 'octocat' ? 999 : Number(OCTOCAT_ID)) },
    );
    expect(await e.service.fetchOwn(own('octocat'))).toMatchObject({ kind: 'ok', login: 'octocat-renamed' });
  });

  it('an id that no longer resolves (or resolves to a different id) is a mismatch', async () => {
    const e = setup();
    e.http.answer((login) => (login === '' ? { status: 404, bodyText: '{}' } : { bodyText: JSON.stringify({ data: { repositoryOwner: null } }) }));
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'mismatch' });
    const f = setup();
    f.http.answer((login) => (login === '' ? { bodyText: JSON.stringify({ login: 'someone', id: 1, type: 'User' }) } : { bodyText: JSON.stringify({ data: { repositoryOwner: null } }) }));
    expect(await f.service.fetchOwn(own())).toEqual({ kind: 'mismatch' });
    expect(f.http.logins.filter((l) => l !== '')).toEqual(['octocat']);
  });
});
