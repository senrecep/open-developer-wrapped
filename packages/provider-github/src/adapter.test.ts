// GitHub adapter behaviour against the MSW fixtures: mapping, filters, paging, errors, refresh, abort.
import type { InstantUtc, Sha } from '@odw/domain';
import { dtoSchemas, isAbortError, isProviderFailure, parseDto, type CredentialHandle, type Cursor, type ProviderError } from '@odw/provider-sdk';
import type { FixtureExchange, TestDeps } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GithubAdapter, authoredByViewer, yearWindows } from './adapter.js';
import { AUTH_METHOD } from './manifest.js';
import type { Credentials } from './sdk-seam.js';
import {
  API,
  HELLO,
  PR7,
  SHA1,
  SHA2,
  SHA3,
  SHA4,
  SYNTHETIC,
  TOOLS,
  YEAR_RANGE,
  conn,
  drain,
  makeDeps,
  oauthCredentials,
  oauthTokens,
  lifecycle,
  server,
  signal,
  tokenCredentials,
  useExchanges,
  useFixtures,
} from './test-support/github.js';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

const SERVER_DATE = '2026-06-01T00:00:00.000Z';
const ref = { provider: 'github', instanceBaseUrl: 'https://github.com' };

function setup(creds: Credentials = tokenCredentials(), method: string = creds.authMethodId, deps: TestDeps = makeDeps(creds)) {
  return { deps, adapter: new GithubAdapter(deps, conn(method), { app: { appClientId: 'Iv1.synthetic0001' } }) };
}

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

const items = <T>(pages: Array<{ items: T[] }>): T[] => pages.flatMap((p) => p.items);
/** SHA1's co-authors in the fixtures: a linked account and an unlinked, mixed-case email. */
const SHA1_CO_AUTHORS = [
  { email: 'user2@example.com', externalUserId: 'U_kgDOAAAnEg' },
  { email: 'co.author@example.com', externalUserId: null },
];
const gqlVars = (deps: TestDeps) => deps.requests.map((r) => (JSON.parse(r.body ?? '{}') as { variables?: Record<string, unknown> }).variables);

describe('repositories', () => {
  it('maps both pages; private repositories are visible; blank and null descriptions become null', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const pages = await drain(adapter.listRepositories({}, signal()));
    expect(pages).toHaveLength(2);
    expect(pages[0]?.serverDate).toBe(SERVER_DATE);
    expect(pages[0]?.budget).toEqual({ remaining: 4990, resetAt: '2026-06-01T01:00:00.000Z' });
    const [hello, tools, fork] = items(pages);
    expect(hello).toMatchObject({
      externalRepositoryId: 'R_kgDOAABOIQ',
      owner: { externalOwnerId: 'U_kgDOAAAnEQ', kind: 'user', login: 'octocat-1' },
      fullName: 'octocat-1/hello-world',
      description: 'Synthetic fixture repository',
      visibility: 'public',
      defaultBranch: 'main',
      isFork: { status: 'available', value: false },
      isArchived: { status: 'available', value: false },
      pushedAt: '2026-05-21T08:00:00.000Z',
    });
    expect(tools).toMatchObject({ fullName: 'octo-org/private-tools', visibility: 'private', description: null, owner: { kind: 'organization' } });
    expect(fork).toMatchObject({ fullName: 'octocat-2/forked-lib', description: null, visibility: 'public', isFork: { status: 'available', value: true } });
    expect(fork?.isArchived.status).toBe('unavailable');
  });

  it('GitHub App user token: repositories of every installation, deduplicated', async () => {
    useFixtures('app-installations');
    const { adapter, deps } = setup(oauthCredentials());
    const pages = await drain(adapter.listRepositories({}, signal()));
    expect(items(pages).map((r) => r.fullName)).toEqual(['octo-org/private-tools', 'octocat-1/hello-world']);
    expect(pages).toHaveLength(2);
    expect(pages[1]?.items).toEqual([]);
    expect(deps.requests.map((r) => r.url.pathname)).toEqual([
      '/user/installations',
      '/user/installations/50001/repositories',
      '/user/installations/50002/repositories',
    ]);
  });
});

describe('viewer', () => {
  it('lists verified emails deduplicated and adds both noreply aliases', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const v = await adapter.getViewer(signal());
    expect(v).toMatchObject({ externalAccountId: 'U_kgDOAAAnEQ', username: 'octocat-1', displayName: 'User One', instanceBaseUrl: 'https://github.com' });
    expect(v.emails).toEqual({
      status: 'available',
      value: [
        { email: 'user1@example.invalid', verified: true },
        { email: 'user1-old@example.invalid', verified: false },
        { email: '10001+octocat-1@users.noreply.github.com', verified: true },
        { email: 'octocat-1@users.noreply.github.com', verified: true },
      ],
    });
  });

  it('without the email permission, keeps the noreply aliases and logs a warning without secrets', async () => {
    useFixtures('emails-forbidden');
    const { adapter, deps } = setup();
    const v = await adapter.getViewer(signal());
    expect(v.emails).toEqual({
      status: 'available',
      value: [
        { email: '10001+octocat-1@users.noreply.github.com', verified: true },
        { email: 'octocat-1@users.noreply.github.com', verified: true },
      ],
    });
    expect(deps.logs.filter((l) => l.level === 'warn')).toHaveLength(1);
    expect(JSON.stringify(deps.logs)).not.toContain(SYNTHETIC.fineGrained);
  });
});

