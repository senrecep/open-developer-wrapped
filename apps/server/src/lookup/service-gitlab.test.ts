// The gitlab.com lane of the public lookup service (P3) over a real migrated database and a fake GitLab client:
// anonymous cold reads, events-basis labels in the stored payload, a short freshness for a partial copy, "no data"
// past the event retention (never zero), 429 with and without Retry-After feeding the lane's own breaker, the opt-out
// (block) checked before any event is read, and own-token refreshes (scope check, rename by numeric id, own breaker
// and the quarter-gate cap). No network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLookupStore, openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { LOOKUP_MAX_PAGES, LOOKUP_PROVIDER as GITLAB, RETENTION_LABEL } from '@odw/provider-gitlab';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit/audit-log.js';
import { createLogger } from '../logger.js';
import { createTestClock, type TestClock } from '../test-support/clock.js';
import { fakeGitlabHttp, gitlabEvent, gitlabPush, GITLAB_OCTOCAT_ID, type FakeGitlabHttp } from '../test-support/fixtures/gitlab-lookup.js';
import { fakeVerifier } from '../test-support/fixtures/lookup.js';
import { githubLookupAdapter, gitlabLookupAdapter } from './adapters.js';
import { createLookupService, LOOKUP_LIMITS, OWN_BUSY_RETRY_SECONDS, type LookupServiceDeps } from './service.js';
import type { LookupOutcome, LookupRequest, LookupService } from './types.js';

const HOUR = 3_600_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

interface Env {
  handle: DatabaseHandle;
  clock: TestClock;
  http: FakeGitlabHttp;
  logs: string[];
  service: LookupService;
}

