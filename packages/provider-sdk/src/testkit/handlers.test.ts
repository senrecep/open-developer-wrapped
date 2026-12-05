import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isProviderFailure } from '../errors.js';
import { createFetchHttpClient } from '../http/fetch-client.js';
import type { HttpClient, HttpRequest } from '../infra.js';
import { createFakeClock } from './clock.js';
import { fixtureMatches, graphqlDocumentId, type FixtureExchange } from './exchange.js';
import { blockNetworkHandler, fixtureHandlers } from './handlers.js';
import { createRecordingHttpClient } from './recording.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://api.example.com';
const VIEWER = 'query Viewer { viewer { login } }';
const REPO_DOC = 'query Repo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }';
const DOCS = { Viewer: VIEWER, Repo: REPO_DOC };

const client = (): HttpClient => createFetchHttpClient({ clock: createFakeClock(undefined, { autoAdvance: true }), userAgent: 'odw-test' });
const signal = (): AbortSignal => new AbortController().signal;
const get = (path: string): HttpRequest => ({ method: 'GET', url: new URL(path, BASE), headers: {} });
const gql = (query: string, variables?: Record<string, unknown>): HttpRequest => ({
  method: 'POST',
  url: new URL('/graphql', BASE),
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(variables === undefined ? { query } : { query, variables }),
});

describe('fixtureMatches', () => {
  const observed = (method: string, url: string, bodyText?: string) => ({ method, url: new URL(url), bodyText });

  it('matches method, origin, path and the query multiset in any order', () => {
    const fx = { method: 'GET' as const, url: `${BASE}/r?b=2&a=1&a=0` };
    expect(fixtureMatches(fx, observed('get', `${BASE}/r?a=0&b=2&a=1`), undefined)).toBe(true);
    expect(fixtureMatches(fx, observed('GET', `${BASE}/r?a=0&b=2`), undefined)).toBe(false);
    expect(fixtureMatches(fx, observed('POST', `${BASE}/r?b=2&a=1&a=0`), undefined)).toBe(false);
    expect(fixtureMatches(fx, observed('GET', `https://other.example.com/r?b=2&a=1&a=0`), undefined)).toBe(false);
    expect(fixtureMatches(fx, observed('GET', `${BASE}/r/?b=2&a=1&a=0`), undefined)).toBe(false);
    expect(fixtureMatches({ method: 'GET', url: 'not a url' }, observed('GET', `${BASE}/r`), undefined)).toBe(false);
  });

  it('matches GraphQL bodies by persisted document id and variables', () => {
    const fx = { method: 'POST' as const, url: `${BASE}/graphql`, graphql: { documentId: 'Repo', variables: { owner: 'a', name: 'b' } } };
    const body = (o: unknown) => observed('POST', `${BASE}/graphql`, JSON.stringify(o));
    expect(fixtureMatches(fx, body({ query: REPO_DOC, variables: { name: 'b', owner: 'a' } }), DOCS)).toBe(true);
    expect(fixtureMatches(fx, body({ query: REPO_DOC, variables: { owner: 'a', name: 'c' } }), DOCS)).toBe(false);
    expect(fixtureMatches(fx, body({ query: VIEWER, variables: { owner: 'a', name: 'b' } }), DOCS)).toBe(false);
    expect(fixtureMatches(fx, body({ query: REPO_DOC, variables: { owner: 'a', name: 'b' } }), undefined)).toBe(false);
    expect(fixtureMatches(fx, observed('POST', `${BASE}/graphql`, 'not json'), DOCS)).toBe(false);
    expect(fixtureMatches(fx, observed('POST', `${BASE}/graphql`, 'null'), DOCS)).toBe(false);
    const anyVars = { method: 'POST' as const, url: `${BASE}/graphql`, graphql: { documentId: 'Viewer' } };
    expect(fixtureMatches(anyVars, body({ query: VIEWER, variables: { x: 1 } }), DOCS)).toBe(true);
  });

  it('matches an exact raw body when the fixture gives one', () => {
    const fx = { method: 'POST' as const, url: `${BASE}/token`, bodyText: 'grant_type=refresh_token' };
    expect(fixtureMatches(fx, observed('POST', `${BASE}/token`, 'grant_type=refresh_token'), undefined)).toBe(true);
    expect(fixtureMatches(fx, observed('POST', `${BASE}/token`, 'grant_type=other'), undefined)).toBe(false);
    expect(fixtureMatches(fx, observed('POST', `${BASE}/token`, undefined), undefined)).toBe(false);
  });

  it('graphqlDocumentId finds the id of an exact document text', () => {
    expect(graphqlDocumentId(DOCS, VIEWER)).toBe('Viewer');
    expect(graphqlDocumentId(DOCS, `${VIEWER} `)).toBeUndefined();
    expect(graphqlDocumentId(DOCS, 42)).toBeUndefined();
    expect(graphqlDocumentId(undefined, VIEWER)).toBeUndefined();
  });
});

