import type { ConnectionId } from '@odw/domain';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProviderFactory } from '../contract.js';
import type { PullRequestRef, RepoRef } from '../dto.js';
import type { Credentials } from '../infra.js';
import { createFakeProviderFactory, FAKE_DOCS, loadFakeProviderFixture, type Faults } from '../test-support/fake-provider.js';
import { contractChecks, type ContractCheck, type ContractScenario } from './contract-checks.js';
import { createTestDeps } from './deps.js';
import { fixtureHandlers } from './handlers.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const fixture = loadFakeProviderFixture();
// Assembled at runtime; any value works, the checks only look for it in logs, URLs and bodies.
const SECRET = ['synthetic', 'access', 'value', String(fixture.account.id)].join('-');
const credentials: Credentials = { kind: 'token', authMethodId: 'pat', token: { reveal: () => SECRET } };
const repo: RepoRef = { externalRepositoryId: '1296269', fullName: 'octocat/hello-world', defaultBranch: 'main' };
const pr: PullRequestRef = { repo, number: 7, externalPullRequestId: '10001' };

function checksFor(factory: ProviderFactory): ContractCheck[] {
  return contractChecks({
    factory,
    makeDeps: () => createTestDeps({ manifest: factory.manifest, baseUrl: fixture.baseUrl, credentials, graphqlDocuments: FAKE_DOCS }),
    conn: {
      connectionId: 'conn-1' as ConnectionId,
      instanceBaseUrl: fixture.baseUrl,
      authMethodId: 'pat',
      externalAccountId: String(fixture.account.id),
    },
    repo,
    pr,
    scenarios: {
      use(name: ContractScenario) {
        const exchanges = fixture.scenarios[name];
        if (exchanges === undefined) throw new Error(`no fixtures for scenario ${name}`);
        server.resetHandlers(...fixtureHandlers(exchanges, { graphqlDocuments: FAKE_DOCS }));
      },
    },
  });
}

function check(faults: Faults, name: string): ContractCheck {
  const found = checksFor(createFakeProviderFactory(fixture.manifestId, faults)).find((c) => c.name === name);
  if (found === undefined) throw new Error(`no contract check named ${name}`);
  return found;
}

describe('contractChecks against a conforming fake provider', () => {
  const checks = checksFor(createFakeProviderFactory(fixture.manifestId));

  it('lists 13 uniquely named checks', () => {
    expect(checks).toHaveLength(13);
    expect(new Set(checks.map((c) => c.name)).size).toBe(13);
  });

  for (const c of checks) {
    it(c.name, async () => {
      await c.run();
    });
  }

  it('uses a manifest id read from the fixture file', () => {
    expect(createFakeProviderFactory(fixture.manifestId).manifest.id).toBe(fixture.manifestId);
  });
});

describe('contractChecks catch broken adapters', () => {
  it('a provider id the registry rejects', async () => {
    await expect(check({}, 'manifest registers in a fresh registry').run()).resolves.toBeUndefined();
    const bad = createFakeProviderFactory('Not Valid');
    const c = checksFor(bad).find((x) => x.name === 'manifest registers in a fresh registry');
    await expect(c?.run()).rejects.toThrow(/^contract check failed \[manifest\]: Error: invalid provider id$/);
  });

  it('a walk that ignores the resume cursor', async () => {
    await expect(check({ ignoreCursor: true }, 'listRepositories resumes from every cursor').run()).rejects.toThrow(
      /^contract check failed \[resume\]: resuming after page 0 did not yield the remaining items$/,
    );
  });

  it('a DTO with an unknown key', async () => {
    await expect(check({ extraRepositoryKey: true }, 'every DTO validates against dtoSchemas').run()).rejects.toThrow(
      /^contract check failed \[dto\]: repository item 0: invalid DTO: \(root\): unrecognized_keys stars$/,
    );
  });

  it('a token in the logs', async () => {
    await expect(check({ logToken: true }, 'listRepositories paginates (at least 2 pages) and is exhausted').run()).rejects.toThrow(
      /^contract check failed \[pagination\]: a credential appears in the logs$/,
    );
  });

  it('errors classified wrongly', async () => {
    await expect(check({ misclassify: true }, 'errors: http401 is classified as AuthExpired').run()).rejects.toThrow(
      /^contract check failed \[errors-http401\]: expected ProviderFailure AuthExpired, got ProviderFailure Transient$/,
    );
    await expect(check({ misclassify: true }, 'errors: http5xx is classified as Transient').run()).rejects.toThrow(
      /^contract check failed \[errors-http5xx\]: a 5xx must be Transient with its status/,
    );
  });

  it('capabilities that ignore what the server reports', async () => {
    await expect(check({ ignoreFeatures: true }, 'unsupported capabilities are reported and honoured').run()).rejects.toThrow(
      /^contract check failed \[unsupported\]: resolveCapabilities reported no 'unavailable' capability$/,
    );
  });

  it('output that differs between runs', async () => {
    await expect(check({ nondeterministic: true }, 'a second run gives deep-equal output (idempotent)').run()).rejects.toThrow(
      /^contract check failed \[idempotent\]: the second run differs from the first$/,
    );
  });

  it('a request outside the manifest routes', async () => {
    await expect(check({ unlistedQuery: true }, 'every DTO validates against dtoSchemas').run()).rejects.toThrow(
      /^contract check failed \[dto\]: languages threw RouteDeniedError: /,
    );
  });
});

describe('fake provider extras outside the contract checks', () => {
  it('reads the viewer and validates a token through the guarded client', async () => {
    const factory = createFakeProviderFactory(fixture.manifestId);
    server.resetHandlers(...fixtureHandlers(fixture.scenarios['happy'] ?? []));
    const deps = createTestDeps({ manifest: factory.manifest, baseUrl: fixture.baseUrl, credentials, graphqlDocuments: FAKE_DOCS });
    const adapter = factory.create(deps, {
      connectionId: 'conn-1' as ConnectionId,
      instanceBaseUrl: fixture.baseUrl,
      authMethodId: 'pat',
    });
    const signal = new AbortController().signal;
    const check = await adapter.validateConnection(signal);
    expect(check).toEqual({
      ok: true,
      account: {
        externalAccountId: String(fixture.account.id),
        username: fixture.account.login,
        displayName: 'User 1',
        instanceBaseUrl: fixture.baseUrl,
        emails: { status: 'unavailable', reason: 'provider_does_not_support' },
      },
    });
    const validation = await adapter.auth.validate(credentials, signal);
    expect(validation.credentialScopeKey).toBe(`api.example.com:${fixture.account.id}`);
    expect(deps.requests.every((r) => r.headers['authorization'] === '[masked]')).toBe(true);
    expect(JSON.stringify(deps.logs)).not.toContain(SECRET);
  });
});
