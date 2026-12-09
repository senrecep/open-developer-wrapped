// P3: the gitlab.com lane end to end through the application, with both sign-in providers (MSW fake OAuth) and both
// lookup lanes (fake provider transports): the GitLab sign-in asks only for read_user openid profile; anonymous
// lookups by username; claim, own-token refresh (never published), publish, the page meta and the card all through
// the one published-slug read; the blocked account's 404 is byte-identical to an unknown one; and subjects are keyed
// by (provider, instance, numeric id): a GitHub claim never reaches the GitLab account with the same number.
import { randomBytes } from 'node:crypto';
import { createLookupStore, setupState } from '@odw/db';
import { LOOKUP_PROVIDER as GITHUB } from '@odw/provider-github';
import { LOOKUP_PROVIDER as GITLAB, OWN_TOKEN_SCOPES as GITLAB_SCOPES } from '@odw/provider-gitlab';
import { createFetchHttpClient } from '@odw/provider-sdk';
import { http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit/audit-log.js';
import { gitlabLookupAdapter } from '../lookup/adapters.js';
import { createLookupService } from '../lookup/service.js';
import { LOGIN_PROVIDER_IDS, loginTokenRefreshClients, socialProvidersConfig, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher, openOAuthToken, type Keyring } from '../secrets/index.js';
import { fakeGitlabHttp, gitlabPush, type FakeGitlabHttp } from '../test-support/fixtures/gitlab-lookup.js';
import { fakeLookupHttp, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp } from '../test-support/fixtures/lookup.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';
import { systemClock } from './clock.js';
import { createLoginTokenReader, createLoginTokenSource, type LoginTokenRefreshClient } from './login-tokens.js';

const [GH, GL] = LOGIN_PROVIDER_IDS;
const YEAR = 2026;
const state: FakeOAuthState = { identity: { id: 1, login: 'octocat', email: null, accessToken: 'x' }, tokenRequests: [] };
const server = setupServer(...oauthProviderHandlers(state));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const clients: LoginProviderClient[] = [
  { id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' },
  { id: GL, clientId: 'gl-client-id', clientSecret: 'gl-client-secret' },
];

interface World {
  h: LifecycleHarness;
  gh: FakeLookupHttp;
  gl: FakeGitlabHttp;
  clock: { t: number };
  keyring: Keyring;
}
let world: World | undefined;
afterEach(() => {
  world?.h.close();
  world = undefined;
});

async function setup(o: { gitlabLane?: boolean; refreshClients?: Record<string, LoginTokenRefreshClient> } = {}): Promise<World> {
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  const gh = fakeLookupHttp();
  const gl = fakeGitlabHttp();
  const clock = { t: Date.parse('2026-06-01T00:00:00.000Z') };
  const h = createLifecycleHarness({
    secure: true,
    auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) },
    appDeps: (handle, logger) => {
      const reader = createLoginTokenReader({ sqlite: handle.sqlite, keyring, now: () => new Date() });
      const base = {
        store: createLookupStore(handle.sqlite),
        turnstile: null,
        dailyLimit: 1000,
        clientHash: (k: string) => k,
        audit: createAuditLog({ sqlite: handle.sqlite, logger }),
        logger,
        now: () => new Date(clock.t),
      };
      const github = createLookupService({ ...base, http: gh, token: SYNTHETIC_LOOKUP_TOKEN });
      const lanes = o.gitlabLane === false ? github : [github, createLookupService({ ...base, adapter: gitlabLookupAdapter, http: gl, token: null })];
      if (o.refreshClients === undefined) return { lookup: lanes, readOwnToken: (userId: string, providerId: string) => reader.read(userId, providerId)?.accessToken ?? null };
      // F2: the bootstrap wiring, an expiring token refreshed through the provider client (MSW token endpoint).
      const source = createLoginTokenSource({
        sqlite: handle.sqlite,
        keyring,
        now: () => new Date(),
        http: createFetchHttpClient({ clock: systemClock, userAgent: 'odw-test', maxRetries: 0, timeoutMs: 5_000 }),
        clients: o.refreshClients,
        logger,
      });
      return { lookup: lanes, readOwnToken: (userId: string, providerId: string) => source.get(userId, providerId) };
    },
  });
  // OAuth sign-in exists only once the owner is set up (refuseBeforeSetup).
  await h.signIn();
  setupState.complete(h.handle.db, 'UTC');
  world = { h, gh, gl, clock, keyring };
  return world;
}

