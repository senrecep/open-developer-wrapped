// P4: the Bitbucket Cloud own-token lane end to end through the application (MSW fake token endpoint, fake Bitbucket
// API client). Bitbucket sign-in is authorization code + PKCE with Basic client authentication and no `scope` param
// (the consumer's permissions); a token whose permissions are wider than account, repository and pullrequest (or not
// reported) creates no account. There is no lookup by username: the signed-in user's own report is generated in the
// background (202 + job id, polled), readable only by them, one job per account at a time, with every figure marked
// partial when the repository cap is hit, all four pull request states asked for, and 429 with or without Retry-After
// keeping nothing. Subjects are (provider, instance, account UUID): rename-safe, and a GitHub or GitLab id never
// resolves to a Bitbucket subject or the reverse. An own-token copy is never published (409), so no page or card. A
// user looping generate is rate limited before any job or audit row, and an unclaim or operator block during a job wins.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createLookupStore, setupState } from '@odw/db';
import { ALL_PULL_REQUEST_STATES as ALL_STATES, LOOKUP_PROVIDER as BB, LOOKUP_REPO_CAP, LOOKUP_REQUEST_CEILING, SIGN_IN_ENDPOINTS } from '@odw/provider-bitbucket';
import { LOOKUP_PROVIDER as GITHUB } from '@odw/provider-github';
import { createFetchHttpClient } from '@odw/provider-sdk';
import { http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit/audit-log.js';
import { runCli, type CliIo } from '../cli/run.js';
import { gitlabLookupAdapter } from '../lookup/adapters.js';
import { bitbucketLookupAdapter, BITBUCKET_PROVIDER_TIMEOUT_MS } from '../lookup/bitbucket-adapter.js';
import { createLookupService, OWN_BUSY_RETRY_SECONDS } from '../lookup/service.js';
import { OWN_REPORT_JOB_ROUTES } from '../http/access.js';
import { GENERATE_LIMIT_PER_MIN, ReportJobs } from '../http/report-jobs.js';
import { bitbucketSignInConfig, LOGIN_PROVIDER_IDS, loginTokenRefreshClients, socialProvidersConfig, SYNTHETIC_EMAIL_DOMAIN, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher, openOAuthToken, type Keyring } from '../secrets/index.js';
import { BB_EXAMPLE_UUID, BB_OTHER_UUID, BB_SCOPES_HEADER, fakeBitbucketHttp, type FakeBitbucketHttp } from '../test-support/fixtures/bitbucket-lookup.js';
import { fakeGitlabHttp } from '../test-support/fixtures/gitlab-lookup.js';
import { fakeLookupHttp, lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp } from '../test-support/fixtures/lookup.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';
import { systemClock } from './clock.js';
import { createLoginTokenReader, createLoginTokenSource } from './login-tokens.js';

const [GH, GL] = LOGIN_PROVIDER_IDS;
const YEAR = 2026;
const CLIENT_ID = 'bb-consumer-key';
const CLIENT_SECRET = ['bb', randomBytes(12).toString('hex')].join('-');

const oauth: FakeOAuthState = { identity: { id: 1, login: 'octocat', email: null, accessToken: 'x' }, tokenRequests: [] };
/** What the Bitbucket token endpoint answers next, and what it was sent. */
const bbToken = { next: 'unset', requests: [] as { authorization: string | null; body: URLSearchParams }[] };
const server = setupServer(
  ...oauthProviderHandlers(oauth),
  mswHttp.post(SIGN_IN_ENDPOINTS.tokenUrl, async ({ request }) => {
    bbToken.requests.push({ authorization: request.headers.get('authorization'), body: new URLSearchParams(await request.text()) });
    return MswResponse.json({ access_token: bbToken.next, token_type: 'bearer', scopes: 'account repository pullrequest', expires_in: 7200, refresh_token: `${bbToken.next}-refresh` });
  }),
);
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

const clients: LoginProviderClient[] = [
  { id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' },
  { id: GL, clientId: 'gl-client-id', clientSecret: 'gl-client-secret' },
];

interface World {
  h: LifecycleHarness;
  bb: FakeBitbucketHttp;
  /** The GitHub lane's fake provider (cold lookups and claim refreshes). */
  gh: FakeLookupHttp;
  clock: { t: number };
  keyring: Keyring;
}
let world: World | undefined;
afterEach(() => {
  world?.h.close();
  world = undefined;
});

/** `concurrency`: the lanes' shared gate size; own-token reads get a quarter of it (4: one own-token read at a time). */
async function setup(o: { bitbucket?: boolean; complete?: boolean; jobs?: ReportJobs; concurrency?: number; refresh?: boolean } = {}): Promise<World> {
  const on = o.bitbucket !== false;
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  const bb = fakeBitbucketHttp();
  const gh = fakeLookupHttp();
  const gate = o.concurrency !== undefined ? { concurrency: o.concurrency } : {};
  const clock = { t: Date.parse('2026-06-01T00:00:00.000Z') };
  const bitbucketLogin = on ? await bitbucketSignInConfig({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, signUp: true, http: bb }) : undefined;
  const refreshClients =
    o.refresh === true ? await loginTokenRefreshClients({ loginProviders: [], bitbucket: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, bitbucketJobMs: BITBUCKET_PROVIDER_TIMEOUT_MS }) : {};
  let refresher: ReturnType<typeof createLoginTokenSource> | undefined;
  const h = createLifecycleHarness({
    secure: true,
    auth: {
      socialProviders: socialProvidersConfig(clients, { signUp: true }),
      ...(bitbucketLogin !== undefined ? { genericOAuthProviders: [bitbucketLogin] } : {}),
      tokenCipher: oauthTokenCipher(keyring),
    },
    appDeps: (handle, logger) => {
      const reader = createLoginTokenReader({ sqlite: handle.sqlite, keyring, now: () => new Date() });
      refresher = createLoginTokenSource({
        sqlite: handle.sqlite,
        keyring,
        now: () => new Date(),
        http: createFetchHttpClient({ clock: systemClock, userAgent: 'odw-test', maxRetries: 0, timeoutMs: 5_000 }),
        clients: refreshClients,
        logger,
      });
      const base = {
        store: createLookupStore(handle.sqlite),
        turnstile: null,
        dailyLimit: 1000,
        clientHash: (k: string) => k,
        audit: createAuditLog({ sqlite: handle.sqlite, logger }),
        logger,
        now: () => new Date(clock.t),
      };
      const lookup = [
        createLookupService({ ...base, http: gh, token: SYNTHETIC_LOOKUP_TOKEN, limits: gate }),
        createLookupService({ ...base, adapter: gitlabLookupAdapter, http: fakeGitlabHttp(), token: null }),
      ];
      const ownLookup = on ? [createLookupService({ ...base, adapter: bitbucketLookupAdapter, http: bb, token: null, limits: { providerTimeoutMs: BITBUCKET_PROVIDER_TIMEOUT_MS, ...gate } })] : [];
      return {
        lookup,
        ...(ownLookup.length > 0 ? { ownLookup } : {}),
        ...(o.jobs !== undefined ? { reportJobs: o.jobs } : {}),
        readOwnToken: (userId: string, providerId: string) => reader.read(userId, providerId)?.accessToken ?? null,
        // F2: the bootstrap wiring, an expiring token refreshed through the provider client (MSW token endpoint).
        ...(o.refresh === true ? { readOwnToken: (userId: string, providerId: string) => refresher!.get(userId, providerId) } : {}),
      };
    },
  });
  await h.signIn();
  if (o.complete !== false) setupState.complete(h.handle.db, 'UTC');
  world = { h, bb, gh, clock, keyring };
  return world;
}

/** Starts a Bitbucket sign-in and follows the callback; the token endpoint answers `token`. */
async function bbCallback(h: LifecycleHarness, token: string) {
  bbToken.next = token;
  const start = await h.post('/api/auth/sign-in/social', { provider: BB.provider, callbackURL: '/me', errorCallbackURL: '/login' });
  if (start.status !== 200) return { start, authorize: null, cb: null };
  const authorize = new URL(((await start.json()) as { url: string }).url);
  const cb = await h.get(`/api/auth/callback/${BB.provider}?code=c&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`, jarFrom(start.headers.getSetCookie()));
  return { start, authorize, cb };
}

/** Signs in to Bitbucket as account `uuid`; returns the session cookie, the user id and the authorize URL. */
async function bbSignIn(w: World, uuid = BB_EXAMPLE_UUID, nickname = 'example-user', token = `bb-token-${randomBytes(6).toString('hex')}`) {
  w.bb.account(token, { uuid, nickname, scopes: BB_SCOPES_HEADER });
  const { authorize, cb } = await bbCallback(w.h, token);
  expect(cb!.status).toBe(302);
  expect(cb!.headers.get('location')).toBe('/me');
  const jar = jarFrom(cb!.headers.getSetCookie());
  const me = await w.h.get('/api/auth/get-session', jar);
  return { jar, token, userId: ((await me.json()) as { user: { id: string } }).user.id, authorize: authorize! };
}

async function ghSignIn(h: LifecycleHarness, id: number) {
  oauth.identity = { id, login: 'octocat', email: null, accessToken: `token-${GH}-${id}` };
  const start = await h.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/me', errorCallbackURL: '/login' });
  const authorize = new URL(((await start.json()) as { url: string }).url);
  const cb = await h.get(`/api/auth/callback/${GH}?code=c&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`, jarFrom(start.headers.getSetCookie()));
  const jar = jarFrom(cb.headers.getSetCookie());
  return { jar, userId: ((await (await h.get('/api/auth/get-session', jar)).json()) as { user: { id: string } }).user.id };
}

const generate = (w: World, jar: string, year = YEAR) => w.h.post(`/api/me/report/${year}/generate`, {}, jar);

/** Polls a job until it is no longer running. */
async function settle(w: World, jar: string, jobId: string): Promise<Record<string, any>> {
  for (let i = 0; i < 200; i++) {
    const res = await w.h.get(`/api/me/report-jobs/${jobId}`, jar);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    if (body['status'] !== 'running') return body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('job did not settle');
}

async function generated(w: World, jar: string, year = YEAR): Promise<Record<string, any>> {
  const res = await generate(w, jar, year);
  expect(res.status).toBe(202);
  const { jobId } = (await res.json()) as { jobId: string };
  return settle(w, jar, jobId);
}

const claimRow = (w: World, userId: string) => w.h.handle.sqlite.prepare('SELECT provider, instance, external_id AS id, login FROM lookup_claim WHERE user_id = ?').get(userId);
const accounts = (w: World) => w.h.handle.sqlite.prepare('SELECT provider_id AS p, account_id AS id FROM account WHERE provider_id = ?').all(BB.provider);
function linkAccount(w: World, userId: string, provider: string, accountId: string): void {
  const now = Date.now();
  w.h.handle.sqlite
    .prepare('INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`linked-${provider}-${accountId}`, accountId, provider, userId, now, now);
}

describe('Bitbucket sign-in', () => {
  it('authorization code + PKCE, no scope param, Basic client auth; the account is keyed by UUID with a synthetic email; the token is sealed', async () => {
    const w = await setup();
    bbToken.requests.length = 0;
    const alice = await bbSignIn(w);
    expect(`${alice.authorize.origin}${alice.authorize.pathname}`).toBe(SIGN_IN_ENDPOINTS.authorizationUrl);
    expect(alice.authorize.searchParams.get('scope') ?? '').toBe('');
    expect(alice.authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(alice.authorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const tokenReq = bbToken.requests.at(-1)!;
    expect(tokenReq.authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
    expect(tokenReq.body.get('code_verifier')).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
    expect(tokenReq.body.get('client_secret')).toBeNull();

    expect(accounts(w)).toEqual([{ p: BB.provider, id: BB_EXAMPLE_UUID }]);
    const user = w.h.handle.sqlite.prepare('SELECT email, email_verified AS v, role FROM "user" WHERE id = ?').get(alice.userId) as { email: string; v: number; role: string };
    expect(user.email.endsWith(`@${SYNTHETIC_EMAIL_DOMAIN}`)).toBe(true);
    expect(user).toMatchObject({ v: 0, role: 'user' });
    const stored = w.h.handle.sqlite.prepare('SELECT access_token AS a FROM account WHERE provider_id = ?').get(BB.provider) as { a: string };
    expect(stored.a).not.toContain(alice.token);
    // The profile read used the issued token as a Bearer header only.
    expect(w.bb.sent.map((r) => r.url.pathname)).toEqual(['/2.0/user']);
    expect(w.bb.sent[0]!.headers['authorization']).toBe(`Bearer ${alice.token}`);
    expect(w.h.logs.join('\n')).not.toContain(alice.token);

    // The sign-in marker lists Bitbucket; the lookup marker (lanes by username) does not.
    const html = await (await w.h.get('/login')).text();
    expect(html).toContain(`{&quot;id&quot;:&quot;${BB.provider}&quot;,&quot;name&quot;:&quot;Bitbucket&quot;}`);
    expect(html).toContain(`<meta name="odw-lookup" content="on" data-providers="${JSON.stringify([GITHUB.provider, GL]).replaceAll('"', '&quot;')}" />`);
  });

  it('a token with wider permissions, or none reported, creates no account; neither does a sign-in before setup', async () => {
    const w = await setup();
    for (const scopes of [`${BB_SCOPES_HEADER}, email`, 'account, repository:write, pullrequest', null]) {
      const token = `bb-wide-${randomBytes(4).toString('hex')}`;
      w.bb.account(token, { uuid: BB_EXAMPLE_UUID, nickname: 'example-user', scopes });
      const { cb } = await bbCallback(w.h, token);
      expect(cb!.status, String(scopes)).toBe(302);
      expect(cb!.headers.get('location'), String(scopes)).toMatch(/^(https?:\/\/[^/]+)?\/login\?error=/);
      expect(accounts(w)).toEqual([]);
      expect(w.h.logs.join('\n')).not.toContain(token);
    }
    w.h.close();
    world = undefined;
    const fresh = await setup({ complete: false });
    const { start } = await bbCallback(fresh.h, 'bb-early');
    expect(start.status).toBe(403);
    expect(fresh.bb.sent).toHaveLength(0);
  });

  it('signing in again after a nickname change is the same user (keyed by UUID, never by name)', async () => {
    const w = await setup();
    const a = await bbSignIn(w, BB_EXAMPLE_UUID, 'example-user');
    const b = await bbSignIn(w, BB_EXAMPLE_UUID, 'example-user-renamed');
    expect(b.userId).toBe(a.userId);
    expect(accounts(w)).toEqual([{ p: BB.provider, id: BB_EXAMPLE_UUID }]);
  });
});

describe('own report generation', () => {
  it('F2: a sign-in token expiring within the job window is refreshed (Basic client auth) before the job, which reads with the new token', async () => {
    const w = await setup({ refresh: true });
    const alice = await bbSignIn(w);
    // The sign-in stored the access token's expiry (expires_in 7200) next to the sealed refresh token.
    const signedIn = w.h.handle.sqlite
      .prepare('SELECT refresh_token AS r, access_token_expires_at AS exp FROM account WHERE user_id = ? AND provider_id = ?')
      .get(alice.userId, BB.provider) as { r: string; exp: number | null };
    expect(openOAuthToken(w.keyring, 'refresh_token', signedIn.r)).toBe(`${alice.token}-refresh`);
    expect(signedIn.exp).toBeGreaterThan(Date.now() + 7000_000);
    expect(signedIn.exp).toBeLessThanOrEqual(Date.now() + 7200_000);
    // Valid for one more minute: shorter than a report job.
    w.h.handle.sqlite.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ? AND provider_id = ?').run(Date.now() + 60_000, alice.userId, BB.provider);
    const fresh = `bb-token-${randomBytes(6).toString('hex')}`;
    w.bb.account(fresh, { uuid: BB_EXAMPLE_UUID, nickname: 'example-user', scopes: BB_SCOPES_HEADER });
    bbToken.next = fresh;
    bbToken.requests.length = 0;
    w.bb.sent.length = 0;

    const done = await generated(w, alice.jar);

    expect(done).toMatchObject({ status: 'done', source: 'own_token' });
    expect(bbToken.requests).toHaveLength(1);
    expect(bbToken.requests[0]!.body.get('grant_type')).toBe('refresh_token');
    expect(bbToken.requests[0]!.body.get('refresh_token')).toBe(`${alice.token}-refresh`);
    expect(bbToken.requests[0]!.authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
    expect(w.bb.sent.length).toBeGreaterThan(0);
    expect(w.bb.sent.every((r) => r.headers['authorization'] === `Bearer ${fresh}`)).toBe(true);
    const row = w.h.handle.sqlite.prepare('SELECT access_token AS a, refresh_token AS r FROM account WHERE user_id = ? AND provider_id = ?').get(alice.userId, BB.provider) as {
      a: string;
      r: string;
    };
    expect(openOAuthToken(w.keyring, 'access_token', row.a)).toBe(fresh);
    expect(openOAuthToken(w.keyring, 'refresh_token', row.r)).toBe(`${fresh}-refresh`);
    const logs = w.h.logs.join('\n');
    for (const secret of [alice.token, fresh, `${alice.token}-refresh`, `${fresh}-refresh`, CLIENT_SECRET]) expect(logs).not.toContain(secret);
  });

  it('202 + job id, polled to a stored own-token report with repository coverage; all four pull request states asked for', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    expect(await (await w.h.get('/api/me/claim', alice.jar)).json()).toMatchObject({ linked: false, claim: null, reports: [], ownLane: { generate: true }, years: { min: 2008, max: YEAR } });
    w.bb.sent.length = 0;
    const res = await generate(w, alice.jar);
    expect(res.status).toBe(202);
    const body = await res.text();
    expect(body).not.toContain(alice.token);
    const done = await settle(w, alice.jar, (JSON.parse(body) as { jobId: string }).jobId);
    expect(done).toMatchObject({ status: 'done', year: YEAR, source: 'own_token', publication: null });
    const report = done['report'] as Record<string, any>;
    expect(report).toMatchObject({
      providerName: 'Bitbucket',
      account: { login: 'example-user' },
      repoCoverage: { kind: 'repos', partial: false, repositoriesRead: 2, repositoriesTotal: 2, commitsLowerBound: true },
      // 2 of the 4 fixture commits per repository are this account's in 2026; one pull request per state per repository.
      providerCounts: { commits: { value: 4 }, pullRequests: { value: 8 } },
    });
    expect(report['unavailable']).toEqual(expect.arrayContaining(['contribution_calendar', 'reviews', 'issues']));
    expect(report['unavailable']).not.toContain('top_repositories');
    // Active days, the longest run and commits by month come from the counted commits (2026-03-02 and 03-03 in each
    // repository), never zeros beside a non-zero commit count; the repositories read are named with their commits.
    expect(report['contributions']).toMatchObject({ total: 4, activeDays: 2, longestStreak: 2, busiestDay: { date: '2026-03-02', count: 2 } });
    const byMonth = report['contributions']['byMonth'] as { month: string; count: number }[];
    expect(byMonth.reduce((sum, m) => sum + m.count, 0)).toBe(4);
    expect(byMonth.find((m) => m.month === '2026-03')).toEqual({ month: '2026-03', count: 4 });
    expect(report['topRepositories']).toEqual({
      items: [
        { name: 'example-workspace/alpha', commits: 2, language: null },
        { name: 'example-workspace/beta', commits: 2, language: null },
      ],
      lowerBound: true,
      repositoriesWithCommits: 2,
    });
    expect(JSON.stringify(done)).not.toMatch(/percentile|rank|"token"|accessToken|refreshToken|secret/i);
    const pulls = w.bb.sent.filter((r) => r.url.pathname.endsWith('/pullrequests'));
    expect(pulls).toHaveLength(2);
    for (const p of pulls) expect(p.url.searchParams.getAll('state')).toEqual(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']);
    expect(w.bb.sent.every((r) => r.method === 'GET' && r.headers['authorization'] === `Bearer ${alice.token}`)).toBe(true);

    // The first report creates the claim of (provider, instance, UUID); the stored copy is the user's own report.
    expect(claimRow(w, alice.userId)).toEqual({ provider: BB.provider, instance: BB.instance, id: BB_EXAMPLE_UUID, login: 'example-user' });
    // Each row of the claim state says which action it offers: this lane's copy is generated again, never refreshed.
    expect(((await (await w.h.get('/api/me/claim', alice.jar)).json()) as { reports: unknown[] }).reports).toEqual([expect.objectContaining({ year: YEAR, source: 'own_token', generate: true })]);
    expect(await (await w.h.get(`/api/me/report/${YEAR}`, alice.jar)).json()).toMatchObject({ source: 'own_token', report: { repoCoverage: { partial: false } } });
    expect(w.h.logs.join('\n')).not.toContain(alice.token);
    // Nothing reaches the public lookup cache.
    expect(w.h.handle.sqlite.prepare('SELECT count(*) AS n FROM lookup_snapshot').get()).toEqual({ n: 0 });
  });

  it(`more repositories than the cap (${LOOKUP_REPO_CAP}): every figure is partial, N of M repositories`, async () => {
    const w = await setup();
    w.bb.repos(Array.from({ length: LOOKUP_REPO_CAP + 5 }, (_, i) => `repo-${i}`));
    const alice = await bbSignIn(w);
    const done = await generated(w, alice.jar);
    expect(done['report']).toMatchObject({ repoCoverage: { partial: true, repositoriesRead: LOOKUP_REPO_CAP, repositoriesTotal: LOOKUP_REPO_CAP + 5, commitsLowerBound: true } });
    expect(w.bb.sent.filter((r) => r.url.pathname.endsWith('/commits'))).toHaveLength(LOOKUP_REPO_CAP);
  });

  it('jobs are the session user own: another user, the owner and an anonymous request get 404/401 for the job id', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    const bob = await bbSignIn(w, BB_OTHER_UUID, 'example-other');
    const { jobId } = (await (await generate(w, alice.jar)).json()) as { jobId: string };
    const ownerJar = await w.h.signInExisting().then((r) => jarFrom(r.headers.getSetCookie()));
    for (const jar of [bob.jar, ownerJar]) {
      const res = await w.h.get(`/api/me/report-jobs/${jobId}`, jar);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect((await w.h.get(`/api/me/report-jobs/${jobId}`)).status).toBe(401);
    expect((await w.h.post(`/api/me/report/${YEAR}/generate`, {})).status).toBe(401);
    // The owner has no Bitbucket subject: nothing to generate.
    expect(await (await generate(w, ownerJar)).json()).toEqual({ error: 'not_claimed' });
    await settle(w, alice.jar, jobId);
    // Still not readable once done; bob's own job is his.
    expect((await w.h.get(`/api/me/report-jobs/${jobId}`, bob.jar)).status).toBe(404);
    expect(claimRow(w, bob.userId)).toBeUndefined();
    expect((await w.h.get(`/api/me/report/${YEAR}`, bob.jar)).status).toBe(404);
    const bobDone = await generated(w, bob.jar);
    expect(bobDone).toMatchObject({ status: 'done', report: { account: { login: 'example-other' } } });
    expect(claimRow(w, bob.userId)).toMatchObject({ id: BB_OTHER_UUID });
  });

  it('a full job table answers 503 unavailable with Retry-After', async () => {
    const w = await setup({ jobs: new ReportJobs({ maxJobs: 0 }) });
    const alice = await bbSignIn(w);
    const res = await generate(w, alice.jar);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toEqual({ error: 'unavailable' });
  });

  it('one job per account: the same year joins it, another year answers 429 with Retry-After; a later job starts anew', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.bb.override((req) => (req.url.pathname === '/2.0/repositories' ? held.then(() => ({ bodyText: JSON.stringify({ values: [{ full_name: 'example-workspace/alpha', updated_on: '2026-05-01T00:00:00Z' }] }) })) : null));
    const first = (await (await generate(w, alice.jar)).json()) as { jobId: string };
    expect(await (await generate(w, alice.jar)).json()).toEqual(first);
    const other = await generate(w, alice.jar, YEAR - 1);
    expect(other.status).toBe(429);
    expect(other.headers.get('retry-after')).toBe('5');
    expect(await (await w.h.get(`/api/me/report-jobs/${first.jobId}`, alice.jar)).json()).toEqual({ status: 'running', year: YEAR });
    release();
    expect(await settle(w, alice.jar, first.jobId)).toMatchObject({ status: 'done' });
    expect(w.bb.sent.filter((r) => r.url.pathname === '/2.0/repositories')).toHaveLength(1);
    w.bb.override(null);
    w.clock.t += 3600_000;
    const next = (await (await generate(w, alice.jar, YEAR - 1)).json()) as { jobId: string };
    expect(next.jobId).not.toBe(first.jobId);
    expect(await settle(w, alice.jar, next.jobId)).toMatchObject({ status: 'done', year: YEAR - 1 });
  });

  it('429 with Retry-After and without (plain text) fails the job rate_limited and stores nothing; then the account cools down', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    w.bb.override((req) => (req.url.pathname.endsWith('/commits') ? { status: 429, headers: { 'retry-after': '120' }, bodyText: 'Rate limit exceeded' } : null));
    expect(await generated(w, alice.jar)).toEqual({ status: 'failed', year: YEAR, error: 'rate_limited', retryAfterSeconds: 120 });
    expect(claimRow(w, alice.userId)).toBeUndefined();
    // The cooldown answers without a provider request.
    const n = w.bb.sent.length;
    expect(await generated(w, alice.jar)).toMatchObject({ status: 'failed', error: 'rate_limited' });
    expect(w.bb.sent.length).toBe(n);

    w.clock.t += 3600_000;
    w.bb.override((req) => (req.url.pathname === '/2.0/repositories' ? { status: 429, headers: {}, bodyText: 'Rate limit exceeded' } : null));
    const bare = await generated(w, alice.jar);
    expect(bare).toMatchObject({ status: 'failed', error: 'rate_limited' });
    expect(Number.isInteger(bare['retryAfterSeconds']) && bare['retryAfterSeconds'] > 0).toBe(true);
    expect(claimRow(w, alice.userId)).toBeUndefined();
  });

  it('a revoked token asks to sign in again; a token now of another account is account_changed; nothing is stored', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    w.bb.override(() => ({ status: 401, bodyText: '{}' }));
    expect(await generated(w, alice.jar)).toEqual({ status: 'failed', year: YEAR, error: 'sign_in_again' });
    w.bb.override(null);
    w.clock.t += 3600_000;
    w.bb.account(alice.token, { uuid: BB_OTHER_UUID, nickname: 'example-other', scopes: BB_SCOPES_HEADER });
    w.bb.sent.length = 0;
    expect(await generated(w, alice.jar)).toEqual({ status: 'failed', year: YEAR, error: 'account_changed' });
    expect(claimRow(w, alice.userId)).toBeUndefined();
    // The token's account is read once, as the first request inside the request ceiling: no second GET /2.0/user
    // (no rename lookup) beyond it.
    expect(w.bb.sent.filter((r) => r.url.pathname === '/2.0/user')).toHaveLength(1);
    expect(w.bb.sent.length).toBeLessThanOrEqual(LOOKUP_REQUEST_CEILING);
  });

  it('rename-safe: a nickname change keeps the claim of the UUID and updates its login', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    await generated(w, alice.jar);
    w.bb.account(alice.token, { uuid: BB_EXAMPLE_UUID, nickname: 'example-user-renamed', scopes: BB_SCOPES_HEADER });
    w.clock.t += 3600_000;
    expect(await generated(w, alice.jar)).toMatchObject({ status: 'done', report: { account: { login: 'example-user-renamed' } } });
    expect(claimRow(w, alice.userId)).toEqual({ provider: BB.provider, instance: BB.instance, id: BB_EXAMPLE_UUID, login: 'example-user-renamed' });
  });

  it('an operator block of the account: 403, no provider request', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    createLookupStore(w.h.handle.sqlite).block(BB, BB_EXAMPLE_UUID, 'operator', new Date().toISOString());
    const n = w.bb.sent.length;
    const res = await generate(w, alice.jar);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'operator_block' });
    expect(w.bb.sent.length).toBe(n);
  });

  it('odw lookup block bitbucket:{uuid} (any spelling of the UUID) stops generate with 403 and no provider request; unblock lets it run again', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    const cli = async (argv: string[]) => {
      const out = new PassThrough();
      const chunks: string[] = [];
      out.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
      const env = { ODW_DATA_DIR: w.h.dataDir, APP_ENCRYPTION_KEY_FILE: join(w.h.dir, 'cli-unused.key') };
      const code = await runCli(argv, { stdin: Readable.from([]) as CliIo['stdin'], stdout: out, stderr: new PassThrough(), env, cwd: w.h.dir });
      return { code, stdout: chunks.join('') };
    };
    // Unbraced and upper-case, as an operator may copy it: stored in the lane's canonical form, so the block matches.
    expect(await cli(['lookup', 'block', `${BB.provider}:${BB_EXAMPLE_UUID.slice(1, -1).toUpperCase()}`, '--reason', 'operator'])).toMatchObject({ code: 0 });
    const n = w.bb.sent.length;
    const res = await generate(w, alice.jar);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'operator_block' });
    expect(w.bb.sent.length).toBe(n);
    expect((await cli(['lookup', 'list'])).stdout).toContain(`${BB.provider}\t${BB_EXAMPLE_UUID}\toperator\t`);
    expect(await cli(['lookup', 'unblock', `${BB.provider}:${BB_EXAMPLE_UUID}`])).toMatchObject({ code: 0 });
    expect(await generated(w, alice.jar)).toMatchObject({ status: 'done', report: { account: { login: 'example-user' } } });
  });

  it(`one user looping generate gets 429 after ${GENERATE_LIMIT_PER_MIN} a minute, with no job or audit row, and never locks out another user`, async () => {
    const w = await setup();
    const mallory = await bbSignIn(w);
    const bob = await bbSignIn(w, BB_OTHER_UUID, 'example-other');
    const auditRows = () => (w.h.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'lookup.generate'").get() as { n: number }).n;
    for (let i = 0; i < GENERATE_LIMIT_PER_MIN; i++) expect((await generate(w, mallory.jar)).status).toBe(202);
    const rows = auditRows();
    for (let i = 0; i < 20; i++) {
      const res = await generate(w, mallory.jar);
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: 'rate_limited' });
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(auditRows()).toBe(rows);
    expect(await generated(w, bob.jar)).toMatchObject({ status: 'done', report: { account: { login: 'example-other' } } });
  });

  it('an unclaim or an operator block while a job runs wins: the job fails and nothing is stored again', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    expect(await generated(w, alice.jar)).toMatchObject({ status: 'done' });
    const hold = () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const repos = { bodyText: JSON.stringify({ values: [{ full_name: 'example-workspace/alpha', updated_on: '2026-05-01T00:00:00Z' }] }) };
      w.bb.override((req) => (req.url.pathname === '/2.0/repositories' ? held.then(() => repos) : null));
      return release;
    };

    w.clock.t += 3600_000;
    let release = hold();
    const unclaimJob = (await (await generate(w, alice.jar)).json()) as { jobId: string };
    expect(await (await w.h.post('/api/me/unclaim', {}, alice.jar)).json()).toEqual({ unclaimed: true });
    release();
    expect(await settle(w, alice.jar, unclaimJob.jobId)).toEqual({ status: 'failed', year: YEAR, error: 'unclaimed' });
    expect(claimRow(w, alice.userId)).toBeUndefined();
    expect(w.h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_claim_report WHERE user_id = ?').get(alice.userId)).toEqual({ n: 0 });

    w.clock.t += 3600_000;
    release = hold();
    const blockJob = (await (await generate(w, alice.jar)).json()) as { jobId: string };
    createLookupStore(w.h.handle.sqlite).block(BB, BB_EXAMPLE_UUID, 'operator', new Date().toISOString());
    release();
    expect(await settle(w, alice.jar, blockJob.jobId)).toEqual({ status: 'failed', year: YEAR, error: 'operator_block' });
    expect(claimRow(w, alice.userId)).toBeUndefined();
  });

  it('an unlink of the Bitbucket sign-in account while a job runs wins: the job fails and nothing is stored', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const repos = { bodyText: JSON.stringify({ values: [{ full_name: 'example-workspace/alpha', updated_on: '2026-05-01T00:00:00Z' }] }) };
    w.bb.override((req) => (req.url.pathname === '/2.0/repositories' ? held.then(() => repos) : null));
    const job = (await (await generate(w, alice.jar)).json()) as { jobId: string };
    w.h.handle.sqlite.prepare('DELETE FROM account WHERE user_id = ? AND provider_id = ?').run(alice.userId, BB.provider);
    release();
    expect(await settle(w, alice.jar, job.jobId)).toEqual({ status: 'failed', year: YEAR, error: 'sign_in_again' });
    expect(claimRow(w, alice.userId)).toBeUndefined();
    expect(w.h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_claim_report WHERE user_id = ?').get(alice.userId)).toEqual({ n: 0 });
  });

  it('generate is audited first (lookup.generate, target the user id) and refused with 503 when the audit log cannot be written', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    expect(await generated(w, alice.jar)).toMatchObject({ status: 'done' });
    const rows = w.h.handle.sqlite.prepare("SELECT outcome, target_kind AS kind, target_id AS id, detail_json AS detail FROM audit_events WHERE action = 'lookup.generate'").all() as { outcome: string; kind: string; id: string; detail: string | null }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toMatchObject({ kind: 'user', id: alice.userId });
    expect(rows.map((r) => JSON.parse(r.detail ?? '{}'))).toContainEqual({ year: String(YEAR) });
    expect(JSON.stringify(rows)).not.toContain(BB_EXAMPLE_UUID);
    expect(JSON.stringify(rows)).not.toContain(alice.token);

    w.clock.t += 3600_000;
    const before = w.h.handle.sqlite.prepare('SELECT year, fetched_at FROM lookup_claim_report ORDER BY year').all();
    w.h.handle.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END");
    const n = w.bb.sent.length;
    expect((await generate(w, alice.jar)).status).toBe(503);
    expect(w.bb.sent.length).toBe(n);
    expect(w.h.handle.sqlite.prepare('SELECT year, fetched_at FROM lookup_claim_report ORDER BY year').all()).toEqual(before);
  });
});