describe('viewer validation', () => {
  const HEADERS = { 'content-type': 'application/json; charset=utf-8', date: 'Mon, 01 Jun 2026 00:00:00 GMT' };
  const viewerExchange = (viewer: Record<string, unknown>): FixtureExchange => ({
    request: { method: 'POST', url: `${API}/graphql`, graphql: { documentId: 'viewer' } },
    response: { status: 200, headers: HEADERS, body: { data: { viewer } } },
  });
  const emailsExchange = (status: number, body: unknown): FixtureExchange => ({
    request: { method: 'GET', url: `${API}/user/emails?per_page=100` },
    response: { status, headers: HEADERS, body },
  });
  const VIEWER = { id: 'U_kgDOAAAnEw', databaseId: 10003, login: 'octocat-3', name: 'User Three' };
  const EMAILS = [{ email: 'user3@example.invalid', verified: true, primary: true, visibility: 'private' }];
  /** Every fixture value a failure detail must never echo. */
  const LEAKS = ['octocat-3', '10003', 'User Three', 'user3@example.invalid', 'U_kgDOAAAnEw', 'noreply'];

  it('a well-formed viewer passes dtoSchemas.viewer unchanged', async () => {
    useExchanges([viewerExchange(VIEWER), emailsExchange(200, EMAILS)]);
    const { adapter } = setup();
    const v = await adapter.getViewer(signal());
    expect(parseDto(dtoSchemas.viewer, v)).toEqual(v);
    expect(v).toEqual({
      externalAccountId: 'U_kgDOAAAnEw',
      username: 'octocat-3',
      displayName: 'User Three',
      instanceBaseUrl: 'https://github.com',
      emails: {
        status: 'available',
        value: [
          { email: 'user3@example.invalid', verified: true },
          { email: '10003+octocat-3@users.noreply.github.com', verified: true },
          { email: 'octocat-3@users.noreply.github.com', verified: true },
        ],
      },
    });
  });

  it('a null name leaves displayName absent rather than undefined', async () => {
    useExchanges([viewerExchange({ ...VIEWER, name: null, databaseId: null }), emailsExchange(200, [])]);
    const { adapter } = setup();
    const v = await adapter.getViewer(signal());
    expect('displayName' in v).toBe(false);
    expect(v.emails).toEqual({ status: 'available', value: [{ email: 'octocat-3@users.noreply.github.com', verified: true }] });
  });

  it.each([
    ['an empty id', { ...VIEWER, id: '' }, 'invalid DTO: externalAccountId: too_small'],
    ['an empty login', { ...VIEWER, login: '' }, 'invalid DTO: username: too_small'],
  ])('%s fails dtoSchemas.viewer with InvalidResponse and no fixture values', async (_name, viewer, detail) => {
    useExchanges([viewerExchange(viewer), emailsExchange(200, EMAILS)]);
    const { adapter, deps } = setup();
    const err = await failure(adapter.getViewer(signal()));
    expect(err).toEqual({ kind: 'InvalidResponse', detail });
    for (const leak of LEAKS) expect(JSON.stringify(err)).not.toContain(leak);
    expect(JSON.stringify(deps.logs)).not.toContain(SYNTHETIC.fineGrained);
  });

  it('a missing id fails with InvalidResponse before any email request, with no fixture values', async () => {
    const { id: _id, ...noId } = VIEWER;
    useExchanges([viewerExchange(noId)]);
    const { adapter, deps } = setup();
    const err = await failure(adapter.getViewer(signal()));
    expect(err.kind).toBe('InvalidResponse');
    for (const leak of LEAKS) expect(JSON.stringify(err)).not.toContain(leak);
    expect(deps.requests.map((r) => r.url.pathname)).toEqual(['/graphql']);
  });

  it('an emails 404 keeps the documented fallback: available, with the noreply aliases only', async () => {
    useExchanges([viewerExchange(VIEWER), emailsExchange(404, { message: 'Not Found' })]);
    const { adapter, deps } = setup();
    const v = await adapter.getViewer(signal());
    expect(v.emails).toEqual({
      status: 'available',
      value: [
        { email: '10003+octocat-3@users.noreply.github.com', verified: true },
        { email: 'octocat-3@users.noreply.github.com', verified: true },
      ],
    });
    const warns = deps.logs.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(JSON.stringify(warns)).toContain('NotFound');
    expect(JSON.stringify(deps.logs)).not.toContain(SYNTHETIC.fineGrained);
  });

  it('an emails 500 is not swallowed by the fallback', async () => {
    useExchanges([viewerExchange(VIEWER), emailsExchange(500, { message: 'boom' })]);
    const { adapter } = setup();
    const err = await failure(adapter.getViewer(signal()));
    expect(err.kind).not.toBe('NotFound');
    expect(err.kind).not.toBe('Forbidden');
  });
});

