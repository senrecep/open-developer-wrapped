// Route enumeration (P1.5): walks every route the application registers and checks that only the routes in
// access.ts are reachable without the owner role. A route added without going through the owner guard, or a public
// route added without being listed, fails here.
import { connectionsRepo, setupState, user } from '@odw/db';
import { asConnectionId } from '@odw/domain';
import { generateRandomString, hashPassword } from 'better-auth/crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { LOGIN_PROVIDER_IDS, socialProvidersConfig } from '../providers.js';
import { API_BASE, FAKE_PROVIDER_ID } from '../test-support/fixtures/provider.js';
import { ADMIN, createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { PUBLIC_API_ROUTES, PUBLIC_APP_ROUTES } from './access.js';

const harnesses: P2Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.close();
});

const PLAIN_USER = { name: 'Octo User', email: 'octocat@example.com', password: 'another correct horse battery staple' };

/** A second account with role `user` (no code path creates one yet; inserted the way createAdmin does). */
async function insertPlainUser(h: P2Harness): Promise<void> {
  const id = generateRandomString(32, 'a-z', 'A-Z', '0-9');
  const now = Date.now();
  h.handle.sqlite
    .prepare(`INSERT INTO "user" (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 0, NULL, ?, ?)`)
    .run(id, PLAIN_USER.name, PLAIN_USER.email, now, now);
  h.handle.sqlite
    .prepare(`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)`)
    .run(generateRandomString(32, 'a-z', 'A-Z', '0-9'), id, id, await hashPassword(PLAIN_USER.password), now, now);
}

const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

/** Signs in the owner (setup + sign-in) and a plain user; returns both cookies. */
async function signInBoth(h: P2Harness): Promise<{ owner: string; plain: string }> {
  const owner = await h.signIn();
  await insertPlainUser(h);
  const res = await h.post('/api/auth/sign-in/email', { email: PLAIN_USER.email, password: PLAIN_USER.password });
  expect(res.status).toBe(200);
  const plain = cookieOf(res);
  expect(plain).not.toBe('');
  return { owner, plain };
}

interface RouteKey {
  method: string;
  path: string;
}

/** Every (method, template) the application registers, deduplicated (one entry per handler in `app.routes`). */
function registeredRoutes(h: P2Harness): RouteKey[] {
  const seen = new Map<string, RouteKey>();
  for (const r of h.app.routes) seen.set(`${r.method} ${r.path}`, { method: r.method, path: r.path });
  return [...seen.values()];
}

const key = (r: RouteKey) => `${r.method} ${r.path}`;
const isApi = (r: RouteKey) => r.path === '/api' || r.path.startsWith('/api/');

/** A concrete path for a template: parameters and wildcards become probe segments. */
function concretePath(template: string): string {
  return template
    .split('/')
    .map((seg) => (seg === '*' ? 'probe' : seg.startsWith(':') ? 'probe-id' : seg))
    .join('/');
}

const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Sends a well-formed request (same-origin Origin, JSON body on writes) so only the access check can refuse it. */
function probe(h: P2Harness, method: string, path: string, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = { origin: h.origin, ...(cookie !== undefined ? { cookie } : {}) };
  const init: RequestInit = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['content-type'] = 'application/json';
    init.body = '{}';
  }
  return h.request(path, init);
}