/** Polls until `cond` holds (a request reached a fake provider); fails after about a second. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

const storedReports = (w: World, userId: string) =>
  (w.h.handle.sqlite.prepare('SELECT count(*) AS n FROM lookup_claim_report WHERE user_id = ?').get(userId) as { n: number }).n;

describe('a full own-token gate answers busy over HTTP', () => {
  it(`refresh: 503 {"error":"busy"} with Retry-After ${OWN_BUSY_RETRY_SECONDS}, no provider request, nothing stored`, async () => {
    expect(OWN_BUSY_RETRY_SECONDS).toBe(5);
    const w = await setup({ concurrency: 4 });
    const claimFor = (userId: string, id: number) =>
      w.h.handle.sqlite
        .prepare('INSERT INTO lookup_claim (user_id, provider, instance, external_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(userId, GITHUB.provider, GITHUB.instance, String(id), 'octocat', new Date().toISOString());
    const first = await ghSignIn(w.h, 4101);
    claimFor(first.userId, 4101);
    const second = await ghSignIn(w.h, 4102);
    claimFor(second.userId, 4102);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    w.gh.answer(async () => {
      await hold;
      return { bodyText: lookupUserBody('octocat', 4101) };
    });
    const sentBefore = w.gh.sent.length;
    const inFlight = w.h.post(`/api/me/report/${YEAR}/refresh`, {}, first.jar);
    try {
      // The first refresh holds the lane's only own-token slot.
      await until(() => w.gh.sent.length === sentBefore + 1);
      const busy = await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, second.jar);
      expect(busy.status).toBe(503);
      expect(busy.headers.get('retry-after')).toBe('5');
      expect(await busy.json()).toEqual({ error: 'busy', retryAfterSeconds: 5 });
      expect(w.gh.sent.length).toBe(sentBefore + 1);
      expect(storedReports(w, second.userId)).toBe(0);
    } finally {
      release();
    }
    expect((await inFlight).status).toBe(200);
    expect(storedReports(w, first.userId)).toBe(1);
  });

  it(`generate: the job fails busy with retryAfterSeconds ${OWN_BUSY_RETRY_SECONDS}, no provider request, nothing stored`, async () => {
    const w = await setup({ concurrency: 4 });
    // Both sign in before the hold: the sign-in reads the same fake provider.
    const alice = await bbSignIn(w);
    const bob = await bbSignIn(w, BB_OTHER_UUID, 'example-user-2');
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    w.bb.override(() => hold.then(() => ({ status: 503 })));
    const sentBefore = w.bb.sent.length;
    let aliceJob = '';
    try {
      const a = await generate(w, alice.jar);
      expect(a.status).toBe(202);
      aliceJob = ((await a.json()) as { jobId: string }).jobId;
      // Alice's job holds the lane's only own-token slot.
      await until(() => w.bb.sent.length > sentBefore);
      const held = w.bb.sent.length;
      const b = await generate(w, bob.jar);
      expect(b.status).toBe(202);
      const failed = await settle(w, bob.jar, ((await b.json()) as { jobId: string }).jobId);
      expect(failed).toEqual({ status: 'failed', year: YEAR, error: 'busy', retryAfterSeconds: 5 });
      expect(w.bb.sent.length).toBe(held);
      expect(storedReports(w, bob.userId)).toBe(0);
    } finally {
      release();
      w.bb.override(null);
    }
    expect((await settle(w, alice.jar, aliceJob))['status']).toBe('failed');
  });
});

describe('public surfaces: none for an own-token report', () => {
  it('publish answers 409 own_token_report; no /u page or card; no lookup by username; the export carries the claim', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    await generated(w, alice.jar);
    const pub = await w.h.post(`/api/me/report/${YEAR}/publish`, {}, alice.jar);
    expect(pub.status).toBe(409);
    expect(await pub.json()).toEqual({ error: 'own_token_report' });
    expect(w.h.handle.sqlite.prepare('SELECT count(*) AS n FROM lookup_claim_report WHERE slug IS NOT NULL').get()).toEqual({ n: 0 });
    // Even a slug forced onto the stored copy serves nothing: published() reads only lookup-sourced copies.
    w.h.handle.sqlite.prepare(`UPDATE lookup_claim_report SET slug = 'forced-slug-0123456789', published_at = ? WHERE user_id = ?`).run(new Date().toISOString(), alice.userId);
    for (const p of ['/api/u/forced-slug-0123456789', '/embed/u/forced-slug-0123456789/card.svg', '/embed/u/forced-slug-0123456789/card.png']) {
      expect((await w.h.get(p)).status, p).toBe(404);
    }
    // No username lookup route or client route for Bitbucket.
    expect((await w.h.get(`/api/lookup/${BB.provider}/example-user?year=${YEAR}`)).status).toBe(404);
    expect((await w.h.get(`/lookup/${BB.provider}/example.user`)).status).toBe(404);
    // The public-lane refresh does not serve the Bitbucket claim.
    const n = w.bb.sent.length;
    expect(await (await w.h.post(`/api/me/report/${YEAR}/refresh`, {}, alice.jar)).json()).toEqual({ error: 'not_claimed' });
    expect(w.bb.sent.length).toBe(n);

    const exp = (await (await w.h.post('/api/me/export', {}, alice.jar)).json()) as Record<string, any>;
    expect(exp).toMatchObject({ claim: { login: 'example-user', reports: [{ year: YEAR, source: 'own_token' }] } });
    expect(JSON.stringify(exp)).not.toContain(alice.token);
    expect(JSON.stringify(exp)).not.toMatch(/accessToken|refreshToken|"token"|secret|sealed/i);
  });
});

describe('cross-provider IDOR: subjects are (provider, instance, account id)', () => {
  it('a GitHub or GitLab account whose id equals a Bitbucket UUID never generates a Bitbucket report', async () => {
    const w = await setup();
    const gh = await ghSignIn(w.h, Number(OCTOCAT_ID));
    linkAccount(w, gh.userId, GH, BB_EXAMPLE_UUID);
    linkAccount(w, gh.userId, GL, BB_EXAMPLE_UUID);
    expect(((await (await w.h.get('/api/me/claim', gh.jar)).json()) as { ownLane: unknown }).ownLane).toBeNull();
    const res = await generate(w, gh.jar);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_claimed' });
    expect(w.bb.sent).toHaveLength(0);
  });

  it('a Bitbucket account id that is not a canonical UUID (a numeric GitHub id, an uncanonical UUID) is no subject', async () => {
    const w = await setup();
    const gh = await ghSignIn(w.h, Number(OCTOCAT_ID));
    for (const id of [OCTOCAT_ID, BB_EXAMPLE_UUID.toUpperCase(), BB_EXAMPLE_UUID.slice(1, -1)]) {
      w.h.handle.sqlite.prepare('DELETE FROM account WHERE provider_id = ?').run(BB.provider);
      linkAccount(w, gh.userId, BB.provider, id);
      expect(await (await generate(w, gh.jar)).json(), id).toEqual({ error: 'not_claimed' });
    }
    expect(w.bb.sent).toHaveLength(0);
  });

  it('a user holding a GitHub claim gets 409 claim_conflict for their Bitbucket account; a Bitbucket claim never answers a GitHub lookup', async () => {
    const w = await setup();
    const alice = await bbSignIn(w);
    w.h.handle.sqlite
      .prepare('INSERT INTO lookup_claim (user_id, provider, instance, external_id, login, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(alice.userId, GITHUB.provider, GITHUB.instance, OCTOCAT_ID, 'octocat', new Date().toISOString());
    const n = w.bb.sent.length;
    const res = await generate(w, alice.jar);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'claim_conflict' });
    expect(w.bb.sent.length).toBe(n);
    // The GitHub claim's row is refreshed, never generated again, though the session has a Bitbucket sign-in: the row's
    // action is keyed on the claim's lane, not the session.
    const at = new Date().toISOString();
    w.h.handle.sqlite
      .prepare('INSERT INTO lookup_claim_report (user_id, year, source, payload_json, etag, fetched_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(alice.userId, YEAR, 'lookup', '{}', '"e"', at, at);
    const state = (await (await w.h.get('/api/me/claim', alice.jar)).json()) as { ownLane: unknown; reports: unknown[] };
    expect(state.ownLane).toEqual({ generate: true });
    expect(state.reports).toEqual([expect.objectContaining({ year: YEAR, source: 'lookup', generate: false })]);
    w.h.handle.sqlite.prepare('DELETE FROM lookup_claim_report').run();

    w.h.handle.sqlite.prepare('DELETE FROM lookup_claim').run();
    await generated(w, alice.jar);
    // A GitHub user with the claim's display login gets nothing of it.
    const gh = await ghSignIn(w.h, Number(OCTOCAT_ID));
    expect((await w.h.get(`/api/me/report/${YEAR}`, gh.jar)).status).toBe(404);
    expect(await (await w.h.post('/api/me/claim', {}, gh.jar)).json()).toEqual({ error: 'no_report' });
  });
});

/**
 * The reports spec 35 (apps/web/e2e/35-bitbucket-own.spec.ts) shows are the job answers of this harness, stored as
 * JSON beside the spec: this checks the stored copies are still what the server answers. After a change of the lane or
 * the view model, write them again with ODW_WRITE_E2E_FIXTURES=1 and review the diff.
 */
