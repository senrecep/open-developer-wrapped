// Test support for the GitHub Enterprise Server tests: the GHES factory, fixture loading from fixtures/ghes and
// ProviderDeps builders against https://ghe.example.com. Shares the MSW server and network block of ./github.ts.
// Excluded from the build (tsconfig) and from the package; only *.test.ts files import it.
import { readFileSync } from 'node:fs';
import type { ConnectionId } from '@odw/domain';
import { createTestDeps, fixtureHandlers, type FixtureExchange, type TestDeps } from '@odw/provider-sdk/testkit';
import { http, HttpResponse } from 'msw';
import { GRAPHQL_DOCUMENTS_GHES } from '../graphql.js';
import { createGithubProvider } from '../index.js';
import { AUTH_METHOD } from '../manifest.js';
import type { ConnectionConfig, Credentials, ProviderFactory } from '../sdk-seam.js';
import { server, tokenCredentials, unmatchedRequests, type FixtureFile } from './github.js';

export const GHES_ROOT = 'https://ghe.example.com';
export const GHES_HOST = 'ghe.example.com';

/** Synthetic GitHub App client id (not token-shaped). */
export const GHES_APP = { appClientId: 'Iv1.ghesexample0001', appClientSecret: ['synthetic', 'client', 'secret'].join('-') };

/** The GHES factory, built the way the server builds it (base URL with the `/api/v3` suffix it may be configured with). */
export function ghesFactory(app: { appClientId?: string; appClientSecret?: string } = {}): ProviderFactory {
  return createGithubProvider({ ...app, baseUrl: `${GHES_ROOT}/api/v3` });
}

export const ghesProvider: ProviderFactory = ghesFactory();

export function loadGhesFixture(name: string): FixtureFile {
  const url = new URL(`../../fixtures/ghes/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureFile;
}

const blockNetwork = http.all('*', ({ request }) => {
  unmatchedRequests.push(`${request.method} ${request.url}`);
  return HttpResponse.error();
});

/** Replaces all handlers with `exchanges` (matched against the GHES documents), then the network block. */
export function useGhesExchanges(exchanges: readonly FixtureExchange[]): void {
  server.resetHandlers(...fixtureHandlers(exchanges, { graphqlDocuments: GRAPHQL_DOCUMENTS_GHES, unmatched: 'fallthrough' }), blockNetwork);
}

/** Replaces all handlers with the exchanges of the named fixtures/ghes files (in order), then the network block. */
export function useGhesFixtures(...names: string[]): void {
  useGhesExchanges(names.flatMap((n) => loadGhesFixture(n).exchanges));
}

/** Deps for the GHES factory: the instance root as base URL (what the server passes: manifest.defaultBaseUrl). */
export function makeGhesDeps(credentials: Credentials = tokenCredentials(), factory: ProviderFactory = ghesProvider): TestDeps {
  return createTestDeps({ manifest: factory.manifest, baseUrl: GHES_ROOT, credentials, graphqlDocuments: GRAPHQL_DOCUMENTS_GHES });
}

export function ghesConn(authMethodId: string = AUTH_METHOD.fineGrained): ConnectionConfig {
  return {
    connectionId: 'conn-ghes-1' as ConnectionId,
    instanceBaseUrl: GHES_ROOT,
    authMethodId,
    externalAccountId: 'U_kgDOAAAnEQ',
  };
}