describe('branches and commits', () => {
  it('lists branches with lowercase tip shas', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    expect(items(await drain(adapter.listBranches(HELLO, {}, signal())))).toEqual([
      { name: 'feature/greeting', tipSha: SHA3 },
      { name: 'main', tipSha: SHA1 },
    ]);
  });

  it('full commits: author link, raw offset, stats, signature, bots; message only in full mode', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    expect(pages).toHaveLength(2);
    expect(pages[0]?.serverDate).toBe(SERVER_DATE);
    const [c1, c2, c3] = items(pages);
    expect(c1).toMatchObject({
      sha: SHA1,
      parentShas: [SHA2],
      author: { ...ref, externalUserId: 'U_kgDOAAAnEQ', username: 'octocat-1', email: 'user1@example.invalid', displayName: 'User One' },
      authorDate: { status: 'available', value: '2026-05-20T07:00:00.000Z' },
      authorDateRaw: '2026-05-20T10:00:00+03:00',
      providerDate: '2026-05-20T07:00:00.000Z',
      providerDateKind: 'author',
      stats: { additions: { status: 'available', value: 10 }, deletions: { status: 'available', value: 2 }, changedFiles: { status: 'available', value: 3 } },
      verification: { status: 'available', value: { verified: true, reason: 'valid' } },
    });
    expect(c1?.message).toContain('feat: add greeting');
    // Co-authors from `Commit.authors`: the primary author (listed first) is dropped, emails are lower-cased.
    expect(c1?.message).toContain('Co-authored-by: User Two <user2@example.com>');
    expect(c1?.coAuthors).toEqual(SHA1_CO_AUTHORS);
    expect(c2?.coAuthors).toEqual([]);
    expect(c3?.coAuthors).toEqual([]);
    for (const c of [c1, c2, c3]) expect(() => parseDto(dtoSchemas.commit, c)).not.toThrow();
    expect(c2?.author).toEqual({ ...ref, email: 'user9@example.invalid', displayName: 'Someone Unlinked' });
    expect(c2?.stats?.additions.status).toBe('unavailable');
    expect(c2?.verification).toEqual({ status: 'available', value: { verified: false, reason: 'unsigned' } });
    expect(c3).toMatchObject({ parentShas: [], author: { isBot: true, username: 'octo-helper[bot]' } });
    // History queries carry the qualified ref and the page size.
    expect(gqlVars(deps)).toEqual([
      { owner: 'octocat-1', name: 'hello-world', qualifiedName: 'refs/heads/main', first: 50, full: true },
      { owner: 'octocat-1', name: 'hello-world', qualifiedName: 'refs/heads/main', first: 50, full: true, after: 'Y3Vyc29yOjI=' },
    ]);
  });

  it('graph mode with an author filter and since: no message, no stats, no committer; the raw author date is kept', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const q = { ref: 'main', fields: 'graph', since: '2026-05-01T00:00:00.000Z' as InstantUtc, authorFilter: { externalUserId: 'U_kgDOAAAnEQ' } } as const;
    const [c] = items(await drain(adapter.listCommits(HELLO, q, signal())));
    // A promoted observation takes its raw author date (with the offset) from this walk (§12.4 step 4).
    expect(c?.authorDateRaw).toMatch(/[+-]\d\d:\d\d$/);
    expect(c?.message).toBeNull();
    expect(c?.stats).toBeUndefined();
    expect(c?.committer).toBeUndefined();
    expect(c?.author.displayName).toBeUndefined();
    // Co-authors are still reported in graph mode, without the message.
    expect(c?.coAuthors).toEqual(SHA1_CO_AUTHORS);
  });

  it('co-authors: the history document always selects authors(first: 5); a response without it leaves coAuthors unset', async () => {
    const node = (extra: Record<string, unknown>) => ({
      oid: SHA1,
      committedDate: '2026-05-20T07:05:00Z',
      authoredDate: '2026-05-20T07:00:00Z',
      parents: { totalCount: 0, nodes: [] },
      author: { email: 'user1@example.invalid', date: '2026-05-20T07:00:00Z', user: { id: 'U_kgDOAAAnEQ', login: 'octocat-1' } },
      ...extra,
    });
    const history = (nodes: unknown[]): FixtureExchange => ({
      request: { method: 'POST', url: `${API}/graphql`, graphql: { documentId: 'refHistory' } },
      response: { status: 200, body: { data: { repository: { ref: { target: { history: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } } } },
    });
    useExchanges([
      history([
        node({}),
        node({ oid: SHA2, authors: null }),
        node({
          oid: SHA3,
          authors: {
            nodes: [
              { email: 'USER1@example.invalid', user: null },
              null,
              { email: null, user: null },
              { email: '', user: { id: 'U_kgDOAAAnEQ' } },
              { user: { id: 'U_kgDOAAAnEw' } },
              { email: 'user4@example.com' },
              { email: 'User4@Example.com', user: null },
            ],
          },
        }),
      ]),
    ]);
    const { adapter, deps } = setup();
    const [old, none, messy] = items(await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal())));
    expect(old).not.toHaveProperty('coAuthors');
    expect(none).not.toHaveProperty('coAuthors');
    // Primary author (by email or id), empty and duplicate entries are dropped.
    expect(messy?.coAuthors).toEqual([
      { email: null, externalUserId: 'U_kgDOAAAnEw' },
      { email: 'user4@example.com', externalUserId: null },
    ]);
    const body = JSON.parse(deps.requests[0]?.body ?? '{}') as { query?: string };
    expect(body.query).toMatch(/\n {14}authors\(first: 5\) \{\n {16}nodes \{\n {18}email\n {18}user \{\n {20}id\n/);
    expect(body.query).not.toMatch(/authors\(first: 5\) @include/);
  });

  it('resumes the commit walk from a cursor; a cursor of another stream or repository is rejected', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    const cursor = pages[0]?.next as Cursor;
    const resumed = items(await drain(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'full', cursor }, signal())));
    expect(resumed.map((c) => c.sha)).toEqual([SHA3]);
    expect(await failure(drain(adapter.listCommits(TOOLS, { ref: 'main', fields: 'full', cursor }, signal())))).toEqual({ kind: 'InvalidResponse', detail: 'cursor' });
    const repoPages = await drain(adapter.listRepositories({}, signal()));
    expect(await failure(drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full', cursor: repoPages[0]?.next as Cursor }, signal())))).toMatchObject({ kind: 'InvalidResponse' });
    expect(await failure(drain(adapter.listRepositories({ cursor: 'v1.not-a-cursor' as Cursor }, signal())))).toMatchObject({ kind: 'InvalidResponse' });
  });

  it('has no "all refs" walk', async () => {
    const { adapter, deps } = setup();
    expect(await failure(drain(adapter.listCommits(HELLO, { ref: { all: true }, fields: 'graph' }, signal())))).toEqual({ kind: 'Unsupported', capability: 'commits' });
    expect(deps.requests).toHaveLength(0);
  });

  it('commit stats: sums, file count, message and signature verdict; a commit gone from the repository is a partial page', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const pages = await drain(adapter.getCommitStats!(HELLO, [SHA1 as Sha, SHA4 as Sha], signal()));
    expect(pages[0]?.items).toEqual([
      {
        sha: SHA1,
        stats: { additions: { status: 'available', value: 10 }, deletions: { status: 'available', value: 2 }, changedFiles: { status: 'available', value: 3 } },
        detail: {
          message: 'feat: add greeting\n\nCo-authored-by: Helper <helper@example.com>',
          verification: { status: 'available', value: { verified: true, reason: 'valid' } },
          authorDateRaw: '2026-05-20T10:00:00+03:00',
        },
      },
    ]);
    expect(pages[1]).toEqual({ items: [], partial: { reason: 'commit_not_found', affected: [SHA4] } });
  });

  it('commit stats: REST signature reasons are spelled like the GraphQL signature state', async () => {
    const detail = (reason: string, verified = false) => ({
      request: { method: 'GET', url: `${API}/repos/octocat-1/hello-world/commits/${SHA1}` },
      response: { status: 200, body: { sha: SHA1, commit: { message: 'chore: x', verification: { verified, reason, signature: null, payload: null } } } },
    });
    const cases: Array<[string, string]> = [
      ['malformed_signature', 'malformed_sig'],
      ['unknown_signature_type', 'unknown_sig_type'],
      ['unsigned', 'unsigned'],
      ['unknown_key', 'unknown_key'],
    ];
    const noCommit = { request: { method: 'POST', url: `${API}/graphql`, graphql: { documentId: 'commitAuthorDate' } }, response: { status: 200, body: { data: { repository: { object: null } } } } };
    useExchanges([...cases.map(([rest]) => detail(rest)), noCommit] as FixtureExchange[]);
    const { adapter } = setup();
    const got: unknown[] = [];
    for (let i = 0; i < cases.length; i++) {
      for (const p of await drain(adapter.getCommitStats!(HELLO, [SHA1 as Sha], signal()))) got.push(...p.items.map((x) => x.detail?.verification));
    }
    expect(got).toEqual(cases.map(([, reason]) => ({ status: 'available', value: { verified: false, reason } })));
  });

  it('commit stats: the detail carries the raw author date a commit listing reports, offset kept (§12.4 step 4)', async () => {
    useFixtures('happy');
    const listed = items(await drain(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()))).find((c) => c.sha === SHA1);
    const [page] = await drain(setup().adapter.getCommitStats!(HELLO, [SHA1 as Sha], signal()));
    expect(listed?.authorDateRaw).toBe('2026-05-20T10:00:00+03:00');
    expect(page?.items[0]?.detail?.authorDateRaw).toBe(listed?.authorDateRaw);
  });

  it('commit stats: the raw author date falls back to authoredDate, and an unknown or non-commit object gives none', async () => {
    const rest = { request: { method: 'GET', url: `${API}/repos/octocat-1/hello-world/commits/${SHA1}` }, response: { status: 200, body: { sha: SHA1, commit: { message: 'chore: x' } } } };
    const gql = (object: unknown) => ({ request: { method: 'POST', url: `${API}/graphql`, graphql: { documentId: 'commitAuthorDate', variables: { owner: 'octocat-1', name: 'hello-world', oid: SHA1 } } }, response: { status: 200, body: { data: { repository: { object } } } } });
    const got: unknown[] = [];
    for (const object of [{ authoredDate: '2026-05-20T07:00:00Z', author: null }, {}, null]) {
      useExchanges([rest, gql(object)] as FixtureExchange[]);
      const [page] = await drain(setup().adapter.getCommitStats!(HELLO, [SHA1 as Sha], signal()));
      got.push(page?.items[0]?.detail);
    }
    expect(got).toEqual([{ message: 'chore: x', authorDateRaw: '2026-05-20T07:00:00Z' }, { message: 'chore: x' }, { message: 'chore: x' }]);
  });

  it('commit stats: a detail body without a commit object carries no detail', async () => {
    useExchanges([
      { request: { method: 'GET', url: `${API}/repos/octocat-1/hello-world/commits/${SHA1}` }, response: { status: 200, body: { sha: SHA1, stats: { additions: 1, deletions: 0 }, files: [] } } },
    ] as FixtureExchange[]);
    const { adapter } = setup();
    const [page] = await drain(adapter.getCommitStats!(HELLO, [SHA1 as Sha], signal()));
    expect(page?.items[0]).not.toHaveProperty('detail');
  });
});