describe('fixtureHandlers', () => {
  it('serves matching exchanges in order and repeats the last one', async () => {
    server.use(
      ...fixtureHandlers([
        { request: { method: 'GET', url: `${BASE}/n` }, response: { status: 200, body: { n: 1 } } },
        { request: { method: 'GET', url: `${BASE}/other` }, response: { status: 200, body: { other: true } } },
        { request: { method: 'GET', url: `${BASE}/n` }, response: { status: 200, body: { n: 2 } } },
      ]),
    );
    const c = client();
    const bodies: string[] = [];
    for (let i = 0; i < 3; i++) bodies.push((await c.send(get('/n'), signal())).bodyText);
    expect(bodies).toEqual(['{"n":1}', '{"n":2}', '{"n":2}']);
    expect((await c.send(get('/other'), signal())).bodyText).toBe('{"other":true}');
  });

  it('sets a JSON content type for JSON bodies and keeps given headers', async () => {
    server.use(
      ...fixtureHandlers([
        { request: { method: 'GET', url: `${BASE}/json` }, response: { status: 200, headers: { 'x-ratelimit-remaining': '9' }, body: [1] } },
        { request: { method: 'GET', url: `${BASE}/typed` }, response: { status: 200, headers: { 'content-type': 'application/vnd.x+json' }, body: {} } },
        { request: { method: 'GET', url: `${BASE}/text` }, response: { status: 200, headers: { 'content-type': 'text/plain' }, bodyText: 'hi' } },
        { request: { method: 'GET', url: `${BASE}/empty` }, response: { status: 200 } },
      ]),
    );
    const c = client();
    const json = await c.send(get('/json'), signal());
    expect(json.headers['content-type']).toBe('application/json');
    expect(json.headers['x-ratelimit-remaining']).toBe('9');
    expect(json.bodyText).toBe('[1]');
    expect((await c.send(get('/typed'), signal())).headers['content-type']).toBe('application/vnd.x+json');
    const text = await c.send(get('/text'), signal());
    expect(text.bodyText).toBe('hi');
    expect(text.headers['content-type']).toBe('text/plain');
    expect((await c.send(get('/empty'), signal())).bodyText).toBe('');
  });

  it('answers 204 and HEAD without a body', async () => {
    server.use(
      ...fixtureHandlers([
        { request: { method: 'GET', url: `${BASE}/none` }, response: { status: 204, body: { ignored: true } } },
        { request: { method: 'HEAD', url: `${BASE}/user` }, response: { status: 200, headers: { 'x-oauth-scopes': 'repo' }, body: { x: 1 } } },
      ]),
    );
    const c = client();
    const none = await c.send(get('/none'), signal());
    expect(none.status).toBe(204);
    expect(none.bodyText).toBe('');
    const head = await c.send({ method: 'HEAD', url: new URL('/user', BASE), headers: {} }, signal());
    expect(head.status).toBe(200);
    expect(head.headers['x-oauth-scopes']).toBe('repo');
    expect(head.bodyText).toBe('');
  });

  it('matches query parameters in any order', async () => {
    server.use(...fixtureHandlers([{ request: { method: 'GET', url: `${BASE}/q?page=2&per_page=50` }, response: { status: 200, body: 'ok' } }]));
    expect((await client().send(get('/q?per_page=50&page=2'), signal())).bodyText).toBe('"ok"');
  });

  it('answers GraphQL requests by document id and variables', async () => {
    server.use(
      ...fixtureHandlers(
        [
          { request: { method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Viewer' } }, response: { status: 200, body: { data: { viewer: { login: 'octocat' } } } } },
          {
            request: { method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Repo', variables: { owner: 'octocat', name: 'hello' } } },
            response: { status: 200, body: { data: { repository: { id: 'R_1' } } } },
          },
        ],
        { graphqlDocuments: DOCS },
      ),
    );
    const c = client();
    expect((await c.send(gql(VIEWER), signal())).bodyText).toBe('{"data":{"viewer":{"login":"octocat"}}}');
    expect((await c.send(gql(REPO_DOC, { name: 'hello', owner: 'octocat' }), signal())).bodyText).toBe('{"data":{"repository":{"id":"R_1"}}}');
  });

  describe('unmatched requests never reach the network', () => {
    let listener: Server;
    let hits = 0;
    let origin = '';
    beforeAll(async () => {
      listener = createServer((_req, res) => {
        hits += 1;
        res.end('{}');
      });
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
      origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    });

    const sendTo = async (url: string): Promise<unknown> =>
      client()
        .send({ method: 'GET', url: new URL(url), headers: {} }, signal())
        .then(
          () => undefined,
          (e: unknown) => e,
        );

    it('answers an unmatched request with a network error by default', async () => {
      server.use(...fixtureHandlers([{ request: { method: 'GET', url: `${origin}/known` }, response: { status: 200, body: {} } }]));
      const err = await sendTo(`${origin}/unknown`);
      expect(isProviderFailure(err) && err.error.kind === 'Transient' && err.error.status === undefined).toBe(true);
      expect(hits).toBe(0);
    });

    it("lets 'fallthrough' layers reach a final blockNetworkHandler, still without a real request", async () => {
      server.use(
        ...fixtureHandlers([{ request: { method: 'GET', url: `${origin}/a` }, response: { status: 200, body: { layer: 'a' } } }], { unmatched: 'fallthrough' }),
        blockNetworkHandler(),
      );
      const err = await sendTo(`${origin}/unknown`);
      expect(isProviderFailure(err) && err.error.kind === 'Transient').toBe(true);
      expect(hits).toBe(0);
    });

    it("'fallthrough' with no later handler leaves the request unhandled: onUnhandledFrame 'error' rejects it, no real request", async () => {
      const unhandled: string[] = [];
      const onUnhandled = ({ request }: { request: Request }) => {
        unhandled.push(request.url);
      };
      server.events.on('request:unhandled', onUnhandled);
      try {
        server.use(...fixtureHandlers([{ request: { method: 'GET', url: `${origin}/a` }, response: { status: 200, body: {} } }], { unmatched: 'fallthrough' }));
        const err = await sendTo(`${origin}/unknown`);
        expect(isProviderFailure(err)).toBe(true);
        expect(hits).toBe(0);
        expect(unhandled.length).toBeGreaterThan(0);
        expect(new Set(unhandled)).toEqual(new Set([`${origin}/unknown`]));
        // A matching request in the same layer is still answered.
        expect(await client().send({ method: 'GET', url: new URL(`${origin}/a`), headers: {} }, signal())).toMatchObject({ status: 200 });
        expect(hits).toBe(0);
      } finally {
        server.events.removeListener('request:unhandled', onUnhandled);
      }
    });
  });

  it('answers an unmatched request with a network error, which the client reports as Transient without a status', async () => {
    server.use(
      ...fixtureHandlers(
        [{ request: { method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Repo', variables: { owner: 'octocat', name: 'hello' } } }, response: { status: 200, body: {} } }],
        { graphqlDocuments: DOCS },
      ),
    );
    const c = client();
    for (const req of [get('/missing'), gql(REPO_DOC, { owner: 'octocat', name: 'other' }), gql(VIEWER)]) {
      const err = await c.send(req, signal()).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isProviderFailure(err) && err.error.kind === 'Transient' && err.error.status === undefined).toBe(true);
    }
  });
});

describe('unmatched handling, observed through MSW lifecycle events', () => {
  const UNMATCHED_URL = 'https://unmatched.example.com/x';
  let started: string[] = [];
  let unhandled: string[] = [];
  beforeAll(() => {
    server.events.on('request:start', ({ request }) => {
      started.push(`${request.method} ${request.url}`);
    });
    server.events.on('request:unhandled', ({ request }) => {
      unhandled.push(`${request.method} ${request.url}`);
    });
  });
  afterEach(() => {
    started = [];
    unhandled = [];
  });
  afterAll(() => {
    server.events.removeAllListeners();
  });

  const sendUnmatched = (): Promise<unknown> =>
    client()
      .send({ method: 'GET', url: new URL(UNMATCHED_URL), headers: {} }, signal())
      .then(
        (res) => res,
        (e: unknown) => e,
      );

  it("default ('error'): rejects with a network error that the fixture handler itself answers", async () => {
    server.use(...fixtureHandlers([{ request: { method: 'GET', url: `${BASE}/known` }, response: { status: 200, body: {} } }]));
    const err = await sendUnmatched();
    expect(isProviderFailure(err)).toBe(true);
    if (!isProviderFailure(err)) return;
    expect(err.error).toEqual({ kind: 'Transient', retryable: true });
    // The fetch client retries a network error twice; every attempt was seen by MSW and none was unhandled.
    expect(started).toEqual(Array.from({ length: 3 }, () => `GET ${UNMATCHED_URL}`));
    expect(unhandled).toHaveLength(0);
  });

  it("the explicit 'error' option behaves exactly like the default", async () => {
    server.use(...fixtureHandlers([], { unmatched: 'error' }));
    const err = await sendUnmatched();
    expect(isProviderFailure(err) && err.error.kind === 'Transient' && err.error.status === undefined).toBe(true);
    expect(started.length).toBeGreaterThan(0);
    expect(unhandled).toHaveLength(0);
  });

  it("'fallthrough': a later handler answers the request", async () => {
    server.use(
      ...fixtureHandlers([{ request: { method: 'GET', url: `${BASE}/known` }, response: { status: 200, body: {} } }], { unmatched: 'fallthrough' }),
      http.get(UNMATCHED_URL, () => HttpResponse.json({ answeredBy: 'later-handler' })),
      blockNetworkHandler(),
    );
    const res = await sendUnmatched();
    expect(isProviderFailure(res)).toBe(false);
    expect(res).toMatchObject({ status: 200, bodyText: '{"answeredBy":"later-handler"}' });
    expect(started).toEqual([`GET ${UNMATCHED_URL}`]);
    expect(unhandled).toHaveLength(0);
  });

  it("'fallthrough' layers in order: the first layer that matches answers", async () => {
    server.use(
      ...fixtureHandlers([{ request: { method: 'GET', url: `${BASE}/a` }, response: { status: 200, body: { layer: 1 } } }], { unmatched: 'fallthrough' }),
      ...fixtureHandlers([
        { request: { method: 'GET', url: `${BASE}/a` }, response: { status: 200, body: { layer: 2 } } },
        { request: { method: 'GET', url: UNMATCHED_URL }, response: { status: 200, body: { layer: 2 } } },
      ]),
    );
    const c = client();
    expect((await c.send(get('/a'), signal())).bodyText).toBe('{"layer":1}');
    expect((await sendUnmatched()) as { bodyText: string }).toMatchObject({ bodyText: '{"layer":2}' });
    expect(unhandled).toHaveLength(0);
  });


});

describe('createRecordingHttpClient', () => {
  it('records exchanges without request headers, with GraphQL ids, raw bodies and parsed JSON', async () => {
    server.use(
      ...fixtureHandlers(
        [
          { request: { method: 'GET', url: `${BASE}/user` }, response: { status: 200, headers: { 'x-ratelimit-remaining': '1' }, body: { login: 'octocat' } } },
          { request: { method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Repo' } }, response: { status: 200, body: { data: null } } },
          { request: { method: 'POST', url: `${BASE}/graphql` }, response: { status: 200, body: { data: 1 } } },
          { request: { method: 'POST', url: `${BASE}/token`, bodyText: 'grant_type=x' }, response: { status: 200, headers: { 'content-type': 'text/plain' }, bodyText: 'ok' } },
          { request: { method: 'GET', url: `${BASE}/bad-json` }, response: { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '{oops' } },
          { request: { method: 'GET', url: `${BASE}/empty-json` }, response: { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '' } },
        ],
        { graphqlDocuments: DOCS },
      ),
    );
    const sink: FixtureExchange[] = [];
    const c = createRecordingHttpClient(client(), sink, { graphqlDocuments: DOCS });
    await c.send({ ...get('/user'), headers: { authorization: 'Bearer synthetic-value' } }, signal());
    await c.send(gql(REPO_DOC, { owner: 'octocat', name: 'hello' }), signal());
    await c.send({ ...gql('query Unknown { a }'), body: JSON.stringify({ query: 'query Unknown { a }', variables: [1] }) }, signal());
    await c.send({ method: 'POST', url: new URL('/token', BASE), headers: {}, body: 'grant_type=x' }, signal());
    await c.send(get('/bad-json'), signal());
    await c.send(get('/empty-json'), signal());

    expect(JSON.stringify(sink)).not.toContain('synthetic-value');
    expect(sink[0]).toEqual({
      request: { method: 'GET', url: `${BASE}/user` },
      response: { status: 200, headers: expect.objectContaining({ 'x-ratelimit-remaining': '1' }) as unknown, body: { login: 'octocat' } },
    });
    expect(sink[1]?.request).toEqual({ method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Repo', variables: { owner: 'octocat', name: 'hello' } } });
    expect(sink[1]?.response.body).toEqual({ data: null });
    expect(sink[2]?.request).toEqual({
      method: 'POST',
      url: `${BASE}/graphql`,
      bodyText: JSON.stringify({ query: 'query Unknown { a }', variables: [1] }),
    });
    expect(sink[3]?.request).toEqual({ method: 'POST', url: `${BASE}/token`, bodyText: 'grant_type=x' });
    expect(sink[3]?.response).toMatchObject({ status: 200, bodyText: 'ok' });
    expect(sink[3]?.response.body).toBeUndefined();
    expect(sink[4]?.response).toMatchObject({ bodyText: '{oops' });
    expect(sink[5]?.response).toMatchObject({ bodyText: '' });
  });

  it('records a GraphQL request with non-object variables as a bare document id', async () => {
    server.use(...fixtureHandlers([{ request: { method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Viewer' } }, response: { status: 200, body: {} } }], { graphqlDocuments: DOCS }));
    const sink: FixtureExchange[] = [];
    await createRecordingHttpClient(client(), sink, { graphqlDocuments: DOCS }).send(gql(VIEWER), signal());
    expect(sink[0]?.request).toEqual({ method: 'POST', url: `${BASE}/graphql`, graphql: { documentId: 'Viewer' } });
  });

  it('records nothing when the request fails', async () => {
    const sink: FixtureExchange[] = [];
    await expect(createRecordingHttpClient(client(), sink).send(get('/nowhere'), signal())).rejects.toSatisfy(isProviderFailure);
    expect(sink).toEqual([]);
  });

  it('round-trips: a recorded exchange is served back by fixtureHandlers', async () => {
    server.use(...fixtureHandlers([{ request: { method: 'GET', url: `${BASE}/r?x=1` }, response: { status: 200, body: { v: 1 } } }]));
    const sink: FixtureExchange[] = [];
    await createRecordingHttpClient(client(), sink).send(get('/r?x=1'), signal());
    server.resetHandlers(...fixtureHandlers(sink));
    expect((await client().send(get('/r?x=1'), signal())).bodyText).toBe('{"v":1}');
  });
});
