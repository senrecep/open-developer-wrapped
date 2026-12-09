// GET /api/lookup/:provider/:login through the whole application (ODW_PUBLIC_LOOKUP=on): status codes, headers,
// caching, the same 404 for an unknown login and an opted-out account, the challenge, and no token in any answer.
import { createLookupStore } from '@odw/db';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, describe, expect, it } from 'vitest';
import { createLookupService, type LookupServiceDeps } from '../../lookup/service.js';
import { auditRows } from '../../test-support/audit.js';
import { fakeLookupHttp, fakeVerifier, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN, type FakeLookupHttp, type FakeVerifier } from '../../test-support/fixtures/lookup.js';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { LOOKUP_CACHE_CONTROL, LOOKUP_LIMIT_PER_MIN } from './lookup.js';

const P = LOOKUP_PROVIDER.provider;
const TOKEN_HEADER = { 'x-turnstile-token': 'XXXX.DUMMY.TOKEN.XXXX' };

const harnesses: P2Harness[] = [];
afterEach(() => {
  for (const h of harnesses.splice(0)) h.close();
});

interface LookupHarness extends P2Harness {
  http: FakeLookupHttp;
  verifier: FakeVerifier;
}

function harness(over: Partial<LookupServiceDeps> = {}): LookupHarness {
  const http = fakeLookupHttp();
  const verifier = fakeVerifier();
  const h = createP2Harness({
    lookup: ({ handle, audit, logger, clock }) =>
      createLookupService({
        store: createLookupStore(handle.sqlite),
        http,
        token: SYNTHETIC_LOOKUP_TOKEN,
        turnstile: { siteKey: '1x00000000000000000000AA', verifier },
        dailyLimit: 1000,
        clientHash: (k) => `test-${k}`,
        audit,
        logger,
        now: () => clock.now(),
        ...over,
      }),
  });
  harnesses.push(h);
  return Object.assign(h, { http, verifier });
}

describe('GET /api/lookup/:provider/:login', () => {
  it('answers 200 with the allow-listed report, a strong ETag, a shared-cache policy and noindex; 304 on revalidation', async () => {
    const h = harness();
    const res = await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(LOOKUP_CACHE_CONTROL);
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(res.headers.get('content-type')).toContain('application/json');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const body = (await res.json()) as { stale: boolean; report: Record<string, unknown> };
    expect(body.stale).toBe(false);
    expect(Object.keys(body.report).sort()).toEqual(
      ['version', 'lane', 'account', 'providerName', 'year', 'period', 'fetchedAt', 'contributions', 'providerCounts', 'privateContributions', 'topRepositories', 'unavailable'].sort(),
    );
    expect(JSON.stringify(body)).not.toContain('private-thing');

    const again = await h.get(`/api/lookup/${P}/octocat`, undefined, { 'if-none-match': etag ?? '' });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect(h.http.sent).toHaveLength(1);
  });

  it('redirects a non-canonical login (301, keeping the year) and refuses malformed logins and years (400)', async () => {
    const h = harness();
    const moved = await h.get(`/api/lookup/${P}/OctoCat?year=2025`);
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe(`/api/lookup/${P}/octocat?year=2025`);
    expect((await h.get(`/api/lookup/${P}/-bad-`)).status).toBe(400);
    expect(await (await h.get(`/api/lookup/${P}/${'a'.repeat(40)}`)).json()).toEqual({ error: 'invalid_login' });
    for (const y of ['2007', '2999', '20x5', '']) expect(await (await h.get(`/api/lookup/${P}/octocat?year=${y}`)).json(), y).toEqual({ error: 'invalid_year' });
    expect(h.http.sent).toHaveLength(0);
  });

  it('404 for an unknown provider and for unmatched lookup paths', async () => {
    const h = harness();
    expect((await h.get('/api/lookup/other/octocat')).status).toBe(404);
    expect((await h.get(`/api/lookup/${P}`)).status).toBe(404);
    expect((await h.post(`/api/lookup/${P}/octocat`, {})).status).toBe(404);
  });

  it('403 without or with a refused challenge; the challenge is checked before the provider', async () => {
    const h = harness();
    const missing = await h.get(`/api/lookup/${P}/octocat`);
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({ error: 'challenge_required' });
    expect(missing.headers.get('cache-control')).toBe('no-store');
    h.verifier.verdict = 'invalid';
    expect(await (await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER)).json()).toEqual({ error: 'challenge_failed' });
    h.verifier.verdict = 'unavailable';
    const down = await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).toBe('10');
    expect(h.http.sent).toHaveLength(0);
  });

  it('an opted-out account answers byte for byte like an unknown login', async () => {
    const h = harness();
    expect((await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER)).status).toBe(200);
    createLookupStore(h.handle.sqlite).block(LOOKUP_PROVIDER, OCTOCAT_ID, 'subject_request', h.clock.now().toISOString());
    h.clock.advance(60_000);
    // The first request after the block resolves the login again (one provider call), then answers from the cache.
    expect((await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER)).status).toBe(404);
    expect((await h.get(`/api/lookup/${P}/nobody-here`, undefined, TOKEN_HEADER)).status).toBe(404);
    const sent = h.http.sent.length;
    const blocked = await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    const unknown = await h.get(`/api/lookup/${P}/nobody-here`, undefined, TOKEN_HEADER);
    expect(blocked.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await blocked.text()).toBe(await unknown.text());
    const headers = (r: Response) => [...r.headers.entries()].filter(([k]) => k !== 'date' && k !== 'x-request-id');
    expect(headers(blocked)).toEqual(headers(unknown));
    expect(h.http.sent).toHaveLength(sent);
  });

  it('422 for an organization, 429 and 503 with Retry-After and no-store', async () => {
    const h = harness({ dailyLimit: 3 });
    const org = await h.get(`/api/lookup/${P}/example-org`, undefined, TOKEN_HEADER);
    expect(org.status).toBe(422);
    expect(await org.json()).toEqual({ error: 'organization' });
    h.http.answer(() => ({ status: 502 }));
    expect((await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER)).status).toBe(503);
    const cooling = await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    expect(cooling.status).toBe(429);
    expect(Number(cooling.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(cooling.headers.get('cache-control')).toBe('no-store');
    const full = await h.get(`/api/lookup/${P}/someone-else`, undefined, TOKEN_HEADER);
    expect(full.status).toBe(503);
    expect(Number(full.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it(`limits each client address to ${LOOKUP_LIMIT_PER_MIN} requests a minute before any work`, async () => {
    const h = harness();
    for (let i = 0; i < LOOKUP_LIMIT_PER_MIN; i += 1) expect((await h.get(`/api/lookup/${P}/-bad-`)).status).toBe(400);
    const res = await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).not.toBeNull();
    expect(h.verifier.tokens).toHaveLength(0);
  });

  it('the instance token never appears in an answer, a log line or an audit row', async () => {
    const h = harness();
    await h.get(`/api/lookup/${P}/octocat`, undefined, TOKEN_HEADER);
    await h.get(`/api/lookup/${P}/nobody-here`, undefined, TOKEN_HEADER);
    h.http.answer(() => ({ status: 401 }));
    const refused = await h.get(`/api/lookup/${P}/someone-else`, undefined, TOKEN_HEADER);
    expect(refused.status).toBe(503);
    expect(h.bodies.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(h.logs.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(JSON.stringify(auditRows(h.handle))).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    // Logged request lines name the route template, never the login.
    expect(h.logs.join('\n')).not.toContain('nobody-here');
  });
});
