// The account create hook (auth.ts) refuses to attach an OAuth identity to the owner's user (OWNER_OAUTH_REFUSED),
// whatever path asks Better Auth to create the account. Over HTTP no path reaches it (no implicit linking by email,
// `/link-social` is not served), so this calls Better Auth's internal adapter directly: the real instance createAuth
// builds is captured by wrapping `betterAuth`.
import { randomBytes } from 'node:crypto';
import { setupState } from '@odw/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOKUP_PROVIDER as BB } from '@odw/provider-bitbucket';
import { bitbucketSignInConfig, LOGIN_PROVIDER_IDS, socialProvidersConfig, type LoginProviderClient } from '../providers.js';
import { createKeyring, MasterKey, oauthTokenCipher } from '../secrets/index.js';
import { createLifecycleHarness, type LifecycleHarness } from '../test-support/lifecycle.js';

interface CapturedAuth {
  $context: Promise<{ internalAdapter: { createAccount(data: Record<string, unknown>): Promise<unknown> } }>;
}
const captured = vi.hoisted(() => ({ instances: [] as CapturedAuth[] }));
vi.mock('better-auth', async (importOriginal) => {
  const mod = await importOriginal<typeof import('better-auth')>();
  const betterAuth = ((options: Parameters<typeof mod.betterAuth>[0]) => {
    const instance = mod.betterAuth(options);
    captured.instances.push(instance as unknown as CapturedAuth);
    return instance;
  }) as typeof mod.betterAuth;
  return { ...mod, betterAuth };
});

const [GH, GL] = LOGIN_PROVIDER_IDS;
const clients: LoginProviderClient[] = [{ id: GH, clientId: 'gh-client-id', clientSecret: 'gh-client-secret' }];

let h: LifecycleHarness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

/** Error code of a Better Auth APIError (its body carries `code`). */
async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { body?: { code?: string } }).body?.code;
  }
}

describe('OAuth account create hook', () => {
  it('refuses an OAuth account on the owner user with OWNER_OAUTH_REFUSED; a public user still gets one', async () => {
    const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
    captured.instances.length = 0;
    h = createLifecycleHarness({ secure: true, auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) } });
    await h.signIn();
    setupState.complete(h.handle.db, 'UTC');
    const ownerId = (h.handle.sqlite.prepare(`SELECT id FROM "user" WHERE role = 'owner'`).get() as { id: string }).id;
    const accounts = () => h!.handle.sqlite.prepare('SELECT user_id AS userId, provider_id AS providerId FROM account ORDER BY created_at').all();
    const before = accounts();
    const ctx = await captured.instances.at(-1)!.$context;

    expect(await codeOf(ctx.internalAdapter.createAccount({ userId: ownerId, providerId: GH, accountId: '5' }))).toBe('OWNER_OAUTH_REFUSED');
    expect(accounts()).toEqual(before);

    // Control: the same call for a public user passes the hook, so the refusal above is the owner check.
    const now = Date.now();
    h.handle.sqlite
      .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run('public-user', 'octocat', 'octocat@example.com', now, now, 'user');
    await ctx.internalAdapter.createAccount({ userId: 'public-user', providerId: GH, accountId: '6' });
    expect(accounts()).toEqual([...before, { userId: 'public-user', providerId: GH }]);
  });

  it('refuses a GitLab account on the owner user with OWNER_OAUTH_REFUSED too (P3)', async () => {
    const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
    captured.instances.length = 0;
    const gl: LoginProviderClient[] = [{ id: GL, clientId: 'gl-client-id', clientSecret: 'gl-client-secret' }];
    h = createLifecycleHarness({ secure: true, auth: { socialProviders: socialProvidersConfig(gl, { signUp: true }), tokenCipher: oauthTokenCipher(keyring) } });
    await h.signIn();
    setupState.complete(h.handle.db, 'UTC');
    const ownerId = (h.handle.sqlite.prepare(`SELECT id FROM "user" WHERE role = 'owner'`).get() as { id: string }).id;
    const accounts = () => h!.handle.sqlite.prepare('SELECT user_id AS userId, provider_id AS providerId FROM account ORDER BY created_at').all();
    const before = accounts();
    const ctx = await captured.instances.at(-1)!.$context;
    expect(await codeOf(ctx.internalAdapter.createAccount({ userId: ownerId, providerId: GL, accountId: '5' }))).toBe('OWNER_OAUTH_REFUSED');
    expect(accounts()).toEqual(before);
  });

  it('refuses a Bitbucket account (generic OAuth, P4) on the owner user with OWNER_OAUTH_REFUSED too', async () => {
    const keyring = createKeyring(new MasterKey(randomBytes(32), 'file', null));
    captured.instances.length = 0;
    const http = { send: () => Promise.reject(new Error('no provider call expected')) };
    const bb = await bitbucketSignInConfig({ clientId: 'bb-client-id', clientSecret: 'bb-client-secret', signUp: true, http });
    h = createLifecycleHarness({ secure: true, auth: { socialProviders: {}, genericOAuthProviders: [bb], tokenCipher: oauthTokenCipher(keyring) } });
    await h.signIn();
    setupState.complete(h.handle.db, 'UTC');
    const ownerId = (h.handle.sqlite.prepare(`SELECT id FROM "user" WHERE role = 'owner'`).get() as { id: string }).id;
    const accounts = () => h!.handle.sqlite.prepare('SELECT user_id AS userId, provider_id AS providerId FROM account ORDER BY created_at').all();
    const before = accounts();
    const ctx = await captured.instances.at(-1)!.$context;
    expect(await codeOf(ctx.internalAdapter.createAccount({ userId: ownerId, providerId: BB.provider, accountId: '{0f0e0d0c-0b0a-4908-8706-050403020100}' }))).toBe('OWNER_OAUTH_REFUSED');
    expect(accounts()).toEqual(before);
  });
});