/** Signs in through the mocked provider; returns the session cookie, the user id and the authorize URL. */
async function signIn(h: LifecycleHarness, provider: string, id: number, login: string, refreshToken?: string) {
  state.identity = { id, login, email: null, accessToken: `token-${provider}-${id}`, ...(refreshToken !== undefined ? { refreshToken } : {}) };
  const start = await h.post('/api/auth/sign-in/social', { provider, callbackURL: '/me', errorCallbackURL: '/login' });
  expect(start.status).toBe(200);
  const authorize = new URL(((await start.json()) as { url: string }).url);
  const cb = await h.get(`/api/auth/callback/${provider}?code=c&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`, jarFrom(start.headers.getSetCookie()));
  expect(cb.status).toBe(302);
  const jar = jarFrom(cb.headers.getSetCookie());
  const me = await h.get('/api/auth/get-session', jar);
  return { jar, userId: ((await me.json()) as { user: { id: string } }).user.id, authorize };
}

const glLookup = (h: LifecycleHarness, login = 'octocat', year = YEAR) => h.get(`/api/lookup/${GITLAB.provider}/${login}?year=${year}`);
/** Links a second sign-in account to `userId` directly (the HTTP API has no account linking). */
function linkAccount(w: World, userId: string, provider: string, accountId: string): void {
  const now = Date.now();
  w.h.handle.sqlite
    .prepare('INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`linked-${provider}-${accountId}`, accountId, provider, userId, now, now);
}
const OTHER_ID = String(Number(OCTOCAT_ID) + 1);

const claimRow = (w: World, userId: string) => w.h.handle.sqlite.prepare('SELECT provider, external_id AS id FROM lookup_claim WHERE user_id = ?').get(userId);

describe('gitlab.com lane through the app', () => {
  it('the GitLab sign-in asks for exactly read_user openid profile (never read_api), the own-token refresh accepts exactly those', async () => {
    const w = await setup();
    const { authorize } = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    expect(authorize.searchParams.get('scope')).toBe(GITLAB_SCOPES.join(' '));
    expect(authorize.searchParams.get('scope')).not.toMatch(/read_api|\bapi\b/);
  });

  it('serves an anonymous GitLab lookup with the events basis; a blocked account answers the same 404 bytes as an unknown one', async () => {
    const w = await setup();
    const ok = await glLookup(w.h);
    expect(ok.status).toBe(200);
    const view = ((await ok.json()) as { report: Record<string, any> }).report;
    expect(view).toMatchObject({ providerName: 'GitLab', basis: { kind: 'events', approximate: true, noData: false } });
    expect(w.gl.sent.every((r) => r.headers['authorization'] === undefined)).toBe(true);
    // A year past the event retention: a "no data" report, never zero figures.
    expect(((await (await glLookup(w.h, 'octocat', 2022)).json()) as { report: Record<string, any> }).report).toMatchObject({ basis: { noData: true } });

    const unknown = await glLookup(w.h, 'nobody-here');
    createLookupStore(w.h.handle.sqlite).block(GITLAB, OCTOCAT_ID, 'subject_request', new Date().toISOString());
    const blocked = await glLookup(w.h, 'octocat', 2025);
    expect(blocked.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await blocked.text()).toBe(await unknown.text());
    expect(blocked.headers.get('cache-control')).toBe(unknown.headers.get('cache-control'));
    // The cached 2026 copy is gone with the block too.
    expect(await (await glLookup(w.h)).text()).toBe(await (await glLookup(w.h, 'nobody-here')).text());
    // An unknown provider id is the route's 404, and the GitHub lane is untouched by the GitLab block.
    expect((await w.h.get(`/api/lookup/example-provider/octocat?year=${YEAR}`)).status).toBe(404);
    expect((await w.h.get(`/api/lookup/${GITHUB.provider}/octocat?year=${YEAR}`)).status).toBe(200);
  });

  it('with ODW_GITLAB_LOOKUP off the GitLab route does not exist and the lookup marker lists no lanes (v1.2.5 bytes)', async () => {
    const w = await setup({ gitlabLane: false });
    expect((await glLookup(w.h)).status).toBe(404);
    expect(w.gl.sent).toHaveLength(0);
    const html = await (await w.h.get('/lookup')).text();
    expect(html).toContain('<meta name="odw-lookup" content="on" />');
    // A dotted lookup path is a client route only for a lane that is on and accepts the login (as before: a 404).
    for (const p of [`/lookup/${GITLAB.provider}/example.user`, `/lookup/${GITHUB.provider}/example.user`]) expect((await w.h.get(p)).status, p).toBe(404);
    w.h.close();
    world = undefined;
    const on = await setup();
    expect((await on.h.get(`/lookup/${GITLAB.provider}/example.user`)).status).toBe(200);
    expect((await on.h.get(`/lookup/${GITHUB.provider}/example.user`)).status).toBe(404);
    expect(await (await on.h.get('/lookup')).text()).toContain(
      `<meta name="odw-lookup" content="on" data-providers="${JSON.stringify([GITHUB.provider, GITLAB.provider]).replaceAll('"', '&quot;')}" />`,
    );
  });

  it('claim, publish, page meta and card of a GitLab report; an own-token refresh is never published', async () => {
    const w = await setup();
    // 1,234 public events over 13 pages (100 per page).
    w.gl.route({
      events: (page) => ({
        bodyText: JSON.stringify(Array.from({ length: page < 13 ? 100 : 34 }, (_, i) => gitlabPush(`2026-03-0${1 + (i % 9)}T10:00:00Z`, 1))),
        headers: { 'x-next-page': page < 13 ? String(page + 1) : '' },
      }),
    });
    const alice = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    expect(await (await w.h.post('/api/me/claim', {}, alice.jar)).json()).toEqual({ error: 'no_report' });
    expect((await glLookup(w.h)).status).toBe(200);
    expect(await (await w.h.post('/api/me/claim', {}, alice.jar)).json()).toEqual({ claimed: true, copied: 1 });
    expect(claimRow(w, alice.userId)).toEqual({ provider: GITLAB.provider, id: OCTOCAT_ID });
    const claim = (await (await w.h.get('/api/me/claim', alice.jar)).json()) as { years: { min: number } };
    expect(claim.years.min).toBe(2012);

    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    const page = await w.h.get(`/api/u/${slug}`);
    expect(page.status).toBe(200);
    expect((await page.json()) as Record<string, any>).toMatchObject({ basis: { kind: 'events', approximate: true } });
    const html = await (await w.h.get(`/u/${slug}`)).text();
    expect(html).toContain('<meta property="og:description" content="About 1,234 public GitLab events in 2026 so far (approximate), from what GitLab shows publicly.');
    const svg = await (await w.h.get(`/embed/u/${slug}/card.svg`)).text();
    expect(svg).toContain('@octocat');
    expect(svg).toMatch(/approximate/i);
    expect(svg).not.toMatch(/percentile|rank/i);

    // Refresh with the user's own GitLab token: scope check first, Bearer only, and the page goes down.
    w.clock.t += 3600_000;
    const before = w.gl.sent.length;
    const refreshed = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()) as Record<string, unknown>).toMatchObject({ source: 'own_token' });
    const own = w.gl.sent.slice(before);
    expect(own[0]!.url.pathname).toBe('/oauth/token/info');
    expect(own.every((r) => r.headers['authorization'] === `Bearer token-${GL}-${OCTOCAT_ID}`)).toBe(true);
    expect(w.gh.sent).toHaveLength(0);
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(404);
    expect((await w.h.get(`/embed/u/${slug}/card.png`)).status).toBe(404);
    expect(await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()).toEqual({ error: 'own_token_report' });
    expect(w.h.logs.join('\n')).not.toContain(`token-${GL}-${OCTOCAT_ID}`);
  });

  it('a GitLab year past the event retention publishes "no data" meta, never zero, and the card is not drawn', async () => {
    const w = await setup();
    const alice = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    expect((await glLookup(w.h, 'octocat', 2022)).status).toBe(200);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post('/api/me/report/2022/publish', {}, alice.jar)).json()) as { slug: string };
    const html = await (await w.h.get(`/u/${slug}`)).text();
    expect(html).toContain('<meta property="og:description" content="No data for 2022 (GitLab event retention).');
    expect(html).not.toMatch(/og:description" content="0 /);
    expect((await w.h.get(`/embed/u/${slug}/card.png`)).status).toBe(404);
  });
});