describe('pull requests', () => {
  const states = ['open', 'merged', 'closed'] as const;

  it('OQ-GH8: only pull requests the viewer authored are kept', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const prs = items(await drain(adapter.listPullRequests({ scope: 'viewer', states: [...states], order: 'updated_desc' }, signal())));
    expect(prs.map((p) => p.number)).toEqual([7, 3, 2]);
    expect(prs.every((p) => p.author.username === 'octocat-1')).toBe(true);
    expect(prs[0]).toMatchObject({
      externalPullRequestId: 'PR_kwDOAABOIc4AAAAH',
      repo: { externalRepositoryId: 'R_kgDOAABOIQ', fullName: 'octocat-1/hello-world', defaultBranch: 'main' },
      state: 'merged',
      originalState: 'MERGED',
      mergedAt: { status: 'available', value: '2026-05-20T08:00:00.000Z' },
      mergedAtMethod: 'native',
      commitCount: { status: 'available', value: 2 },
    });
    expect(prs[1]).toMatchObject({ isDraft: { status: 'available', value: true }, state: 'open', mergedAt: { status: 'available', value: null } });
    expect(gqlVars(deps)[0]).toEqual({ first: 50, states: ['CLOSED', 'MERGED', 'OPEN'], orderField: 'UPDATED_AT' });
  });

  it("reviewed pull requests: the viewer's review contributions, others' pull requests only, across pages", async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listReviewedPullRequests!(YEAR_RANGE, signal()));
    expect(pages).toHaveLength(2);
    const prs = items(pages);
    // #7 is the viewer's own pull request (listPullRequests covers it); the null node is skipped.
    expect(prs.map((p) => [p.repo.fullName, p.number])).toEqual([
      ['octocat-1/hello-world', 5],
      ['octocat-3/upstream', 11],
    ]);
    expect(prs[0]).toMatchObject({
      externalPullRequestId: 'PR_kwDOAABOIc4AAAAF',
      author: { ...ref, externalUserId: 'U_kgDOAAAnEg', username: 'octocat-2' },
      state: 'open',
    });
    expect(prs[1]).toMatchObject({ state: 'merged', mergedAt: { status: 'available', value: '2026-03-04T08:00:00.000Z' } });
    expect(pages.at(-1)?.next).toBeUndefined();
    expect(gqlVars(deps)).toEqual([
      { from: YEAR_RANGE.from, to: YEAR_RANGE.to, first: 50 },
      { from: YEAR_RANGE.from, to: YEAR_RANGE.to, first: 50, after: 'cmV2OjM=' },
    ]);
  });

  it('reviewed pull requests resume from the cursor of a page; a cursor for another range is rejected', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const first = await drain(adapter.listReviewedPullRequests!(YEAR_RANGE, signal()));
    const cursor = first[0]?.next as Cursor;
    expect(cursor).toBeDefined();
    deps.requests.length = 0;
    const rest = await drain(adapter.listReviewedPullRequests!({ ...YEAR_RANGE, cursor }, signal()));
    expect(items(rest).map((p) => p.number)).toEqual([11]);
    expect(gqlVars(deps)).toEqual([{ from: YEAR_RANGE.from, to: YEAR_RANGE.to, first: 50, after: 'cmV2OjM=' }]);
    const other = { from: '2025-06-02T00:00:00.000Z' as InstantUtc, to: YEAR_RANGE.to, cursor };
    expect(await failure(drain(adapter.listReviewedPullRequests!(other, signal())))).toEqual({ kind: 'InvalidResponse', detail: 'cursor' });
  });

  it('reviewed pull requests over more than a year: one contribution window per year, oldest first', async () => {
    const empty = (from: string, to: string) => ({
      request: {
        method: 'POST',
        url: `${API}/graphql`,
        graphql: { documentId: 'viewerReviewedPullRequests', variables: { from, to, first: 50 } },
      },
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          data: {
            viewer: {
              id: 'U_kgDOAAAnEQ',
              contributionsCollection: { pullRequestReviewContributions: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            },
          },
        },
      },
    });
    const range = { from: '2024-01-01T00:00:00.000Z' as InstantUtc, to: '2026-06-01T00:00:00.000Z' as InstantUtc };
    const windows = yearWindows(range.from, range.to);
    expect(windows).toHaveLength(3);
    useExchanges(windows.map((w) => empty(w.from, w.to)) as FixtureExchange[]);
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listReviewedPullRequests!(range, signal()));
    expect(pages).toHaveLength(3);
    expect(pages.map((p) => p.next === undefined)).toEqual([false, false, true]);
    expect(gqlVars(deps).map((v) => v?.['from'])).toEqual(windows.map((w) => w.from));
    // Resuming at the second window starts there.
    deps.requests.length = 0;
    await drain(adapter.listReviewedPullRequests!({ ...range, cursor: pages[0]?.next as Cursor }, signal()));
    expect(gqlVars(deps).map((v) => v?.['from'])).toEqual(windows.slice(1).map((w) => w.from));
  });

  it('authoredByViewer needs a matching author id', () => {
    expect(authoredByViewer('U_1', 'U_1')).toBe(true);
    expect(authoredByViewer('U_2', 'U_1')).toBe(false);
    expect(authoredByViewer(undefined, 'U_1')).toBe(false);
  });

  it('created_desc walk stops at the first pull request older than createdSince', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const pages = await drain(
      adapter.listPullRequests({ scope: 'viewer', states: [...states], order: 'created_desc', createdSince: '2026-05-09T00:00:00.000Z' as InstantUtc }, signal()),
    );
    expect(items(pages).map((p) => p.number)).toEqual([7]);
    expect(pages.at(-1)?.next).toBeUndefined();
    expect(deps.requests).toHaveLength(1);
  });

  it('created_desc walk without a bound follows the cursor to the end', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listPullRequests({ scope: 'viewer', states: [...states], order: 'created_desc' }, signal()));
    expect(items(pages).map((p) => p.number)).toEqual([7, 3, 2]);
    expect(deps.requests).toHaveLength(2);
  });

  it('repository scope is not offered; an empty state list sends nothing', async () => {
    const { adapter, deps } = setup();
    expect(await failure(drain(adapter.listPullRequests({ scope: { repo: HELLO }, states: ['open'], order: 'updated_desc' }, signal())))).toEqual({
      kind: 'Unsupported',
      capability: 'pullRequests',
    });
    expect(items(await drain(adapter.listPullRequests({ scope: 'viewer', states: [], order: 'updated_desc' }, signal())))).toEqual([]);
    expect(deps.requests).toHaveLength(0);
  });

  it('pull request commits, reviews (no pending drafts) and inline review comments without bodies', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    expect(items(await drain(adapter.listPullRequestCommits!(PR7, {}, signal())))).toEqual([SHA1, SHA2]);
    const reviews = items(await drain(adapter.listReviews!(PR7, signal())));
    expect(reviews).toEqual([
      {
        externalId: 'PRR_kwDOAABOIc4AAHUx',
        reviewer: { ...ref, externalUserId: 'U_kgDOAAAnEg', username: 'octocat-2' },
        state: 'approved',
        eventDate: { status: 'available', value: '2026-05-19T08:00:00.000Z' },
      },
      {
        externalId: '30003',
        reviewer: { ...ref, externalUserId: 'BOT_kgDOAAAnFA', username: 'octo-helper[bot]', isBot: true },
        state: 'commented',
        eventDate: { status: 'unavailable', reason: 'provider_does_not_support', detail: 'submitted_at_missing' },
      },
      {
        externalId: 'PRR_kwDOAABOIc4AAHU0',
        reviewer: ref,
        state: 'dismissed',
        eventDate: { status: 'available', value: '2026-05-18T08:00:00.000Z' },
      },
    ]);
    const comments = items(await drain(adapter.listReviewComments!(PR7, signal())));
    expect(comments).toEqual([
      { externalId: 'PRRC_kwDOAABOIc4AAJxB', author: { ...ref, externalUserId: 'U_kgDOAAAnEg', username: 'octocat-2' }, createdAt: '2026-05-19T07:00:00.000Z', kind: 'inline' },
    ]);
    expect(JSON.stringify(comments)).not.toContain('Synthetic review note');
  });
});

