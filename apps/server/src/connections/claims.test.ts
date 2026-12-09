// P2 claimed reports end to end through the application, with OAuth sign-in (MSW fake provider) and the public
// lookup (fake provider transport) on: claim from the session's own sign-in account only, refresh with the user's own
// read-only token (never into the public cache), publish/unpublish with the allow-listed view model, the self
// opt-out, export and delete. Two public users and the owner walk every new route (IDOR): nobody reaches another
// account's rows.
import { randomBytes } from 'node:crypto';
import { createLookupStore, setupState } from '@odw/db';
import { LOOKUP_PROVIDER, OWN_TOKEN_SCOPES } from '@odw/provider-github';
import { lookupCardData } from '@odw/reports';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit/audit-log.js';
import { FRESH_SESSION_MS } from '../http/reauth.js';
import { CLAIM_API_ROUTES, USER_CARD_ROUTES, USER_PAGE_API_ROUTES, USER_PAGE_HTML_ROUTES } from '../http/access.js';
import { USER_PAGE_CACHE_CONTROL } from '../http/routes/claims.js';
import { SELF_DELETE_CONFIRMATION } from '../http/routes/me.js';
import { createLookupService } from '../lookup/service.js';
import { LOGIN_PROVIDER_IDS, socialProvidersConfig, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher } from '../secrets/index.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { fakeLookupHttp, lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp } from '../test-support/fixtures/lookup.js';
import { createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';
import { createLoginTokenReader } from './login-tokens.js';

const [GH] = LOGIN_PROVIDER_IDS;
const P = LOOKUP_PROVIDER.provider;
const BOB_ID = 9919;
const YEAR = 2026;
const state: FakeOAuthState = { identity: { id: 1, login: 'octocat', email: null, accessToken: 'x' }, tokenRequests: [] };
const server = setupServer(...oauthProviderHandlers(state));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

const clients: LoginProviderClient[] = [{ id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' }];

interface World {
  h: LifecycleHarness;
  http: FakeLookupHttp;
  clock: { t: number };
}
let world: World | undefined;
afterEach(() => {
  world?.h.close();
  world = undefined;
});

function setup(opts: { lookup?: boolean } = {}): World {
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  const http = fakeLookupHttp();
  const clock = { t: Date.parse('2026-06-01T00:00:00.000Z') };
  const h = createLifecycleHarness({
    secure: true,
    auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) },
    ...(opts.lookup === false
      ? {}
      : {
          appDeps: (handle, logger) => {
            const reader = createLoginTokenReader({ sqlite: handle.sqlite, keyring, now: () => new Date() });
            return {
              lookup: createLookupService({
                store: createLookupStore(handle.sqlite),
                http,
                token: SYNTHETIC_LOOKUP_TOKEN,
                turnstile: null,
                dailyLimit: 1000,
                clientHash: (k) => k,
                audit: createAuditLog({ sqlite: handle.sqlite, logger }),
                logger,
                now: () => new Date(clock.t),
              }),
              readOwnToken: (userId, providerId) => reader.read(userId, providerId)?.accessToken ?? null,
            };
          },
        }),
  });
  world = { h, http, clock };
  return world;
}

async function owner(h: LifecycleHarness): Promise<string> {
  const jar = await h.signIn();
  setupState.complete(h.handle.db, 'UTC');
  return jar;
}

/** Signs in through the mocked provider with the exact body the web app sends (`startSocialSignIn`). */
async function oauthUser(h: LifecycleHarness, id: number, login: string, callbackURL = '/me'): Promise<{ jar: string; userId: string; location: string | null }> {
  state.identity = { id, login, email: null, accessToken: `token-${id}` };
  const start = await h.post('/api/auth/sign-in/social', { provider: GH, callbackURL, errorCallbackURL: '/login' });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  // The sign-in asks for exactly the scope the own-token refresh accepts: a wider default would make every refresh
  // answer sign_in_again.
  expect(new URL(url).searchParams.get('scope')).toBe(OWN_TOKEN_SCOPES.join(' '));
  const st = new URL(url).searchParams.get('state')!;
  const cb = await h.get(`/api/auth/callback/${GH}?code=c&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
  expect(cb.status).toBe(302);
  const location = cb.headers.get('location');
  const jar = jarFrom(cb.headers.getSetCookie());
  const me = await h.get('/api/auth/get-session', jar);
  return { jar, userId: ((await me.json()) as { user: { id: string } }).user.id, location };
}

/** Three accounts: the owner, Alice (the octocat account, with a cached public report) and Bob (no report). */
async function cast(w: World) {
  const ownerJar = await owner(w.h);
  const alice = await oauthUser(w.h, Number(OCTOCAT_ID), 'octocat');
  const bob = await oauthUser(w.h, BOB_ID, 'example-user');
  return { ownerJar, alice, bob };
}

/** Puts Alice's public report in the lookup cache, as an anonymous visitor's lookup does. */
async function lookupAlice(w: World): Promise<void> {
  expect((await w.h.get(`/api/lookup/${P}/octocat?year=${YEAR}`)).status).toBe(200);
}

/** Alice's own-token answer: unlike the public one (more private contributions), so a leak onto a page would show. */
const ownBody = () => lookupUserBody().replace('"restrictedContributionsCount":7', '"restrictedContributionsCount":42');

const count = (w: World, sql: string, ...args: unknown[]) => (w.h.handle.sqlite.prepare(sql).get(...args) as { n: number }).n;

describe('P2 routes exist only with OAuth sign-in and the public lookup both on', () => {
  it('adds exactly the claim and user-page routes to the sign-in-only table', () => {
    const keys = (h: LifecycleHarness) => new Set(h.app.routes.map((r) => `${r.method} ${r.path}`));
    const signInOnly = keys(setup({ lookup: false }).h);
    world!.h.close();
    world = undefined;
    const both = keys(setup().h);
    const added = [...both].filter((k) => !signInOnly.has(k) && !k.includes('/api/lookup'));
    expect(added.sort()).toEqual([...CLAIM_API_ROUTES, ...USER_PAGE_API_ROUTES, ...USER_PAGE_HTML_ROUTES, ...USER_CARD_ROUTES].sort());
    expect([...signInOnly].filter((k) => k.includes('/u/') || k.includes('/me/claim'))).toEqual([]);
  });
});

describe('claim', () => {
  it('claims only the session account own report, copied durably and private', async () => {
    const w = setup();
    const { alice, bob } = await cast(w);
    expect(await (await w.h.post('/api/me/claim', {}, alice.jar)).json()).toEqual({ error: 'no_report' });
    await lookupAlice(w);
    // The body cannot name an account: any key is refused.
    expect((await w.h.post('/api/me/claim', { externalId: OCTOCAT_ID }, bob.jar)).status).toBe(400);
    expect((await w.h.post('/api/me/claim', { login: 'octocat' }, bob.jar)).status).toBe(400);
    // Bob's own account has no report; he never gets Alice's.
    expect((await w.h.post('/api/me/claim', {}, bob.jar)).status).toBe(404);
    const ok = await w.h.post('/api/me/claim', {}, alice.jar);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ claimed: true, copied: 1 });
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim WHERE user_id = ? AND external_id = ?', alice.userId, OCTOCAT_ID)).toBe(1);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim WHERE user_id = ?', bob.userId)).toBe(0);

    const mine = await w.h.get(`/api/me/report/${YEAR}`, alice.jar);
    expect(mine.status).toBe(200);
    expect(mine.headers.get('cache-control')).toBe('no-store');
    expect(await mine.json()).toMatchObject({ year: YEAR, source: 'lookup', publication: null, report: { account: { login: 'octocat' } } });
    expect((await w.h.get(`/api/me/report/${YEAR}`, bob.jar)).status).toBe(404);
    expect(await (await w.h.get('/api/me/claim', bob.jar)).json()).toMatchObject({ linked: true, claim: null, reports: [] });
  });

  it('the owner (no sign-in account of the provider) cannot claim; owner routes stay 403 for users', async () => {
    const w = setup();
    const { ownerJar, alice } = await cast(w);
    await lookupAlice(w);
    expect(await (await w.h.post('/api/me/claim', {}, ownerJar)).json()).toEqual({ error: 'no_linked_account' });
    for (const path of ['/api/me', '/api/dashboard', '/api/publications', '/api/account/export']) {
      expect((await w.h.get(path, alice.jar)).status, path).toBe(403);
    }
  });
});

describe('refresh with the own token', () => {
  it('uses the user own token, stores on the claim only and never touches the public cache', async () => {
    const w = setup();
    const { alice, bob } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const cache = w.h.handle.sqlite.prepare('SELECT payload_json AS p, fetched_at AS f FROM lookup_snapshot').all();
    w.clock.t += 3600_000;
    const sentBefore = w.http.sent.length;
    w.http.answer(() => ({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: lookupUserBody() }));
    const res = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(`token-${OCTOCAT_ID}`);
    expect(JSON.parse(body)).toMatchObject({ source: 'own_token' });
    expect(w.http.sent.slice(sentBefore).map((r) => r.headers['authorization'])).toEqual([`Bearer token-${OCTOCAT_ID}`]);
    expect(w.h.handle.sqlite.prepare('SELECT payload_json AS p, fetched_at AS f FROM lookup_snapshot').all()).toEqual(cache);
    // Bob has no claim: no provider call with anyone's token.
    const n = w.http.sent.length;
    expect((await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, bob.jar)).status).toBe(404);
    expect(w.http.sent.length).toBe(n);
    expect(w.h.logs.join('\n')).not.toContain(`token-${OCTOCAT_ID}`);
  });

  it('refuses a token with a wider scope and an answer for another account', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    w.http.answer(() => ({ headers: { 'x-oauth-scopes': 'read:user, repo' }, bodyText: lookupUserBody() }));
    expect(await (await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).json()).toEqual({ error: 'sign_in_again' });
    w.clock.t += 120_000;
    // The login answers for another account and the account id still resolves to that same login: no refresh.
    w.http.answer((login) => ({ bodyText: login === '' ? JSON.stringify({ login: 'octocat', id: Number(OCTOCAT_ID), type: 'User' }) : lookupUserBody('octocat', BOB_ID) }));
    expect(await (await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).json()).toEqual({ error: 'account_changed' });
    expect(count(w, `SELECT count(*) AS n FROM lookup_claim_report WHERE source = 'own_token'`)).toBe(0);
  });

  it('after a provider rename the refresh finds the account by its numeric id and stores the new login', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    w.clock.t += 3600_000;
    w.http.answer((login) =>
      login === ''
        ? { headers: { 'x-oauth-scopes': 'read:user' }, bodyText: JSON.stringify({ login: 'octocat-renamed', id: Number(OCTOCAT_ID), type: 'User' }) }
        : login === 'octocat-renamed'
          ? { headers: { 'x-oauth-scopes': 'read:user' }, bodyText: lookupUserBody('octocat-renamed') }
          : { bodyText: JSON.stringify({ data: { repositoryOwner: null } }) },
    );
    const res = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: 'own_token', report: { account: { login: 'octocat-renamed' } } });
    expect(w.h.handle.sqlite.prepare('SELECT login FROM lookup_claim').all()).toEqual([{ login: 'octocat-renamed' }]);
  });
});

describe('publish', () => {
  it('serves only the allow-listed view model, revalidated, and unpublish is immediate', async () => {
    const w = setup();
    const { alice, bob, ownerJar } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const stored = (await (await w.h.get(`/api/me/report/${YEAR}`, alice.jar)).json()) as { report: unknown };
    // Bob and the owner cannot publish Alice's report (they have none of their own for this year).
    for (const jar of [bob.jar, ownerJar]) expect((await w.h.post(`/api/me/report/${YEAR}/publish`, {}, jar)).status).toBe(404);
    const pub = await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar);
    const { slug, path } = (await pub.json()) as { slug: string; path: string };
    expect(slug).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(path).toBe(`/u/${slug}`);

    const page = await w.h.get(`/api/u/${slug}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe(USER_PAGE_CACHE_CONTROL);
    const etag = page.headers.get('etag')!;
    const text = await page.text();
    expect(JSON.parse(text)).toEqual(stored.report);
    for (const leak of ['private-thing', OCTOCAT_ID, alice.userId, 'token-', 'odw$v1$', '@']) expect(text).not.toContain(leak);
    expect((await w.h.get(`/api/u/${slug}`, undefined, { 'if-none-match': etag })).status).toBe(304);

    // Neither Bob nor the owner can unpublish it.
    for (const jar of [bob.jar, ownerJar]) expect((await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, jar)).status).toBe(404);
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(200);
    expect(await (await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, alice.jar)).json()).toEqual({ unpublished: true });
    const gone = await w.h.get(`/api/u/${slug}`);
    expect(gone.status).toBe(404);
    expect(gone.headers.get('cache-control')).toBe('no-store');
    expect((await w.h.get('/api/u/not-a-slug')).status).toBe(404);
  });

  it('a refresh never changes a published page: it unpublishes, and an own-token copy cannot be published', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    const before = await (await w.h.get(`/api/u/${slug}`)).text();
    expect(JSON.parse(before)).toMatchObject({ privateContributions: 7 });
    w.clock.t += 3600_000;
    w.http.answer(() => ({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: ownBody() }));
    const refreshed = (await (await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).json()) as { source: string; publication: unknown; report: unknown };
    expect(refreshed).toMatchObject({ source: 'own_token', publication: null, report: { privateContributions: 42 } });
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(404);
    expect(await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()).toEqual({ error: 'own_token_report' });
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(404);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim_report WHERE slug IS NOT NULL')).toBe(0);
  });

  it('an operator block takes the page down and refuses publish and refresh; the holder cannot lift it', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    // The holder's own opt-out first, then the operator's block (what `odw lookup block` writes) replaces it.
    expect((await w.h.post('/api/me/lookup-block', {}, alice.jar)).status).toBe(200);
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(200);
    createLookupStore(w.h.handle.sqlite).block(LOOKUP_PROVIDER, OCTOCAT_ID, 'operator', new Date(w.clock.t).toISOString());
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(404);
    const sent = w.http.sent.length;
    expect(await (await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).json()).toEqual({ error: 'operator_block' });
    expect(w.http.sent.length).toBe(sent);
    expect(await (await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, alice.jar)).json()).toEqual({ unpublished: true });
    const again = await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar);
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual({ error: 'operator_block' });
    expect((await w.h.post('/api/me/lookup-unblock', {}, alice.jar)).status).toBe(403);
    expect(await (await w.h.get('/api/me/claim', alice.jar)).json()).toMatchObject({ lookupBlock: 'other' });
  });

  it('cannot publish without a claim', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    expect((await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).status).toBe(404);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim_report')).toBe(0);
  });
});

