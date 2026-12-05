import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, users, type DatabaseHandle } from '@odw/db';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import { createLogger } from './logger.js';
import { SetupToken } from './setup-token.js';
import { createFakeDashboard } from './test-support/fake-dashboard.js';
import { emptyP2 } from './test-support/wiring.js';

const PASSWORD = 'correct horse battery staple';
const ADMIN = { name: 'Admin Person', email: 'Admin@Example.com', password: PASSWORD };
const INDEX_HTML = '<!doctype html><html><head><script type="module" src="/assets/app-abc123.js"></script></head><body><div id="root"></div></body></html>';

interface Harness {
  app: Hono;
  /** `app.request` with a per-harness client socket address, as @hono/node-server provides it. */
  request(url: string, init?: RequestInit): Promise<Response>;
  /** `app.request` from another socket address. */
  requestFrom(peer: string, url: string, init?: RequestInit): Promise<Response>;
  /** The harness's default socket address. */
  peer: string;
  handle: DatabaseHandle;
  origin: string;
  token: string;
  tokenPath: string;
  logs: string[];
  advanceClock(ms: number): void;
}

const cleanups: (() => void)[] = [];
let harnessCount = 0;
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeHarness(options: { secure?: boolean; trustedProxies?: string[] } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'odw-app-test-'));
  const handle = openDatabase(join(dir, 'data', 'odw.db'));
  runMigrations(handle.db);
  cleanups.push(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const webDist = join(dir, 'web');
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  writeFileSync(join(webDist, 'index.html'), INDEX_HTML);
  writeFileSync(join(webDist, 'assets', 'app-abc123.js'), 'console.log("app");');
  writeFileSync(join(webDist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  const origin = options.secure ? 'https://odw.example.test' : 'http://localhost:3000';
  let now = Date.now();
  const tokenPath = join(dir, 'data', 'setup-token');
  const setupToken = new SetupToken(tokenPath, () => now);
  setupToken.issue();
  const token = readFileSync(tokenPath, 'utf8').trim();
  const auth = createAuth({ db: handle.db, publicOrigin: origin, secret: 'test-session-secret-with-enough-length-0123', logger });
  const app = createApp({
    config: {
      publicOrigin: origin,
      secure: options.secure === true,
      allowedHosts: [new URL(origin).host],
      webDist,
      ...(options.trustedProxies ? { trustedProxies: options.trustedProxies } : {}),
    },
    handle,
    auth,
    keyInfo: { keyId: 'kid-test-01', source: 'file', path: '/secrets/odw.key' },
    setupToken,
    logger,
    clock: () => now,
    // The report layer has its own tests; here the dashboard is one more session-protected route.
    p2: emptyP2(handle.db, { now: () => new Date(now), buildDashboard: createFakeDashboard().build }),
  });
  // Better Auth's memory rate-limit store is process-wide; a distinct client address per harness keeps tests apart.
  harnessCount += 1;
  const peer = `198.51.${Math.floor(harnessCount / 250)}.${(harnessCount % 250) + 1}`;
  const envFor = (address: string) => ({ incoming: { socket: { remoteAddress: address, remoteFamily: address.includes(':') ? 'IPv6' : 'IPv4' } } });
  const requestFrom = (address: string, url: string, init?: RequestInit) => Promise.resolve(app.request(url, init, envFor(address)));
  const request = (url: string, init?: RequestInit) => requestFrom(peer, url, init);
  return { app, request, requestFrom, peer, handle, origin, token, tokenPath, logs, advanceClock: (ms) => (now += ms) };
}

function post(h: Harness, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const init: RequestInit = { method: 'POST', headers: { origin: h.origin, ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
  }
  return Promise.resolve(h.request(`${h.origin}${path}`, init));
}

function get(h: Harness, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(h.request(`${h.origin}${path}`, { headers }));
}

/** `name=value` pairs from Set-Cookie headers, joined for a Cookie request header. */
function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

async function createAdminAndSignIn(h: Harness): Promise<string> {
  expect((await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN })).status).toBe(201);
  const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const cookie = cookieHeader(res);
  expect(cookie).toContain('odw.session_token=');
  return cookie;
}

function expectSecurityHeaders(res: Response, secure = false): void {
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).not.toContain('unsafe-inline');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('permissions-policy')).toContain('camera=()');
  if (secure) expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
  else expect(res.headers.get('strict-transport-security')).toBeNull();
}