describe('languages, calendar, contributed repositories', () => {
  it('languages from the bulk query, falling back to REST when the bulk list is truncated', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    expect(await adapter.getLanguages!(HELLO, signal())).toEqual({
      status: 'available',
      value: [
        { language: 'TypeScript', kind: 'bytes', value: 12000 },
        { language: 'Shell', kind: 'bytes', value: 800 },
      ],
    });
    expect(await adapter.getLanguages!(TOOLS, signal())).toEqual({
      status: 'available',
      value: [
        { language: 'Go', kind: 'bytes', value: 5000 },
        { language: 'Makefile', kind: 'bytes', value: 100 },
        { language: 'Dockerfile', kind: 'bytes', value: 50 },
      ],
    });
    // The bulk query ran once for both repositories.
    expect(deps.requests.map((r) => r.url.pathname)).toEqual(['/graphql', '/repos/octo-org/private-tools/languages']);
  });

  it('contribution calendar: days inside the range, restricted count', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    expect(await adapter.getContributionCalendar!(YEAR_RANGE, signal())).toEqual({
      status: 'available',
      value: {
        days: [
          { date: '2025-06-01', count: 2 },
          { date: '2026-05-31', count: 5 },
          { date: '2026-06-01', count: 0 },
        ],
        restrictedContributionsCount: 4,
      },
    });
  });

  it('GitHub App user tokens: calendar unavailable (auth_type_limitation) without a request', async () => {
    const { adapter, deps } = setup(oauthCredentials());
    expect(await adapter.getContributionCalendar!(YEAR_RANGE, signal())).toEqual({ status: 'unavailable', reason: 'auth_type_limitation' });
    const caps = await adapter.resolveCapabilities(signal());
    expect(caps.states['contributionCalendar']).toMatchObject({ support: 'unavailable', reason: 'auth_type_limitation' });
    expect(caps.semantics).toMatchObject({ commitDateKind: 'author', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'bytes', authorFilteredWalk: true });
    expect(caps.semantics).not.toHaveProperty('walkCostCap');
    expect(deps.requests).toHaveLength(0);
    const pat = await setup().adapter.resolveCapabilities(signal());
    expect(pat.states['contributionCalendar']?.support).not.toBe('unavailable');
  });

  it('contributed repositories: contribution graph, then PR search, deduplicated case-insensitively', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listContributedRepositories!(YEAR_RANGE, signal()));
    expect(items(pages)).toEqual([
      { fullName: 'octocat-1/hello-world', externalRepositoryId: 'R_kgDOAABOIQ', isPrivate: false, source: 'contributions' },
      { fullName: 'octocat-3/upstream', externalRepositoryId: 'R_kgDOAABOJA', isPrivate: false, source: 'contributions' },
      { fullName: 'octo-org/private-tools', externalRepositoryId: 'R_kgDOAABOIg', isPrivate: true, source: 'contributions' },
      { fullName: 'octocat-4/docs-site', isPrivate: null, source: 'pr_search' },
    ]);
    const search = deps.requests.find((r) => r.url.pathname === '/search/issues');
    expect(search?.url.searchParams.get('q')).toBe('is:pr author:octocat-1 created:2025-06-01T00:00:00Z..2026-06-01T00:00:00Z');
    expect(pages.at(-1)?.budget).toEqual({ remaining: 29, resetAt: '2026-06-01T01:00:00.000Z' });
  });

  it('yearWindows: one window up to 365 days; longer ranges split at UTC midnights without overlap', () => {
    expect(yearWindows(YEAR_RANGE.from, YEAR_RANGE.to)).toEqual([YEAR_RANGE]);
    const w = yearWindows('2024-01-01T00:00:00.000Z' as InstantUtc, '2026-06-01T12:00:00.000Z' as InstantUtc);
    expect(w).toHaveLength(3);
    expect(w[0]).toEqual({ from: '2024-01-01T00:00:00.000Z', to: '2024-12-30T23:59:59.999Z' });
    expect(w[1]?.from).toBe('2024-12-31T00:00:00.000Z');
    expect(w.at(-1)?.to).toBe('2026-06-01T12:00:00.000Z');
    for (const x of w) expect(Date.parse(x.to) - Date.parse(x.from)).toBeLessThan(365 * 86_400_000);
  });
});

