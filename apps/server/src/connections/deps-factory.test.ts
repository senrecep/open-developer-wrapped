// The provider deps factory: shared transport and governors, base-URL screening and caching, the read/auth split of
// the guarded clients. The transport is a recording stub (no network).
import { asConnectionId, toInstantUtc, type ConnectionId } from '@odw/domain';
import { createProviderRegistry, isRouteDeniedError, validateBaseUrl, type HttpClient, type HttpRequest, type ProviderRegistry } from '@odw/provider-sdk';
import { describe, expect, it } from 'vitest';
import { createLogger, createRedactingLogger } from '../logger.js';
import { createTestClock } from '../test-support/clock.js';
import { createFakeProvider } from '../test-support/fake-provider.js';
import { API_BASE, AUTH_BASE, FAKE_PROVIDER_ID, METHOD } from '../test-support/fixtures/provider.js';
import { noCredentials } from './credential-source.js';
import { loadProviderRegistry } from '../providers.js';
import { BASE_URL_REVALIDATE_TTL_MS, createProviderDepsFactory, DEFAULT_DEPS_SDK, type DepsFactorySdk } from './deps-factory.js';
import type { ConnectionRecord } from './ports.js';

const id = (n: number) => asConnectionId(`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
const PUBLIC_ADDRESS = '203.0.113.20';
const PRIVATE_ADDRESS = '10.0.0.5';

function record(n: number, instanceBaseUrl = API_BASE): ConnectionRecord {
  return {
    id: id(n),
    provider: FAKE_PROVIDER_ID,
    instanceBaseUrl,
    authMethodId: METHOD.fineGrained,
    externalAccountId: String(n),
    login: `octocat${n}`,
    credentialScopeKey: `fg:octocat${n}`,
    status: 'active',
    scopes: [],
    writeCapable: false,
    createdAt: toInstantUtc(Date.parse('2026-06-01T00:00:00Z')),
  };
}

interface Setup {
  allowPrivateNetwork?: boolean;
  /** Address every host resolves to. */
  address?: string;
  /** validateBaseUrl fails this many times before succeeding. */
  dnsFailures?: number;
  /** Registry to serve (default: the fake provider alone). */
  registry?: ProviderRegistry;
}

function setup(s: Setup = {}) {
  const sent: HttpRequest[] = [];
  const counts = { transport: 0, governor: 0, validate: 0 };
  let dnsFailures = s.dnsFailures ?? 0;
  let address = s.address ?? PUBLIC_ADDRESS;
  const clock = createTestClock();
  const transport: HttpClient = {
    async send(req) {
      sent.push(req);
      return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '{}' };
    },
  };
  const sdk: DepsFactorySdk = {
    ...DEFAULT_DEPS_SDK,
    createFetchHttpClient: () => {
      counts.transport += 1;
      return transport;
    },
    createRateGovernor: (o) => {
      counts.governor += 1;
      return DEFAULT_DEPS_SDK.createRateGovernor(o);
    },
    validateBaseUrl: async (raw, o) => {
      counts.validate += 1;
      if (dnsFailures > 0) {
        dnsFailures -= 1;
        throw new Error('getaddrinfo EAI_AGAIN');
      }
      return validateBaseUrl(raw, { ...o, resolve: async () => [address] });
    },
  };
  const records = new Map<ConnectionId, ConnectionRecord>([1, 2].map((n) => [id(n), record(n)]));
  const lines: string[] = [];
  const registry = s.registry ?? createProviderRegistry();
  if (s.registry === undefined) registry.register(createFakeProvider({}));
  const factory = createProviderDepsFactory(
    {
      registry,
      connections: { get: (cid) => records.get(cid) },
      credentials: { forConnection: async (cid) => noCredentials(cid) },
      clock,
      logger: createRedactingLogger(createLogger({ level: 'debug', destination: { write: (x: string) => void lines.push(x) } })),
      allowPrivateNetwork: s.allowPrivateNetwork ?? false,
      userAgent: 'odw-test',
    },
    sdk,
  );
  return {
    factory,
    sent,
    counts,
    records,
    lines,
    clock,
    /** Every host resolves to `next` from now on (a DNS rebind); `fail` makes the next lookups fail. */
    rebind: (next: string, fail = 0) => {
      address = next;
      dnsFailures = fail;
    },
  };
}

const signal = () => new AbortController().signal;
const get = (path: string): HttpRequest => ({ method: 'GET', url: new URL(path, API_BASE), headers: {} });
const post = (url: string): HttpRequest => ({ method: 'POST', url: new URL(url), headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=1' });

async function denial(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (isRouteDeniedError(err)) return err.code;
    throw err;
  }
  return 'allowed';
}

describe('provider deps factory', () => {
  it('shares one transport and one governor per provider, and validates a base URL once', async () => {
    const t = setup();
    const a = await t.factory.providerDeps(id(1), signal());
    const b = await t.factory.providerDeps(id(2), signal());
    await t.factory.providerDeps(id(1), signal());
    expect(a.governor).toBe(b.governor);
    expect(t.counts).toEqual({ transport: 1, governor: 1, validate: 1 });
    expect(a.baseUrl).toBe(API_BASE);
    expect(a.credentials.connectionId).toBe(id(1));
  });

  it('gives sync code read routes only, and the auth client token and revoke routes only', async () => {
    const t = setup();
    const deps = await t.factory.providerDeps(id(1), signal());
    expect(await denial(deps.http.send(get('/user'), signal()))).toBe('allowed');
    expect(await denial(deps.http.send(post(`${AUTH_BASE}/login/oauth/access_token`), signal()))).toBe('route_not_allowed');
    expect(await denial(deps.http.send({ method: 'DELETE', url: new URL('/applications/x/grant', API_BASE), headers: {} }, signal()))).toBe('route_not_allowed');
    expect(await denial(deps.authHttp.send(get('/user'), signal()))).toBe('route_not_allowed');
    expect(await denial(deps.authHttp.send(post(`${AUTH_BASE}/login/oauth/access_token`), signal()))).toBe('allowed');
    // Writes are never routed, whichever client is used.
    expect(await denial(deps.http.send({ method: 'POST', url: new URL('/user/repos', API_BASE), headers: {}, body: '{}' }, signal()))).toBe('route_not_allowed');
    expect(t.sent.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['GET /user', 'POST /login/oauth/access_token']);
  });

  it('refuses a base URL that resolves to a private address unless private hosts are allowed', async () => {
    const denied = setup({ address: PRIVATE_ADDRESS });
    expect(await denial(denied.factory.providerDeps(id(1), signal()))).toBe('forbidden_address');
    const allowed = setup({ address: PRIVATE_ADDRESS, allowPrivateNetwork: true });
    expect((await allowed.factory.providerDeps(id(1), signal())).baseUrl).toBe(API_BASE);
    const loopback = setup({ address: '127.0.0.1', allowPrivateNetwork: true });
    expect(await denial(loopback.factory.providerDeps(id(1), signal()))).toBe('forbidden_address');
  });

  it('refuses a non-https base URL', async () => {
    const t = setup();
    t.records.set(id(3), record(3, 'http://api.example.com'));
    expect(await denial(t.factory.providerDeps(id(3), signal()))).toBe('insecure_base_url');
  });

  it('does not cache a failed base-URL check', async () => {
    const t = setup({ dnsFailures: 1 });
    await expect(t.factory.providerDeps(id(1), signal())).rejects.toThrow('EAI_AGAIN');
    await expect(t.factory.providerDeps(id(1), signal())).resolves.toBeDefined();
    expect(t.counts.validate).toBe(2);
  });

  describe('base-URL re-validation (DNS TTL)', () => {
    it('re-uses a validated base URL for 60 s', async () => {
      expect(BASE_URL_REVALIDATE_TTL_MS).toBe(60_000);
      const t = setup();
      await t.factory.providerDeps(id(1), signal());
      t.rebind(PRIVATE_ADDRESS);
      t.clock.advance(59_000);
      expect((await t.factory.providerDeps(id(1), signal())).baseUrl).toBe(API_BASE);
      expect(t.counts.validate).toBe(1);
    });

    it('re-validates after the TTL and refuses a host that now resolves to a private address', async () => {
      const t = setup();
      expect((await t.factory.providerDeps(id(1), signal())).baseUrl).toBe(API_BASE);
      t.rebind('10.0.0.1');
      t.clock.advance(61_000);
      expect(await denial(t.factory.providerDeps(id(1), signal()))).toBe('forbidden_address');
      // The refusal is not cached and the stale entry is gone: every later call checks again and is refused.
      expect(await denial(t.factory.providerDeps(id(2), signal()))).toBe('forbidden_address');
      expect(t.counts.validate).toBe(3);
      // Once the host is public again the next check passes and starts a new 60 s window.
      t.rebind(PUBLIC_ADDRESS);
      expect((await t.factory.providerDeps(id(1), signal())).baseUrl).toBe(API_BASE);
      t.clock.advance(30_000);
      await t.factory.providerDeps(id(2), signal());
      expect(t.counts.validate).toBe(4);
    });

    it('fails closed when the re-check after the TTL cannot resolve the host', async () => {
      const t = setup();
      await t.factory.providerDeps(id(1), signal());
      t.rebind(PUBLIC_ADDRESS, 1);
      t.clock.advance(BASE_URL_REVALIDATE_TTL_MS);
      await expect(t.factory.providerDeps(id(1), signal())).rejects.toThrow('EAI_AGAIN');
      expect((await t.factory.providerDeps(id(1), signal())).baseUrl).toBe(API_BASE);
      expect(t.counts.validate).toBe(3);
    });
  });

  it('refuses an unknown connection and an aborted caller', async () => {
    const t = setup();
    await expect(t.factory.providerDeps(id(9), signal())).rejects.toThrow('connection not found');
    await expect(t.factory.providerDeps(id(1), AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
  });

  it('builds an auth strategy without credentials, and an adapter for a connection being created', async () => {
    const t = setup();
    const target = { id: id(7), provider: FAKE_PROVIDER_ID, instanceBaseUrl: API_BASE, authMethodId: METHOD.app };
    const auth = await t.factory.authFor(target, signal());
    expect(typeof auth.refresh).toBe('function');
    const adapter = await t.factory.adapterFor(target, noCredentials(target.id), signal());
    expect(typeof adapter.validateConnection).toBe('function');
  });

  it('serves a connection of an extra instance with that instance\'s manifest and its own governor (P8-A31)', async () => {
    const GHES = 'https://ghe.example.test';
    const registry = await loadProviderRegistry({ ids: [FAKE_PROVIDER_ID], clients: { [FAKE_PROVIDER_ID]: { extraBaseUrls: [GHES] } } });
    const t = setup({ registry });
    t.records.set(id(3), record(3, GHES));
    t.records.set(id(4), record(4, `${GHES}/`));
    const cloud = await t.factory.providerDeps(id(1), signal());
    const ghes = await t.factory.providerDeps(id(3), signal());
    const ghesToo = await t.factory.providerDeps(id(4), signal());
    expect(ghes.baseUrl).toBe(GHES);
    // One budget per instance: the GHES connections share theirs, github.com has its own.
    expect(ghes.governor).toBe(ghesToo.governor);
    expect(ghes.governor).not.toBe(cloud.governor);
    // The GHES connection reads its own host under /api/v3 and is refused github.com, and the reverse.
    const at = (base: string, path: string): HttpRequest => ({ method: 'GET', url: new URL(path, base), headers: {} });
    expect(await denial(ghes.http.send(at(GHES, '/api/v3/user'), signal()))).toBe('allowed');
    expect(await denial(ghes.http.send(at(API_BASE, '/user'), signal()))).not.toBe('allowed');
    expect(await denial(cloud.http.send(at(GHES, '/api/v3/user'), signal()))).not.toBe('allowed');
    // Its token exchange goes to its own host; the github.com sign-in host is refused.
    expect(await denial(ghes.authHttp.send(post(`${AUTH_BASE}/login/oauth/access_token`), signal()))).not.toBe('allowed');
    expect(t.sent.map((r) => `${r.method} ${r.url.host}${r.url.pathname}`)).toEqual(['GET ghe.example.test/api/v3/user']);
  });

  it('tags provider logs with the provider and connection', async () => {
    const t = setup();
    const deps = await t.factory.providerDeps(id(1), signal());
    deps.logger.info({ event: 'probe' }, 'probe');
    expect(JSON.parse(t.lines.at(-1) ?? '{}')).toMatchObject({ event: 'probe', provider: FAKE_PROVIDER_ID, connectionId: id(1) });
  });
});
