// Outbound audit log (report §11.6, P6): the guard reports one entry per transport attempt, without any credential,
// query value or concrete path segment. Real transport (fetch) against MSW handlers.
import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProviderManifest } from '../contract.js';
import type { HttpClient, HttpRequest, HttpResponse as SdkResponse, TransportAttempt, TransportObserver } from '../infra.js';
import { GUARD_DOCS, GUARD_ROUTES, testManifest, VIEWER_DOC } from '../test-support/manifest.js';
import { createFakeClock } from '../testkit/clock.js';
import { createFetchHttpClient } from './fetch-client.js';
import { createGuardedHttpClient, type OutboundAuditEntry } from './guard.js';
import { isAbortError } from '../abort.js';
import { isRouteDeniedError } from './route-denied.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://api.example.com';
const TOKEN = 'synthetic-token-zz-audit-0001';
const manifest: ProviderManifest = testManifest({ authOrigin: 'https://auth.example.com/login', allowedRoutes: GUARD_ROUTES });

/** Stepping duration source: every attempt measures exactly `step` ms. */
const stepping = (step: number) => {
  let t = 1000;
  return () => (t += step);
};

function transport(maxRetries = 0): HttpClient {
  return createFetchHttpClient({ clock: createFakeClock(undefined, { autoAdvance: true }), userAgent: 'odw-test', maxRetries, now: stepping(7) });
}

function client(entries: OutboundAuditEntry[], o: { audit?: (e: OutboundAuditEntry) => void; inner?: HttpClient } = {}): HttpClient {
  return createGuardedHttpClient({
    manifest,
    baseUrl: new URL(BASE),
    categories: ['read', 'graphql_read'],
    graphqlDocuments: GUARD_DOCS,
    inner: o.inner ?? transport(),
    audit: o.audit ?? ((e) => entries.push(e)),
    now: stepping(11),
  });
}

const signal = () => new AbortController().signal;
const get = (path: string): HttpRequest => ({ method: 'GET', url: new URL(path, BASE), headers: { authorization: `Bearer ${TOKEN}` } });