describe('DTO conformance', () => {
  it('every DTO kind the adapter emits for the happy fixture parses with the SDK schema unchanged', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const round = <T>(schema: { parse(v: unknown): T }, values: readonly unknown[]) => {
      expect(values.length).toBeGreaterThan(0);
      for (const v of values) expect(parseDto(schema as never, v)).toEqual(v);
    };
    round(dtoSchemas.repository, items(await drain(adapter.listRepositories({}, signal()))));
    round(dtoSchemas.branch, items(await drain(adapter.listBranches(HELLO, {}, signal()))));
    round(dtoSchemas.commit, items(await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()))));
    round(dtoSchemas.commitStats, items(await drain(adapter.getCommitStats!(HELLO, [SHA1 as Sha], signal()))));
    round(dtoSchemas.pullRequest, items(await drain(adapter.listPullRequests({ scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'updated_desc' }, signal()))));
    round(dtoSchemas.commitStats.shape.sha, items(await drain(adapter.listPullRequestCommits!(PR7, {}, signal()))));
    round(dtoSchemas.review, items(await drain(adapter.listReviews!(PR7, signal()))));
    round(dtoSchemas.reviewComment, items(await drain(adapter.listReviewComments!(PR7, signal()))));
    const languages = await adapter.getLanguages!(HELLO, signal());
    round(dtoSchemas.language, languages.status === 'available' ? languages.value : []);
    const calendar = await adapter.getContributionCalendar!(YEAR_RANGE, signal());
    round(dtoSchemas.contributionCalendar, calendar.status === 'available' ? [calendar.value] : []);
    round(dtoSchemas.contributedRepository, items(await drain(adapter.listContributedRepositories!(YEAR_RANGE, signal()))));
    round(dtoSchemas.pullRequest, items(await drain(adapter.listReviewedPullRequests!(YEAR_RANGE, signal()))));
  });
});