describe('an expired GitLab sign-in token is refreshed before the own-token refresh (F2)', () => {
  async function expiredClaim(answer: () => Response) {
    const refreshClients = await loginTokenRefreshClients({ loginProviders: clients, bitbucketJobMs: 0 });
    const tokenRequests: URLSearchParams[] = [];
    // Refresh grants only; the sign-in's code exchange falls through to the fake OAuth provider.
    server.use(
      mswHttp.post(refreshClients[GL]!.tokenUrl, async ({ request }) => {
        const body = new URLSearchParams(await request.clone().text());
        if (body.get('grant_type') !== 'refresh_token') return undefined;
        tokenRequests.push(body);
        return answer();
      }),
    );
    const w = await setup({ refreshClients });
    w.gl.route({ events: () => ({ bodyText: JSON.stringify([gitlabPush('2026-03-01T10:00:00Z', 1)]), headers: { 'x-next-page': '' } }) });
    const alice = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat', 'gl-refresh-spent');
    expect((await glLookup(w.h)).status).toBe(200);
    expect(await (await w.h.post('/api/me/claim', {}, alice.jar)).json()).toEqual({ claimed: true, copied: 1 });
    const stored = () =>
      w.h.handle.sqlite
        .prepare('SELECT access_token AS a, refresh_token AS r, access_token_expires_at AS exp FROM account WHERE user_id = ? AND provider_id = ?')
        .get(alice.userId, GL) as { a: string | null; r: string | null; exp: number | null };
    // The sign-in itself stored the refresh token (sealed) and the access token's expiry (expires_in 7200).
    const signedIn = stored();
    expect(openOAuthToken(w.keyring, 'refresh_token', signedIn.r!)).toBe('gl-refresh-spent');
    expect(signedIn.exp).toBeGreaterThan(Date.now() + 7000_000);
    expect(signedIn.exp).toBeLessThanOrEqual(Date.now() + 7200_000);
    // Two hours later: the access token has expired.
    w.h.handle.sqlite.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ? AND provider_id = ?').run(Date.now() - 1000, alice.userId, GL);
    // Past the stored report's freshness, so the refresh reads the provider.
    w.clock.t += 3600_000;
    return { w, alice, tokenRequests, stored };
  }

  // Concurrent callers sharing one exchange: login-token-refresh.test.ts (the route itself admits one refresh per user).
  it('the refresh exchanges the spent refresh token once and fetches with the new token, never logging either', async () => {
    const { w, alice, tokenRequests, stored } = await expiredClaim(() =>
      MswResponse.json({ access_token: 'gl-access-refreshed', refresh_token: 'gl-refresh-next', token_type: 'Bearer', expires_in: 7200, scope: 'read_user openid profile' }),
    );
    const before = w.gl.sent.length;
    const res = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar);
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ source: 'own_token' });
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]!.get('refresh_token')).toBe('gl-refresh-spent');
    const own = w.gl.sent.slice(before);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((r) => r.headers['authorization'] === 'Bearer gl-access-refreshed')).toBe(true);
    expect(openOAuthToken(w.keyring, 'access_token', stored().a!)).toBe('gl-access-refreshed');
    expect(openOAuthToken(w.keyring, 'refresh_token', stored().r!)).toBe('gl-refresh-next');
    const logs = w.h.logs.join('\n');
    for (const secret of ['gl-access-refreshed', 'gl-refresh-next', 'gl-refresh-spent', `token-${GL}-${OCTOCAT_ID}`, 'gl-client-secret']) expect(logs).not.toContain(secret);
  });

  it('a refused refresh (invalid_grant) answers 409 sign_in_again without a provider read; a token endpoint outage 503', async () => {
    const refused = await expiredClaim(() => MswResponse.json({ error: 'invalid_grant' }, { status: 400 }));
    const before = refused.w.gl.sent.length;
    const res = await refused.w.h.post(`/api/me/report/${YEAR}/refresh`, {}, refused.alice.jar);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'sign_in_again' });
    expect(refused.w.gl.sent.length).toBe(before);
    expect(refused.stored()).toEqual({ a: null, r: null, exp: null });
    refused.w.h.close();
    world = undefined;
    server.resetHandlers();

    const down = await expiredClaim(() => new MswResponse('bad gateway', { status: 502 }));
    const kept = down.stored();
    const out = await down.w.h.post(`/api/me/report/${YEAR}/refresh`, {}, down.alice.jar);
    expect(out.status).toBe(503);
    expect(await out.json()).toEqual({ error: 'unavailable' });
    expect(down.stored()).toEqual(kept);
  });
});