describe('outbound audit', () => {
  it('records one entry per request with the matched route pattern, never the token, path values or query values', async () => {
    server.use(
      http.get(`${BASE}/repos/:owner/:repo/commits`, () => HttpResponse.json([])),
      http.get(`${BASE}/user`, () => HttpResponse.json({ login: 'octocat' })),
      http.post(`${BASE}/graphql`, () => HttpResponse.json({ data: { viewer: { login: 'octocat' } } })),
    );
    const entries: OutboundAuditEntry[] = [];
    const c = client(entries);
    await c.send(get('/repos/zz-owner-secret/zz-repo-secret/commits?author=zz-author-secret&per_page=100'), signal());
    await c.send(get('/user'), signal());
    await c.send({ method: 'POST', url: new URL('/graphql', BASE), headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ query: VIEWER_DOC }) }, signal());
    expect(entries).toEqual([
      { method: 'GET', host: 'api.example.com', routeId: '/repos/{owner}/{repo}/commits', category: 'read', status: 200, durationMs: 7, attempt: 1 },
      { method: 'GET', host: 'api.example.com', routeId: '/user', category: 'read', status: 200, durationMs: 7, attempt: 1 },
      { method: 'POST', host: 'api.example.com', routeId: '/graphql', category: 'graphql_read', status: 200, durationMs: 7, attempt: 1 },
    ]);
    const text = JSON.stringify(entries);
    for (const s of [TOKEN, 'zz-owner-secret', 'zz-repo-secret', 'zz-author-secret', '100', 'octocat', 'viewer']) expect(text).not.toContain(s);
  });

  it('records each followed redirect hop and non-2xx statuses', async () => {
    server.use(
      http.get(`${BASE}/repos/:owner/:repo`, () => new HttpResponse(null, { status: 301, headers: { location: `${BASE}/user` } })),
      http.get(`${BASE}/user`, () => HttpResponse.json({ message: 'nope' }, { status: 404 })),
    );
    const entries: OutboundAuditEntry[] = [];
    const res = await client(entries).send(get('/repos/a/b'), signal());
    expect(res.status).toBe(404);
    expect(entries.map((e) => [e.routeId, e.status])).toEqual([
      ['/repos/{owner}/{repo}', 301],
      ['/user', 404],
    ]);
  });

  it('records status null when the transport throws, and nothing for a request the guard refuses', async () => {
    server.use(http.get(`${BASE}/user`, () => HttpResponse.error()));
    const entries: OutboundAuditEntry[] = [];
    const c = client(entries);
    await expect(c.send(get('/user'), signal())).rejects.toThrow();
    expect(entries).toEqual([expect.objectContaining({ routeId: '/user', status: null, attempt: 1 })]);
    await expect(c.send(get('/admin'), signal())).rejects.toSatisfy(isRouteDeniedError);
    expect(entries).toHaveLength(1);
  });

  it('a throwing audit callback never breaks the request', async () => {
    server.use(http.get(`${BASE}/user`, () => HttpResponse.json({})));
    const res = await client([], {
      audit: () => {
        throw new Error('audit sink down');
      },
    }).send(get('/user'), signal());
    expect(res.status).toBe(200);
  });

  it('records one entry per transport attempt: maxRetries=2 with 503, 503, 200 gives attempts 1, 2, 3', async () => {
    let calls = 0;
    server.use(http.get(`${BASE}/user`, () => (++calls < 3 ? new HttpResponse('busy', { status: 503 }) : HttpResponse.json({}))));
    const entries: OutboundAuditEntry[] = [];
    const res = await client(entries, { inner: transport(2) }).send(get('/user'), signal());
    expect(res.status).toBe(200);
    const base = { method: 'GET', host: 'api.example.com', routeId: '/user', category: 'read', durationMs: 7 };
    expect(entries).toEqual([
      { ...base, status: 503, attempt: 1 },
      { ...base, status: 503, attempt: 2 },
      { ...base, status: 200, attempt: 3 },
    ]);
  });

  it('records every failed attempt with status null when the transport finally throws', async () => {
    server.use(http.get(`${BASE}/user`, () => HttpResponse.error()));
    const entries: OutboundAuditEntry[] = [];
    await expect(client(entries, { inner: transport(2) }).send(get('/user'), signal())).rejects.toThrow();
    expect(entries.map((e) => [e.attempt, e.status])).toEqual([
      [1, null],
      [2, null],
      [3, null],
    ]);
  });

  it('numbers the attempts of each redirect hop from 1', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/repos/:owner/:repo`, () => (++calls === 1 ? new HttpResponse(null, { status: 502 }) : new HttpResponse(null, { status: 301, headers: { location: `${BASE}/user` } }))),
      http.get(`${BASE}/user`, () => HttpResponse.json({})),
    );
    const entries: OutboundAuditEntry[] = [];
    const res = await client(entries, { inner: transport(2) }).send(get('/repos/a/b'), signal());
    expect(res.status).toBe(200);
    expect(entries.map((e) => [e.routeId, e.attempt, e.status])).toEqual([
      ['/repos/{owner}/{repo}', 1, 502],
      ['/repos/{owner}/{repo}', 2, 301],
      ['/user', 1, 200],
    ]);
  });

  it('records the attempts made before a caller abort, the aborted one with status null', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/user`, async () => {
        if (++calls === 1) return new HttpResponse(null, { status: 503 });
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    const entries: OutboundAuditEntry[] = [];
    const ac = new AbortController();
    const p = client(entries, { inner: transport(2) }).send(get('/user'), ac.signal);
    await expect.poll(() => calls).toBe(2);
    ac.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
    expect(entries.map((e) => [e.attempt, e.status])).toEqual([
      [1, 503],
      [2, null],
    ]);
  });

  it('records exactly one entry (attempt 1, guard timing) when the inner client ignores the observer', async () => {
    const seen: Array<TransportObserver | undefined> = [];
    const ignoring: HttpClient = {
      async send(_req: HttpRequest, _signal: AbortSignal, observer?: TransportObserver): Promise<SdkResponse> {
        seen.push(observer);
        return { status: 200, headers: {}, bodyText: '{}' };
      },
    };
    const entries: OutboundAuditEntry[] = [];
    await client(entries, { inner: ignoring }).send(get('/user'), signal());
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeDefined();
    expect(entries).toEqual([{ method: 'GET', host: 'api.example.com', routeId: '/user', category: 'read', status: 200, durationMs: 11, attempt: 1 }]);

    // Same fallback when such a client throws: one entry with status null.
    const throwing: HttpClient = {
      send: async () => {
        throw new Error('custom transport down');
      },
    };
    const failed: OutboundAuditEntry[] = [];
    await expect(client(failed, { inner: throwing }).send(get('/user'), signal())).rejects.toThrow('custom transport down');
    expect(failed).toEqual([expect.objectContaining({ status: null, attempt: 1, durationMs: 11 })]);
  });

  it('numbers attempts itself, sanitises reported values and ignores reports after the request settled', async () => {
    let late: TransportObserver | undefined;
    const odd: HttpClient = {
      async send(_req, _signal, observer) {
        observer?.onAttempt({ attempt: 7, status: 503, durationMs: -3, outcome: 'response' });
        observer?.onAttempt({ attempt: 7, status: Number.NaN, durationMs: Number.POSITIVE_INFINITY, outcome: 'network_error' });
        late = observer;
        return { status: 200, headers: {}, bodyText: '' };
      },
    };
    const entries: OutboundAuditEntry[] = [];
    await client(entries, { inner: odd }).send(get('/user'), signal());
    late?.onAttempt({ attempt: 9, status: 200, durationMs: 1, outcome: 'response' });
    expect(entries.map((e) => [e.attempt, e.status, e.durationMs])).toEqual([
      [1, 503, 0],
      [2, null, 0],
    ]);
  });

  it("forwards every attempt to the caller's observer, with or without an audit sink", async () => {
    let calls = 0;
    server.use(http.get(`${BASE}/user`, () => (++calls % 2 === 1 ? new HttpResponse(null, { status: 504 }) : HttpResponse.json({}))));
    const withAudit: TransportAttempt[] = [];
    const entries: OutboundAuditEntry[] = [];
    await client(entries, { inner: transport(1) }).send(get('/user'), signal(), { onAttempt: (a) => withAudit.push(a) });
    expect(withAudit.map((a) => [a.attempt, a.status])).toEqual([
      [1, 504],
      [2, 200],
    ]);
    expect(entries).toHaveLength(2);

    const withoutAudit: TransportAttempt[] = [];
    const plain = createGuardedHttpClient({ manifest, baseUrl: new URL(BASE), categories: ['read'], inner: transport(1) });
    await plain.send(get('/user'), signal(), {
      onAttempt: (a) => {
        withoutAudit.push(a);
        throw new Error('caller observer down');
      },
    });
    expect(withoutAudit.map((a) => [a.attempt, a.status])).toEqual([
      [1, 504],
      [2, 200],
    ]);
  });

  it('a throwing audit callback breaks neither a retried request nor its later attempts', async () => {
    let calls = 0;
    server.use(http.get(`${BASE}/user`, () => (++calls < 3 ? new HttpResponse(null, { status: 503 }) : HttpResponse.json({}))));
    let invoked = 0;
    const res = await client([], {
      inner: transport(2),
      audit: () => {
        invoked++;
        throw new Error('audit sink down');
      },
    }).send(get('/user'), signal());
    expect(res.status).toBe(200);
    expect(invoked).toBe(3);
  });
});