describe('health and static', () => {
  it('serves /healthz without host or session checks', async () => {
    const h = makeHarness();
    const res = await h.request('http://127.0.0.1:3000/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expectSecurityHeaders(res);
  });

  it('serves the SPA, hashed assets and client-route fallback', async () => {
    const h = makeHarness();
    const root = await get(h, '/');
    expect(root.status).toBe(200);
    expect(await root.text()).toBe(INDEX_HTML);
    expectSecurityHeaders(root);

    const route = await get(h, '/settings/connections');
    expect(route.status).toBe(200);
    expect(route.headers.get('content-type')).toContain('text/html');
    expect(route.headers.get('cache-control')).toBe('no-cache');
    expect(await route.text()).toBe(INDEX_HTML);
    expectSecurityHeaders(route);

    const asset = await get(h, '/assets/app-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(asset.headers.get('content-type')).toContain('javascript');

    expect((await get(h, '/assets/missing.js')).status).toBe(404);
    expect((await get(h, '/missing.png')).status).toBe(404);
    expect((await get(h, '/.env')).status).toBe(404);
    expect((await get(h, '/assets/../index.html')).status).not.toBe(500);
    expect((await get(h, '/favicon.svg')).status).toBe(200);
  });

  it('returns JSON 404 for unknown /api routes, with security headers and no-store', async () => {
    const h = makeHarness();
    const res = await get(h, '/api/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(res);
  });

  it('rejects a Host header outside the allow-list', async () => {
    const h = makeHarness();
    const res = await h.request('http://localhost:3000/api/setup/status', { headers: { host: 'rebind.attacker.example' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_host' });
    expectSecurityHeaders(res);
  });
});

describe('setup token and admin creation', () => {
  it('reports status without secrets', async () => {
    const h = makeHarness();
    const res = await get(h, '/api/setup/status');
    expect(await res.json()).toEqual({ adminExists: false, setupComplete: false, keyBackupConfirmed: false });
  });

  it('writes the token file with mode 0600', () => {
    const h = makeHarness();
    expect(statSync(h.tokenPath).mode & 0o777).toBe(0o600);
    expect(h.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('creates the admin once with a valid token; the token is single-use', async () => {
    const h = makeHarness();
    expect((await post(h, '/api/setup/admin', { setupToken: 'wrong', ...ADMIN })).status).toBe(401);
    expect(await (await post(h, '/api/setup/admin', { ...ADMIN })).json()).toEqual({ error: 'invalid_setup_token' });

    const invalid = await post(h, '/api/setup/admin', { setupToken: h.token, name: 'A', email: 'not-an-email', password: 'short' });
    expect(invalid.status).toBe(400);
    const body = (await invalid.json()) as { error: string; fields: string[] };
    expect(body.error).toBe('validation');
    expect(body.fields.sort()).toEqual(['email', 'password']);

    const ok = await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ ok: true });
    expect(() => statSync(h.tokenPath)).toThrow();

    const again = await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN, email: 'second@example.com' });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'admin_exists' });
    expect(users.countAll(h.handle.db)).toBe(1);
    expect(await (await get(h, '/api/setup/status')).json()).toMatchObject({ adminExists: true });
  });

  it('rejects an expired token', async () => {
    const h = makeHarness();
    h.advanceClock(30 * 60 * 1000 + 1);
    const res = await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    expect(res.status).toBe(401);
    expect(users.countAll(h.handle.db)).toBe(0);
  });

  it('creates exactly one admin under concurrent valid requests', async () => {
    const h = makeHarness();
    const results = await Promise.all([
      post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN }),
      post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN, email: 'other@example.com' }),
      post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN, email: 'third@example.com' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(users.countAll(h.handle.db)).toBe(1);
  });

  it('requires a JSON content type and a parsable body', async () => {
    const h = makeHarness();
    const form = await h.request(`${h.origin}/api/setup/admin`, {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'setupToken=x',
    });
    expect(form.status).toBe(415);
    const broken = await h.request(`${h.origin}/api/setup/admin`, {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/json' },
      body: '{',
    });
    expect(broken.status).toBe(400);
    const huge = await post(h, '/api/setup/admin', { setupToken: 'x'.repeat(70 * 1024) });
    expect(huge.status).toBe(413);
  });
});

describe('CSRF', () => {
  it('rejects state-changing requests from a foreign or missing Origin', async () => {
    const h = makeHarness();
    const foreign = await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN }, { origin: 'http://evil.example' });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: 'csrf' });
    expectSecurityHeaders(foreign);

    const missing = await h.request(`${h.origin}/api/setup/admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupToken: h.token, ...ADMIN }),
    });
    expect(missing.status).toBe(403);

    const lookalike = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD }, { origin: `${h.origin}.evil.example` });
    expect(lookalike.status).toBe(403);
    expect(users.countAll(h.handle.db)).toBe(0);
  });
});

describe('sessions and Better Auth', () => {
  it('returns 401 on session routes without a session', async () => {
    const h = makeHarness();
    for (const path of ['/api/dashboard', '/api/me', '/api/setup/key']) {
      const res = await get(h, path);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    const forged = await get(h, '/api/dashboard', { cookie: 'odw.session_token=forged.value' });
    expect(forged.status).toBe(401);
  });

  it('signs in with email and password (case-insensitive email) and serves session routes', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);

    const me = await get(h, '/api/me', { cookie });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { user: { id: string; name: string; email: string }; timezone: string | null };
    expect(meBody.user).toMatchObject({ name: 'Admin Person', email: 'admin@example.com' });
    expect(Object.keys(meBody.user).sort()).toEqual(['email', 'id', 'name']);
    expect(meBody.timezone).toBeNull();

    const dash = await get(h, '/api/dashboard', { cookie });
    expect(dash.status).toBe(200);
    const dashBody = (await dash.json()) as { state: string; kpis: unknown[]; header: { period: { start: string } } };
    expect(dashBody.state).toBe('empty');
    expect(dashBody.kpis).toHaveLength(8);
    expect(dashBody.header.period.start).toMatch(/^\d{4}-01-01$/);
    expect((await get(h, '/api/dashboard?year=20x6', { cookie })).status).toBe(400);

    const session = await get(h, '/api/auth/get-session', { cookie });
    expect(session.status).toBe(200);
    expectSecurityHeaders(session);

    const lower = await post(h, '/api/auth/sign-in/email', { email: 'admin@example.com', password: PASSWORD });
    expect(lower.status).toBe(200);
  });

  it('sets an httpOnly SameSite=Lax session cookie', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
    const sessionCookie = res.headers.getSetCookie().find((c) => c.startsWith('odw.session_token=')) ?? '';
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/SameSite=Lax/i);
    expect(sessionCookie).not.toMatch(/;\s*Secure/i);
  });

  it('rejects a wrong password with the Better Auth message', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: 'wrong password value' });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).toContain('Invalid email or password');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('odw.session_token=') && !/Max-Age=0/i.test(c))).toBe(false);
  });

  it('keeps public sign-up disabled', async () => {
    const h = makeHarness();
    const res = await post(h, '/api/auth/sign-up/email', { name: 'Intruder', email: 'intruder@example.com', password: PASSWORD });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(users.countAll(h.handle.db)).toBe(0);
  });

  it('signs out', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    const out = await post(h, '/api/auth/sign-out', {}, { cookie });
    expect(out.status).toBe(200);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(401);
  });

  it('uses Secure cookies and HSTS when the public URL is https', async () => {
    const h = makeHarness({ secure: true });
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
    expect(res.status).toBe(200);
    const sessionCookie = res.headers.getSetCookie().find((c) => c.includes('odw.session_token=')) ?? '';
    expect(sessionCookie).toMatch(/;\s*Secure/i);
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expectSecurityHeaders(res, true);
    expectSecurityHeaders(await get(h, '/'), true);
    const cookie = cookieHeader(res);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(200);
  });

  it('uses the __Host- cookie prefix over https: Secure, Path=/, no Domain, read back and cleared under that name (§11.7)', async () => {
    const h = makeHarness({ secure: true });
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
    expect(res.status).toBe(200);
    const setCookies = res.headers.getSetCookie();
    expect(setCookies.length).toBeGreaterThan(0);
    const sessionCookie = setCookies.find((c) => c.startsWith('__Host-odw.session_token=')) ?? '';
    expect(sessionCookie).not.toBe('');
    for (const c of setCookies) {
      expect(c.startsWith('__Host-')).toBe(true);
      expect(c).toMatch(/;\s*Secure/i);
      expect(c).toMatch(/;\s*Path=\/(;|$)/i);
      expect(c).not.toMatch(/;\s*Domain=/i);
    }
    const cookie = cookieHeader(res);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(200);
    expect((await get(h, '/api/me', { cookie: cookie.replace('__Host-', '__Secure-') })).status).toBe(401);

    const passkeyOptions = await get(h, '/api/auth/passkey/generate-authenticate-options');
    expect(passkeyOptions.status).toBe(200);
    for (const c of passkeyOptions.headers.getSetCookie()) expect(c.startsWith('__Host-')).toBe(true);

    const out = await post(h, '/api/auth/sign-out', {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.getSetCookie().some((c) => c.startsWith('__Host-odw.session_token=') && /Max-Age=0/i.test(c))).toBe(true);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(401);
  });

  it('keeps an unprefixed session cookie over plain http, where __Host- cannot be set', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const res = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
    for (const c of res.headers.getSetCookie()) expect(c).not.toMatch(/^__(Host|Secure)-/);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('odw.session_token='))).toBe(true);
  });

  it('never returns session tokens in JSON bodies (sign-in, get-session, list-sessions)', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const signIn = await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: PASSWORD });
    expect(signIn.status).toBe(200);
    const cookie = cookieHeader(signIn);
    const raw = cookie.split('; ').find((c) => c.startsWith('odw.session_token='))?.slice('odw.session_token='.length) ?? '';
    const tokenValue = decodeURIComponent(raw).split('.')[0] ?? '';
    expect(tokenValue.length).toBeGreaterThan(10);

    const signInBody = await signIn.text();
    expect(signInBody).not.toContain(tokenValue);
    const signInJson = JSON.parse(signInBody) as Record<string, unknown>;
    expect(signInJson).not.toHaveProperty('token');
    expect(signInJson).toHaveProperty('user');

    const session = await get(h, '/api/auth/get-session', { cookie });
    expect(session.status).toBe(200);
    const sessionBody = await session.text();
    expect(sessionBody).not.toContain(tokenValue);
    const sessionJson = JSON.parse(sessionBody) as { session: Record<string, unknown>; user: { email: string } };
    expect(sessionJson.session).not.toHaveProperty('token');
    expect(sessionJson.session).toHaveProperty('expiresAt');
    expect(sessionJson.user.email).toBe('admin@example.com');

    const list = await get(h, '/api/auth/list-sessions', { cookie });
    expect(list.status).toBe(200);
    const listBody = await list.text();
    expect(listBody).not.toContain(tokenValue);
    const sessions = JSON.parse(listBody) as Record<string, unknown>[];
    expect(sessions.length).toBeGreaterThan(0);
    for (const entry of sessions) expect(entry).not.toHaveProperty('token');
  });

  it('keeps the admin name bounds on Better Auth update-user', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    for (const name of ['x'.repeat(101), '   ', '']) {
      const res = await post(h, '/api/auth/update-user', { name }, { cookie });
      expect(res.status).toBe(400);
    }
    const me = (await (await get(h, '/api/me', { cookie })).json()) as { user: { name: string } };
    expect(me.user.name).toBe('Admin Person');
    const ok = await post(h, '/api/auth/update-user', { name: '  New Name  ' }, { cookie });
    expect(ok.status).toBe(200);
    const after = (await (await get(h, '/api/me', { cookie })).json()) as { user: { name: string } };
    expect(after.user.name).toBe('New Name');
  });
});

describe('JSON content type on API writes (§11.7 CSRF row)', () => {
  it('rejects form-encoded and text bodies on Better Auth routes with 415', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const form = await h.request(`${h.origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(ADMIN.email)}&password=${encodeURIComponent(PASSWORD)}`,
    });
    expect(form.status).toBe(415);
    expect(await form.json()).toEqual({ error: 'unsupported_media_type' });
    expect(form.headers.getSetCookie()).toEqual([]);
    const untyped = await h.request(`${h.origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { origin: h.origin },
      body: JSON.stringify({ email: ADMIN.email, password: PASSWORD }),
    });
    expect([415]).toContain(untyped.status);
  });

  it('rejects a non-JSON content type even with an empty body', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    const res = await h.request(`${h.origin}/api/setup/key/confirm-backup`, {
      method: 'POST',
      headers: { origin: h.origin, cookie, 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(415);
    expect((await (await get(h, '/api/setup/key', { cookie })).json()) as { backupConfirmed: boolean }).toMatchObject({ backupConfirmed: false });
    const signOut = await h.request(`${h.origin}/api/auth/sign-out`, { method: 'POST', headers: { origin: h.origin, cookie, 'content-type': 'text/plain' } });
    expect(signOut.status).toBe(415);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(200);
  });

  it('accepts a bodyless write without a content type (web confirm-backup) and a JSON sign-out', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    const bare = await h.request(`${h.origin}/api/auth/sign-out`, { method: 'POST', headers: { origin: h.origin, cookie } });
    expect(bare.status).toBe(200);
    expect((await get(h, '/api/dashboard', { cookie })).status).toBe(401);
  });
});