describe('cross-provider IDOR: subjects are (provider, instance, numeric id)', () => {
  it('a GitHub sign-in with the same numeric id never claims the GitLab report, and the reverse', async () => {
    const w = await setup();
    expect((await glLookup(w.h)).status).toBe(200);
    const ghUser = await signIn(w.h, GH, Number(OCTOCAT_ID), 'octocat');
    // Only the GitLab account N has a report: the GitHub account N has none.
    expect(await (await w.h.post('/api/me/claim', {}, ghUser.jar)).json()).toEqual({ error: 'no_report' });
    expect(claimRow(w, ghUser.userId)).toBeUndefined();
    // The GitHub report of N is looked up; the GitLab user N claims only the GitLab one.
    expect((await w.h.get(`/api/lookup/${GITHUB.provider}/octocat?year=${YEAR}`)).status).toBe(200);
    const glUser = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    await w.h.post('/api/me/claim', {}, glUser.jar);
    expect(claimRow(w, glUser.userId)).toEqual({ provider: GITLAB.provider, id: OCTOCAT_ID });
    const mine = (await (await w.h.get(`/api/me/report/${YEAR}`, glUser.jar)).json()) as { report: Record<string, any> };
    expect(mine.report).toMatchObject({ providerName: 'GitLab' });
  });

  it('a claim of (GitHub, N) held by a user with accounts (GitLab, N) and (GitHub, M) is not refreshed: 404 not_claimed, no provider call', async () => {
    const w = await setup();
    const glUser = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    // The claim's lane has a sign-in account of this user, so only the exact (provider, instance, id) check refuses it.
    linkAccount(w, glUser.userId, GH, OTHER_ID);
    w.h.handle.sqlite
      .prepare('INSERT INTO lookup_claim (user_id, provider, instance, external_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(glUser.userId, GITHUB.provider, GITHUB.instance, OCTOCAT_ID, 'octocat', new Date().toISOString());
    const res = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, glUser.jar);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_claimed' });
    expect(w.gh.sent).toHaveLength(0);
    expect(w.gl.sent).toHaveLength(0);
  });

  it('with accounts in both lanes, re-claiming keeps the existing claim of the later lane, and the block state covers every own subject', async () => {
    const w = await setup();
    const glUser = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    expect((await glLookup(w.h)).status).toBe(200);
    expect(await (await w.h.post('/api/me/claim', {}, glUser.jar)).json()).toEqual({ claimed: true, copied: 1 });
    // A GitHub account (first in lane order) linked later: its subject is not the claim, which is still found.
    linkAccount(w, glUser.userId, GH, OTHER_ID);
    expect(await (await w.h.post('/api/me/claim', {}, glUser.jar)).json()).toEqual({ claimed: true, copied: 0 });
    expect(claimRow(w, glUser.userId)).toEqual({ provider: GITLAB.provider, id: OCTOCAT_ID });

    // An operator block of the second subject is reported, not hidden behind the first subject's state.
    createLookupStore(w.h.handle.sqlite).block(GITLAB, OCTOCAT_ID, 'operator', new Date().toISOString());
    expect(((await (await w.h.get('/api/me/claim', glUser.jar)).json()) as { lookupBlock: unknown }).lookupBlock).toBe('other');
    expect(await (await w.h.post('/api/me/lookup-block', {}, glUser.jar)).json()).toEqual({ lookupBlock: 'other' });
    expect((await w.h.post('/api/me/lookup-unblock', {}, glUser.jar)).status).toBe(403);
  });

  it('the self opt-out blocks only the own (provider, id) subjects', async () => {
    const w = await setup();
    const glUser = await signIn(w.h, GL, Number(OCTOCAT_ID), 'octocat');
    expect((await w.h.post('/api/me/lookup-block', {}, glUser.jar)).status).toBe(200);
    expect(w.h.handle.sqlite.prepare('SELECT provider, external_id AS id FROM lookup_block').all()).toEqual([{ provider: GITLAB.provider, id: OCTOCAT_ID }]);
    expect((await w.h.get(`/api/lookup/${GITHUB.provider}/octocat?year=${YEAR}`)).status).toBe(200);
    expect((await glLookup(w.h)).status).toBe(404);
  });
});