describe('self opt-out from the public lookup', () => {
  it('blocks only the own account, and lifts only the own opt-out', async () => {
    const w = setup();
    const { alice, bob } = await cast(w);
    await lookupAlice(w);
    expect(await (await w.h.post('/api/me/lookup-block', {}, alice.jar)).json()).toEqual({ lookupBlock: 'self' });
    w.clock.t += 24 * 3600_000; // past the per-subject cooldown of the lookup above
    expect((await w.h.get(`/api/lookup/${P}/octocat?year=${YEAR}`)).status).toBe(404);
    // Bob's call blocks his own account, never Alice's; his unblock cannot lift hers.
    await w.h.post('/api/me/lookup-unblock', {}, bob.jar);
    expect(count(w, `SELECT count(*) AS n FROM lookup_block WHERE external_id = ? AND reason = 'self'`, OCTOCAT_ID)).toBe(1);
    expect(await (await w.h.post('/api/me/lookup-unblock', {}, alice.jar)).json()).toEqual({ lookupBlock: null });
    // An operator block is not the account holder's to lift.
    createLookupStore(w.h.handle.sqlite).block({ provider: P, instance: LOOKUP_PROVIDER.instance }, OCTOCAT_ID, 'operator', new Date().toISOString());
    const refused = await w.h.post('/api/me/lookup-unblock', {}, alice.jar);
    expect(refused.status).toBe(403);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_block WHERE external_id = ?', OCTOCAT_ID)).toBe(1);
  });

  it('an account that opted out before claiming cannot claim (docs/privacy.md); lift, look up, claim, opt out again keeps the page', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    // The opt-out deletes the cached public report, so there is nothing to copy: no claim from stale data.
    await w.h.post('/api/me/lookup-block', {}, alice.jar);
    const refused = await w.h.post('/api/me/claim', {}, alice.jar);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: 'no_report' });
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim')).toBe(0);
    // The documented way back: lift the opt-out, look the account up once, claim and publish, then opt out again.
    await w.h.post('/api/me/lookup-unblock', {}, alice.jar);
    w.clock.t += 24 * 3600_000;
    await lookupAlice(w);
    expect((await w.h.post('/api/me/claim', {}, alice.jar)).status).toBe(200);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    expect(await (await w.h.post('/api/me/lookup-block', {}, alice.jar)).json()).toEqual({ lookupBlock: 'self' });
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(200);
    w.clock.t += 24 * 3600_000;
    expect((await w.h.get(`/api/lookup/${P}/octocat?year=${YEAR}`)).status).toBe(404);
  });
});

