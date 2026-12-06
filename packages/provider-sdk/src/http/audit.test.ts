// Outbound audit log (report §11.6): the guard reports one entry per request handed to the transport, without any
// credential, query value or concrete path segment. Real transport (fetch) against MSW handlers.
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProviderManifest } from '../contract.js';
import type { HttpClient, HttpRequest } from '../infra.js';
import { GUARD_DOCS, GUARD_ROUTES, testManifest, VIEWER_DOC } from '../test-support/manifest.js';
import { createFakeClock } from '../testkit/clock.js';
import { createFetchHttpClient } from './fetch-client.js';
import { createGuardedHttpClient, type OutboundAuditEntry } from './guard.js';
import { isRouteDeniedError } from './route-denied.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://api.example.com';
const TOKEN = 'synthetic-token-zz-audit-0001';
const manifest: ProviderManifest = testManifest({ authOrigin: 'https://auth.example.com/login', allowedRoutes: GUARD_ROUTES });

function client(entries: OutboundAuditEntry[], o: { audit?: (e: OutboundAuditEntry) => void; inner?: HttpClient } = {}): HttpClient {
  let t = 1000;
  return createGuardedHttpClient({
    manifest,
    baseUrl: new URL(BASE),
    categories: ['read', 'graphql_read'],
    graphqlDocuments: GUARD_DOCS,
    inner: o.inner ?? createFetchHttpClient({ clock: createFakeClock(undefined, { autoAdvance: true }), userAgent: 'odw-test', maxRetries: 0 }),
    audit: o.audit ?? ((e) => entries.push(e)),
    now: () => (t += 7),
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
      { method: 'GET', host: 'api.example.com', routeId: '/repos/{owner}/{repo}/commits', category: 'read', status: 200, durationMs: 7 },
      { method: 'GET', host: 'api.example.com', routeId: '/user', category: 'read', status: 200, durationMs: 7 },
      { method: 'POST', host: 'api.example.com', routeId: '/graphql', category: 'graphql_read', status: 200, durationMs: 7 },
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
    expect(entries).toEqual([expect.objectContaining({ routeId: '/user', status: null })]);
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
});