describe('login throttling (§11.7: 5 failed attempts per 15 min per client address)', () => {
  const FIFTEEN_MIN = 15 * 60 * 1000;

  async function attempt(h: Harness, password: string): Promise<Response> {
    return post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password });
  }

  it('locks out after 5 failures, even with the right password, until the window passes', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
    const locked = await attempt(h, PASSWORD);
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(locked.headers.getSetCookie().some((c) => c.startsWith('odw.session_token='))).toBe(false);
    // Passkey sign-in shares the lock.
    expect((await get(h, '/api/auth/passkey/generate-authenticate-options')).status).toBe(429);

    h.advanceClock(FIFTEEN_MIN + 1000);
    expect((await attempt(h, PASSWORD)).status).toBe(200);
  });

  it('does not count successful sign-ins', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 4; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
    expect((await attempt(h, PASSWORD)).status).toBe(200);
    expect((await attempt(h, PASSWORD)).status).toBe(200);
  });

  it('lets old failures expire from the 15-minute window', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 4; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
    h.advanceClock(FIFTEEN_MIN + 1000);
    for (let i = 0; i < 4; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
    expect((await attempt(h, PASSWORD)).status).toBe(200);
  });

  it('cannot be bypassed with parallel attempts', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => attempt(h, `wrong password ${i}`)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(7);
  });

  it.each(['/api/auth/sign-in/email/', '/api/auth//sign-in/email', '/api/auth/sign-in/EMAIL', '/api/auth/sign-in/e%6dail'])(
    'cannot be bypassed through the path variant %s',
    async (variant) => {
      const h = makeHarness();
      await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) statuses.push((await post(h, variant, { email: ADMIN.email, password: `wrong ${i}` })).status);
      // The variant must never reach the sign-in handler, where it could fail (401) without being counted.
      expect(statuses.every((s) => s === 404 || s === 429)).toBe(true);
    },
  );

  it('does not escalate: a second lockout lasts one window, like the first', async () => {
    // Better Auth's own per-minute request cap reads the wall clock; move it with the throttle clock so only the
    // throttle under test can refuse an attempt.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = makeHarness();
      const advance = (ms: number) => {
        h.advanceClock(ms);
        vi.setSystemTime(Date.now() + ms);
      };
      await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
      for (let i = 0; i < 5; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
      advance(FIFTEEN_MIN + 1000);
      for (let i = 0; i < 5; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
      const locked = await attempt(h, PASSWORD);
      expect(locked.status).toBe(429);
      expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
      expect(Number(locked.headers.get('retry-after'))).toBeLessThanOrEqual(FIFTEEN_MIN / 1000);
      advance(FIFTEEN_MIN + 1000);
      expect((await attempt(h, PASSWORD)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count malformed or unsupported sign-in requests', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    const raw = (body: string, contentType: string) =>
      h.request(`${h.origin}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: h.origin, 'content-type': contentType }, body });
    // Better Auth's own limiter allows 10 sign-in requests per minute: stay below it (3 + 3 + 3 = 9).
    for (let i = 0; i < 3; i++) expect((await raw('{"email":', 'application/json')).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await raw('email=a&password=b', 'application/x-www-form-urlencoded')).status).toBe(415);
    for (let i = 0; i < 2; i++) expect((await post(h, '/api/auth/sign-in/email', { email: 'not-an-email', password: 'x' })).status).toBe(400);
    expect((await attempt(h, PASSWORD)).status).toBe(200);
  });

  it('does not count a passkey verification without a challenge (400 CHALLENGE_NOT_FOUND)', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 6; i++) {
      const res = await post(h, '/api/auth/passkey/verify-authentication', { response: { id: 'AAAA', rawId: 'AAAA', type: 'public-key', response: {} } });
      expect(res.status).toBe(400);
    }
    expect((await attempt(h, PASSWORD)).status).toBe(200);
  });

  it('counts failed passkey verifications (unknown credential, 401) toward the same lock', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) {
      const options = await get(h, '/api/auth/passkey/generate-authenticate-options');
      expect(options.status).toBe(200);
      const res = await post(
        h,
        '/api/auth/passkey/verify-authentication',
        { response: { id: `unknown-${i}`, rawId: `unknown-${i}`, type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' }, clientExtensionResults: {} } },
        { cookie: cookieHeader(options) },
      );
      expect(res.status).toBe(401);
    }
    const locked = await attempt(h, PASSWORD);
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
  });

  it('locks out only the failing client address, not other clients', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) expect((await attempt(h, `wrong password ${i}`)).status).toBe(401);
    expect((await attempt(h, PASSWORD)).status).toBe(429);
    const other = await h.requestFrom('::ffff:203.0.113.200', `${h.origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: ADMIN.email, password: PASSWORD }),
    });
    expect(other.status).toBe(200);
  });
});