describe('route access allow-list', () => {
  it('lists exactly these public routes', () => {
    expect([...PUBLIC_API_ROUTES].sort()).toEqual(
      [
        'ALL /api/*',
        'GET /api/auth/*',
        'POST /api/auth/*',
        'GET /api/setup/status',
        'POST /api/setup/admin',
        'GET /api/public/:slug',
        'ALL /api/public/*',
      ].sort(),
    );
    expect([...PUBLIC_APP_ROUTES].sort()).toEqual(
      [
        'ALL /*',
        'GET /healthz',
        'GET /embed/:slug/card.svg',
        'HEAD /embed/:slug/card.svg',
        'GET /embed/:slug/card.png',
        'HEAD /embed/:slug/card.png',
        'ALL /embed/*',
        'GET /p/:slug',
        'HEAD /p/:slug',
        'POST /_e',
        'GET /*',
        'HEAD /*',
      ].sort(),
    );
  });

  it('every allow-listed route is registered, and every non-API route is allow-listed', () => {
    const h = createP2Harness();
    harnesses.push(h);
    const routes = registeredRoutes(h);
    const registered = new Set(routes.map(key));
    for (const r of [...PUBLIC_API_ROUTES, ...PUBLIC_APP_ROUTES]) expect(registered, r).toContain(r);
    const appRoutes = routes.filter((r) => !isApi(r)).map(key);
    expect(appRoutes.filter((r) => !PUBLIC_APP_ROUTES.includes(r))).toEqual([]);
  });

  it('walks the routes that matter: sync, export and delete-everything are among them', () => {
    const h = createP2Harness();
    harnesses.push(h);
    const registered = new Set(registeredRoutes(h).map(key));
    for (const r of [
      'POST /api/connections/:id/sync',
      'POST /api/account/export',
      'POST /api/account/delete-everything',
      'GET /api/me',
      'GET /api/setup/key',
      'POST /api/setup/complete',
      'GET /api/owner/audit',
      'GET /api/owner/health',
    ]) {
      expect(registered, r).toContain(r);
    }
  });

  it('answers 401 without a session and 403 for a user session on every API route that is not allow-listed', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { owner, plain } = await signInBoth(h);
    const guarded = registeredRoutes(h).filter((r) => isApi(r) && !PUBLIC_API_ROUTES.includes(key(r)));
    // The guarded set is the bulk of the API; an empty walk would prove nothing.
    expect(guarded.length).toBeGreaterThan(40);
    const failures: string[] = [];
    for (const r of guarded) {
      const path = concretePath(r.path);
      for (const method of r.method === 'ALL' ? ALL_METHODS : [r.method]) {
        const anon = await probe(h, method, path);
        const anonBody = (await anon.json().catch(() => null)) as { error?: string } | null;
        if (anon.status !== 401 || anonBody?.error !== 'unauthorized') failures.push(`anonymous ${method} ${path} (${key(r)}) -> ${anon.status}`);
        const asUser = await probe(h, method, path, plain);
        const userBody = (await asUser.json().catch(() => null)) as { error?: string } | null;
        if (asUser.status !== 403 || userBody?.error !== 'forbidden') failures.push(`user ${method} ${path} (${key(r)}) -> ${asUser.status}`);
      }
    }
    expect(failures).toEqual([]);
    // Control: the same probes are not refused for the owner, so the walk tests the guard and not the probe.
    expect((await probe(h, 'GET', '/api/me', owner)).status).toBe(200);
    expect((await probe(h, 'GET', '/api/setup/key', owner)).status).toBe(200);
    expect((await probe(h, 'GET', '/api/owner/audit', owner)).status).toBe(200);
  });

  it('keeps an unknown API path a 404 for everyone, and the public routes reachable without a session', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { plain } = await signInBoth(h);
    for (const cookie of [undefined, plain]) {
      const res = await probe(h, 'GET', '/api/nope', cookie);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect((await probe(h, 'GET', '/api/setup/status')).status).toBe(200);
    expect((await probe(h, 'GET', '/api/auth/get-session')).status).toBe(200);
    expect((await probe(h, 'GET', '/api/public/probe-id')).status).toBe(404);
    expect((await probe(h, 'GET', '/healthz')).status).toBe(200);
  });

  it('a user session reads its role as user, the owner as owner', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { owner, plain } = await signInBoth(h);
    const role = async (cookie: string) => ((await (await probe(h, 'GET', '/api/auth/get-session', cookie)).json()) as { user: { role: string } }).user.role;
    expect(await role(owner)).toBe('owner');
    expect(await role(plain)).toBe('user');
  });
});

describe('a user session cannot trigger owner actions', () => {
  it('cannot request a sync; the owner can', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { owner, plain } = await signInBoth(h);
    const id = 'conn-access-1';
    connectionsRepo.create(h.handle.db, {
      id: asConnectionId(id),
      provider: FAKE_PROVIDER_ID,
      instanceBaseUrl: API_BASE,
      authMethodId: 'pat',
      externalAccountId: '101',
      login: 'octocat',
      credentialScopeKey: 'octocat',
      scopes: [],
      writeCapable: false,
    });
    const denied = await h.post(`/api/connections/${id}/sync`, undefined, plain);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'forbidden' });
    expect(h.engine.calls.requestSync).toEqual([]);
    const allowed = await h.post(`/api/connections/${id}/sync`, undefined, owner);
    expect(allowed.status).toBe(202);
    expect(h.engine.calls.requestSync).toHaveLength(1);
  });

  it('cannot delete everything, even with the owner password', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { plain } = await signInBoth(h);
    for (const password of [PLAIN_USER.password, ADMIN.password]) {
      const res = await h.post('/api/account/delete-everything', { password, confirm: 'DELETE EVERYTHING' }, plain);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    }
    expect(h.handle.db.select({ email: user.email, role: user.role }).from(user).all().sort((a, b) => a.email.localeCompare(b.email))).toEqual([
      { email: ADMIN.email, role: 'owner' },
      { email: PLAIN_USER.email, role: 'user' },
    ]);
  });

  // The route walk only sees Hono routes; Better Auth's own endpoints sit behind the `/api/auth/*` allow-list entry,
  // where AUTH_ALLOWED_ROUTES answers everything but sign-in, session and sign-out with 404.
  it('cannot promote itself to owner through Better Auth update-user', async () => {
    const h = createP2Harness();
    harnesses.push(h);
    const { plain } = await signInBoth(h);
    const res = await h.post('/api/auth/update-user', { name: 'Octo Renamed', role: 'owner' }, plain);
    expect(res.status).toBe(404);
    const rows = h.handle.db.select({ email: user.email, role: user.role }).from(user).all();
    expect(rows.find((r) => r.email === PLAIN_USER.email)?.role).toBe('user');
    const session = (await (await probe(h, 'GET', '/api/auth/get-session', plain)).json()) as { user: { role: string } };
    expect(session.user.role).toBe('user');
    expect((await probe(h, 'GET', '/api/me', plain)).status).toBe(403);
  });
});

