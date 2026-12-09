// OAuth sign-in hardening (P1.5-e): the full redirect flow against MSW fakes of both sign-in providers, through the
// real HTTP stack (allow-list, cookies) and Better Auth. Pins: `__Host-` state cookie, tokens sealed at rest (no
// plaintext in the database file or its WAL), no ID token stored, no implicit linking by email, never the owner role,
// and the ODW_PUBLIC_SIGNUP gate.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLoginTokenReader } from './login-tokens.js';
import { SETTING_KEYS, setupState } from '@odw/db';
import { createAdmin } from '../admin.js';
import { CONTENT_SECURITY_POLICY, HSTS, PERMISSIONS_POLICY } from '../http/security.js';
import { LOGIN_PROVIDER_IDS, socialProvidersConfig, syntheticLoginEmail, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher, parseOAuthTokenEnvelope, type Keyring } from '../secrets/index.js';
import { GITHUB_ID, GITLAB_ID, oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { ADMIN, createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';

const [GH, GL] = LOGIN_PROVIDER_IDS;
const state: FakeOAuthState = { identity: { id: 1, login: 'octocat', email: null, accessToken: 'x' }, tokenRequests: [] };
const server = setupServer(...oauthProviderHandlers(state));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

const clients: LoginProviderClient[] = [
  { id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' },
  { id: GL, clientId: 'gl-client-id', clientSecret: 'gl-client-secret' },
];

let h: LifecycleHarness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
  state.tokenRequests = [];
});

/**
 * OAuth sign-in needs an owner and a completed setup first; `owner: false` leaves the instance in setup (the test
 * creates the owner, or not, and completes setup with {@link completeSetup}).
 */
function harness(o: { signUp: boolean; secure?: boolean; owner?: boolean }): { h: LifecycleHarness; keyring: Keyring } {
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  h = createLifecycleHarness({
    secure: o.secure ?? true,
    auth: { socialProviders: socialProvidersConfig(clients, { signUp: o.signUp }), tokenCipher: oauthTokenCipher(keyring) },
  });
  if (o.owner !== false) seedOwner(h);
  return { h, keyring };
}

/** Inserts the owner row and, unless `complete: false`, marks setup complete (OAuth sign-in needs both). */
function seedOwner(hh: LifecycleHarness, o: { complete?: boolean } = {}): void {
  const now = Date.now();
  hh.handle.sqlite
    .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
    .run('seeded-owner', 'Owner', 'owner@example.com', now, now, 'owner');
  if (o.complete !== false) completeSetup(hh);
}

/** Marks setup complete, as POST /api/setup/complete does for the owner. */
function completeSetup(hh: LifecycleHarness): void {
  setupState.complete(hh.handle.db, 'UTC');
}

const countOf = (hh: LifecycleHarness, table: string) => (hh.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Starts the flow and follows the provider back to the callback, as a browser would. */
async function signInWith(hh: LifecycleHarness, provider: string, body: Record<string, unknown> = {}) {
  const start = await hh.post('/api/auth/sign-in/social', { provider, callbackURL: '/', errorCallbackURL: '/login', ...body });
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const stateParam = new URL(url).searchParams.get('state');
  expect(stateParam).toBeTruthy();
  const callback = await hh.get(`/api/auth/callback/${provider}?code=fake-code&state=${encodeURIComponent(stateParam!)}`, jarFrom(start.headers.getSetCookie()));
  return { start, url: new URL(url), callback };
}

function accountsOf(hh: LifecycleHarness) {
  return hh.handle.sqlite
    .prepare('SELECT a.provider_id AS providerId, a.user_id AS userId, a.access_token AS accessToken, a.refresh_token AS refreshToken, a.id_token AS idToken, u.email, u.role FROM account a JOIN "user" u ON u.id = a.user_id ORDER BY a.created_at')
    .all() as Array<{ providerId: string; userId: string; accessToken: string | null; refreshToken: string | null; idToken: string | null; email: string; role: string }>;
}

describe('OAuth sign-in: cookies and scopes', () => {
  it('sets the state cookie as __Host- (Secure, Path=/, no Domain, HttpOnly) and asks only for read:user with PKCE', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' });
    expect(start.status).toBe(200);
    const cookies = start.headers.getSetCookie();
    const stateCookie = cookies.find((c) => c.startsWith('__Host-odw.state='));
    expect(stateCookie).toBeDefined();
    expect(stateCookie).toMatch(/;\s*Secure/i);
    expect(stateCookie).toMatch(/;\s*Path=\//i);
    expect(stateCookie).toMatch(/;\s*HttpOnly/i);
    expect(stateCookie).not.toMatch(/Domain=/i);
    // Every cookie this flow sets carries the prefix: none falls back to an unprefixed or better-auth name.
    for (const c of cookies) expect(c.startsWith('__Host-odw.')).toBe(true);
    const { url } = (await start.json()) as { url: string };
    const u = new URL(url);
    expect(u.searchParams.get('scope')).toBe('read:user');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('asks gitlab.com for read_user openid profile', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GL, callbackURL: '/' });
    const u = new URL(((await start.json()) as { url: string }).url);
    expect(u.origin).toBe(`https://${GITLAB_ID}.com`);
    expect(u.searchParams.get('scope')).toBe('read_user openid profile');
  });

  it('refuses ID token sign-in and every token/account endpoint over HTTP', async () => {
    const { h: hh } = harness({ signUp: true });
    const idToken = await hh.post('/api/auth/sign-in/social', { provider: GL, idToken: { token: 'header.payload.sig' } });
    expect(idToken.status).toBe(400);
    for (const path of ['/get-access-token', '/refresh-token', '/list-accounts', '/account-info', '/link-social', '/unlink-account']) {
      expect((await hh.post(`/api/auth${path}`, { providerId: GH })).status).toBe(404);
      expect((await hh.get(`/api/auth${path}`)).status).toBe(404);
    }
    expect((await hh.get('/api/auth/callback/unknown-provider?code=a&state=b')).status).toBe(404);
  });

  it('accepts only the allow-listed body keys: extra scopes and other options are refused, scopes stay exact', async () => {
    const { h: hh } = harness({ signUp: true });
    // Eight requests in all: the route allows ten per minute per client.
    for (const extra of [{ scopes: ['repo', 'admin:org'] }, { loginHint: 'octocat' }, { additionalData: { a: 1 } }, { unknown: 1 }]) {
      const r = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    for (const body of ['[]', 'null']) {
      expect((await hh.post('/api/auth/sign-in/social', body)).status, body).toBe(400);
    }
    expect(hh.handle.sqlite.prepare('SELECT count(*) AS n FROM verification').get()).toEqual({ n: 0 });
    // Every accepted key at once still yields exactly the configured scopes.
    for (const [provider, scope] of [
      [GH, 'read:user'],
      [GL, 'read_user openid profile'],
    ] as const) {
      const r = await hh.post('/api/auth/sign-in/social', { provider, callbackURL: '/', errorCallbackURL: '/login', newUserCallbackURL: '/', disableRedirect: true });
      expect(r.status).toBe(200);
      expect(new URL(((await r.json()) as { url: string }).url).searchParams.get('scope')).toBe(scope);
    }
  });

  it('serves no OAuth route at all when no sign-in provider is configured (v1.2.5 behaviour)', async () => {
    h = createLifecycleHarness({ secure: true });
    expect((await h.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' })).status).toBe(404);
    expect((await h.get(`/api/auth/callback/${GH}?code=a&state=b`)).status).toBe(404);
  });
});

describe('OAuth sign-in: token storage', () => {
  it('stores the tokens sealed (no plaintext in the database file or WAL), drops the ID token, and reads them back server-side', async () => {
    const { h: hh, keyring } = harness({ signUp: true });
    const access = `glpat-access-${randomBytes(12).toString('hex')}`;
    const refresh = `glrt-refresh-${randomBytes(12).toString('hex')}`;
    const idToken = `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI0MiJ9.${randomBytes(12).toString('hex')}`;
    state.identity = { id: 42, login: 'octocat', email: 'octocat@example.com', accessToken: access, refreshToken: refresh, idToken };
    const { callback } = await signInWith(hh, GL);
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/');
    // The token request carried the PKCE verifier.
    expect(state.tokenRequests[0]?.get('code_verifier')).toBeTruthy();
    // No provider token in any cookie.
    for (const c of callback.headers.getSetCookie()) {
      expect(c).not.toContain(access);
      expect(c).not.toContain(refresh);
    }

    const [row] = accountsOf(hh);
    expect(row?.providerId).toBe(GL);
    expect(row?.idToken).toBeNull();
    expect(parseOAuthTokenEnvelope(row!.accessToken!)?.keyId).toBe(keyring.active.keyId);
    expect(parseOAuthTokenEnvelope(row!.refreshToken!)?.keyId).toBe(keyring.active.keyId);

    const dbFile = join(hh.dataDir, 'odw.db');
    for (const file of [dbFile, `${dbFile}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const secret of [access, refresh, idToken]) expect(bytes.includes(Buffer.from(secret))).toBe(false);
    }

    const reader = createLoginTokenReader({ sqlite: hh.handle.sqlite, keyring, now: () => new Date('2026-07-01T00:00:00Z') });
    expect(reader.read(row!.userId, GL)).toEqual({ accessToken: access, refreshToken: refresh });
    const used = hh.handle.sqlite.prepare('SELECT token_last_used_at AS t FROM account WHERE user_id = ?').get(row!.userId) as { t: number };
    expect(used.t).toBe(Date.parse('2026-07-01T00:00:00Z'));
    expect(() =>
      createLoginTokenReader({ sqlite: hh.handle.sqlite, keyring: createKeyring(new MasterKey(randomBytes(32), 'file', null)), now: () => new Date() }).read(row!.userId, GL),
    ).toThrow();
  });
});

describe('OAuth sign-in: before the owner exists', () => {
  it('creates no user while setup is pending, so the setup token still creates the owner afterwards', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    state.identity = { id: 3, login: 'octocat', email: null, accessToken: 'gho_too-early' };
    // The start is refused: no state row, no cookie.
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' });
    expect(start.status).toBe(403);
    expect(start.headers.getSetCookie()).toEqual([]);
    expect(hh.handle.sqlite.prepare('SELECT count(*) AS n FROM verification').get()).toEqual({ n: 0 });

    // Backstop: a state minted while an owner existed (e.g. just before an instance wipe) reaches the callback after.
    seedOwner(hh);
    const minted = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
    expect(minted.status).toBe(200);
    hh.handle.sqlite.prepare('DELETE FROM "user"').run();
    hh.handle.sqlite.prepare('DELETE FROM app_settings WHERE key = ?').run(SETTING_KEYS.setupComplete);
    const st = new URL(((await minted.json()) as { url: string }).url).searchParams.get('state')!;
    const cb = await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(minted.headers.getSetCookie()));
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('location')!, hh.origin);
    expect(back.pathname).toBe('/login');
    // The code the web sign-in screen maps to its setup message (apps/web/src/me/model.ts SIGN_IN_ERRORS).
    expect(back.searchParams.get('error')).toBe('OWNER_SETUP_PENDING');
    expect(cb.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(false);
    for (const table of ['"user"', 'account', 'session']) {
      expect(hh.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }

    const status = (await (await hh.get('/api/setup/status')).json()) as { adminExists: boolean };
    expect(status.adminExists).toBe(false);
    await hh.signIn();
    expect(hh.handle.sqlite.prepare('SELECT role FROM "user"').all()).toEqual([{ role: 'owner' }]);
  });

  it('a stray public user row does not count as the owner: setup status and the setup route still create one, the CLI then refuses a second', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    const now = Date.now();
    hh.handle.sqlite
      .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run('stray-user', 'octocat', syntheticLoginEmail(GH, 4), now, now, 'user');
    expect(((await (await hh.get('/api/setup/status')).json()) as { adminExists: boolean }).adminExists).toBe(false);
    // POST /api/setup/admin with the setup token answers 201 (signIn() throws on anything else), not 409 admin_exists.
    await hh.signIn();
    const roles = hh.handle.sqlite.prepare('SELECT role, count(*) AS n FROM "user" GROUP BY role ORDER BY role').all();
    expect(roles).toEqual([
      { role: 'owner', n: 1 },
      { role: 'user', n: 1 },
    ]);
    // The CLI path counts owners the same way: a second owner is refused.
    expect(await createAdmin(hh.handle, { name: 'Other', email: 'other@example.com', password: 'correct horse battery staple' })).toEqual({ status: 'exists' });
    expect(((await (await hh.get('/api/setup/status')).json()) as { adminExists: boolean }).adminExists).toBe(true);
  });

  it('refuses the start while the owner exists but setup is not complete: 403, no cookie, no state row', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    seedOwner(hh, { complete: false });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' });
    expect(start.status).toBe(403);
    expect(((await start.json()) as { code?: string }).code).toBe('OWNER_SETUP_PENDING');
    expect(start.headers.getSetCookie()).toEqual([]);
    expect(countOf(hh, 'verification')).toBe(0);
    // Control: the same start succeeds once setup is complete.
    completeSetup(hh);
    expect((await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' })).status).toBe(200);
  });

  it('backstop: a state minted while setup was complete creates no user, account or session once setup is pending again', async () => {
    const { h: hh } = harness({ signUp: true });
    state.identity = { id: 6, login: 'octocat', email: null, accessToken: 'gho_setup-pending' };
    const minted = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
    expect(minted.status).toBe(200);
    hh.handle.sqlite.prepare('DELETE FROM app_settings WHERE key = ?').run(SETTING_KEYS.setupComplete);
    expect(setupState.get(hh.handle.db).setupComplete).toBe(false);
    const st = new URL(((await minted.json()) as { url: string }).url).searchParams.get('state')!;
    const cb = await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(minted.headers.getSetCookie()));
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('location')!, hh.origin);
    expect(back.pathname).toBe('/login');
    // The code the web sign-in screen maps to its setup message (apps/web/src/me/model.ts SIGN_IN_ERRORS).
    expect(back.searchParams.get('error')).toBe('OWNER_SETUP_PENDING');
    expect(cb.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(false);
    // Only the seeded owner remains.
    expect(countOf(hh, '"user"')).toBe(1);
    expect(countOf(hh, 'account')).toBe(0);
    expect(countOf(hh, 'session')).toBe(0);
  });
});

describe('OAuth sign-in: identities, roles and sign-up', () => {
  it('never links to the owner by email: a profile with the owner email becomes a separate user, never owner', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    await hh.signIn();
    completeSetup(hh);
    state.identity = { id: 7, login: 'octocat', email: ADMIN.email, accessToken: 'gho_owner-lookalike' };
    const { callback } = await signInWith(hh, GH);
    expect(callback.status).toBe(302);
    const accounts = accountsOf(hh);
    const owner = accounts.find((a) => a.providerId === 'credential');
    const oauth = accounts.find((a) => a.providerId === GH);
    expect(oauth).toBeDefined();
    expect(oauth!.userId).not.toBe(owner!.userId);
    expect(oauth!.role).toBe('user');
    expect(oauth!.email).toBe(syntheticLoginEmail(GH, 7));
    // The owner still has only the password account.
    expect(accounts.filter((a) => a.userId === owner!.userId).map((a) => a.providerId)).toEqual(['credential']);
    const roles = hh.handle.sqlite.prepare('SELECT role, count(*) AS n FROM "user" GROUP BY role ORDER BY role').all();
    expect(roles).toEqual([
      { role: 'owner', n: 1 },
      { role: 'user', n: 1 },
    ]);
  });

  it('signs in with a hidden provider email (synthetic address, unverified)', async () => {
    const { h: hh } = harness({ signUp: true });
    state.identity = { id: 9, login: 'octocat', email: null, accessToken: 'gho_hidden-email' };
    const { callback } = await signInWith(hh, GH);
    expect(callback.headers.get('location')).toBe('/');
    const u = hh.handle.sqlite.prepare(`SELECT email, email_verified AS v, image FROM "user" WHERE role = 'user'`).get() as { email: string; v: number; image: string | null };
    expect(u).toEqual({ email: syntheticLoginEmail(GH, 9), v: 0, image: null });
  });

  it('with ODW_PUBLIC_SIGNUP=off refuses a new user (even when sign-up is requested) and lets an existing one sign in', async () => {
    const { h: hh } = harness({ signUp: false });
    state.identity = { id: 11, login: 'octocat', email: null, accessToken: 'gho_new-user' };
    // `requestSignUp` is not an accepted option at all (body allow-list).
    expect((await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', requestSignUp: true })).status).toBe(400);
    const refused = await signInWith(hh, GH);
    expect(refused.callback.status).toBe(302);
    const location = new URL(refused.callback.headers.get('location')!, hh.origin);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBe('signup_disabled');
    expect(hh.handle.sqlite.prepare(`SELECT count(*) AS n FROM "user" WHERE role = 'user'`).get()).toEqual({ n: 0 });

    // An existing OAuth user (created while sign-up was on) still signs in.
    const now = Date.now();
    hh.handle.sqlite
      .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run('existing-user', 'octocat', syntheticLoginEmail(GH, 11), now, now, 'user');
    hh.handle.sqlite
      .prepare('INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('existing-account', '11', GH, 'existing-user', now, now);
    const ok = await signInWith(hh, GH);
    expect(ok.callback.headers.get('location')).toBe('/');
    expect(ok.callback.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(true);
  });

  it('keeps one account per provider identity across repeated sign-ins (UNIQUE provider_id, account_id), with the new tokens sealed', async () => {
    const { h: hh, keyring } = harness({ signUp: true });
    state.identity = { id: 5, login: 'octocat', email: null, accessToken: 'gho_first' };
    await signInWith(hh, GH);
    const access = `gho_second-${randomBytes(12).toString('hex')}`;
    const refresh = `ghr_second-${randomBytes(12).toString('hex')}`;
    const idToken = `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI1In0.${randomBytes(12).toString('hex')}`;
    state.identity = { ...state.identity, accessToken: access, refreshToken: refresh, idToken };
    await signInWith(hh, GH);
    const rows = accountsOf(hh).filter((a) => a.providerId === GH);
    expect(rows).toHaveLength(1);
    // The update path of a repeated sign-in seals the new tokens too and still drops the ID token.
    const [row] = rows;
    expect(row?.idToken).toBeNull();
    expect(parseOAuthTokenEnvelope(row!.accessToken!)?.keyId).toBe(keyring.active.keyId);
    expect(parseOAuthTokenEnvelope(row!.refreshToken!)?.keyId).toBe(keyring.active.keyId);
    const dbFile = join(hh.dataDir, 'odw.db');
    for (const file of [dbFile, `${dbFile}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const secret of [access, refresh, idToken]) expect(bytes.includes(Buffer.from(secret))).toBe(false);
    }
    const reader = createLoginTokenReader({ sqlite: hh.handle.sqlite, keyring, now: () => new Date('2026-07-01T00:00:00Z') });
    expect(reader.read(row!.userId, GH)).toEqual({ accessToken: access, refreshToken: refresh });
  });
});

it('fixture ids match the registered sign-in providers', () => {
  expect([GH, GL]).toEqual([GITHUB_ID, GITLAB_ID]);
});

describe('OAuth sign-in: security headers (P1.5-e)', () => {
  function expectHeaders(res: Response, label: string) {
    expect(res.headers.get('content-security-policy'), label).toBe(CONTENT_SECURITY_POLICY);
    expect(res.headers.get('x-content-type-options'), label).toBe('nosniff');
    expect(res.headers.get('referrer-policy'), label).toBe('no-referrer');
    expect(res.headers.get('x-frame-options'), label).toBe('DENY');
    expect(res.headers.get('permissions-policy'), label).toBe(PERMISSIONS_POLICY);
    expect(res.headers.get('strict-transport-security'), label).toBe(HSTS);
  }

  it('the sign-in start, the provider callback redirect, the app HTML and the API all carry CSP and the security headers', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    await hh.signIn();
    completeSetup(hh);
    state.identity = { id: 7, login: 'octocat', email: null, accessToken: 'csp-token' };
    const { start, callback } = await signInWith(hh, GH);
    expectHeaders(start, 'POST /api/auth/sign-in/social');
    // The redirect still works under the policy: a 302 back into the app with a session cookie.
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get('location')!, hh.origin).origin).toBe(hh.origin);
    expect(callback.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(true);
    expectHeaders(callback, 'GET /api/auth/callback');
    const html = await hh.get('/login');
    expect(html.headers.get('content-type') ?? '').toContain('text/html');
    expectHeaders(html, 'GET /login');
    expectHeaders(await hh.get('/api/me'), 'GET /api/me');
  });
});

describe('OAuth sign-in: audit rows of the provider callback', () => {
  const loginRows = (hh: LifecycleHarness) =>
    hh.handle.sqlite.prepare("SELECT outcome, actor_kind AS actorKind, detail_json AS detail FROM audit_events WHERE action = 'auth.login' ORDER BY ts, id").all() as Array<{
      outcome: string;
      actorKind: string;
      detail: string | null;
    }>;
  const stateRows = (hh: LifecycleHarness) => (hh.handle.sqlite.prepare("SELECT count(*) AS n FROM verification WHERE identifier LIKE 'auth-state:%'").get() as { n: number }).n;

  it('writes no row for anonymous callbacks without a state the server issued (no state, bogus state, bogus cookie)', async () => {
    const { h: hh } = harness({ signUp: true });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await hh.get(`/api/auth/callback/${GH}?code=fake-code`)).status);
      statuses.push((await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=bogus-${i}`)).status);
      statuses.push((await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=bogus-${i}`, `__Host-odw.state=bogus-${i}.c2lnbmF0dXJl`)).status);
      statuses.push((await hh.get(`/api/auth/callback/${GL}?state=&error=access_denied`, 'odw.state=x')).status);
    }
    expect(statuses).toHaveLength(20);
    for (const s of statuses) expect(s).toBeLessThan(500);
    expect(loginRows(hh)).toEqual([]);
    // One rate-limited warning for the burst, without the state values or the client address.
    const warnings = hh.logs.filter((l) => l.includes('auth.callback_unaudited'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('bogus');
    expect(warnings[0]).not.toContain(hh.peer);
  });

  it('writes exactly one ok row for a real sign-in, and consumes the state', async () => {
    const { h: hh } = harness({ signUp: true });
    state.identity = { id: 21, login: 'octocat', email: null, accessToken: 'gho_audited' };
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
    // Better Auth's database state strategy: one `auth-state:<state>` row per started sign-in.
    const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
    expect(hh.handle.sqlite.prepare('SELECT identifier FROM verification').all()).toEqual([{ identifier: `auth-state:${st}` }]);
    const cb = await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
    expect(cb.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(true);
    const rows = loginRows(hh);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', actorKind: 'user' });
    expect(JSON.parse(rows[0]!.detail!)).toEqual({ method: 'oauth' });
    expect(stateRows(hh)).toBe(0);
  });

  it('audits a real sign-in whose state cookie only Better Auth can parse (cookie parser differential)', async () => {
    const { h: hh } = harness({ signUp: true });
    state.identity = { id: 23, login: 'octocat', email: null, accessToken: 'gho_malformed' };
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
    const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
    // `"<value>x`: Better Auth's cookie parser drops the first and the last character of a value that starts with a
    // quote and so reads the real value; Hono's parser rejects it (a lone quote is not a valid cookie value).
    const jar = jarFrom(start.headers.getSetCookie());
    const malformed = jar.replace(/__Host-odw\.state=([^;]*)/, (_m, v: string) => `__Host-odw.state="${v}x`);
    expect(malformed).not.toBe(jar);
    const cb = await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, malformed);
    expect(cb.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(true);
    const rows = loginRows(hh);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', actorKind: 'user' });
    expect(stateRows(hh)).toBe(0);
  });

  it('writes exactly one denied row when sign-up is off and the identity is unknown', async () => {
    const { h: hh } = harness({ signUp: false });
    state.identity = { id: 22, login: 'octocat', email: null, accessToken: 'gho_denied' };
    const refused = await signInWith(hh, GH);
    expect(new URL(refused.callback.headers.get('location')!, hh.origin).searchParams.get('error')).toBe('signup_disabled');
    const rows = loginRows(hh);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'denied', actorKind: 'anonymous' });
    expect(JSON.parse(rows[0]!.detail!)).toEqual({ method: 'oauth' });
  });

  it('fails closed with 503 audit_unavailable when the state row cannot be looked up', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' });
    const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
    hh.handle.sqlite.exec('ALTER TABLE verification RENAME TO verification_unavailable');
    const cb = await hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
    expect(cb.status).toBe(503);
    expect(await cb.json()).toEqual({ error: 'audit_unavailable' });
    expect(countOf(hh, 'session')).toBe(0);
  });

  it('one issued state yields at most one row, even replayed with a tampered cookie (parallel and sequential)', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
    const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
    // The state cookie is `<state>.<signature>`: a changed signature fails Better Auth's cookie check, which runs
    // after its state row lookup and before it deletes the row.
    const jar = jarFrom(start.headers.getSetCookie());
    const tampered = jar.replace(/(__Host-odw\.state=[^;]*?)(.)(;|$)/, (_m, head: string, last: string, tail: string) => `${head}${last === 'A' ? 'B' : 'A'}${tail}`);
    expect(tampered).not.toBe(jar);
    const url = `/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`;
    const parallel = await Promise.all(Array.from({ length: 10 }, () => hh.get(url, tampered)));
    const sequential: Response[] = [];
    for (let i = 0; i < 10; i++) sequential.push(await hh.get(url, tampered));
    for (const r of [...parallel, ...sequential]) {
      expect(r.status).toBeLessThan(500);
      expect(r.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token='))).toBe(false);
    }
    const rows = loginRows(hh);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'denied' });
    expect(stateRows(hh)).toBe(0);
    expect(countOf(hh, 'session')).toBe(0);
  });
});