function setup(over: Partial<LookupServiceDeps> = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), 'odw-lookup-gl-'));
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  const clock = createTestClock();
  const http = fakeGitlabHttp();
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const service = createLookupService({
    store: createLookupStore(handle.sqlite),
    adapter: gitlabLookupAdapter,
    http,
    token: null,
    turnstile: { siteKey: '1x00000000000000000000AA', verifier: fakeVerifier() },
    dailyLimit: 1000,
    clientHash: (k) => `h-${k}`,
    audit: createAuditLog({ sqlite: handle.sqlite, logger, now: () => clock.now() }),
    logger,
    now: () => clock.now(),
    ...over,
  });
  cleanups.push(() => {
    service.close();
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { handle, clock, http, logs, service };
}

const req = (over: Partial<LookupRequest> = {}): LookupRequest => ({ login: 'octocat', year: 2026, clientKey: '192.0.2.1', challenge: 'token-ok', ...over });

function report(out: LookupOutcome): Record<string, any> {
  if (out.kind !== 'ok') throw new Error(`expected ok, got ${out.kind}`);
  return JSON.parse(out.payloadJson) as Record<string, any>;
}

const snapshots = (h: DatabaseHandle) => h.sqlite.prepare('SELECT provider, external_id AS id, year, fresh_until AS freshUntil FROM lookup_snapshot').all() as { provider: string; id: string; year: number; freshUntil: string }[];

describe('gitlab.com lane: cold lookups', () => {
  it('is its own lane (provider, instance, years from 2012) and reads anonymously: no Authorization header on any request', async () => {
    const e = setup();
    expect({ provider: e.service.provider, instance: e.service.instance }).toEqual(GITLAB);
    expect(e.service.years()).toMatchObject({ min: 2012, max: 2026 });
    expect(e.service.canonicalLogin('Example.User')).toBe('example.user');
    const view = report(await e.service.lookup(req()));
    expect(e.http.paths()).toEqual([
      'GET /api/v4/users?username=octocat',
      `GET /api/v4/users/${GITLAB_OCTOCAT_ID}/events?after=2025-12-31&before=2026-06-01&sort=asc&per_page=100&page=1`,
    ]);
    for (const r of e.http.sent) {
      expect(r.headers['authorization']).toBeUndefined();
      expect(r.headers['private-token']).toBeUndefined();
    }
    expect(view).toMatchObject({
      account: { login: 'octocat', profileUrl: 'https://gitlab.com/octocat' },
      year: 2026,
      providerCounts: { commits: { value: 3 } },
      basis: { kind: 'events', approximate: true, partial: false, noData: false, coverageStart: null, retentionLabel: RETENTION_LABEL },
    });
    // No rank, percentile or private figure is ever invented for an events basis.
    expect(JSON.stringify(view)).not.toMatch(/rank|percentile/i);
    expect(view['unavailable']).toEqual(expect.arrayContaining(['private_contributions', 'top_repositories']));
    // Not a stored zero either: the feed has no private count.
    expect(view['privateContributions']).toBeNull();
    expect(snapshots(e.handle)).toEqual([{ provider: GITLAB.provider, id: GITLAB_OCTOCAT_ID, year: 2026, freshUntil: expect.any(String) }]);
  });

  it('a year past the ~3-year event retention is "no data" (no event request, no zero figures)', async () => {
    const e = setup();
    const view = report(await e.service.lookup(req({ year: 2022 })));
    expect(e.http.paths()).toEqual(['GET /api/v4/users?username=octocat']);
    expect(view['basis']).toMatchObject({ noData: true, retentionLabel: RETENTION_LABEL });
  });

  it('a copy cut short by the page cap is partial and fresh for one hour only (a full copy keeps the normal TTL)', async () => {
    const e = setup();
    e.http.route({ events: (page) => ({ bodyText: JSON.stringify([gitlabEvent('2026-02-01T00:00:00Z')]), headers: { 'x-next-page': String(page + 1) } }) });
    const view = report(await e.service.lookup(req()));
    expect(view['basis']).toMatchObject({ partial: true });
    expect(e.http.sent).toHaveLength(1 + LOOKUP_MAX_PAGES);
    const [snap] = snapshots(e.handle);
    expect(Date.parse(snap!.freshUntil) - e.clock.now().getTime()).toBe(HOUR);
    const f = setup();
    report(await f.service.lookup(req()));
    expect(Date.parse(snapshots(f.handle)[0]!.freshUntil) - f.clock.now().getTime()).toBe(LOOKUP_LIMITS.currentFreshMs);
  });

  it('an empty page with a next page does not end the read', async () => {
    const e = setup();
    e.http.route({
      events: (page) =>
        page === 1 ? { bodyText: '[]', headers: { 'x-next-page': '2' } } : { bodyText: JSON.stringify([gitlabPush('2026-04-01T00:00:00Z', 5)]), headers: { 'x-next-page': '' } },
    });
    expect(report(await e.service.lookup(req()))).toMatchObject({ providerCounts: { commits: { value: 5 } }, basis: { partial: false } });
  });

  it('429 with Retry-After opens the lane\'s breaker for that long; without it, for the default 60 s', async () => {
    const e = setup({ limits: { cooldownMs: 0 } });
    e.http.route({ users: () => ({ status: 429, headers: { 'retry-after': '42' }, bodyText: '' }) });
    expect(await e.service.lookup(req())).toEqual({ kind: 'unavailable', retryAfterSeconds: 42 });
    const sent = e.http.sent.length;
    // Open: no provider call for any login until the retry time has passed.
    expect(await e.service.lookup(req({ login: 'example-user' }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 42 });
    expect(e.http.sent).toHaveLength(sent);
    e.clock.advance(42_000);
    e.http.route({ users: () => ({ bodyText: '[]' }) });
    expect(await e.service.lookup(req({ login: 'example-user' }))).toEqual({ kind: 'not_found' });
    expect(e.logs.join('')).toContain('the provider rate-limited anonymous lookups');
    expect(e.logs.join('')).toContain(`"provider":"${GITLAB.provider}"`);

    const f = setup({ limits: { cooldownMs: 0 } });
    f.http.route({ events: () => ({ status: 429, bodyText: '' }) });
    expect(await f.service.lookup(req())).toEqual({ kind: 'unavailable', retryAfterSeconds: 60 });
    expect(snapshots(f.handle)).toEqual([]);
  });

  it('an unknown username and a non-active account are not_found; nothing is stored', async () => {
    const e = setup();
    expect(await e.service.lookup(req({ login: 'nobody-here' }))).toEqual({ kind: 'not_found' });
    e.http.route({ users: () => ({ bodyText: JSON.stringify([{ id: 9, username: 'example-user', state: 'blocked' }]) }) });
    expect(await e.service.lookup(req({ login: 'example-user' }))).toEqual({ kind: 'not_found' });
    expect(snapshots(e.handle)).toEqual([]);
  });

  it('a blocked GitLab account answers exactly like an unknown one, and no event is read for it', async () => {
    const e = setup();
    createLookupStore(e.handle.sqlite).block(GITLAB, GITLAB_OCTOCAT_ID, 'subject_request', e.clock.now().toISOString());
    const blocked = await e.service.lookup(req());
    const unknown = await e.service.lookup(req({ login: 'nobody-here' }));
    expect(blocked).toEqual(unknown);
    expect(e.http.paths().some((p) => p.includes('/events'))).toBe(false);
    expect(snapshots(e.handle)).toEqual([]);
  });

  it('a GitHub block of the same numeric id does not block the GitLab account (provider-keyed subjects)', async () => {
    const e = setup();
    const github = { provider: githubLookupAdapter.provider, instance: githubLookupAdapter.instance };
    createLookupStore(e.handle.sqlite).block(github, GITLAB_OCTOCAT_ID, 'operator', e.clock.now().toISOString());
    expect((await e.service.lookup(req())).kind).toBe('ok');
    // The same call with the GitLab key does block it: the check above passed only because the provider differs.
    const f = setup();
    createLookupStore(f.handle.sqlite).block(GITLAB, GITLAB_OCTOCAT_ID, 'operator', f.clock.now().toISOString());
    expect(await f.service.lookup(req())).toEqual({ kind: 'not_found' });
  });

  it('an unavailable read stores nothing and counts toward the lane\'s breaker (never an empty report)', async () => {
    const e = setup({ limits: { cooldownMs: 0, breakerFailures: 2 } });
    e.http.route({ events: () => ({ status: 503, bodyText: '' }) });
    expect(await e.service.lookup(req())).toEqual({ kind: 'unavailable', retryAfterSeconds: 30 });
    expect(snapshots(e.handle)).toEqual([]);
    expect(await e.service.lookup(req({ year: 2025 }))).toEqual({ kind: 'unavailable', retryAfterSeconds: 30 });
    // Open after two failures in a row: no provider call until it closes.
    const sent = e.http.sent.length;
    expect((await e.service.lookup(req({ year: 2024 }))).kind).toBe('unavailable');
    expect(e.http.sent).toHaveLength(sent);
    expect(snapshots(e.handle)).toEqual([]);
  });
});

describe('gitlab.com lane: refresh with the own token', () => {
  const own = (login = 'octocat') => ({ token: 'own-token', login, year: 2026, externalId: GITLAB_OCTOCAT_ID });

  it('checks the token scopes first and sends the token only as a Bearer header', async () => {
    const e = setup();
    expect((await e.service.fetchOwn(own())).kind).toBe('ok');
    expect(e.http.paths()[0]).toBe('GET /oauth/token/info');
    expect(e.http.sent.every((r) => r.headers['authorization'] === 'Bearer own-token' && r.headers['private-token'] === undefined)).toBe(true);
    expect(e.logs.join('')).not.toContain('own-token');
  });

  it('a token with read_api (or any scope beyond the sign-in) is refused before any event is read', async () => {
    const e = setup();
    e.http.route({ tokenInfo: () => ({ bodyText: JSON.stringify({ scope: ['read_user', 'openid', 'profile', 'read_api'] }) }) });
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'refused' });
    expect(e.http.paths()).toEqual(['GET /oauth/token/info']);
  });

  it('after a rename it resolves the current username by the numeric id (GET /users/:id) and refreshes under it', async () => {
    const e = setup();
    e.http.route({
      users: (u) => ({ bodyText: JSON.stringify(u === 'example-user' ? [{ id: Number(GITLAB_OCTOCAT_ID), username: 'Example-User', state: 'active' }] : []) }),
      byId: (id) => ({ bodyText: JSON.stringify({ id: Number(id), username: 'Example-User', state: 'active' }) }),
    });
    expect(await e.service.fetchOwn(own('octocat'))).toMatchObject({ kind: 'ok', login: 'example-user' });
    expect(e.http.paths()).toContain(`GET /api/v4/users/${GITLAB_OCTOCAT_ID}`);
  });

  it('the old username now held by another account is a mismatch unless the id resolves; never the other account', async () => {
    const e = setup();
    e.http.route({ users: () => ({ bodyText: JSON.stringify([{ id: 1, username: 'octocat', state: 'active' }]) }) });
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'mismatch' });
  });

  it('429 on a refresh answers rate_limited with the retry time', async () => {
    const e = setup();
    e.http.route({ events: () => ({ status: 429, headers: { 'retry-after': '30' }, bodyText: '' }) });
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'rate_limited', retryAfterSeconds: 30 });
  });

  it('own-token failures open only the own-token breaker; cold lookups keep running', async () => {
    const e = setup({ limits: { breakerFailures: 2 } });
    e.http.route({ events: () => ({ status: 502, bodyText: '' }) });
    expect(await e.service.fetchOwn({ ...own(), externalId: '1' })).toEqual({ kind: 'unavailable' });
    expect(await e.service.fetchOwn({ ...own(), externalId: '2' })).toEqual({ kind: 'unavailable' });
    const sent = e.http.sent.length;
    expect(await e.service.fetchOwn(own())).toEqual({ kind: 'unavailable' });
    expect(e.http.sent).toHaveLength(sent);
    e.http.route({ events: () => ({ bodyText: '[]', headers: { 'x-next-page': '' } }) });
    expect((await e.service.lookup(req())).kind).toBe('ok');
  });

  it('own-token refreshes use at most a quarter of the gate', async () => {
    const e = setup({ limits: { concurrency: 8, queue: 0, cooldownMs: 0 } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    e.http.route({
      tokenInfo: async () => {
        await hold;
        return { bodyText: JSON.stringify({ scope: ['read_user'] }) };
      },
    });
    const a = e.service.fetchOwn(own());
    const b = e.service.fetchOwn({ ...own(), externalId: '2' });
    await new Promise((r) => setTimeout(r, 10));
    expect(await e.service.fetchOwn({ ...own(), externalId: '3' })).toEqual({ kind: 'busy', retryAfterSeconds: OWN_BUSY_RETRY_SECONDS });
    expect((await e.service.lookup(req())).kind).toBe('ok');
    release();
    expect((await a).kind).toBe('ok');
    await b;
  });
});