describe('client address behind a trusted proxy (ODW_TRUSTED_PROXIES)', () => {
  const PROXY = '192.0.2.10';

  function signIn(h: Harness, from: string, password: string, xff?: string): Promise<Response> {
    const headers: Record<string, string> = { origin: h.origin, 'content-type': 'application/json' };
    if (xff !== undefined) headers['x-forwarded-for'] = xff;
    return h.requestFrom(from, `${h.origin}/api/auth/sign-in/email`, { method: 'POST', headers, body: JSON.stringify({ email: ADMIN.email, password }) });
  }

  it('keys the lockout on the forwarded client, so one client cannot lock out the others behind the proxy', async () => {
    const h = makeHarness({ trustedProxies: [`${PROXY}/32`] });
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) expect((await signIn(h, `::ffff:${PROXY}`, `wrong ${i}`, '203.0.113.66')).status).toBe(401);
    const locked = await signIn(h, `::ffff:${PROXY}`, PASSWORD, '203.0.113.66');
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
    // A spoofed leftmost entry does not let the attacker escape: the proxy appended the real address.
    expect((await signIn(h, PROXY, PASSWORD, '198.51.100.1, 203.0.113.66')).status).toBe(429);
    // The admin behind the same proxy is unaffected.
    expect((await signIn(h, PROXY, PASSWORD, '203.0.113.77')).status).toBe(200);
  });

  it('ignores X-Forwarded-For from a peer that is not a trusted proxy', async () => {
    const h = makeHarness({ trustedProxies: [`${PROXY}/32`] });
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) expect((await signIn(h, h.peer, `wrong ${i}`, `203.0.113.${i + 1}`)).status).toBe(401);
    const locked = await signIn(h, h.peer, PASSWORD, '203.0.113.99');
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
  });

  it('ignores X-Forwarded-For entirely when no proxy is trusted (the default)', async () => {
    const h = makeHarness();
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    for (let i = 0; i < 5; i++) expect((await signIn(h, PROXY, `wrong ${i}`, `203.0.113.${i + 1}`)).status).toBe(401);
    expect((await signIn(h, PROXY, PASSWORD, '203.0.113.99')).status).toBe(429);
  });

  it('hands Better Auth the same client address (rate limiter and session record)', async () => {
    const h = makeHarness({ trustedProxies: [`${PROXY}/32`] });
    await post(h, '/api/setup/admin', { setupToken: h.token, ...ADMIN });
    expect((await signIn(h, PROXY, PASSWORD, '203.0.113.55')).status).toBe(200);
    expect((await signIn(h, h.peer, PASSWORD, '203.0.113.56')).status).toBe(200);
    const rows = h.handle.sqlite.prepare('SELECT ip_address AS ip FROM session ORDER BY created_at').all() as { ip: string }[];
    // The untrusted peer's X-Forwarded-For (203.0.113.56) is ignored; the trusted proxy's is used.
    expect(rows.map((r) => r.ip).sort()).toEqual(['203.0.113.55', h.peer].sort());
  });
});

