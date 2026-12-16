// Lookup report pages are client routes even when the login has a dot (P3: GitLab usernames may, e.g.
// /lookup/<provider>/example.user). Before this, the SPA fallback took the dot for a missing file and answered a plain
// 404, so a valid GitLab lookup page never loaded. With the lookup off nothing changes: a dotted path is still a 404.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalLogin, LOOKUP_PROVIDER as GITLAB } from '@odw/provider-gitlab';
import { mountSpa } from './spa.js';

let dist: string;
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'odw-spa-'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>t</title></head><body></body></html>');
});
afterEach(() => rmSync(dist, { recursive: true, force: true }));

function app(lookup: boolean, lanes: readonly string[] = ['example-provider', GITLAB.provider]): Hono {
  const a = new Hono();
  // As the app wires it: a lane that is on and a login that lane accepts (here: GitLab's rule allows a dot).
  const isReportPath = (provider: string, login: string) => lanes.includes(provider) && (provider === GITLAB.provider ? canonicalLogin(login) !== null : !login.includes('.'));
  mountSpa(a, dist, lookup ? { lookup: { turnstileSiteKey: null, providers: lanes, isReportPath } } : {});
  return a;
}

describe('lookup report paths with a dot in the login', () => {
  it('with the lookup on, /lookup/:provider/:login serves the marked page; other dotted paths stay 404', async () => {
    const on = app(true);
    const res = await on.request(`/lookup/${GITLAB.provider}/example.user`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(await res.text()).toContain('<meta name="odw-lookup" content="on"');
    expect((await on.request(`/lookup/${GITLAB.provider}/example.user?year=2025`)).status).toBe(200);
    for (const path of ['/favicon.png', '/lookup/example.user', `/lookup/${GITLAB.provider}/a/b.js`, '/assets/x.js', '/me/x.json']) {
      expect((await on.request(path)).status, path).toBe(404);
    }
  });

  it('with the lookup on but the GitLab lane off, a dotted lookup path is a 404 as before; so is one the lane refuses', async () => {
    const githubOnly = app(true, ['example-provider']);
    for (const path of [`/lookup/${GITLAB.provider}/example.user`, '/lookup/example-provider/example.user']) {
      expect((await githubOnly.request(path)).status, path).toBe(404);
    }
    expect((await githubOnly.request('/lookup/example-provider/octocat')).status).toBe(200);
    const on = app(true);
    for (const path of ['/lookup/example-provider/example.user', `/lookup/${GITLAB.provider}/example.git`, `/lookup/${GITLAB.provider}/a..b`]) {
      expect((await on.request(path)).status, path).toBe(404);
    }
  });

  it('with the lookup off (the self-host default) a dotted lookup path is a 404 as before', async () => {
    const off = app(false);
    expect((await off.request(`/lookup/${GITLAB.provider}/example.user`)).status).toBe(404);
    expect((await off.request(`/lookup/${GITLAB.provider}/octocat`)).status).toBe(200);
  });
});

describe('ODW_PRIVACY_FILE: GET /privacy', () => {
  const html = Buffer.from('<!doctype html><html><body><h1>Policy for example.org</h1></body></html>');
  const privacyApp = (privacyHtml?: Buffer): Hono => {
    const a = new Hono();
    mountSpa(a, dist, privacyHtml !== undefined ? { privacyHtml } : {});
    return a;
  };

  it('set: the file bytes as html with a short public cache; HEAD too', async () => {
    const a = privacyApp(html);
    const res = await a.request('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(Buffer.from(await res.arrayBuffer()).equals(html)).toBe(true);
    expect((await a.request('/privacy', { method: 'HEAD' })).status).toBe(200);
  });

  it('/privacy/erasure still goes to the SPA; unset: /privacy is the SPA fallback as before', async () => {
    const res = await privacyApp(html).request('/privacy/erasure');
    expect(await res.text()).toContain('<title>t</title>');
    const unset = await privacyApp().request('/privacy');
    expect(unset.status).toBe(200);
    expect(unset.headers.get('cache-control')).toBe('no-cache');
    expect(await unset.text()).toContain('<title>t</title>');
  });
});
