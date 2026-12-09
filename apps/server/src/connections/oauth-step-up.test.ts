// Step-up for public users who signed up with OAuth and have no password (P1.5-e): a session started in the last
// 10 minutes stands in for the password (signing in again, with the provider or a passkey, starts one); a stale
// session is refused; the owner keeps the password check. Also the user's own export and self-delete under /api/me,
// which touch only that user's rows.
import { randomBytes } from 'node:crypto';
import { setupState } from '@odw/db';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LOGIN_PROVIDER_IDS, socialProvidersConfig, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher } from '../secrets/index.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { ADMIN, createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';
import { FRESH_SESSION_MS } from '../http/reauth.js';
import { SELF_DELETE_CONFIRMATION } from '../http/routes/me.js';

const [GH] = LOGIN_PROVIDER_IDS;
const state: FakeOAuthState = { identity: { id: 1, login: 'octocat', email: null, accessToken: 'x' }, tokenRequests: [] };
const server = setupServer(...oauthProviderHandlers(state));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

const clients: LoginProviderClient[] = [{ id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' }];

let h: LifecycleHarness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

function harness(): LifecycleHarness {
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  h = createLifecycleHarness({ secure: true, auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) } });
  return h;
}

/** Creates the owner from the setup token, signs in and completes setup (OAuth sign-in is refused before that). */
async function ownerSignIn(hh: LifecycleHarness): Promise<string> {
  const jar = await hh.signIn();
  setupState.complete(hh.handle.db, 'UTC');
  return jar;
}

/** Signs in (or up) as the fake identity `id`; returns the session cookie jar and the user id. */
async function oauthUser(hh: LifecycleHarness, id: number, login: string): Promise<{ jar: string; userId: string }> {
  state.identity = { id, login, email: null, accessToken: `token-${id}` };
  const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/' });
  const { url } = (await start.json()) as { url: string };
  const st = new URL(url).searchParams.get('state')!;
  const cb = await hh.get(`/api/auth/callback/${GH}?code=c&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
  expect(cb.status).toBe(302);
  const jar = jarFrom(cb.headers.getSetCookie());
  const me = await hh.get('/api/auth/get-session', jar);
  const userId = ((await me.json()) as { user: { id: string } }).user.id;
  return { jar, userId };
}

function backdateSessions(hh: LifecycleHarness, userId: string, ms: number): void {
  hh.handle.sqlite.prepare('UPDATE session SET created_at = created_at - ? WHERE user_id = ?').run(ms, userId);
}

describe('OAuth-only step-up', () => {
  it('passes a password-less public user with a fresh session, and refuses a stale one until they sign in again', async () => {
    const hh = harness();
    await ownerSignIn(hh);
    const alice = await oauthUser(hh, 101, 'octocat');
    const fresh = await hh.post('/api/me/export', {}, alice.jar);
    expect(fresh.status).toBe(200);
    const body = (await fresh.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ user: { id: alice.userId, role: 'user' }, signIns: [{ provider: GH }] });
    // Allow-list projection: no token, envelope, password or email in the export.
    const text = JSON.stringify(body);
    for (const leak of ['token-101', 'odw$v1$', 'password', '@']) expect(text).not.toContain(leak);

    backdateSessions(hh, alice.userId, FRESH_SESSION_MS + 1000);
    const stale = await hh.post('/api/me/export', {}, alice.jar);
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'fresh_sign_in_required' });
    // A password from a user who has none never matches (401, counted by the sign-in throttle).
    expect((await hh.post('/api/me/export', { password: 'guess' }, alice.jar)).status).toBe(401);

    const again = await oauthUser(hh, 101, 'octocat');
    expect(again.userId).toBe(alice.userId);
    expect((await hh.post('/api/me/sessions/revoke-others', {}, again.jar)).status).toBe(200);
  });

  it('keeps the password check for the owner: no password is a 400, a fresh session alone never passes', async () => {
    const hh = harness();
    const jar = await ownerSignIn(hh);
    for (const path of ['/api/account/export', '/api/account/sessions/revoke-others', '/api/account/delete-everything']) {
      const r = await hh.post(path, {}, jar);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'invalid_body' });
    }
    expect((await hh.post('/api/account/export', { password: ADMIN.password }, jar)).status).toBe(200);
    // A public user never reaches the owner's instance-wide routes.
    const alice = await oauthUser(hh, 102, 'octocat');
    expect((await hh.post('/api/account/export', {}, alice.jar)).status).toBe(403);
    expect((await hh.post('/api/account/delete-everything', { confirm: 'DELETE EVERYTHING' }, alice.jar)).status).toBe(403);
  });
});

describe('public user self-delete', () => {
  it('deletes only the caller’s own rows; the owner and other users keep everything', async () => {
    const hh = harness();
    const ownerJar = await ownerSignIn(hh);
    const alice = await oauthUser(hh, 201, 'octocat');
    const bob = await oauthUser(hh, 202, 'example-org');
    const count = (table: string, userId: string) =>
      (hh.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table === 'user' ? 'id' : 'user_id'} = ?`).get(userId) as { n: number }).n;
    const ownerId = (hh.handle.sqlite.prepare("SELECT id FROM \"user\" WHERE role = 'owner'").get() as { id: string }).id;
    const tables = ['user', 'session', 'account', 'passkey'];
    const before = (id: string) => tables.map((t) => count(t, id));
    const ownerBefore = before(ownerId);
    const bobBefore = before(bob.userId);

    expect((await hh.post('/api/me/delete', { confirm: 'nope' }, alice.jar)).status).toBe(400);
    const del = await hh.post('/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION }, alice.jar);
    expect(del.status).toBe(200);
    expect(del.headers.getSetCookie().some((c) => c.includes('Max-Age=0'))).toBe(true);
    expect(before(alice.userId)).toEqual([0, 0, 0, 0]);
    expect(before(ownerId)).toEqual(ownerBefore);
    expect(before(bob.userId)).toEqual(bobBefore);
    expect((await hh.get('/api/auth/get-session', alice.jar)).status).toBe(200);
    expect(await (await hh.get('/api/auth/get-session', alice.jar)).json()).toBeNull();
    // Bob and the owner are still signed in.
    expect((await hh.post('/api/me/export', {}, bob.jar)).status).toBe(200);
    expect((await hh.get('/api/setup/status', ownerJar)).status).toBe(200);
    // The owner cannot use the self-delete route.
    expect((await hh.post('/api/me/delete', { confirm: SELF_DELETE_CONFIRMATION, password: ADMIN.password }, ownerJar)).status).toBe(403);
  });

  it('asks the owner for the second phrase before a whole-instance wipe while public users exist; a data wipe keeps every account', async () => {
    const hh = harness();
    const jar = await ownerSignIn(hh);
    const alice = await oauthUser(hh, 301, 'octocat');
    const r = await hh.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING' }, jar);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'confirm_instance_required' });
    const data = await hh.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING', scope: 'data' }, jar);
    expect(data.status).toBe(200);
    expect(await data.json()).toMatchObject({ status: 'deleted', scope: 'data' });
    expect((hh.handle.sqlite.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n).toBe(2);
    expect((await hh.post('/api/me/export', {}, alice.jar)).status).toBe(200);
    expect((await hh.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING', scope: 'bogus' }, jar)).status).toBe(400);
    const all = await hh.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING', confirmInstance: 'DELETE ALL ACCOUNTS' }, jar);
    expect(all.status).toBe(200);
    expect((hh.handle.sqlite.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n).toBe(0);
  });
});