describe('passkey endpoints without a session', () => {
  it('requires a session for registration options and writes no row', async () => {
    const h = makeHarness();
    const res = await get(h, '/api/auth/passkey/generate-register-options');
    expect(res.status).toBe(401);
    const n = h.handle.sqlite.prepare('SELECT count(*) AS n FROM verification').get() as { n: number };
    expect(n.n).toBe(0);
  });

  it('rate limits authentication options, which write a challenge row per call', async () => {
    const h = makeHarness();
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await get(h, '/api/auth/passkey/generate-authenticate-options')).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(10).every((s) => s === 429)).toBe(true);
    const n = h.handle.sqlite.prepare('SELECT count(*) AS n FROM verification').get() as { n: number };
    expect(n.n).toBeLessThanOrEqual(10);
  });
});

describe('key backup and setup completion', () => {
  it('walks the wizard: key info -> confirm backup -> timezone', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);

    const key = await get(h, '/api/setup/key', { cookie });
    expect(await key.json()).toEqual({ keyId: 'kid-test-01', source: 'file', path: '/secrets/odw.key', backupConfirmed: false });

    const early = await post(h, '/api/setup/complete', { timezone: 'Europe/Istanbul' }, { cookie });
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: 'key_backup_not_confirmed' });

    // The web client posts without a body.
    const confirm = await h.request(`${h.origin}/api/setup/key/confirm-backup`, { method: 'POST', headers: { origin: h.origin, cookie } });
    expect(confirm.status).toBe(200);
    expect(await confirm.json()).toEqual({ ok: true });

    for (const timezone of ['Not/AZone', '', '../etc/passwd', 42]) {
      expect((await post(h, '/api/setup/complete', { timezone }, { cookie })).status).toBe(400);
    }
    const done = await post(h, '/api/setup/complete', { timezone: 'Europe/Istanbul' }, { cookie });
    expect(done.status).toBe(200);

    expect(await (await get(h, '/api/setup/status')).json()).toEqual({ adminExists: true, setupComplete: true, keyBackupConfirmed: true });
    expect(((await (await get(h, '/api/me', { cookie })).json()) as { timezone: string }).timezone).toBe('Europe/Istanbul');
  });

  it('requires a session for the key routes and the CSRF origin for confirm-backup', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    expect((await h.request(`${h.origin}/api/setup/key/confirm-backup`, { method: 'POST', headers: { origin: h.origin } })).status).toBe(401);
    expect(
      (await h.request(`${h.origin}/api/setup/key/confirm-backup`, { method: 'POST', headers: { origin: 'http://evil.example', cookie } })).status,
    ).toBe(403);
  });
});