describe('rate limits', () => {
  it('primary 429: RateLimited primary with the reset time', async () => {
    useFixtures('primary-429');
    const { adapter } = setup();
    expect(await failure(drain(adapter.listRepositories({}, signal())))).toEqual({
      kind: 'RateLimited',
      scope: 'primary',
      resetAt: '2026-06-01T01:00:00.000Z',
      retryAfterMs: expect.any(Number),
    });
  });

  it('secondary 403 with retry-after', async () => {
    useFixtures('secondary-403-retry-after');
    const { adapter } = setup();
    expect(await failure(drain(adapter.listRepositories({}, signal())))).toEqual({ kind: 'RateLimited', scope: 'secondary', retryAfterMs: 30_000 });
  });

  it('secondary 403 without retry-after waits a minute', async () => {
    useFixtures('secondary-403-no-retry-after');
    const { adapter } = setup();
    expect(await failure(drain(adapter.listRepositories({}, signal())))).toEqual({ kind: 'RateLimited', scope: 'secondary', retryAfterMs: 60_000 });
  });

  it('GraphQL 200 with remaining 0: data is kept and the budget is reported; RATE_LIMITED errors are a primary limit', async () => {
    useFixtures('graphql-remaining-0');
    const { adapter } = setup();
    const pages = await drain(adapter.listBranches(HELLO, {}, signal()));
    expect(items(pages)).toHaveLength(2);
    expect(pages[0]?.budget).toEqual({ remaining: 0, resetAt: '2026-06-01T01:00:00.000Z' });
    expect(await failure(adapter.getViewer(signal()))).toMatchObject({ kind: 'RateLimited', scope: 'primary', resetAt: '2026-06-01T01:00:00.000Z' });
  });
});

describe('partial and missing data', () => {
  it('GraphQL partial errors[] keep the page and name the affected path', async () => {
    useFixtures('graphql-partial');
    const { adapter } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    expect(items(pages)).toHaveLength(2);
    expect(pages[0]?.partial).toEqual({ reason: 'graphql_errors:FORBIDDEN', affected: ['repository.ref.target.history.nodes.1.signature'] });
  });

  it('a repository outside the fine-grained PAT selection is NotFound repository (REST and GraphQL)', async () => {
    useFixtures('repo-404-fine-grained');
    const { adapter } = setup();
    expect(await failure(drain(adapter.getCommitStats!(TOOLS, [SHA1 as Sha], signal())))).toEqual({ kind: 'NotFound', resource: 'repository' });
    expect(await failure(drain(adapter.listBranches(TOOLS, {}, signal())))).toEqual({ kind: 'NotFound', resource: 'repository' });
    expect(await failure(adapter.getLanguages!(TOOLS, signal()))).toEqual({ kind: 'NotFound', resource: 'repository' });
  });

  it('languages of a name that now redirects to another repository path are not collected', async () => {
    const headers = { 'content-type': 'application/json' };
    const exchanges: FixtureExchange[] = [
      {
        request: { method: 'POST', url: `${API}/graphql`, graphql: { documentId: 'viewerRepositories', variables: { first: 50 } } },
        response: { status: 200, headers, body: { data: { viewer: { repositories: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
      },
      {
        request: { method: 'GET', url: `${API}/repos/octo-org/private-tools/languages` },
        response: { status: 301, headers: { ...headers, location: `${API}/repositories/99/languages` }, body: { message: 'Moved Permanently' } },
      },
    ];
    useExchanges(exchanges);
    const { adapter, deps } = setup();
    expect(await adapter.getLanguages!(TOOLS, signal())).toEqual({ status: 'not_collected' });
    expect(deps.requests.map((r) => r.url.pathname)).toEqual(['/graphql', '/repos/octo-org/private-tools/languages']);
  });

  it('pending organization approval and SSO on a repository request are Forbidden with their cause', async () => {
    useFixtures('pending-approval-403');
    expect(await failure(drain(setup().adapter.getCommitStats!(TOOLS, [SHA1 as Sha], signal())))).toEqual({ kind: 'Forbidden', cause: 'pending_approval' });
    useFixtures('sso-required');
    expect(await failure(drain(setup().adapter.getCommitStats!(TOOLS, [SHA1 as Sha], signal())))).toEqual({ kind: 'Forbidden', cause: 'sso_required' });
  });
});

describe('gateway errors', () => {
  it('502 halves the GraphQL page size and keeps the smaller size for the rest of the walk and in the cursor', async () => {
    useFixtures('gateway-502-halving');
    const { adapter, deps } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    expect(items(pages).map((c) => c.sha)).toEqual([SHA1, SHA2, SHA3]);
    expect(gqlVars(deps).map((v) => [v?.['first'], v?.['after']])).toEqual([
      [50, undefined],
      [25, undefined],
      [25, 'Y3Vyc29yOjI='],
    ]);
    expect(deps.logs.some((l) => l.level === 'debug' && l.fields['pageSize'] === 25)).toBe(true);
    // Resuming from the cursor starts at 25 too.
    const resumed = setup();
    await drain(resumed.adapter.listCommits(HELLO, { ref: 'main', fields: 'full', cursor: pages[0]?.next as Cursor }, signal()));
    expect(gqlVars(resumed.deps).map((v) => v?.['first'])).toEqual([25]);
  });

  it('gives up with Transient 502 after the smallest page size', async () => {
    useFixtures('gateway-502-exhausted');
    const { adapter, deps } = setup();
    expect(await failure(drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal())))).toEqual({
      kind: 'Transient',
      status: 502,
      retryable: true,
      halvePageSize: true,
    });
    expect(gqlVars(deps).map((v) => v?.['first'])).toEqual([50, 25, 12, 6, 5]);
  });
});

describe('expired access tokens', () => {
  it('401 -> one refresh -> the retry uses the new token', async () => {
    useFixtures('refresh-401-retry');
    const base = makeDeps(tokenCredentials());
    let current: Credentials = tokenCredentials();
    let refreshes = 0;
    const credentials: CredentialHandle = {
      connectionId: base.credentials.connectionId,
      get: async () => current,
      refresh: async () => {
        refreshes++;
        current = tokenCredentials(AUTH_METHOD.fineGrained, SYNTHETIC.rotatedAccess);
        return current;
      },
    };
    const seen: string[] = [];
    const listener = ({ request }: { request: Request }) => {
      seen.push(request.headers.get('authorization') ?? '');
    };
    server.events.on('request:start', listener);
    try {
      const { adapter, deps } = setup(tokenCredentials(), AUTH_METHOD.fineGrained, { ...base, credentials });
      const repos = items(await drain(adapter.listRepositories({}, signal())));
      expect(repos.map((r) => r.fullName)).toEqual(['octocat-1/hello-world']);
      expect(refreshes).toBe(1);
      expect(deps.requests).toHaveLength(2);
      expect(seen).toEqual([`Bearer ${SYNTHETIC.fineGrained}`, `Bearer ${SYNTHETIC.rotatedAccess}`]);
      expect(JSON.stringify(deps.logs)).not.toContain(SYNTHETIC.rotatedAccess);
    } finally {
      server.events.removeListener('request:start', listener);
    }
  });

  it('GitHub App user token: 401 -> refresh -> retry with the rotated access token', async () => {
    useFixtures('app-refresh-401-retry');
    const base = makeDeps(oauthCredentials());
    let current: Credentials = oauthCredentials();
    let refreshes = 0;
    const credentials: CredentialHandle = {
      connectionId: base.credentials.connectionId,
      get: async () => current,
      refresh: async () => {
        refreshes++;
        current = oauthCredentials(oauthTokens(SYNTHETIC.rotatedAccess));
        return current;
      },
    };
    const seen: string[] = [];
    const listener = ({ request }: { request: Request }) => {
      seen.push(request.headers.get('authorization') ?? '');
    };
    server.events.on('request:start', listener);
    try {
      const { adapter, deps } = setup(oauthCredentials(), AUTH_METHOD.app, { ...base, credentials });
      expect(items(await drain(adapter.listRepositories({}, signal()))).map((r) => r.fullName)).toEqual(['octocat-1/hello-world']);
      expect(refreshes).toBe(1);
      expect(deps.requests.map((r) => r.url.pathname)).toEqual([
        '/user/installations',
        '/user/installations',
        '/user/installations/50002/repositories',
      ]);
      expect(seen).toEqual([`Bearer ${SYNTHETIC.access}`, `Bearer ${SYNTHETIC.rotatedAccess}`, `Bearer ${SYNTHETIC.rotatedAccess}`]);
    } finally {
      server.events.removeListener('request:start', listener);
    }
  });

  it('a second 401 after the refresh is final and not refreshable', async () => {
    useFixtures('error-401');
    const base = makeDeps(tokenCredentials());
    let refreshes = 0;
    const credentials: CredentialHandle = {
      connectionId: base.credentials.connectionId,
      get: async () => tokenCredentials(),
      refresh: async () => {
        refreshes++;
        return tokenCredentials();
      },
    };
    const { adapter, deps } = setup(tokenCredentials(), AUTH_METHOD.fineGrained, { ...base, credentials });
    expect(await failure(drain(adapter.listRepositories({}, signal())))).toEqual({ kind: 'AuthExpired', refreshable: false });
    expect(refreshes).toBe(1);
    expect(deps.requests).toHaveLength(2);
  });
});

describe('abort', () => {
  it('abort while the second history page is in flight rejects with AbortError and sends nothing more', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const ac = new AbortController();
    deps.hooks.beforeSend = () => {
      if (deps.requests.length === 2) ac.abort();
    };
    let error: unknown;
    const got: string[] = [];
    try {
      for await (const p of adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, ac.signal)) got.push(...p.items.map((c) => c.sha));
    } catch (e) {
      error = e;
    }
    expect(isAbortError(error)).toBe(true);
    expect(got).toEqual([SHA1, SHA2]);
    expect(deps.requests).toHaveLength(2);
  });

  it('an already aborted signal sends no request', async () => {
    useFixtures('happy');
    const { adapter, deps } = setup();
    const ac = new AbortController();
    ac.abort();
    await expect(drain(adapter.listPullRequests({ scope: 'viewer', states: ['open'], order: 'updated_desc' }, ac.signal))).rejects.toSatisfy(isAbortError);
    await expect(adapter.getContributionCalendar!(YEAR_RANGE, ac.signal)).rejects.toSatisfy(isAbortError);
    expect(deps.requests).toHaveLength(0);
  });
});

