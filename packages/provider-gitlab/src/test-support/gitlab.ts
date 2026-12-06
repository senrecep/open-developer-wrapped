// Test support for the GitLab adapter tests: fixture loading, the MSW server and ProviderDeps builders.
// Excluded from the build (tsconfig) and from the package; only *.test.ts files import it.
import { readFileSync } from 'node:fs';
import { toInstantUtc, type ConnectionId, type Sha } from '@odw/domain';
import { createTestDeps, fixtureHandlers, type FixtureExchange, type FixtureResponse, type TestDeps } from '@odw/provider-sdk/testkit';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { createGitlabProvider } from '../index.js';
import { AUTH_METHOD } from '../manifest.js';
import { makeSecret, type ConnectionConfig, type Credentials, type Page, type ProviderFactory, type PullRequestRef, type RepoRef, type TokenSet } from '../sdk-seam.js';

export type Edition = 'ee' | 'ce';

/** gitlab.com (EE) and a self-managed CE instance under a relative URL root. */
export const ROOT: Record<Edition, string> = {
  ee: 'https://gitlab.com',
  ce: 'https://gitlab.example.com/gitlab',
};

export const DATE_HEADER = 'Mon, 01 Jun 2026 00:00:00 GMT';
export const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json', date: DATE_HEADER };

export interface FixtureFile {
  description: string;
  exchanges: FixtureExchange[];
}