describe('export and delete', () => {
  it('exports the own claim; deleting removes claim, reports and pages but keeps a chosen opt-out', async () => {
    const w = setup();
    const { alice, bob } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    await w.h.post('/api/me/lookup-block', {}, alice.jar);

    const exp = (await (await w.h.post('/api/me/export', {}, alice.jar)).json()) as Record<string, unknown>;
    expect(exp).toMatchObject({ claim: { login: 'octocat', reports: [{ year: YEAR, source: 'lookup', publication: { slug } }] }, lookupBlock: 'self' });
    expect(JSON.stringify(exp)).not.toContain('payload');
    // The stored copy itself is in the export: exactly the allow-listed view model the user's own report route serves.
    const own = (await (await w.h.get(`/api/me/report/${YEAR}`, alice.jar)).json()) as { report: unknown };
    expect((exp.claim as { reports: { report: unknown }[] }).reports[0]?.report).toEqual(own.report);
    expect(JSON.stringify(exp)).not.toMatch(/accessToken|refreshToken|"token"|secret|sealed/i);
    const bobExp = JSON.stringify(await (await w.h.post('/api/me/export', {}, bob.jar)).json());
    expect(bobExp).not.toContain(slug);
    expect(bobExp).not.toContain('octocat');

    // Step-up: a stale session must sign in again first.
    w.h.handle.sqlite.prepare('UPDATE session SET created_at = created_at - ? WHERE user_id = ?').run(FRESH_SESSION_MS + 1000, alice.userId);
    expect(await (await w.h.post('/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION }, alice.jar)).json()).toEqual({ error: 'fresh_sign_in_required' });
    // The settings page's "Sign in again" uses this callback; the user lands back on settings and repeats the step.
    const again = await oauthUser(w.h, Number(OCTOCAT_ID), 'octocat', '/me/settings?reauth=1');
    expect(again.location).toBe('/me/settings?reauth=1');
    expect(again.userId).toBe(alice.userId);
    expect((await w.h.post('/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION }, again.jar)).status).toBe(200);
    for (const t of ['lookup_claim', 'lookup_claim_report']) expect(count(w, `SELECT count(*) AS n FROM ${t}`)).toBe(0);
    expect(count(w, 'SELECT count(*) AS n FROM "user" WHERE id = ?', alice.userId)).toBe(0);
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(404);
    expect(count(w, `SELECT count(*) AS n FROM lookup_block WHERE external_id = ? AND reason = 'self'`, OCTOCAT_ID)).toBe(1);
    expect(count(w, 'SELECT count(*) AS n FROM "user" WHERE id = ?', bob.userId)).toBe(1);
    const actions = (w.h.handle.sqlite.prepare('SELECT action FROM audit_events ORDER BY ts').all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['lookup.claim', 'lookup.publish', 'lookup.self_block', 'account.export', 'account.delete']));
  });
  it('leaves no audit row that ties the deleted account to its provider account id', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    expect((await w.h.post('/api/me/claim', {}, alice.jar)).status).toBe(200);
    expect((await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).status).toBe(200);
    w.http.answer(() => ({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: ownBody() }));
    expect((await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).status).toBe(200);
    expect((await w.h.post('/api/me/lookup-block', {}, alice.jar)).status).toBe(200);
    expect((await w.h.post('/api/me/lookup-unblock', {}, alice.jar)).status).toBe(200);
    expect((await w.h.post('/api/me/lookup-block', {}, alice.jar)).status).toBe(200);
    expect((await w.h.post('/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION }, alice.jar)).status).toBe(200);

    const rows = w.h.handle.sqlite
      .prepare('SELECT action, actor_id AS actorId, actor_tombstone AS actorTombstone, target_kind AS kind, target_id AS targetId, detail_json AS detail FROM audit_events')
      .all() as { action: string; actorId: string | null; actorTombstone: string | null; kind: string | null; targetId: string | null; detail: string | null }[];
    const own = rows.filter((r) => r.action.startsWith('lookup.') && r.action !== 'lookup.cold');
    expect(new Set(own.map((r) => r.action))).toEqual(new Set(['lookup.claim', 'lookup.publish', 'lookup.refresh', 'lookup.self_block', 'lookup.self_unblock']));
    for (const r of rows) {
      expect(r.actorId, r.action).not.toBe(alice.userId);
      expect(r.targetId, r.action).not.toBe(alice.userId);
      // A row done by an account (now a tombstone) never names the provider account id, in its target or its detail.
      if (r.actorTombstone !== null) {
        expect(r.targetId, r.action).not.toBe(OCTOCAT_ID);
        expect(JSON.parse(r.detail ?? '{}') as Record<string, unknown>, r.action).not.toMatchObject({ externalId: OCTOCAT_ID });
        expect(Object.values(JSON.parse(r.detail ?? '{}') as Record<string, unknown>), r.action).not.toContain(OCTOCAT_ID);
      }
    }
    for (const r of own) expect(r.actorTombstone, r.action).not.toBeNull();
    // The opt-out itself survives the delete, keyed by the provider account id: that row is the opt-out.
    expect(count(w, `SELECT count(*) AS n FROM lookup_block WHERE external_id = ? AND reason = 'self'`, OCTOCAT_ID)).toBe(1);
  });
});

describe('IDOR walk: every claim route as each account', () => {
  it('Bob and the owner never see or change Alice data through any route', async () => {
    const w = setup();
    const { alice, bob, ownerJar } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    const before = w.h.handle.sqlite.prepare('SELECT * FROM lookup_claim_report').all();
    for (const jar of [bob.jar, ownerJar]) {
      for (const route of CLAIM_API_ROUTES) {
        const [method, template] = route.split(' ') as [string, string];
        const path = template.replace(':year', String(YEAR));
        const res = method === 'GET' ? await w.h.get(path, jar) : await w.h.post(path, {}, jar);
        const text = await res.text();
        expect(text, route).not.toContain(slug);
        expect(text, route).not.toContain('octocat');
        expect(res.status, route).not.toBe(500);
      }
    }
    // The account routes next to the claim routes: each acts on the caller only. The owner's self-delete is refused
    // (nothing removed); Bob's deletes Bob. Alice's published page is public, so it is read and compared instead.
    const page = await (await w.h.get(`/api/u/${slug}`)).text();
    for (const jar of [bob.jar, ownerJar]) {
      for (const [path, body] of [
        ['/api/me/sessions/revoke-others', {}],
        ['/api/me/export', {}],
        ['/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION }],
      ] as const) {
        const res = await w.h.post(path, body, jar);
        const text = await res.text();
        expect(text, path).not.toContain(slug);
        expect(text, path).not.toContain('octocat');
        expect(res.status, path).not.toBe(500);
        if (path === '/api/me/delete' && jar === bob.jar) expect(res.status, path).toBe(200);
        if (path === '/api/me/delete' && jar === ownerJar) expect([400, 403], path).toContain(res.status);
      }
      const pub = await w.h.get(`/api/u/${slug}`, jar);
      expect(pub.status).toBe(200);
      expect(await pub.text()).toBe(page);
    }
    expect(w.h.handle.sqlite.prepare('SELECT * FROM lookup_claim_report').all()).toEqual(before);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_claim WHERE user_id = ?', alice.userId)).toBe(1);
    expect(count(w, 'SELECT count(*) AS n FROM "user" WHERE id = ?', alice.userId)).toBe(1);
    expect(count(w, 'SELECT count(*) AS n FROM "user" WHERE id = ?', bob.userId)).toBe(0);
    expect(count(w, `SELECT count(*) AS n FROM "user" WHERE role = 'owner'`)).toBe(1);
    expect(count(w, 'SELECT count(*) AS n FROM session WHERE user_id = ?', alice.userId)).toBeGreaterThan(0);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_block WHERE external_id = ?', OCTOCAT_ID)).toBe(0);
    expect((await w.h.get('/api/me/claim', alice.jar)).status).toBe(200);
    expect((await w.h.get(`/api/u/${slug}`)).status).toBe(200);
    // Without a session every claim route is 401.
    for (const route of CLAIM_API_ROUTES) {
      const [method, template] = route.split(' ') as [string, string];
      const path = template.replace(':year', String(YEAR));
      expect((method === 'GET' ? await w.h.get(path) : await w.h.post(path, {})).status, route).toBe(401);
    }
  });
});

describe('audit', () => {
  it('records each claim action against the own account, and refuses every change when the audit log cannot be written', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar);
    await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, alice.jar);
    w.http.answer(() => ({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: ownBody() }));
    expect((await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).status).toBe(200);
    await w.h.post('/api/me/lookup-block', {}, alice.jar);
    await w.h.post('/api/me/lookup-unblock', {}, alice.jar);
    await w.h.post('/api/me/unclaim', {}, alice.jar);
    const rows = w.h.handle.sqlite
      .prepare(`SELECT action, outcome, target_kind AS kind, target_id AS id, detail_json AS detail FROM audit_events WHERE action LIKE 'lookup.%' AND action != 'lookup.cold' AND outcome != 'started' ORDER BY ts, rowid`)
      .all() as { action: string; outcome: string; kind: string; id: string; detail: string | null }[];
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ['lookup.claim', 'ok'],
      ['lookup.publish', 'ok'],
      ['lookup.unpublish', 'ok'],
      ['lookup.refresh', 'ok'],
      ['lookup.self_block', 'ok'],
      ['lookup.self_unblock', 'ok'],
      ['lookup.unclaim', 'ok'],
    ]);
    expect(rows[0]).toMatchObject({ kind: 'user', id: alice.userId });
    expect(JSON.parse(rows[1]!.detail ?? '{}')).toEqual({ year: String(YEAR) });
    expect(rows[3]).toMatchObject({ kind: 'user', id: alice.userId });
    for (const r of rows) expect(r, r.action).toMatchObject({ kind: 'user', id: alice.userId });

    // Every claim route that changes something is refused, with nothing changed and no provider call, while the
    // audit log cannot be written. Alice holds a claim and a published page here, so each route has work to do.
    w.clock.t += 3600_000;
    w.http.answer(() => ({ bodyText: lookupUserBody() }));
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar);
    const snapshot = () => w.h.handle.sqlite.prepare('SELECT * FROM lookup_claim_report ORDER BY year').all();
    const before = { claims: count(w, 'SELECT count(*) AS n FROM lookup_claim'), reports: snapshot() };
    expect(before.claims).toBe(1);
    expect(before.reports).toEqual([expect.objectContaining({ source: 'lookup', slug: expect.any(String) })]);
    w.h.handle.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END");
    const sent = w.http.sent.length;
    const posts = CLAIM_API_ROUTES.filter((r) => r.startsWith('POST '));
    expect(posts.length).toBe(7);
    for (const route of posts) {
      const path = route.slice('POST '.length).replace(':year', String(YEAR));
      expect((await w.h.post(path, {}, alice.jar)).status, route).toBe(503);
    }
    expect(w.http.sent.length).toBe(sent);
    expect({ claims: count(w, 'SELECT count(*) AS n FROM lookup_claim'), reports: snapshot() }).toEqual(before);
    expect(count(w, 'SELECT count(*) AS n FROM lookup_block')).toBe(0);
  });
});

describe('page marker', () => {
  it('lists the configured providers by server label and the claims flag; noindex on /me and /u', async () => {
    const w = setup();
    const page = await w.h.get('/login');
    const html = await page.text();
    expect(html).toMatch(/<meta name="odw-sign-in" content="on" data-providers="[^"]+" data-claims="on" \/>/);
    expect(html).not.toContain('gh-client');
    for (const path of ['/me', '/me/settings', '/u/AAAAAAAAAAAAAAAAAAAAAA']) expect((await w.h.get(path)).headers.get('x-robots-tag'), path).toBe('noindex');
    w.h.close();
    world = undefined;
    const off = setup({ lookup: false });
    expect(await (await off.h.get('/login')).text()).toContain('data-claims="off"');
    for (const path of ['/me', '/me/settings']) expect((await off.h.get(path)).headers.get('x-robots-tag'), path).toBe('noindex');
    expect((await off.h.get('/u/AAAAAAAAAAAAAAAAAAAAAA')).headers.get('x-robots-tag')).toBeNull();
  });

  it('a published page carries link-preview meta with its card image; an unpublished, own-token or taken-down one gets the generic 404', async () => {
    const w = setup();
    const { alice } = await cast(w);
    await lookupAlice(w);
    await w.h.post('/api/me/claim', {}, alice.jar);
    const { slug } = (await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar)).json()) as { slug: string };
    const live = await w.h.get(`/u/${slug}`);
    expect(live.status).toBe(200);
    expect(live.headers.get('cache-control')).toBe('no-store');
    expect(live.headers.get('x-robots-tag')).toBe('noindex');
    const html = await live.text();
    expect(html).toContain(`<meta property="og:title" content="octocat · ${YEAR} · Open Developer Wrapped" />`);
    expect(html).toMatch(/<meta property="og:description" content="[\d,]+ GitHub contributions in 2026[^"]*from what GitHub shows publicly\./);
    expect(html).toMatch(new RegExp(`<meta property="og:url" content="https?://[^"]+/u/${slug}" />`));
    // The card image, only while the page is live (the generic 404 below carries none).
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(html).toMatch(new RegExp(`<meta property="og:image" content="https?://[^"]+/embed/u/${slug}/card.png" />`));
    // The web app shows /u only with the sign-in marker, so the page keeps it.
    expect(html).toContain('data-claims="on"');
    const generic = async () => {
      const res = await w.h.get(`/u/${slug}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const text = await res.text();
      expect(text).not.toContain('og:title');
      expect(text).not.toContain('og:image');
      expect(text).not.toContain('octocat');
      expect(text).toContain('data-claims="on"');
    };
    // Operator takedown.
    const key = { provider: P, instance: LOOKUP_PROVIDER.instance };
    createLookupStore(w.h.handle.sqlite).block(key, OCTOCAT_ID, 'operator', new Date().toISOString());
    await generic();
    w.h.handle.sqlite.prepare('DELETE FROM lookup_block').run();
    expect((await w.h.get(`/u/${slug}`)).status).toBe(200);
    // Unpublished.
    await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, alice.jar);
    await generic();
    // An own-token copy is never live, even under its old slug.
    w.h.handle.sqlite.prepare('UPDATE lookup_claim_report SET source = ?, slug = ?, published_at = ? WHERE user_id = ?').run('own_token', slug, new Date().toISOString(), alice.userId);
    await generic();
    expect((await w.h.get('/u/not-a-slug')).status).toBe(404);
  });

  it('serves the published card as PNG and SVG: allow-listed, public no-cache with an ETag, 404 once not live', async () => {
    const w = setup();
    const { alice, bob } = await cast(w);
    w.http.answer((login) => ({ bodyText: login === 'example-user' ? lookupUserBody('example-user', BOB_ID) : ownBody() }));
    await lookupAlice(w);
    expect((await w.h.get(`/api/lookup/${P}/example-user?year=${YEAR}`)).status).toBe(200);
    await w.h.post('/api/me/claim', {}, alice.jar);
    await w.h.post('/api/me/claim', {}, bob.jar);
    const publish = async (jar: typeof alice.jar) => ((await (await w.h.post(`/api/me/report/${YEAR}/publish`, {}, jar)).json()) as { slug: string }).slug;
    const a = await publish(alice.jar);
    const b = await publish(bob.jar);
    const embed = await w.h.get('/embed/not-a-real-slug/card.png');

    const png = await w.h.get(`/embed/u/${a}/card.png`);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(png.headers.get('cache-control')).toBe('public, no-cache');
    expect(png.headers.get('x-content-type-options')).toBe('nosniff');
    // CSP and CORP unchanged: the `/embed/` image policy, exactly as the share card's embed answers.
    expect(embed.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
    expect(png.headers.get('content-security-policy')).toBe(embed.headers.get('content-security-policy'));
    expect(png.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    const bytes = Buffer.from(await png.arrayBuffer());
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const etag = png.headers.get('etag')!;
    expect((await w.h.get(`/embed/u/${a}/card.png`, undefined, { 'if-none-match': etag })).status).toBe(304);
    expect((await w.h.get(`/embed/u/${a}/card.png?size=story&theme=night`)).status).toBe(200);
    expect((await w.h.get(`/embed/u/${a}/card.png?x=1`)).status).toBe(400);

    // IDOR: each slug draws only its own claim's stored copy (the PNG cache is shared and keyed per slug).
    const svgA = await (await w.h.get(`/embed/u/${a}/card.svg`)).text();
    const svgB = await (await w.h.get(`/embed/u/${b}/card.svg`)).text();
    expect(svgA).toContain('@octocat');
    expect(svgA).not.toContain('example-user');
    expect(svgB).toContain('@example-user');
    expect(svgB).not.toContain('@octocat');
    const pngB = Buffer.from(await (await w.h.get(`/embed/u/${b}/card.png`)).arrayBuffer());
    expect(pngB.equals(bytes)).toBe(false);
    // Allow-list: the stored copy's private count never reaches the card.
    const stored = JSON.parse((w.h.handle.sqlite.prepare('SELECT payload_json AS p FROM lookup_claim_report WHERE user_id = ?').get(alice.userId) as { p: string }).p) as { privateContributions: number };
    expect(stored.privateContributions).toBeGreaterThan(0);
    expect(svgA).not.toMatch(new RegExp(`>${stored.privateContributions}<`));
    // Also in the card's comma-grouped form, and the count is not a field of the card data at all.
    expect(svgA).not.toContain(`>${stored.privateContributions.toLocaleString('en-US')}<`);
    const card = lookupCardData(stored);
    expect(card).not.toBeNull();
    expect(Object.keys(card!).sort()).toEqual(
      ['activeDays', 'caveat', 'complete', 'counts', 'label', 'login', 'longestStreak', 'months', 'partial', 'providerName', 'repositories', 'total', 'year'],
    );
    expect(svgA).not.toMatch(/percentile|rank/i);

    // Every slug that is not live answers the same bytes as an unknown one.
    const unknown = await w.h.get('/embed/u/AAAAAAAAAAAAAAAAAAAAAA/card.png');
    expect(unknown.status).toBe(404);
    const notFound = await unknown.text();
    const gone = async (slug: string) => {
      for (const ext of ['png', 'svg']) {
        const res = await w.h.get(`/embed/u/${slug}/card.${ext}`, undefined, { 'if-none-match': etag });
        expect(res.status, ext).toBe(404);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.text()).toBe(notFound);
      }
    };
    createLookupStore(w.h.handle.sqlite).block({ provider: P, instance: LOOKUP_PROVIDER.instance }, OCTOCAT_ID, 'operator', new Date().toISOString());
    await gone(a);
    w.h.handle.sqlite.prepare('DELETE FROM lookup_block').run();
    expect((await w.h.get(`/embed/u/${a}/card.png`)).status).toBe(200);
    await w.h.post(`/api/me/report/${YEAR}/unpublish`, {}, alice.jar);
    await gone(a);
    w.h.handle.sqlite.prepare('UPDATE lookup_claim_report SET source = ?, slug = ?, published_at = ? WHERE user_id = ?').run('own_token', a, new Date().toISOString(), alice.userId);
    await gone(a);
    expect((await w.h.get(`/embed/u/${b}/card.png`)).status).toBe(200);
  });

  it('the card routes are absent with the flags off: /embed/u/* falls to the embed 404', async () => {
    const off = setup({ lookup: false });
    const res = await off.h.get('/embed/u/AAAAAAAAAAAAAAAAAAAAAA/card.png');
    expect(res.status).toBe(404);
    expect(off.h.app.routes.some((r) => r.path.startsWith('/embed/u'))).toBe(false);
  });

  it('is absent without OAuth sign-in (the self-host default)', async () => {
    const h = createLifecycleHarness({});
    try {
      expect(await (await h.get('/login')).text()).not.toContain('odw-sign-in');
      expect((await h.get('/me')).headers.get('x-robots-tag')).toBeNull();
    } finally {
      h.close();
    }
  });
});
