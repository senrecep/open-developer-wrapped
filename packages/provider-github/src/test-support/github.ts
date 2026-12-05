// Test support for the GitHub adapter tests: fixture loading, the MSW server and ProviderDeps builders.
// Excluded from the build (tsconfig) and from the package; only *.test.ts files import it.
import { readFileSync } from 'node:fs';
import type { ConnectionId, InstantUtc } from '@odw/domain';
import { createTestDeps, fixtureHandlers, type FixtureExchange, type TestDeps } from '@odw/provider-sdk/testkit';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { GRAPHQL_DOCUMENTS } from '../graphql.js';
import { AUTH_METHOD, DEFAULT_BASE_URL, githubManifest } from '../manifest.js';
import { makeSecret, type ConnectionConfig, type Credentials, type PullRequestRef, type RepoRef, type TokenSet } from '../sdk-seam.js';

export const API = DEFAULT_BASE_URL;
export const INSTANCE = 'https://github.com';

export interface FixtureFile {
  description: string;
  exchanges: FixtureExchange[];
}

export function loadFixture(name: string): FixtureFile {
  const url = new URL(`../../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureFile;
}

/** Synthetic token values, assembled at runtime so no token-shaped literal is stored anywhere in the repository. */
export const SYNTHETIC = {
  fineGrained: ['github', 'pat', 'synthetic0000000000000000000000'].join('_'),
  classic: 'gh' + 'p_' + 'a'.repeat(36),
  access: 'gh' + 'u_' + 'b'.repeat(36),
  refresh: 'gh' + 'r_' + 'c'.repeat(36),
  rotatedAccess: 'gh' + 'u_' + 'd'.repeat(36),
};

/** Requests no fixture answered (each one failed with a network error instead of reaching the network). */
export const unmatchedRequests: string[] = [];

/**
 * Last handler of every handler set: a request no fixture exchange matches fails with a network error and is recorded,
 * so `lifecycle.afterAll` can fail the file. The fixture handlers run with `unmatched: 'fallthrough'` to hand such a
 * request on to this handler; with the testkit default (`'error'`) they would answer it with a network error
 * themselves and nothing would be recorded. `server.listen({ onUnhandledFrame: 'error' })` is the outer guard.
 */
const blockNetwork = http.all('*', ({ request }) => {
  unmatchedRequests.push(`${request.method} ${request.url}`);
  return HttpResponse.error();
});

export const server = setupServer(blockNetwork);

/** Replaces all handlers with `exchanges`, then the network block. */
export function useExchanges(exchanges: readonly FixtureExchange[]): void {
  server.resetHandlers(...fixtureHandlers(exchanges, { graphqlDocuments: GRAPHQL_DOCUMENTS, unmatched: 'fallthrough' }), blockNetwork);
}

/** Replaces all handlers with the exchanges of the named fixture files (in order), then the network block. */
export function useFixtures(...names: string[]): void {
  useExchanges(names.flatMap((n) => loadFixture(n).exchanges));
}

/** Standard MSW lifecycle for a test file; fails the file when any request found no fixture. */
export const lifecycle = {
  beforeAll: (): void => {
    unmatchedRequests.length = 0;
    server.listen({ onUnhandledFrame: 'error' });
  },
  afterEach: (): void => {
    server.resetHandlers();
  },
  afterAll: (): string[] => {
    server.close();
    return [...unmatchedRequests];
  },
};

export function tokenCredentials(authMethodId: string = AUTH_METHOD.fineGrained, token: string = SYNTHETIC.fineGrained): Credentials {
  return { kind: 'token', authMethodId, token: makeSecret(token) };
}

export function oauthTokens(access: string = SYNTHETIC.access, refresh: string = SYNTHETIC.refresh): TokenSet {
  return { accessToken: makeSecret(access), refreshToken: makeSecret(refresh), tokenType: 'bearer' };
}

export function oauthCredentials(tokens: TokenSet = oauthTokens()): Credentials {
  return { kind: 'oauth', authMethodId: AUTH_METHOD.app, tokens };
}

export function makeDeps(credentials: Credentials = tokenCredentials()): TestDeps {
  return createTestDeps({ manifest: githubManifest, baseUrl: API, credentials, graphqlDocuments: GRAPHQL_DOCUMENTS });
}

export function conn(authMethodId: string = AUTH_METHOD.fineGrained): ConnectionConfig {
  return {
    connectionId: 'conn-github-1' as ConnectionId,
    instanceBaseUrl: INSTANCE,
    authMethodId,
    externalAccountId: 'U_kgDOAAAnEQ',
  };
}

export const HELLO: RepoRef = { externalRepositoryId: 'R_kgDOAABOIQ', fullName: 'octocat-1/hello-world', defaultBranch: 'main' };
export const TOOLS: RepoRef = { externalRepositoryId: 'R_kgDOAABOIg', fullName: 'octo-org/private-tools', defaultBranch: 'main' };
export const PR7: PullRequestRef = { externalPullRequestId: 'PR_kwDOAABOIc4AAAAH', repo: HELLO, number: 7 };

export const SHA1 = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
export const SHA2 = '2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c';
export const SHA3 = '3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d';
export const SHA4 = '4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e';

/** The contract range: one year before the fake clock start. */
export const YEAR_RANGE = { from: '2025-06-01T00:00:00.000Z' as InstantUtc, to: '2026-06-01T00:00:00.000Z' as InstantUtc };

export async function drain<T>(it: AsyncIterable<{ items: T[] }>): Promise<Array<{ items: T[] } & Record<string, unknown>>> {
  const pages: Array<{ items: T[] } & Record<string, unknown>> = [];
  for await (const p of it) pages.push(p as { items: T[] } & Record<string, unknown>);
  return pages;
}

export const signal = (): AbortSignal => new AbortController().signal;
