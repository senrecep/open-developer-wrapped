import type { ConnectionId, InstantUtc, Sha } from '@odw/domain';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProviderAdapter, ProviderFactory } from '../contract.js';
import type { CommitCoAuthorDTO, CommitDTO, CommitQuery, Page, PullRequestQuery, PullRequestRef, RepoRef } from '../dto.js';
import type { Credentials } from '../infra.js';
import { createFakeProviderFactory, FAKE_DOCS, loadFakeProviderFixture, type Faults } from '../test-support/fake-provider.js';
import { coAuthorViolation, contractChecks, type ContractCheck, type ContractScenario } from './contract-checks.js';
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

describe('contractChecks validate the optional 1.1.0 methods', () => {
  const DTO_CHECK = 'every DTO validates against dtoSchemas';
  interface Seen {
    prQueries: PullRequestQuery[];
    detailShas: Sha[][];
  }
  function withExtras(extras: (seen: Seen) => Partial<ProviderAdapter>): { factory: ProviderFactory; seen: Seen } {
    const base = createFakeProviderFactory(fixture.manifestId);
    const seen: Seen = { prQueries: [], detailShas: [] };
    const factory: ProviderFactory = {
      ...base,
      create(deps, conn) {
        const adapter = base.create(deps, conn);
        const list = adapter.listPullRequests.bind(adapter);
        return Object.assign(adapter, {
          listPullRequests(q: PullRequestQuery, signal: AbortSignal) {
            seen.prQueries.push(q);
            return list(q, signal);
          },
          ...extras(seen),
        });
      },
    };
    return { factory, seen };
  }

  function dtoCheck(factory: ProviderFactory, pullRequestQuery?: PullRequestQuery): ContractCheck {
    const checks = contractChecks({
      factory,
      makeDeps: () => createTestDeps({ manifest: factory.manifest, baseUrl: fixture.baseUrl, credentials, graphqlDocuments: FAKE_DOCS }),
      conn: { connectionId: 'conn-1' as ConnectionId, instanceBaseUrl: fixture.baseUrl, authMethodId: 'pat' },
      repo,
      pr,
      scenarios: {
        use(name: ContractScenario) {
          server.resetHandlers(...fixtureHandlers(fixture.scenarios[name] ?? [], { graphqlDocuments: FAKE_DOCS }));
        },
      },
      ...(pullRequestQuery === undefined ? {} : { pullRequestQuery }),
    });
    const found = checks.find((c) => c.name === DTO_CHECK);
    if (found === undefined) throw new Error('no dto check');
    return found;
  }

  async function* pages<T>(items: T[]): AsyncIterable<Page<T>> {
    yield { items };
  }

  it('accepts valid commit details and merge info, for requested shas only', async () => {
    const { factory, seen } = withExtras((s) => ({
      getCommitDetails(_r: RepoRef, shas: Sha[]) {
        s.detailShas.push(shas);
        return pages(shas.map((sha) => ({ sha, detail: { message: 'feat: lorem' } })));
      },
      getPullRequestMergeInfo: async () => ({ mergedAt: { status: 'available', value: '2026-05-01T10:00:00.000Z' as InstantUtc }, mergedAtMethod: 'activity_log' }),
    }));
    await dtoCheck(factory).run();
    expect(seen.detailShas.length).toBe(1);
    expect(seen.detailShas[0]?.length).toBeGreaterThan(0);
    expect(seen.detailShas[0]?.length).toBeLessThanOrEqual(5);
  });

  it('rejects an invalid commit detail entry', async () => {
    const { factory } = withExtras(() => ({
      getCommitDetails: (_r: RepoRef, shas: Sha[]) => pages(shas.map((sha) => ({ sha, detail: { message: null, body: 'x' } }) as never)),
    }));
    await expect(dtoCheck(factory).run()).rejects.toThrow(/^contract check failed \[dto\]: commitDetailEntry item 0: invalid DTO: detail: unrecognized_keys body$/);
  });

  it('rejects a commit detail entry for a sha that was not requested', async () => {
    const { factory } = withExtras(() => ({
      getCommitDetails: () => pages([{ sha: 'f'.repeat(40) as Sha, detail: { message: null } }]),
    }));
    await expect(dtoCheck(factory).run()).rejects.toThrow(/^contract check failed \[dto\]: commitDetailEntry item 0 is for a sha that was not requested$/);
  });

  it('rejects invalid merge info', async () => {
    const { factory } = withExtras(() => ({
      getPullRequestMergeInfo: async () => ({ mergedAt: { status: 'available', value: 'yesterday' } }) as never,
    }));
    await expect(dtoCheck(factory).run()).rejects.toThrow(/^contract check failed \[dto\]: pullRequestMergeInfo item 0: invalid DTO: mergedAt/);
  });

  it('uses pullRequestQuery instead of the viewer query when set', async () => {
    const perRepo: PullRequestQuery = { scope: { repo }, states: ['open', 'merged', 'closed'], order: 'updated_desc' };
    const a = withExtras(() => ({}));
    await dtoCheck(a.factory, perRepo).run();
    expect(a.seen.prQueries).toEqual([perRepo]);
    const b = withExtras(() => ({}));
    await dtoCheck(b.factory).run();
    expect(b.seen.prQueries).toEqual([{ scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'updated_desc' }]);
  });
});