// P3: the GitLab sign-in gets every guard the GitHub one has; the paths are provider-neutral, these pin it.
describe('OAuth sign-in: the same guards for GitLab (P3)', () => {
  it('sets the state cookie as __Host- with PKCE S256 and asks for exactly read_user openid profile, never read_api', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GL, callbackURL: '/' });
    expect(start.status).toBe(200);
    const cookies = start.headers.getSetCookie();
    const stateCookie = cookies.find((c) => c.startsWith('__Host-odw.state='));
    expect(stateCookie).toBeDefined();
    expect(stateCookie).toMatch(/;\s*Secure/i);
    expect(stateCookie).toMatch(/;\s*Path=\//i);
    expect(stateCookie).toMatch(/;\s*HttpOnly/i);
    expect(stateCookie).not.toMatch(/Domain=/i);
    for (const c of cookies) expect(c.startsWith('__Host-odw.')).toBe(true);
    const u = new URL(((await start.json()) as { url: string }).url);
    expect(u.origin).toBe('https://gitlab.com');
    expect(u.searchParams.get('scope')).toBe('read_user openid profile');
    expect(u.searchParams.get('scope')).not.toContain('read_api');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('refuses the start before setup is complete: 403 OWNER_SETUP_PENDING, no cookie, no state row', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    seedOwner(hh, { complete: false });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GL, callbackURL: '/' });
    expect(start.status).toBe(403);
    expect(((await start.json()) as { code?: string }).code).toBe('OWNER_SETUP_PENDING');
    expect(start.headers.getSetCookie()).toEqual([]);
    expect(countOf(hh, 'verification')).toBe(0);
  });

  it('never links to the owner by email: a GitLab profile with the owner email becomes a separate user', async () => {
    const { h: hh } = harness({ signUp: true, owner: false });
    await hh.signIn();
    completeSetup(hh);
    state.identity = { id: 31, login: 'octocat', email: ADMIN.email, accessToken: 'glpat-owner-lookalike' };
    const { callback } = await signInWith(hh, GL);
    expect(callback.status).toBe(302);
    const accounts = accountsOf(hh);
    const owner = accounts.find((a) => a.providerId === 'credential');
    const oauth = accounts.find((a) => a.providerId === GL);
    expect(oauth).toBeDefined();
    expect(oauth!.userId).not.toBe(owner!.userId);
    expect(oauth!.role).toBe('user');
    expect(accounts.filter((a) => a.userId === owner!.userId).map((a) => a.providerId)).toEqual(['credential']);
  });

  it('fails closed with 503 audit_unavailable when the state row cannot be looked up', async () => {
    const { h: hh } = harness({ signUp: true });
    const start = await hh.post('/api/auth/sign-in/social', { provider: GL, callbackURL: '/' });
    const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
    hh.handle.sqlite.exec('ALTER TABLE verification RENAME TO verification_unavailable');
    const cb = await hh.get(`/api/auth/callback/${GL}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
    expect(cb.status).toBe(503);
    expect(await cb.json()).toEqual({ error: 'audit_unavailable' });
    expect(countOf(hh, 'session')).toBe(0);
  });
});
