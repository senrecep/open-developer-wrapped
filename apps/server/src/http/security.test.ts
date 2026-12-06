// Security headers on every kind of response (report §11.7): SPA routes (including the share and data-settings
// screens), API successes and errors, and the health check.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, createLifecycleHarness, type LifecycleHarness } from '../test-support/lifecycle.js';
import { CONTENT_SECURITY_POLICY, HSTS, PERMISSIONS_POLICY } from './security.js';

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
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; " +
        "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-inline');
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval');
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
