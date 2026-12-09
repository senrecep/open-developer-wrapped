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
import { BoundedGate, createLookupService, LOOKUP_LIMITS, lookupEtag, type LookupServiceDeps } from './service.js';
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

  it('serves the current year fresh for 6 h, then refreshes; while a refresh cannot run it serves the stale copy', async () => {
    const e = setup();
    const first = await e.service.lookup(req());
    e.clock.advance(LOOKUP_LIMITS.currentFreshMs + 1);
    // No challenge: the stale copy is served, marked stale, without a provider call.
    expect(await e.service.lookup(req({ challenge: undefined }))).toMatchObject({ kind: 'ok', stale: true, etag: first.kind === 'ok' ? first.etag : '' });
    // Provider down: still the stale copy.
    e.http.answer(() => ({ status: 502 }));
    expect(await e.service.lookup(req())).toMatchObject({ kind: 'ok', stale: true });
    // Past the stale window nothing is served from the cache.
    e.clock.advance(LOOKUP_LIMITS.currentStaleMs);
    expect(await e.service.lookup(req({ challenge: undefined }))).toEqual({ kind: 'challenge_required' });
  });

  it('keeps a past year for 30 days', async () => {
    const e = setup();
    await e.service.lookup(req({ year: 2025 }));
    e.clock.advance(29 * 24 * HOUR);
    expect(await e.service.lookup(req({ year: 2025, challenge: undefined }))).toMatchObject({ kind: 'ok', stale: false });
    expect(e.http.sent).toHaveLength(1);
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