describe('getRepository (contributed repositories outside memberships)', () => {
  const upstream = {
    id: 20004,
    node_id: 'R_kgDOAABOJA',
    name: 'upstream',
    full_name: 'octocat-3/upstream',
    private: false,
    visibility: 'public',
    owner: { login: 'octocat-3', id: 10003, node_id: 'U_kgDOAAAnEw', type: 'User' },
    html_url: 'https://github.com/octocat-3/upstream',
    description: 'Synthetic upstream repository',
    fork: false,
    archived: false,
    created_at: '2024-02-01T08:00:00Z',
    updated_at: '2026-05-01T08:00:00Z',
    pushed_at: '2026-05-02T08:00:00Z',
    default_branch: 'trunk',
  };

  it('reads one repository by full name with a single GET and maps it like the listing', async () => {
    useExchanges([{ request: { method: 'GET', url: `${API}/repos/octocat-3/upstream` }, response: { status: 200, body: upstream } }]);
    const { adapter, deps } = setup();
    const r = await adapter.getRepository!('octocat-3/upstream', signal());
    expect(r).toMatchObject({
      externalRepositoryId: 'R_kgDOAABOJA',
      fullName: 'octocat-3/upstream',
      name: 'upstream',
      visibility: 'public',
      defaultBranch: 'trunk',
      owner: { login: 'octocat-3', kind: 'user' },
    });
    expect(deps.requests.map((q) => `${q.method} ${q.url}`)).toEqual([`GET ${API}/repos/octocat-3/upstream`]);
  });

  it('a repository that is gone or hidden is NotFound; a malformed full name is rejected without a request', async () => {
    useExchanges([{ request: { method: 'GET', url: `${API}/repos/octocat-3/gone` }, response: { status: 404, body: { message: 'Not Found' } } }]);
    const { adapter, deps } = setup();
    expect((await failure(adapter.getRepository!('octocat-3/gone', signal()))).kind).toBe('NotFound');
    expect((await failure(adapter.getRepository!('not-a-full-name', signal()))).kind).toBe('InvalidResponse');
    expect(deps.requests).toHaveLength(1);
  });
});