describe('the e2e fixtures are real job answers', () => {
  const E2E_YEAR = 2025;
  const fixture = (name: string) => fileURLToPath(new URL(`../../../web/e2e/fixtures/${name}.json`, import.meta.url));
  const json = (v: unknown) => ({ status: 200, headers: {}, bodyText: JSON.stringify(v) });
  /** Activity of E2E_YEAR in each repository (`n`: its position in the list), the rest answered by the fake. */
  function activity(w: World): void {
    w.bb.override((req) => {
      const m = /^\/2\.0\/repositories\/example-workspace\/[a-z]+-(\d+)\/(pullrequests|commits)$/.exec(req.url.pathname);
      if (m === null) return null;
      const n = Number(m[1]);
      const day = (month: number, d: number) => `${E2E_YEAR}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}T10:00:00Z`;
      if (m[2] === 'pullrequests') {
        const asked = req.url.searchParams.getAll('state');
        return json({ values: ALL_STATES.filter((s) => asked.includes(s)).map((state, i) => ({ id: i + 1, state, created_on: day(1 + ((n + i) % 12), 4), author: { uuid: BB_EXAMPLE_UUID } })) });
      }
      // Newest first: a run of days in one month, a commit in a few other months, one of another author, and one of
      // the year before (outside the margin, so the walk ends).
      const dates: [string, string | null][] = [];
      for (let month = 12; month >= 1; month--) {
        if ((month + n) % 4 === 0) for (let d = 3 + (n % 3); d >= 1; d--) dates.push([day(month, 10 + d), BB_EXAMPLE_UUID]);
        else if ((month + n) % 3 === 0) dates.push([day(month, 1 + ((n * 7) % 27)), BB_EXAMPLE_UUID]);
        if (month === 6) dates.push([day(month, 20), BB_OTHER_UUID]);
      }
      dates.push([`${E2E_YEAR - 1}-10-01T10:00:00Z`, BB_EXAMPLE_UUID]);
      return json({ values: dates.map(([date, uuid], i) => ({ hash: `c${n}-${i}`, date, author: { raw: 'x', user: { uuid } } })) });
    });
  }

  for (const [name, repos] of [
    ['bitbucket-report-complete', 2],
    ['bitbucket-report-partial', LOOKUP_REPO_CAP + 5],
  ] as const) {
    it(`${name}.json: ${repos} repositories`, async () => {
      const w = await setup();
      w.bb.repos(Array.from({ length: repos }, (_, i) => `project-${String(i + 1).padStart(2, '0')}`));
      const alice = await bbSignIn(w);
      w.clock.t = Date.parse('2026-06-01T10:00:00.000Z');
      activity(w);
      const done = await generated(w, alice.jar, E2E_YEAR);
      expect(done).toMatchObject({ status: 'done', year: E2E_YEAR, source: 'own_token' });
      const report = done['report'] as Record<string, any>;
      // The figures spec 35 asserts: the coverage, and figures of commits that are all counted and not zero.
      expect(report['repoCoverage']).toMatchObject(repos === 2 ? { partial: false, repositoriesRead: 2, repositoriesTotal: 2 } : { partial: true, repositoriesRead: 20, repositoriesTotal: 25 });
      const commits = report['providerCounts']['commits']['value'] as number;
      expect(commits).toBeGreaterThan(0);
      expect(report['providerCounts']['pullRequests']['value']).toBeGreaterThan(0);
      expect(report['contributions']['total']).toBe(commits);
      expect((report['contributions']['byMonth'] as { count: number }[]).reduce((sum, m) => sum + m.count, 0)).toBe(commits);
      expect(report['contributions']['activeDays']).toBeGreaterThan(0);
      expect(report['contributions']['longestStreak']).toBeGreaterThan(1);
      expect((report['topRepositories']['items'] as { commits: number }[]).reduce((sum, r) => sum + r.commits, 0)).toBe(commits);
      expect(report['period']).toMatchObject({ complete: true });

      const path = fixture(name);
      if (process.env['ODW_WRITE_E2E_FIXTURES'] === '1') writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
      expect(existsSync(path), `${path} is missing: write it with ODW_WRITE_E2E_FIXTURES=1`).toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(report);
    });
  }
});