describe('contractChecks enforce the 1.2.0 coAuthors invariants', () => {
  const DTO_CHECK = 'every DTO validates against dtoSchemas';
  const author: CommitDTO['author'] = { provider: 'fakeprov', instanceBaseUrl: 'https://git.example.com', externalUserId: 'U_1', email: 'user1@example.com' };
  const commit = (coAuthors?: unknown): CommitDTO =>
    ({
      sha: 'a'.repeat(40) as Sha,
      parentShas: [],
      author,
      authorDate: { status: 'available', value: '2026-05-01T10:00:00.000Z' as InstantUtc },
      committerDate: { status: 'available', value: '2026-05-01T10:00:00.000Z' as InstantUtc },
      providerDate: '2026-05-01T10:00:00.000Z' as InstantUtc,
      providerDateKind: 'committer',
      message: null,
      ...(coAuthors === undefined ? {} : { coAuthors }),
    }) as unknown as CommitDTO;

  it('accepts an absent list, an empty list and a valid list', () => {
    expect(coAuthorViolation(commit())).toBeUndefined();
    expect(coAuthorViolation(commit([]))).toBeUndefined();
    expect(
      coAuthorViolation(
        commit([
          { email: 'user2@example.com', externalUserId: 'U_2' },
          { email: null, externalUserId: 'U_3' },
          { email: 'user4@example.com', externalUserId: null },
        ]),
      ),
    ).toBeUndefined();
  });

  it.each<[string, unknown, RegExp]>([
    ['a non-array', { email: 'x@example.com' }, /^coAuthors is not an array$/],
    ['more than 20 entries', Array.from({ length: 21 }, (_, i) => ({ email: `u${i}@example.com`, externalUserId: null })), /^coAuthors has 21 entries \(at most 20\)$/],
    ['a non-object entry', ['x@example.com'], /^coAuthors\[0\] is not an object$/],
    ['a name key', [{ email: 'user2@example.com', externalUserId: null, name: 'User Two' }], /^coAuthors\[0\] has keys email,externalUserId,name/],
    ['a login key', [{ email: 'user2@example.com', login: 'octocat-2' }], /^coAuthors\[0\] has keys email,login/],
    ['a missing key', [{ email: 'user2@example.com' }], /^coAuthors\[0\] has keys email /],
    ['a non-string email', [{ email: 7, externalUserId: null }], /^coAuthors\[0\]\.email is not a string or null$/],
    ['a non-string id', [{ email: null, externalUserId: 7 }], /^coAuthors\[0\]\.externalUserId is not a string or null$/],
    ['an entry without identifiers', [{ email: null, externalUserId: null }], /^coAuthors\[0\] has neither email nor externalUserId$/],
    ['an un-normalised email', [{ email: 'User2@Example.com', externalUserId: null }], /^coAuthors\[0\]\.email is not normalised$/],
    ['an untrimmed email', [{ email: ' user2@example.com', externalUserId: null }], /^coAuthors\[0\]\.email is not normalised$/],
    ['the primary author by id', [{ email: null, externalUserId: 'U_1' }], /^coAuthors\[0\] is the primary author$/],
    ['the primary author by email', [{ email: 'user1@example.com', externalUserId: null }], /^coAuthors\[0\] is the primary author$/],
    [
      'a duplicate entry',
      [
        { email: 'user2@example.com', externalUserId: null },
        { email: 'user2@example.com', externalUserId: null },
      ],
      /^coAuthors\[1\] is a duplicate$/,
    ],
  ])('rejects %s', (_name, coAuthors, expected) => {
    expect(coAuthorViolation(commit(coAuthors))).toMatch(expected);
  });

  function withCoAuthors(coAuthors: (c: CommitDTO) => CommitCoAuthorDTO[]): ContractCheck {
    const base = createFakeProviderFactory(fixture.manifestId);
    const factory: ProviderFactory = {
      ...base,
      create(deps, conn) {
        const adapter = base.create(deps, conn);
        const list = adapter.listCommits.bind(adapter);
        return Object.assign(adapter, {
          async *listCommits(r: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>> {
            for await (const page of list(r, q, signal)) yield { ...page, items: page.items.map((c) => ({ ...c, coAuthors: coAuthors(c) })) };
          },
        });
      },
    };
    const found = checksFor(factory).find((c) => c.name === DTO_CHECK);
    if (found === undefined) throw new Error('no dto check');
    return found;
  }

  it('passes a listing whose commits carry valid co-authors', async () => {
    await withCoAuthors(() => [{ email: 'pair@example.com', externalUserId: null }]).run();
  });

  it('fails a listing that lists the primary author as a co-author', async () => {
    const check = withCoAuthors((c) =>
      c.author.externalUserId !== undefined ? [{ email: null, externalUserId: c.author.externalUserId }] : [{ email: (c.author.email ?? '').toLowerCase(), externalUserId: null }],
    );
    await expect(check.run()).rejects.toThrow(/^contract check failed \[dto\]: commit item 0: coAuthors\[0\] is the primary author$/);
  });

  it('fails a listing whose co-author carries a name (schema rejects it first)', async () => {
    const check = withCoAuthors(() => [{ email: 'pair@example.com', externalUserId: null, name: 'Pair' } as CommitCoAuthorDTO]);
    await expect(check.run()).rejects.toThrow(/^contract check failed \[dto\]: commit item 0: invalid DTO: coAuthors\.\[0\]: unrecognized_keys name$/);
  });
});