describe('logging', () => {
  it('routes Better Auth API errors through the scrubbing logger, never raw to the console', async () => {
    const h = makeHarness();
    const auth = createAuth({
      db: h.handle.db,
      publicOrigin: h.origin,
      secret: 'test-session-secret-with-enough-length-0123',
      logger: createLogger({ level: 'debug', destination: { write: (s: string) => void h.logs.push(s) } }),
    });
    const printed: string[] = [];
    const capture = (...args: unknown[]) => void printed.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    const spies = [
      vi.spyOn(console, 'error').mockImplementation(capture),
      vi.spyOn(console, 'warn').mockImplementation(capture),
      vi.spyOn(console, 'log').mockImplementation(capture),
      vi.spyOn(console, 'info').mockImplementation(capture),
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (printed.push(String(chunk)), true)),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (printed.push(String(chunk)), true)),
    ];
    const secretish = 'abcdef0123456789abcdef0123456789abcd';
    try {
      const res = await auth.handler(
        new Request(`${h.origin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { origin: h.origin, 'x-odw-client-ip': '192.0.2.77', 'content-type': `text/plain; user=victim@example.com; session_token=${secretish}` },
          body: '{}',
        }),
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      const bad = await auth.handler(
        new Request(`${h.origin}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: h.origin, 'x-odw-client-ip': '192.0.2.77', 'content-type': 'application/json' }, body: '{"email":' }),
      );
      expect(bad.status).toBeGreaterThanOrEqual(400);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(printed.join('\n')).not.toContain('victim@example.com');
    expect(printed.join('\n')).not.toContain(secretish);
    expect(printed.filter((p) => p.includes('Better Auth'))).toEqual([]);
    const all = h.logs.join('');
    expect(all).toContain('auth api error');
    expect(all).not.toContain('victim@example.com');
    expect(all).not.toContain(secretish);
  });

  it('never writes the setup token, password, email or session cookie to the log', async () => {
    const h = makeHarness();
    const cookie = await createAdminAndSignIn(h);
    await post(h, '/api/auth/sign-in/email', { email: ADMIN.email, password: 'wrong password value' });
    await post(h, '/api/auth/sign-up/email', { name: 'X', email: 'intruder@example.com', password: PASSWORD });
    await get(h, '/api/dashboard', { cookie });
    const all = h.logs.join('');
    expect(h.logs.length).toBeGreaterThan(0);
    const sessionToken = cookie.split('; ').find((c) => c.startsWith('odw.session_token='))?.split('=')[1] ?? 'missing';
    for (const secret of [h.token, PASSWORD, 'wrong password value', 'admin@example.com', 'Admin@Example.com', 'intruder@example.com', sessionToken, decodeURIComponent(sessionToken)]) {
      expect(all).not.toContain(secret);
    }
  });
});
