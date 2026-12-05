// Test support for the Bitbucket adapter tests: fixture loading, the MSW server and ProviderDeps builders.
// Excluded from the build (tsconfig) and from the package; only *.test.ts files import it.
import { readFileSync } from 'node:fs';
import type { ConnectionId } from '@odw/domain';
import { createTestDeps, fixtureHandlers, type FixtureExchange, type TestDeps } from '@odw/provider-sdk/testkit';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { AUTH_METHOD, DEFAULT_BASE_URL, INSTANCE_BASE_URL, bitbucketManifest } from '../manifest.js';
import { makeSecret, type ConnectionConfig, type Credentials, type PullRequestRef, type RepoRef, type TokenSet } from '../sdk-seam.js';

export const API = DEFAULT_BASE_URL;
export const INSTANCE = INSTANCE_BASE_URL;

export interface FixtureFile {
  description: string;
  exchanges: FixtureExchange[];
}

export function loadFixture(name: string): FixtureFile {
  const url = new URL(`../../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureFile;
}

/** Synthetic secrets, assembled at runtime so no credential-shaped literal is stored in the repository. */
export const SYNTHETIC = {
  username: 'octocat',
  apiToken: ['synthetic', 'api', 'token', '0'.repeat(16)].join('-'),
  clientId: ['synthetic', 'client', 'id'].join('-'),
  clientSecret: ['synthetic', 'client', 'secret', '1'.repeat(16)].join('-'),
  access: 'bb-synthetic-access-1',
  refresh: 'bb-synthetic-refresh-1',
  rotatedAccess: 'bb-synthetic-access-2',
  rotatedRefresh: 'bb-synthetic-refresh-2',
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
    // msw 3.0.9 has no onUnhandledRequest listen option (TS2353); unmatched HTTP requests are caught and recorded by
    // blockNetwork and the file fails in afterAll.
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

export function tokenCredentials(token: string = SYNTHETIC.apiToken, username: string = SYNTHETIC.username): Credentials {
  return { kind: 'token', authMethodId: AUTH_METHOD.apiToken, token: makeSecret(token), username };
}

export function oauthTokens(access: string = SYNTHETIC.access, refresh: string = SYNTHETIC.refresh): TokenSet {
  return { accessToken: makeSecret(access), refreshToken: makeSecret(refresh), tokenType: 'bearer' };
}

export function oauthCredentials(tokens: TokenSet = oauthTokens()): Credentials {
  return { kind: 'oauth', authMethodId: AUTH_METHOD.oauth, tokens };
}

export function makeDeps(credentials: Credentials = tokenCredentials()): TestDeps {
  return createTestDeps({ manifest: bitbucketManifest, baseUrl: API, credentials });
}

export function conn(authMethodId: string = AUTH_METHOD.apiToken): ConnectionConfig {
  return {
    connectionId: 'conn-bitbucket-1' as ConnectionId,
    instanceBaseUrl: INSTANCE,
    authMethodId,
    externalAccountId: '557058:00000000-0000-4000-8000-000000000001',
  };
}

export const HELLO: RepoRef = { externalRepositoryId: '{10000000-0000-4000-8000-000000000001}', fullName: 'octo-team/hello-world', defaultBranch: 'main' };
export const prRef = (n: number): PullRequestRef => ({ externalPullRequestId: `${HELLO.externalRepositoryId}#${n}`, repo: HELLO, number: n });
export const PR7 = prRef(7);

export const SHA = { a: 'a'.repeat(40), b: 'b'.repeat(40), c: 'c'.repeat(40), d: 'd'.repeat(40), e: 'e'.repeat(40), f: 'f'.repeat(40) };

export async function drain<T>(it: AsyncIterable<{ items: T[] }>): Promise<Array<{ items: T[] } & Record<string, unknown>>> {
  const pages: Array<{ items: T[] } & Record<string, unknown>> = [];
  for await (const p of it) pages.push(p as { items: T[] } & Record<string, unknown>);
  return pages;
}

export const signal = (): AbortSignal => new AbortController().signal;
