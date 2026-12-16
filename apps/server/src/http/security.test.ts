// Security headers on every kind of response (report §11.7): SPA routes (including the share and data-settings
// screens), API successes and errors, and the health check.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, createLifecycleHarness, type LifecycleHarness } from '../test-support/lifecycle.js';
import {
  CONTENT_SECURITY_POLICY,
  EMBED_CONTENT_SECURITY_POLICY,
  EMBED_PATH_PREFIX,
  HSTS,
  NUMBER_FLOW_STYLE_HASH,
  PERMISSIONS_POLICY,
  PRIVACY_CONTENT_SECURITY_POLICY,
  securityHeaders,
} from './security.js';

let h: LifecycleHarness;
let cookie: string;
beforeAll(async () => {
  h = createLifecycleHarness();
  cookie = await h.signIn();
});
afterAll(() => h.close());

function expectSecurityHeaders(res: Response, label: string): void {
  expect(res.headers.get('content-security-policy'), label).toBe(CONTENT_SECURITY_POLICY);
  expect(res.headers.get('x-content-type-options'), label).toBe('nosniff');
  expect(res.headers.get('referrer-policy'), label).toBe('no-referrer');
  expect(res.headers.get('x-frame-options'), label).toBe('DENY');
  expect(res.headers.get('permissions-policy'), label).toBe(PERMISSIONS_POLICY);
}

describe('security headers', () => {
  it('keeps the Content-Security-Policy string unchanged', () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'sha256-HR6/MuuYfB8aijiNP5MPm3YOR8WqVmL7UkE3Q8OslTs='; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; " +
        "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-inline');
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval');
  });

  it("allows NumberFlow's shadow-root stylesheet by the hash of the installed package", async () => {
    // number-flow is a web dependency: resolve it from apps/web, never from the server's own dependencies.
    const fromWeb = createRequire(new URL('../../../web/package.json', import.meta.url));
    const reactEntry = fromWeb.resolve('@number-flow/react');
    const cspModule = createRequire(reactEntry).resolve('number-flow/csp');
    const { buildStyles } = (await import(cspModule)) as { buildStyles: (suffix?: string) => readonly [string, string, string] };
    const shadowStyle = buildStyles('-react')[2];
    const hash = `'sha256-${createHash('sha256').update(shadowStyle, 'utf8').digest('base64')}'`;
    expect(hash).toBe(NUMBER_FLOW_STYLE_HASH);
    const styleSrc = CONTENT_SECURITY_POLICY.split('; ').find((d) => d.startsWith('style-src '));
    expect(styleSrc).toBe(`style-src 'self' ${NUMBER_FLOW_STYLE_HASH}`);
  });

  it('gives embed paths a deny-all policy and a cross-origin resource policy, and only them', async () => {
    expect(EMBED_PATH_PREFIX).toBe('/embed/');
    expect(EMBED_CONTENT_SECURITY_POLICY).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    const embed = await h.get('/embed/some-slug/card.svg');
    expect(embed.headers.get('content-security-policy')).toBe(EMBED_CONTENT_SECURITY_POLICY);
    expect(embed.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(embed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(embed.headers.get('referrer-policy')).toBe('no-referrer');
    for (const path of ['/', '/embed', '/embedded/x', '/api/me']) {
      const res = await h.get(path, cookie);
      expect(res.headers.get('content-security-policy'), path).toBe(CONTENT_SECURITY_POLICY);
      expect(res.headers.get('cross-origin-resource-policy'), path).toBe('same-origin');
    }
  });

  it.each(['/', '/wrapped/x/share', '/settings/data', '/dashboard'])('sets the full header set on the SPA route %s', async (path) => {
    const res = await h.get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expectSecurityHeaders(res, path);
  });

  it('sets the full header set on API responses: success, 401, 404 and refused writes', async () => {
    const cases: Array<[string, Promise<Response>, number]> = [
      ['GET /api/me (signed in)', h.get('/api/me', cookie), 200],
      ['GET /api/me (anonymous)', h.get('/api/me'), 401],
      ['GET /api/does-not-exist', h.get('/api/does-not-exist', cookie), 404],
      ['POST /api/account/export (wrong password)', h.post('/api/account/export', { password: 'not the password at all' }, cookie), 401],
      ['POST /api/account/export (form body)', h.post('/api/account/export', 'password=x', cookie, { 'content-type': 'application/x-www-form-urlencoded' }), 415],
    ];
    for (const [label, pending, status] of cases) {
      const res = await pending;
      expect(res.status, label).toBe(status);
      expectSecurityHeaders(res, label);
    }
  });

  it('sets the headers on the export download and the health check', async () => {
    const exported = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    expect(exported.status).toBe(200);
    await exported.text();
    expectSecurityHeaders(exported, 'export');
    const health = await h.get('/healthz');
    expect(health.status).toBe(200);
    expectSecurityHeaders(health, '/healthz');
  });

  it('adds HSTS only over https', async () => {
    expect((await h.get('/')).headers.get('strict-transport-security')).toBeNull();
    const secure = createLifecycleHarness({ secure: true });
    try {
      const res = await secure.get('/');
      expect(res.headers.get('strict-transport-security')).toBe(HSTS);
      expectSecurityHeaders(res, 'https /');
    } finally {
      secure.close();
    }
  });
});

describe('securityHeaders: operator privacy page', () => {
  const build = (privacyPage: boolean) => {
    const a = new Hono();
    a.use('*', securityHeaders({ secure: false, privacyPage }));
    a.get('*', (c) => c.text('ok'));
    return a;
  };

  it('only /privacy gets the script-free policy, and only when the page is on', async () => {
    const on = build(true);
    expect((await on.request('/privacy')).headers.get('content-security-policy')).toBe(PRIVACY_CONTENT_SECURITY_POLICY);
    expect((await on.request('/privacy/erasure')).headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect((await build(false).request('/privacy')).headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect((await on.request('/privacy')).headers.get('x-content-type-options')).toBe('nosniff');
  });
});
