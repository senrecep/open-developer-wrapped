// A self-managed base URL whose host resolves to a private address (an internal code host, or a DNS name pointed at
// the server's own network) is refused at connect time unless ODW_ALLOW_PRIVATE_PROVIDER_HOSTS is set: the connect
// answers 502 provider_unavailable and not one request reaches the provider. With the switch on, the same connect goes
// through. The base URL comes from the environment exactly as bootstrap reads it (providerClientsFromEnv), and the
// deps factory validates that very URL. Runs for every provider that accepts a self-managed instance.
import { AUTH_METHOD as GITHUB_AUTH_METHOD } from '@odw/provider-github';
import { validateBaseUrl } from '@odw/provider-sdk';
import type { FixtureExchange } from '@odw/provider-sdk/testkit';
import type { RequestHandler } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { DepsFactorySdk } from '../connections/deps-factory.js';
import { SELF_MANAGED_CAPABLE, providerClientsFromEnv, providerEnvName } from '../providers.js';
import { PROVIDER_ADDRESS, TEST_DEPS_SDK } from '../test-support/p2-harness.js';
import {
  GHES_ROOT,
  GL_ROOT,
  LOGIN,
  METHOD_IDS,
  PROVIDER_IDS,
  ghesDiscoveryHandlers,
  gitlabPersonaWorld,
  gitlabSyntheticPat,
  gitlabWorld,
  loadGhesExchanges,
  syntheticToken,
} from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

/** An RFC 1918 address: private, so refused unless private provider hosts are allowed. */
const PRIVATE_ADDRESS = '10.20.30.40';

interface SelfManagedCase {
  providerId: string;
  root: string;
  authMethodId: string;
  token: () => string;
  /** Extra fields of the method (the fine-grained token's resource owner). */
  extra?: Record<string, string>;
  /** Fresh MSW setup for one harness. */
  provider: () => { exchanges?: FixtureExchange[]; graphqlDocuments?: Record<string, string>; handlers: RequestHandler[] };
}

const CASES: SelfManagedCase[] = [
  {
    providerId: PROVIDER_IDS.github,
    root: GHES_ROOT,
    authMethodId: GITHUB_AUTH_METHOD.fineGrained,
    token: syntheticToken,
    extra: { resourceOwner: LOGIN },
    provider: () => ({ exchanges: loadGhesExchanges(), handlers: ghesDiscoveryHandlers().handlers }),
  },
  {
    providerId: PROVIDER_IDS.gitlab,
    root: GL_ROOT,
    authMethodId: METHOD_IDS.gitlabPat,
    token: () => gitlabSyntheticPat('ssrf'),
    provider: () => ({ handlers: [gitlabWorld(gitlabPersonaWorld('ee'), { pats: [gitlabSyntheticPat('ssrf')] }).handler] }),
  },
];

/** The SDK with a resolver that maps the self-managed host to a private address, recording every validation. */
function privateResolvingSdk(host: string): { sdk: DepsFactorySdk; validated: Array<{ raw: string; allowPrivateNetwork: boolean }> } {
  const validated: Array<{ raw: string; allowPrivateNetwork: boolean }> = [];
  const sdk: DepsFactorySdk = {
    ...TEST_DEPS_SDK,
    validateBaseUrl: (raw, o) => {
      validated.push({ raw, allowPrivateNetwork: o.allowPrivateNetwork });
      return validateBaseUrl(raw, { ...o, resolve: async (name) => [name === host ? PRIVATE_ADDRESS : PROVIDER_ADDRESS] });
    },
  };
  return { sdk, validated };
}

describe('self-managed provider hosts on a private network', () => {
  it('covers every self-managed-capable provider', () => {
    expect(new Set(CASES.map((c) => c.providerId))).toEqual(new Set(SELF_MANAGED_CAPABLE));
  });

  describe.each(CASES)('$providerId at $root', (c) => {
    let h: E2eHarness | undefined;

    afterEach(async () => {
      await h?.close();
      h = undefined;
    });

    async function harness(allowPrivateProviderHosts: boolean) {
      // Bootstrap's path: the base URL variable -> provider client config -> registry.
      const env = { [providerEnvName(c.providerId, 'BASE_URL')]: c.root };
      const clients = providerClientsFromEnv([c.providerId], env);
      expect(clients[c.providerId]?.baseUrl).toBe(c.root);
      const { sdk, validated } = privateResolvingSdk(new URL(c.root).hostname);
      const setup = c.provider();
      h = await createE2eHarness({
        providers: [{ providerId: c.providerId, ...(setup.exchanges !== undefined ? { exchanges: setup.exchanges } : {}), ...(setup.graphqlDocuments !== undefined ? { graphqlDocuments: setup.graphqlDocuments } : {}) }],
        clients,
        handlers: setup.handlers,
        depsSdk: sdk,
        allowPrivateProviderHosts,
      });
      return { h, validated };
    }

    it('refuses the connect with 502 provider_unavailable and sends no provider request', async () => {
      const { h: hh, validated } = await harness(false);
      const cookie = await hh.signIn();
      const res = await hh.post('/api/connections/token', { provider: c.providerId, authMethodId: c.authMethodId, token: c.token(), ...c.extra }, cookie);
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error?: unknown };
      expect(body.error).toBe('provider_unavailable');
      expect(await hh.requests()).toEqual([]);
      expect(hh.unmatched).toEqual([]);
      expect(validated.length).toBeGreaterThan(0);
      for (const v of validated) expect(v).toEqual({ raw: c.root, allowPrivateNetwork: false });
      // Nothing was stored for the refused connection.
      const rows = hh.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM provider_connection').get() as { n: number };
      expect(rows.n).toBe(0);
      // The token never reaches a log line.
      expect(hh.logs.filter((l) => l.includes(c.token()))).toEqual([]);
    });

    it('connects when private provider hosts are allowed', async () => {
      const { h: hh, validated } = await harness(true);
      const cookie = await hh.signIn();
      const res = await hh.post('/api/connections/token', { provider: c.providerId, authMethodId: c.authMethodId, token: c.token(), ...c.extra }, cookie);
      expect(res.status).toBe(201);
      const requests = await hh.requests();
      expect(requests.length).toBeGreaterThan(0);
      for (const r of requests) expect(new URL(r.url).origin).toBe(new URL(c.root).origin);
      expect(validated.length).toBeGreaterThan(0);
      for (const v of validated) expect(v).toEqual({ raw: c.root, allowPrivateNetwork: true });
      await hh.engine.settled();
    });
  });
});