/** `name` is relative to `fixtures/`, e.g. `ee/happy`. */
export function loadFixture(name: string): FixtureFile {
  const url = new URL(`../../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureFile;
}

/** Synthetic secrets, assembled at runtime so no credential-shaped literal is stored in the repository. */
export const SYNTHETIC = {
  pat: ['glpat', 'x'.repeat(20)].join('-'),
  clientId: ['synthetic', 'application', 'id', '0'.repeat(8)].join('-'),
  clientSecret: ['gloas', 'synthetic', '1'.repeat(24)].join('-'),
  access: ['synthetic', 'access', '2'.repeat(16)].join('-'),
  refresh: ['synthetic', 'refresh', '3'.repeat(16)].join('-'),
  rotatedAccess: ['synthetic', 'access', '4'.repeat(16)].join('-'),
  rotatedRefresh: ['synthetic', 'refresh', '5'.repeat(16)].join('-'),
};

/** Requests no fixture answered (each one failed with a network error instead of reaching the network). */
export const unmatchedRequests: string[] = [];

/** Last handler of every handler set: an unmatched request fails with a network error and is recorded. */
const blockNetwork = http.all('*', ({ request }) => {
  unmatchedRequests.push(`${request.method} ${request.url}`);
  return HttpResponse.error();
});

export const server = setupServer(blockNetwork);

/** Replaces all handlers with `exchanges`, then the network block. */
export function useExchanges(exchanges: readonly FixtureExchange[]): void {
  server.resetHandlers(...fixtureHandlers(exchanges, { unmatched: 'fallthrough' }), blockNetwork);
}

/** Replaces all handlers with the exchanges of the named fixture files (in order), then the network block. */
export function useFixtures(...names: string[]): void {
  useExchanges(names.flatMap((n) => loadFixture(n).exchanges));
}

/** Standard MSW lifecycle for a test file; fails the file when any request found no fixture. */
export const lifecycle = {
  beforeAll: (): void => {
    unmatchedRequests.length = 0;
    // msw has no onUnhandledRequest listen option here; unmatched HTTP requests are caught and recorded by
    // blockNetwork and the file fails in afterAll.
    server.listen({ onUnhandledFrame: 'error' });
  },
  afterEach: (): void => {
    // resetHandlers(...next) replaced the initial handlers, so a bare resetHandlers() would keep the last test's set.
    server.resetHandlers(blockNetwork);
  },
  afterAll: (): string[] => {
    server.close();
    return [...unmatchedRequests];
  },
};

/** Takes the recorded unmatched requests (for tests that expect some), clearing the list. */
export function takeUnmatched(): string[] {
  return unmatchedRequests.splice(0, unmatchedRequests.length);
}

// ---------- exchanges ----------

export function json(body: unknown, headers: Record<string, string> = {}, status = 200): FixtureResponse {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body };
}

/** A GET exchange under the edition's root; `query` is a raw query string without `?`. */
export function get(edition: Edition, path: string, response: FixtureResponse, query = ''): FixtureExchange {
  return { request: { method: 'GET', url: `${ROOT[edition]}${path}${query === '' ? '' : `?${query}`}` }, response };
}

export function post(url: string, bodyText: string, response: FixtureResponse): FixtureExchange {
  return { request: { method: 'POST', url, bodyText }, response };
}

// ---------- credentials, deps, connection ----------

export function patCredentials(token: string = SYNTHETIC.pat): Credentials {
  return { kind: 'token', authMethodId: AUTH_METHOD.pat, token: makeSecret(token) };
}

/** `refresh: null` builds a token set without a refresh token. */
export function oauthTokens(access: string = SYNTHETIC.access, refresh: string | null = SYNTHETIC.refresh): TokenSet {
  const t: TokenSet = { accessToken: makeSecret(access), tokenType: 'bearer' };
  if (refresh !== null) t.refreshToken = makeSecret(refresh);
  return t;
}

export function oauthCredentials(tokens: TokenSet = oauthTokens()): Credentials {
  return { kind: 'oauth', authMethodId: AUTH_METHOD.oauth, tokens };
}

/** The provider factory of an edition; `oauth` configures the synthetic OAuth application. */
export function factory(edition: Edition, oauth = false): ProviderFactory {
  return createGitlabProvider({
    baseUrl: ROOT[edition],
    ...(oauth ? { oauthClientId: SYNTHETIC.clientId, oauthClientSecret: SYNTHETIC.clientSecret } : {}),
  });
}

export function makeDeps(edition: Edition, credentials: Credentials = patCredentials(), f: ProviderFactory = factory(edition)): TestDeps {
  return createTestDeps({ manifest: f.manifest, baseUrl: ROOT[edition], credentials });
}

export const VIEWER_ID = '4001';

/** `externalAccountId: null` builds a connection without a known account. */
export function conn(edition: Edition, authMethodId: string = AUTH_METHOD.pat, externalAccountId: string | null = VIEWER_ID): ConnectionConfig {
  const c: ConnectionConfig = { connectionId: `conn-gitlab-${edition}` as ConnectionId, instanceBaseUrl: ROOT[edition], authMethodId };
  if (externalAccountId !== null) c.externalAccountId = externalAccountId;
  return c;
}

export const HELLO: RepoRef = { externalRepositoryId: '1001', fullName: 'octo-group/hello-world', defaultBranch: 'main' };
export const prRef = (iid: number, id: number = 70000 + iid, repo: RepoRef = HELLO): PullRequestRef => ({ externalPullRequestId: String(id), repo, number: iid });
export const MR7 = prRef(7);

const fakeSha = (c: string): Sha => c.repeat(40) as Sha;
export const SHA = { a: fakeSha('a'), b: fakeSha('b'), c: fakeSha('c'), d: fakeSha('d'), e: fakeSha('e'), f: fakeSha('f') };

/** The contract range of the fake clock (2026-06-01T00:00:00Z minus 365 days .. now). */
export const RANGE = { from: toInstantUtc(Date.parse('2025-06-01T00:00:00.000Z')), to: toInstantUtc(Date.parse('2026-06-01T00:00:00.000Z')) };

export async function drain<T>(it: AsyncIterable<Page<T>>): Promise<Array<Page<T>>> {
  const pages: Array<Page<T>> = [];
  for await (const p of it) pages.push(p);
  return pages;
}

export async function items<T>(it: AsyncIterable<Page<T>>): Promise<T[]> {
  return (await drain(it)).flatMap((p) => p.items);
}

export const signal = (): AbortSignal => new AbortController().signal;
