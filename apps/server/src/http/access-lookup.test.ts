// ODW_PUBLIC_LOOKUP on and off at the application edge: the routes it adds (exactly LOOKUP_API_ROUTES, no session),
// the page marker, the Content-Security-Policy and noindex. Off must leave all of them as in v1.2.5.
import { createLookupStore } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, describe, expect, it } from 'vitest';
import { createLookupService } from '../lookup/service.js';
import { fakeLookupHttp, fakeVerifier, SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { LOOKUP_API_ROUTES } from './access.js';
import { CONTENT_SECURITY_POLICY, TURNSTILE_CONTENT_SECURITY_POLICY } from './security.js';

const P = LOOKUP_PROVIDER.provider;
const harnesses: P2Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.close();
});

function harness(lookup: 'off' | 'on' | 'no-challenge', siteKey = '1x00000000000000000000AA'): P2Harness {
  const h = createP2Harness(
    lookup === 'off'
      ? {}
      : {
          lookup: ({ handle, audit, logger, clock }) =>
            createLookupService({
              store: createLookupStore(handle.sqlite),
              http: fakeLookupHttp(),
              token: SYNTHETIC_LOOKUP_TOKEN,
              turnstile: lookup === 'on' ? { siteKey, verifier: fakeVerifier() } : null,
              dailyLimit: 1000,
              clientHash: (k) => k,
              audit,
              logger,
              now: () => clock.now(),
            }),
        },
  );
  harnesses.push(h);
  return h;
}

const routeKeys = (h: P2Harness) => [...new Set(h.app.routes.map((r) => `${r.method} ${r.path}`))];

describe('public lookup routes', () => {
  it('lists exactly these lookup routes', () => {
    expect([...LOOKUP_API_ROUTES].sort()).toEqual(['GET /api/lookup/:provider/:login', 'ALL /api/lookup/*'].sort());
  });

  it('flag on adds exactly LOOKUP_API_ROUTES; flag off adds none', () => {
    const off = new Set(routeKeys(harness('off')));
    const on = routeKeys(harness('on'));
    expect(on.filter((k) => !off.has(k)).sort()).toEqual([...LOOKUP_API_ROUTES].sort());
    expect([...off].filter((k) => k.includes('/lookup'))).toEqual([]);
  });

  it('flag on: the lookup answers without a session (no 401); flag off: the API catch-all 404', async () => {
    const on = harness('on');
    const res = await on.get(`/api/lookup/${P}/octocat`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'challenge_required' });

    const off = harness('off');
    const missing = await off.get(`/api/lookup/${P}/octocat`);
    const other = await off.get('/api/no-such-route');
    expect(missing.status).toBe(other.status);
    expect(await missing.text()).toBe(await other.text());
  });
});

describe('page marker, CSP and noindex', () => {
  it('flag off: the HTML, the CSP and the headers are unchanged', async () => {
    const h = harness('off');
    for (const path of ['/', '/index.html', '/lookup', `/lookup/${P}/octocat`]) {
      const res = await h.get(path);
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html, path).toBe('<!doctype html><html><body><div id="root"></div></body></html>');
      expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
      expect(res.headers.get('x-robots-tag')).toBeNull();
    }
  });

  it('flag on: every page carries the marker with the site key, /lookup pages are noindex', async () => {
    const h = harness('on');
    for (const path of ['/', '/index.html', '/lookup', `/lookup/${P}/octocat`, '/dashboard']) {
      const res = await h.get(path);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain('<meta name="odw-lookup" content="on" data-turnstile-sitekey="1x00000000000000000000AA" />');
      expect(res.headers.get('x-robots-tag'), path).toBe(path.startsWith('/lookup') ? 'noindex' : null);
    }
  });

  it('flag on: only the /lookup pages allow the Turnstile widget in the CSP; every other response keeps the v1.2.5 policy', async () => {
    const h = harness('on');
    for (const path of ['/lookup', `/lookup/${P}/octocat`]) {
      expect((await h.get(path)).headers.get('content-security-policy'), path).toBe(TURNSTILE_CONTENT_SECURITY_POLICY);
    }
    for (const path of ['/', '/index.html', '/dashboard', '/lookups', '/api/setup/status']) {
      expect((await h.get(path)).headers.get('content-security-policy'), path).toBe(CONTENT_SECURITY_POLICY);
    }
  });

  it('flag on without a challenge: marker without a site key and the v1.2.5 CSP', async () => {
    const h = harness('no-challenge');
    const res = await h.get('/');
    expect(await res.text()).toContain('<meta name="odw-lookup" content="on" />');
    expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
  });

  it('escapes the site key in the marker', async () => {
    const h = harness('on', 'a"><script>x</script>');
    const html = await (await h.get('/')).text();
    expect(html).not.toContain('<script>x');
    expect(html).toContain('data-turnstile-sitekey="a&quot;&gt;&lt;script&gt;x&lt;/script&gt;"');
  });
});