describe('P4 routes exist only with ODW_BITBUCKET_LOOKUP on', () => {
  it('adds exactly the own-report job routes; each refuses anonymous, GitHub-only and owner callers', async () => {
    const keys = (h: LifecycleHarness) => new Set(h.app.routes.map((r) => `${r.method} ${r.path}`));
    const off = keys((await setup({ bitbucket: false })).h);
    world!.h.close();
    world = undefined;
    const w = await setup();
    const on = keys(w.h);
    const added = [...on].filter((k) => !off.has(k) && !k.includes('/api/auth'));
    expect(added.sort()).toEqual([...OWN_REPORT_JOB_ROUTES].sort());
    for (const route of OWN_REPORT_JOB_ROUTES) expect(off.has(route), route).toBe(false);

    const gh = await ghSignIn(w.h, Number(OCTOCAT_ID));
    const ownerJar = await w.h.signInExisting().then((r) => jarFrom(r.headers.getSetCookie()));
    const call = (route: string, jar?: string) => {
      const [method, template] = route.split(' ') as [string, string];
      const path = template.replace(':year', String(YEAR)).replace(':jobId', 'A'.repeat(22));
      return method === 'GET' ? w.h.get(path, jar) : w.h.post(path, {}, jar);
    };
    for (const route of OWN_REPORT_JOB_ROUTES) {
      expect((await call(route)).status, `${route} anonymous`).toBe(401);
      const ghRes = await call(route, gh.jar);
      expect([404, 409], `${route} GitHub-only`).toContain(ghRes.status);
      const ownerRes = await call(route, ownerJar);
      expect([403, 404], `${route} owner`).toContain(ownerRes.status);
      expect(await ownerRes.json(), `${route} owner`).toEqual({ error: route.startsWith('POST') ? 'not_claimed' : 'not_found' });
    }
    expect(w.h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM lookup_claim_report').get()).toEqual({ n: 0 });
  });
});

describe('ODW_BITBUCKET_LOOKUP off', () => {
  it('no generate or job route, no ownLane field, no Bitbucket sign-in in the marker', async () => {
    const w = await setup({ bitbucket: false });
    const gh = await ghSignIn(w.h, Number(OCTOCAT_ID));
    expect((await generate(w, gh.jar)).status).toBe(404);
    expect((await w.h.get(`/api/me/report-jobs/${'A'.repeat(22)}`, gh.jar)).status).toBe(404);
    expect(await (await w.h.get('/api/me/claim', gh.jar)).json()).not.toHaveProperty('ownLane');
    expect(await (await w.h.get('/login')).text()).not.toContain(`&quot;${BB.provider}&quot;`);
    expect((await w.h.post('/api/auth/sign-in/social', { provider: BB.provider, callbackURL: '/me', errorCallbackURL: '/login' })).status).toBeGreaterThanOrEqual(400);
  });
});
