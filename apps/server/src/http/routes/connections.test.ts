// The OAuth start route accepts only navigations from ODW itself (Sec-Fetch-Site, else Origin/Referer); the callback,
// which the provider always reaches cross-site, is not guarded. A bare Hono app over a spy service: no database, no network.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AuthSession } from '../../auth.js';
import type { ConnectionsService } from '../../connections/service.js';
import { createLogger } from '../../logger.js';
import type { ApiEnv } from '../env.js';
import { isSameOriginNavigation } from '../security.js';
import { connectionRoutes } from './connections.js';

const PUBLIC_ORIGIN = 'https://odw.example.test';
const PROVIDER_URL = 'https://provider.example.test/authorize?state=s';
const START = '/connections/oauth/github/start?authMethodId=github_app_user';

function setup(publicOrigin: string | null = PUBLIC_ORIGIN) {
  const calls = { startWeb: 0, completeWeb: 0 };
  const service = {
    async startWeb() {
      calls.startWeb += 1;
      return new URL(PROVIDER_URL);
    },
    async completeWeb() {
      calls.completeWeb += 1;
      return { id: 'conn-1' };
    },
    ...(publicOrigin !== null ? { publicOrigin } : {}),
  } as unknown as ConnectionsService;
  const logger = createLogger({ level: 'silent', destination: { write: () => undefined } });
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('session', { user: { id: 'admin-1' } } as unknown as AuthSession);
    await next();
  });
  app.route('/connections', connectionRoutes(service, logger));
  const get = (path: string, headers: Record<string, string> = {}) => app.request(`${PUBLIC_ORIGIN}${path}`, { headers });
  return { calls, get };
}

const refused = (res: Response) => {
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('/connections?error=csrf');
};
const started = (res: Response) => {
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe(PROVIDER_URL);
};

describe('GET /oauth/:provider/start origin guard', () => {
  for (const site of ['cross-site', 'same-site', 'CROSS-SITE', 'bogus']) {
    it(`refuses Sec-Fetch-Site: ${site} without starting a flow`, async () => {
      const t = setup();
      refused(await t.get(START, { 'sec-fetch-site': site }));
      expect(t.calls.startWeb).toBe(0);
    });
  }

  it('refuses a cross-site navigation even when it carries a matching Referer', async () => {
    const t = setup();
    refused(await t.get(START, { 'sec-fetch-site': 'cross-site', referer: `${PUBLIC_ORIGIN}/connections` }));
    expect(t.calls.startWeb).toBe(0);
  });

  for (const site of ['same-origin', 'none', ' Same-Origin ']) {
    it(`starts the flow for Sec-Fetch-Site: ${site.trim()}`, async () => {
      const t = setup();
      started(await t.get(START, { 'sec-fetch-site': site }));
      expect(t.calls.startWeb).toBe(1);
    });
  }

  it('refuses a request with no Sec-Fetch-Site and a foreign Referer', async () => {
    const t = setup();
    refused(await t.get(START, { referer: 'https://attacker.example.net/page' }));
    expect(t.calls.startWeb).toBe(0);
  });

  it('refuses a request with no Sec-Fetch-Site and a foreign or opaque Origin', async () => {
    for (const origin of ['https://attacker.example.net', 'null', 'not a url']) {
      const t = setup();
      refused(await t.get(START, { origin }));
      expect(t.calls.startWeb).toBe(0);
    }
  });

  it('refuses when Origin matches but Referer does not', async () => {
    const t = setup();
    refused(await t.get(START, { origin: PUBLIC_ORIGIN, referer: 'https://attacker.example.net/' }));
    expect(t.calls.startWeb).toBe(0);
  });

  it('starts the flow with no Sec-Fetch-Site and a same-origin Referer', async () => {
    const t = setup();
    started(await t.get(START, { referer: `${PUBLIC_ORIGIN}/connections` }));
    expect(t.calls.startWeb).toBe(1);
  });

  it('starts the flow for a legacy client that sends no fetch metadata, Origin or Referer', async () => {
    const t = setup();
    started(await t.get(START));
    expect(t.calls.startWeb).toBe(1);
  });

  it('refuses a header-less request on a plain-http, non-loopback public origin (browsers send no fetch metadata there)', async () => {
    const t = setup('http://odw.example.test');
    refused(await t.get(START));
    expect(t.calls.startWeb).toBe(0);
  });

  it('starts the flow for a header-less request on a loopback http public origin', async () => {
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      const t = setup(origin);
      started(await t.get(START));
      expect(t.calls.startWeb).toBe(1);
    }
  });

  it('refuses a header-less request when the service exposes no public origin', async () => {
    const t = setup(null);
    refused(await t.get(START));
    expect(t.calls.startWeb).toBe(0);
  });

  it('fails closed on a Referer when the service exposes no public origin', async () => {
    const t = setup(null);
    refused(await t.get(START, { referer: `${PUBLIC_ORIGIN}/connections` }));
    expect(t.calls.startWeb).toBe(0);
  });
});

describe('GET /oauth/callback', () => {
  it('is not guarded: the provider redirect arrives cross-site and still completes', async () => {
    const t = setup();
    const res = await t.get('/connections/oauth/callback?code=c&state=s', { 'sec-fetch-site': 'cross-site', referer: 'https://provider.example.test/' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/connections?connected=conn-1');
    expect(t.calls.completeWeb).toBe(1);
  });
});

describe('isSameOriginNavigation', () => {
  const headers = (h: Record<string, string>) => (name: string) => h[name];
  it('compares Origin and Referer by parsed origin', () => {
    expect(isSameOriginNavigation(headers({ referer: `${PUBLIC_ORIGIN}/a?b=c` }), PUBLIC_ORIGIN)).toBe(true);
    expect(isSameOriginNavigation(headers({ referer: 'https://odw.example.test:8443/' }), PUBLIC_ORIGIN)).toBe(false);
    expect(isSameOriginNavigation(headers({ referer: 'http://odw.example.test/' }), PUBLIC_ORIGIN)).toBe(false);
  });
  it('lets a header-less request through only on a secure-context public origin', () => {
    const none = headers({});
    expect(isSameOriginNavigation(none, PUBLIC_ORIGIN)).toBe(true);
    expect(isSameOriginNavigation(none, 'http://localhost:3000')).toBe(true);
    expect(isSameOriginNavigation(none, 'http://odw.example.test')).toBe(false);
    expect(isSameOriginNavigation(none, 'http://192.0.2.10:3000')).toBe(false);
    expect(isSameOriginNavigation(none, undefined)).toBe(false);
    // A matching Origin/Referer still passes on plain http.
    expect(isSameOriginNavigation(headers({ referer: 'http://odw.example.test/x' }), 'http://odw.example.test')).toBe(true);
  });
});
