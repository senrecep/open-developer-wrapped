// Backstop of the OAuth callback audit gate (api.ts): should the gate take a real sign-in's callback for one this
// server did not issue, the sign-in must still be recorded, or not complete. The gate's state lookup is forced to
// answer "not issued" here, so only the backstop stands between Better Auth's session cookie and the client.
import { randomBytes } from 'node:crypto';
import { setupState } from '@odw/db';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOGIN_PROVIDER_IDS, socialProvidersConfig, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher } from '../secrets/index.js';
import { oauthProviderHandlers, type FakeOAuthState } from '../test-support/fixtures/oauth-sign-in.js';
import { createLifecycleHarness, jarFrom, type LifecycleHarness } from '../test-support/lifecycle.js';

const gate = vi.hoisted(() => ({ blind: false }));
vi.mock('@odw/db', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@odw/db')>();
  return { ...mod, verificationLive: (...args: Parameters<typeof mod.verificationLive>) => (gate.blind ? false : mod.verificationLive(...args)) };
});

const [GH] = LOGIN_PROVIDER_IDS;
const state: FakeOAuthState = { identity: { id: 31, login: 'octocat', email: null, accessToken: 'gho_backstop' }, tokenRequests: [] };
const server = setupServer(...oauthProviderHandlers(state));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

const clients: LoginProviderClient[] = [{ id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' }];
let h: LifecycleHarness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
  gate.blind = false;
});

function harness(): LifecycleHarness {
  const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
  h = createLifecycleHarness({ secure: true, auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) } });
  const now = Date.now();
  h.handle.sqlite
    .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
    .run('seeded-owner', 'Owner', 'owner@example.com', now, now, 'owner');
  setupState.complete(h.handle.db, 'UTC');
  return h;
}

/** Starts a sign-in, then calls back with the gate blind to the issued state. */
async function blindCallback(hh: LifecycleHarness): Promise<Response> {
  const start = await hh.post('/api/auth/sign-in/social', { provider: GH, callbackURL: '/', errorCallbackURL: '/login' });
  const st = new URL(((await start.json()) as { url: string }).url).searchParams.get('state')!;
  gate.blind = true;
  return hh.get(`/api/auth/callback/${GH}?code=fake-code&state=${encodeURIComponent(st)}`, jarFrom(start.headers.getSetCookie()));
}

const loginRows = (hh: LifecycleHarness) =>
  hh.handle.sqlite.prepare("SELECT outcome, actor_kind AS actorKind FROM audit_events WHERE action = 'auth.login'").all();
const setsSession = (res: Response) => res.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token=') && !c.startsWith('__Host-odw.session_token=;'));

describe('OAuth callback audit backstop', () => {
  it('records a sign-in the gate did not recognise: one ok row with the new user', async () => {
    const hh = harness();
    const cb = await blindCallback(hh);
    expect(setsSession(cb)).toBe(true);
    expect(loginRows(hh)).toEqual([{ outcome: 'ok', actorKind: 'user' }]);
  });

  it('answers 503 audit_unavailable without the session cookie when that row cannot be written', async () => {
    const hh = harness();
    hh.handle.sqlite.exec('ALTER TABLE audit_events RENAME TO audit_events_unavailable');
    const cb = await blindCallback(hh);
    expect(cb.status).toBe(503);
    expect(await cb.json()).toEqual({ error: 'audit_unavailable' });
    expect(setsSession(cb)).toBe(false);
  });
});