describe('route access with OAuth sign-in configured', () => {
  /** Routes only an instance with social sign-in registers; any signed-in account may call them (its own data). */
  const SIGNED_IN_ROUTES = ['POST /api/me/export', 'POST /api/me/sessions/revoke-others', 'POST /api/me/delete'];

  function socialHarness(): P2Harness {
    // No sign-in completes in these walks, so no token is ever sealed (and R11 keeps secrets/ out of http/).
    const noTokens = () => {
      throw new Error('no OAuth token is stored in the access walk');
    };
    const clients = LOGIN_PROVIDER_IDS.map((id) => ({ id, clientId: `${id}-client-id`, clientSecret: `${id}-client-secret` }));
    const h = createP2Harness({ auth: { socialProviders: socialProvidersConfig(clients, { signUp: true }), tokenCipher: { seal: noTokens, open: noTokens } } });
    harnesses.push(h);
    return h;
  }

  it('adds exactly the signed-in routes; every other API route stays owner-only, and those answer 401 without a session', async () => {
    const plainHarness = createP2Harness();
    harnesses.push(plainHarness);
    const h = socialHarness();
    const { owner, plain } = await signInBoth(h);
    setupState.complete(h.handle.db, 'UTC');
    const before = new Set(registeredRoutes(plainHarness).map(key));
    expect(registeredRoutes(h).map(key).filter((k) => !before.has(k)).sort()).toEqual([...SIGNED_IN_ROUTES].sort());

    const guarded = registeredRoutes(h).filter((r) => isApi(r) && !PUBLIC_API_ROUTES.includes(key(r)));
    expect(guarded.length).toBeGreaterThan(40);
    const failures: string[] = [];
    for (const r of guarded) {
      const path = concretePath(r.path);
      const signedIn = SIGNED_IN_ROUTES.includes(key(r));
      for (const method of r.method === 'ALL' ? ALL_METHODS : [r.method]) {
        const anon = await probe(h, method, path);
        if (anon.status !== 401) failures.push(`anonymous ${method} ${path} -> ${anon.status}`);
        const asUser = await probe(h, method, path, plain);
        const userBody = (await asUser.json().catch(() => null)) as { error?: string } | null;
        if (signedIn ? [401, 403].includes(asUser.status) : asUser.status !== 403 || userBody?.error !== 'forbidden') {
          failures.push(`user ${method} ${path} -> ${asUser.status}`);
        }
        if (signedIn) {
          // `{}` carries no password: the re-authentication check refuses it (400) after the access check let it in.
          const asOwner = await probe(h, method, path, owner);
          if ([401, 403].includes(asOwner.status) || asOwner.status >= 500) failures.push(`owner ${method} ${path} -> ${asOwner.status}`);
          if (asUser.status >= 500) failures.push(`user ${method} ${path} -> ${asUser.status}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect((h.handle.sqlite.prepare(`SELECT count(*) AS n FROM "user"`).get() as { n: number }).n).toBe(2);
  });

  it('serves the social start and the provider callbacks to anonymous, user and owner alike, without signing anyone in', async () => {
    const h = socialHarness();
    const { owner, plain } = await signInBoth(h);
    setupState.complete(h.handle.db, 'UTC');
    const sessionsBefore = (h.handle.sqlite.prepare('SELECT count(*) AS n FROM session').get() as { n: number }).n;
    // Three starts: well under the 10-per-minute limit of the social start.
    for (const cookie of [undefined, plain, owner]) {
      const start = await h.request('/api/auth/sign-in/social', {
        method: 'POST',
        headers: { origin: h.origin, 'content-type': 'application/json', ...(cookie !== undefined ? { cookie } : {}) },
        body: JSON.stringify({ provider: LOGIN_PROVIDER_IDS[0], callbackURL: '/', errorCallbackURL: '/login' }),
      });
      expect(start.status).toBe(200);
      expect(((await start.json()) as { url?: string }).url).toMatch(/^https:\/\//);
      for (const id of LOGIN_PROVIDER_IDS) {
        const cb = await probe(h, 'GET', `/api/auth/callback/${id}?code=fake-code&state=bogus-state`, cookie);
        expect(cb.status).toBe(302);
        expect(cb.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
        // Only GET is a callback: a POST is not routed.
        expect((await probe(h, 'POST', `/api/auth/callback/${id}`, cookie)).status).toBe(404);
      }
    }
    expect((h.handle.sqlite.prepare('SELECT count(*) AS n FROM session').get() as { n: number }).n).toBe(sessionsBefore);
  });
});
