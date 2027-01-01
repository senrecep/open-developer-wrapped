// Bitbucket adapter behaviour against synthetic MSW fixtures.
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BitbucketAdapter } from './adapter.js';
import { classify } from './classify.js';
import { AUTH_METHOD, SOURCE_LISTING, bitbucketManifest } from './manifest.js';
import { isProviderFailure, type CommitDTO, type PullRequestDTO, type RepositoryDTO, type ReviewDTO } from './sdk-seam.js';
import {
  API,
  HELLO,
  PR7,
  SHA,
  conn,
  drain,
  lifecycle,
  makeDeps,
  prRef,
  server,
  signal,
  useExchanges,
  useFixtures,
} from './test-support/bitbucket.js';
import { RouteDeniedError, assertRequestAllowed } from '@odw/provider-sdk';
import type { TestDeps } from '@odw/provider-sdk/testkit';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

function setup(): { deps: TestDeps; adapter: BitbucketAdapter } {
  const deps = makeDeps();
  return { deps, adapter: new BitbucketAdapter(deps, conn()) };
}

async function failureOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return isProviderFailure(e) ? e.error : e;
  }
  throw new Error('expected a rejection');
}

function onlyGets(deps: TestDeps): void {
  expect(deps.requests.length).toBeGreaterThan(0);
  expect(deps.requests.every((r) => r.method === 'GET' && r.url.origin === API)).toBe(true);
}

const REPOS = `${API}/2.0/repositories/octo-team/hello-world`;

describe('repositories', () => {
  it('walks every workspace and maps repositories', async () => {
    useFixtures('happy');
    const { deps, adapter } = setup();
    const pages = await drain(adapter.listRepositories({}, signal()));
    expect(pages).toHaveLength(3);
    const repos = pages.flatMap((p) => p.items) as RepositoryDTO[];
    expect(repos.map((r) => r.fullName)).toEqual(['octo-team/hello-world', 'octo-team/spoon-fork', 'octo-labs/spoon']);
    const [hello, fork] = repos;
    expect(hello).toMatchObject({
      externalRepositoryId: '{10000000-0000-4000-8000-000000000001}',
      owner: { externalOwnerId: '{20000000-0000-4000-8000-000000000001}', kind: 'workspace', login: 'octo-team' },
      description: null,
      visibility: 'private',
      defaultBranch: 'main',
      isFork: { status: 'available', value: false },
      isArchived: { status: 'unavailable', reason: 'provider_does_not_support' },
      createdAt: '2025-01-10T09:00:00.123Z',
    });
    expect(fork).toMatchObject({ isFork: { status: 'available', value: true }, visibility: 'public', description: 'A fork' });
    expect(fork !== undefined && 'defaultBranch' in fork).toBe(false);
    expect(pages[2]?.next).toBeUndefined();
    onlyGets(deps);
  });

  it('reports a workspace the token cannot list as a workspace_scope partial and keeps walking', async () => {
    useFixtures('workspace-scope');
    const { adapter } = setup();
    const pages = await drain(adapter.listRepositories({}, signal()));
    expect(pages.map((p) => [p.items.length, p.partial ?? null])).toEqual([
      [1, null],
      [0, { reason: 'workspace_scope', affected: ['octo-private'] }],
      [0, { reason: 'workspace_scope', affected: ['octo-gone'] }],
      [1, null],
    ]);
    expect(pages.slice(0, 3).every((p) => p.next !== undefined)).toBe(true);
    expect((pages[3]?.items[0] as RepositoryDTO).fullName).toBe('octo-labs/spoon');
  });

  it('getRepository and getLanguages read one repository', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    expect((await adapter.getRepository('octo-team/hello-world', signal())).fullName).toBe('octo-team/hello-world');
    expect(await adapter.getLanguages(HELLO, signal())).toEqual({ status: 'available', value: [{ language: 'typescript', kind: 'label', value: 1 }] });
  });

  describe('getLanguages without an owner-set label', () => {
    const SRC = `${REPOS}/src/HEAD/`;
    const unlabelled = http.get(REPOS, () => HttpResponse.json({ uuid: HELLO.externalRepositoryId, full_name: HELLO.fullName, name: 'hello-world', language: '' }));
    const listing = (answer: (url: URL) => Response): void => server.use(unlabelled, http.get(SRC, ({ request }) => answer(new URL(request.url))));

    it('sums file sizes per language over the pages and returns no path', async () => {
      listing((url) => {
        if (url.searchParams.get('page') === '2') return HttpResponse.json({ values: [{ path: 'src/b.tsx', size: 50 }, { path: 'Dockerfile', size: 5 }] });
        const next = new URL(url);
        next.searchParams.set('page', '2');
        return HttpResponse.json({
          values: [
            { path: 'node_modules/x/index.js', size: 9000 },
            { path: 'web/app.min.js', size: 8000 },
            { path: 'Api/wwwroot/lib/jquery/jquery.js', size: 7500 },
            { path: 'package-lock.json', size: 7000 },
            { path: 'vendor/lib/x.php', size: 6000 },
            { path: 'src/a.ts', size: 100 },
            { path: 'src/com/x/vendor/VendorRepo.java', size: 65 },
            { path: 'api/Program.cs', size: 70 },
            { path: 'weird.constructor', size: 60 },
          ],
          next: next.href,
        });
      });
      const { deps, adapter } = setup();
      expect(await adapter.getLanguages(HELLO, signal())).toEqual({
        status: 'available',
        value: [
          { language: 'TypeScript', kind: 'bytes', value: 150 },
          { language: 'Java', kind: 'bytes', value: 65 },
          { language: 'C#', kind: 'bytes', value: 70 },
        ],
      });
      onlyGets(deps);
    });

    it('stops after 10 pages', async () => {
      let pages = 0;
      listing((url) => {
        pages += 1;
        const next = new URL(url);
        next.searchParams.set('page', String(pages + 1));
        return HttpResponse.json({ values: [{ path: `f${pages}.go`, size: 1 }], next: next.href });
      });
      const { adapter } = setup();
      expect(await adapter.getLanguages(HELLO, signal())).toEqual({ status: 'available', value: [{ language: 'Go', kind: 'bytes', value: 10 }] });
      expect(pages).toBe(10);
    });

    it('reports no language for an empty repository (404), unavailable for a tree Bitbucket cannot list (555), and fails on other errors', async () => {
      const { adapter } = setup();
      listing(() => HttpResponse.json({ type: 'error', error: { message: 'no' } }, { status: 404 }));
      expect(await adapter.getLanguages(HELLO, signal())).toEqual({ status: 'available', value: [] });
      listing(() => HttpResponse.json({ type: 'error', error: { message: 'no' } }, { status: 555 }));
      expect(await adapter.getLanguages(HELLO, signal())).toEqual({ status: 'unavailable', reason: 'provider_error' });
      listing(() => HttpResponse.json({ type: 'error', error: { message: 'no' } }, { status: 500 }));
      expect(await failureOf(adapter.getLanguages(HELLO, signal()))).toMatchObject({ kind: 'Transient', status: 500 });
    });
  });
});

describe('commits', () => {
  it('maps the single provider date, raw author and bot flag', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const commits = (await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()))).flatMap((p) => p.items) as CommitDTO[];
    expect(commits.map((c) => c.sha)).toEqual([SHA.c, SHA.b, SHA.a]);
    const [first, bot, unlinked] = commits;
    expect(first).toMatchObject({
      providerDate: '2026-05-03T10:00:00.000Z',
      providerDateKind: 'unknown',
      authorDate: { status: 'unavailable', reason: 'provider_does_not_support' },
      committerDate: { status: 'unavailable', reason: 'provider_does_not_support' },
      parentShas: [SHA.b],
      message: expect.stringMatching(/^feat: add greeting\n\nCo-authored-by: Pair One </),
      verification: { status: 'unavailable', reason: 'provider_does_not_support' },
      stats: { additions: { status: 'not_collected', reason: 'expensive_opt_in' } },
      author: {
        provider: 'bitbucket',
        instanceBaseUrl: 'https://bitbucket.org',
        externalUserId: '557058:00000000-0000-4000-8000-000000000001',
        username: 'octocat',
        email: 'octocat@example.com',
        rawAuthor: 'Octo Cat <OctoCat@Example.com>',
      },
    });
    expect(bot?.author.isBot).toBe(true);
    expect(bot?.author.externalUserId).toBe('{00000000-0000-4000-8000-000000000009}');
    expect(unlinked?.author).toEqual({
      provider: 'bitbucket',
      instanceBaseUrl: 'https://bitbucket.org',
      rawAuthor: 'Unlinked Dev <unlinked@example.com>',
      email: 'unlinked@example.com',
      displayName: 'Unlinked Dev',
    });
  });

  it('follows opaque next/ctx pages in served (topological) order with include and repeated exclude', async () => {
    useFixtures('commits-topo');
    const { deps, adapter } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'feature/greeting', exclude: ['main'], since: '2026-05-05T00:00:00.000Z' as never, fields: 'full' }, signal()));
    const shas = pages.flatMap((p) => (p.items as CommitDTO[]).map((c) => c.sha));
    expect(shas).toEqual([SHA.f, SHA.e, SHA.d]);
    const [one, two] = deps.requests;
    expect(one?.url.searchParams.getAll('include')).toEqual(['feature/greeting']);
    expect(one?.url.searchParams.getAll('exclude')).toEqual(['main']);
    expect(one?.url.searchParams.has('since')).toBe(false);
    expect(two?.url.searchParams.get('ctx')).toBe('Y3R4LTE');
    const uuidOnly = (pages[0]?.items[1] as CommitDTO).author;
    expect(uuidOnly.externalUserId).toBe('{00000000-0000-4000-8000-000000000005}');
    // Resuming from the first page's cursor yields exactly the rest.
    const resumed = await drain(adapter.listCommits(HELLO, { ref: 'feature/greeting', exclude: ['main'], fields: 'full', cursor: pages[0]?.next as never }, signal()));
    expect(resumed.flatMap((p) => (p.items as CommitDTO[]).map((c) => c.sha))).toEqual([SHA.d]);
  });

  it('sends no include for {all: true} and drops messages for graph walks', async () => {
    useExchanges([
      {
        request: { method: 'GET', url: `${REPOS}/commits?exclude=main&exclude=develop&pagelen=100` },
        response: { status: 200, body: { values: [{ hash: SHA.e, date: '2026-05-01T00:00:00+00:00', message: 'x', author: { raw: 'A <a@example.com>' }, parents: [] }] } },
      },
    ]);
    const { deps, adapter } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: { all: true }, exclude: ['main', 'develop'], fields: 'graph' }, signal()));
    expect(deps.requests[0]?.url.searchParams.has('include')).toBe(false);
    expect((pages[0]?.items[0] as CommitDTO).message).toBeNull();
  });

  const PAIRS = [
    { email: 'pair.one@example.com', externalUserId: null },
    { email: 'pair2@example.org', externalUserId: null },
  ];

  it.each(['graph', 'full'] as const)('%s listing: two trailers become coAuthors, the self-trailer is dropped, none gives []', async (fields) => {
    useFixtures('happy');
    const { adapter } = setup();
    const [first, bot, unlinked] = (await drain(adapter.listCommits(HELLO, { ref: 'main', fields }, signal()))).flatMap((p) => p.items) as CommitDTO[];
    expect(first?.coAuthors).toEqual(PAIRS);
    expect(bot?.coAuthors).toEqual([]);
    expect(unlinked?.coAuthors).toEqual([]);
    if (fields === 'graph') {
      for (const c of [first, bot, unlinked]) expect(c?.message).toBeNull();
      expect(JSON.stringify([first, bot, unlinked])).not.toContain('Co-authored-by');
    } else {
      expect(first?.message).toContain('Co-authored-by: Pair Two <pair2@example.org>');
    }
  });

  it('a commit listed without a message carries no co-author information', async () => {
    useExchanges([
      {
        request: { method: 'GET', url: `${REPOS}/commits?include=main&pagelen=100` },
        response: {
          status: 200,
          body: {
            values: [
              { hash: SHA.e, date: '2026-05-01T00:00:00+00:00', author: { raw: 'A <a@example.com>' }, parents: [] },
              { hash: SHA.f, date: '2026-05-01T00:00:00+00:00', message: null, author: { raw: 'A <a@example.com>' }, parents: [] },
              {
                hash: SHA.d,
                date: '2026-05-01T00:00:00+00:00',
                message: 'x\r\n\r\nCO-AUTHORED-BY: b <B@example.com>\r\nCo-authored-by: a <A@example.com>\r\nCo-authored-by: broken',
                author: { raw: 'A <a@example.com>' },
                parents: [],
              },
            ],
          },
        },
      },
    ]);
    const [noKey, nullMessage, crlf] = (await drain(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal()))).flatMap((p) => p.items) as CommitDTO[];
    expect(noKey).not.toHaveProperty('coAuthors');
    expect(nullMessage).not.toHaveProperty('coAuthors');
    expect(crlf?.coAuthors).toEqual([{ email: 'b@example.com', externalUserId: null }]);
  });

  it('getCommitDetails returns the message without signature or raw author date', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const pages = await drain(adapter.getCommitDetails(HELLO, [SHA.c] as never, signal()));
    expect(pages.flatMap((p) => p.items)).toEqual([
      { sha: SHA.c, detail: { message: 'message 0', verification: { status: 'unavailable', reason: 'provider_does_not_support' } } },
    ]);
  });
});

describe('commit stats (diffstat)', () => {
  it('sums lines over pages, never leaks paths, follows same-origin redirects and maps 404 to unavailable commit_not_found', async () => {
    useFixtures('diffstat');
    const { deps, adapter } = setup();
    const cross = await failureOf(drain(adapter.getCommitStats(HELLO, [SHA.c] as never, signal())));
    expect(cross).toBeInstanceOf(RouteDeniedError);
    expect(cross).toMatchObject({ code: 'redirect_denied' });
    const pages = await drain(adapter.getCommitStats(HELLO, [SHA.a, SHA.b, SHA.d] as never, signal()));
    const items = pages.flatMap((p) => p.items);
    expect(items).toEqual([
      { sha: SHA.a, stats: { additions: { status: 'available', value: 16 }, deletions: { status: 'available', value: 9 }, changedFiles: { status: 'available', value: 3 } } },
      { sha: SHA.b, stats: { additions: { status: 'available', value: 3 }, deletions: { status: 'available', value: 3 }, changedFiles: { status: 'available', value: 1 } } },
      {
        sha: SHA.d,
        stats: {
          additions: { status: 'unavailable', reason: 'commit_not_found', detail: 'diffstat returned 404' },
          deletions: { status: 'unavailable', reason: 'commit_not_found', detail: 'diffstat returned 404' },
          changedFiles: { status: 'unavailable', reason: 'commit_not_found', detail: 'diffstat returned 404' },
        },
      },
    ]);
    const text = JSON.stringify(pages);
    for (const leak of ['secret-dir', 'alpha-file', 'gamma-file', 'delta-file']) expect(text).not.toContain(leak);
    expect(deps.requests.every((r) => r.method === 'GET')).toBe(true);
  });
});

describe('pull requests', () => {
  it('always asks for all four states, filters by updated_on and maps state, draft and participants', async () => {
    const seen: string[][] = [];
    server.resetHandlers(
      http.get(`${REPOS}/pullrequests`, ({ request }) => {
        const u = new URL(request.url);
        seen.push(u.searchParams.getAll('state'));
        expect(u.searchParams.get('q')).toBe('updated_on>="2026-05-01T00:00:00.000Z"');
        expect(u.searchParams.get('fields')).toBe('+values.participants');
        expect(u.searchParams.get('sort')).toBe('-updated_on');
        expect(u.searchParams.get('pagelen')).toBe('50');
        return HttpResponse.json({ values: [] });
      }),
    );
    const { adapter } = setup();
    await drain(adapter.listPullRequests({ scope: { repo: HELLO }, states: ['open'], order: 'updated_desc', updatedSince: '2026-05-01T00:00:00.000Z' as never }, signal()));
    expect(seen).toEqual([['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']]);
  });

  it('maps listed pull requests', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const prs = (await drain(adapter.listPullRequests({ scope: { repo: HELLO }, states: ['open', 'merged', 'closed'], order: 'updated_desc' }, signal()))).flatMap(
      (p) => p.items,
    ) as PullRequestDTO[];
    expect(prs.map((p) => [p.number, p.state, p.originalState])).toEqual([
      [7, 'merged', 'MERGED'],
      [8, 'open', 'OPEN'],
      [6, 'closed', 'DECLINED'],
    ]);
    const [merged, draft, declined] = prs;
    expect(merged).toMatchObject({
      externalPullRequestId: '{10000000-0000-4000-8000-000000000001}#7',
      isDraft: { status: 'available', value: false },
      mergedAt: { status: 'not_collected', reason: 'not_synced_yet' },
      closedAt: { status: 'unavailable', reason: 'provider_does_not_support' },
      createdAt: '2026-05-04T10:00:00.000Z',
      updatedAt: '2026-05-09T10:00:00.000Z',
    });
    expect(merged?.participants?.map((p) => [p.user.username, p.role, p.approved, p.state])).toEqual([
      ['hubot', 'reviewer', true, 'approved'],
      ['monalisa', 'participant', false, null],
    ]);
    expect(draft?.isDraft).toEqual({ status: 'available', value: true });
    expect(draft?.mergedAt).toEqual({ status: 'available', value: null });
    expect(declined?.isDraft).toEqual({ status: 'unavailable', reason: 'provider_does_not_support' });
    // States outside the query are dropped after the listing.
    const onlyOpen = (await drain(adapter.listPullRequests({ scope: { repo: HELLO }, states: ['open'], order: 'updated_desc' }, signal()))).flatMap((p) => p.items);
    expect(onlyOpen.map((p) => (p as PullRequestDTO).number)).toEqual([8]);
  });

  it('has no viewer-wide listing', async () => {
    const { adapter } = setup();
    expect(await failureOf(drain(adapter.listPullRequests({ scope: 'viewer', states: ['open'], order: 'updated_desc' }, signal())))).toEqual({
      kind: 'Unsupported',
      capability: 'pullRequests',
    });
  });

  it('derives the merge instant from the activity log, then the merge commit, never updated_on', async () => {
    useFixtures('pr-activity');
    const { deps, adapter } = setup();
    const a = await adapter.getPullRequestMergeInfo(prRef(11), signal());
    const b = await adapter.getPullRequestMergeInfo(prRef(12), signal());
    const c = await adapter.getPullRequestMergeInfo(prRef(13), signal());
    const d = await adapter.getPullRequestMergeInfo(prRef(14), signal());
    expect(a).toEqual({ mergedAt: { status: 'available', value: '2026-05-04T12:34:56.789Z' }, mergedAtMethod: 'activity_log' });
    expect(b).toEqual({ mergedAt: { status: 'available', value: '2026-05-06T05:00:00.000Z' }, mergedAtMethod: 'merge_commit_date' });
    expect(c).toEqual({ mergedAt: { status: 'unavailable', reason: 'provider_does_not_support' } });
    expect(d).toEqual({ mergedAt: { status: 'available', value: null } });
    expect(JSON.stringify([a, b, c, d])).not.toContain('2026-05-30T23:59:59');
    // PR 11 is answered from the log alone (two activity pages, no PR or commit read).
    expect(deps.requests.slice(0, 2).map((r) => r.url.pathname)).toEqual([
      '/2.0/repositories/octo-team/hello-world/pullrequests/11/activity',
      '/2.0/repositories/octo-team/hello-world/pullrequests/11/activity',
    ]);
    onlyGets(deps);
  });

  it('derives reviews from approvals, change requests and approved participants, deterministically', async () => {
    useFixtures('pr-activity');
    const run = async (n: number): Promise<ReviewDTO[]> => {
      const { adapter } = setup();
      return (await drain(adapter.listReviews(prRef(n), signal()))).flatMap((p) => p.items) as ReviewDTO[];
    };
    const reviews = await run(11);
    expect(reviews.map((r) => [r.reviewer.username, r.state, r.eventDate])).toEqual([
      ['monalisa', 'changes_requested', { status: 'available', value: '2026-05-02T10:00:00.000Z' }],
      ['hubot', 'approved', { status: 'available', value: '2026-05-03T10:00:00.000Z' }],
      ['spoon-knife', 'approved', { status: 'unavailable', reason: 'provider_does_not_support' }],
    ]);
    expect(reviews.every((r) => !('externalId' in r))).toBe(true);
    // participated_on is never used as a review date; the participant-only entry yields nothing.
    expect(JSON.stringify(reviews)).not.toContain('2026-05-29');
    expect(reviews.some((r) => r.reviewer.username === 'uuid-only')).toBe(false);
    expect(await run(11)).toEqual(reviews);
    expect((await run(12)).map((r) => [r.reviewer.username, r.state])).toEqual([['hubot', 'changes_requested']]);
  });

  it('lists review comments by kind and pull request commits', async () => {
    useFixtures('happy');
    const { adapter } = setup();
    const comments = (await drain(adapter.listReviewComments(PR7, signal()))).flatMap((p) => p.items);
    expect(comments).toEqual([
      { externalId: '101', author: expect.objectContaining({ username: 'hubot' }), createdAt: '2026-05-05T09:00:00.000Z', kind: 'inline' },
      { externalId: '102', author: expect.objectContaining({ username: 'monalisa' }), createdAt: '2026-05-05T09:30:00.000Z', kind: 'general' },
    ]);
    expect(JSON.stringify(comments)).not.toContain('hidden-path');
    expect((await drain(adapter.listPullRequestCommits(PR7, {}, signal()))).flatMap((p) => p.items)).toEqual([SHA.c, SHA.b]);
  });
});

describe('rate limits', () => {
  it('classifies a bare text/plain 429 as RateLimited with unknown scope and no reset', () => {
    expect(classify({ path: '/2.0/user/workspaces', status: 429, headers: { 'content-type': 'text/plain' }, bodyText: 'Rate limit for this resource has been exceeded' })).toEqual({
      kind: 'error',
      error: { kind: 'RateLimited', scope: 'unknown' },
    });
  });

  it('the governor holds the next request for at least a minute after a 429', async () => {
    useFixtures('rate-429-then-ok');
    const { deps, adapter } = setup();
    const sentAt: number[] = [];
    deps.hooks.beforeSend = () => {
      sentAt.push(deps.clock.now().getTime());
    };
    const err = await failureOf(drain(adapter.listBranches(HELLO, {}, signal())));
    expect(err).toEqual({ kind: 'RateLimited', scope: 'unknown' });
    const pages = await drain(adapter.listBranches(HELLO, {}, signal()));
    expect(pages.flatMap((p) => p.items)).toEqual([{ name: 'main', tipSha: SHA.c }]);
    expect(sentAt).toHaveLength(2);
    expect((sentAt[1] ?? 0) - (sentAt[0] ?? 0)).toBeGreaterThanOrEqual(60_000);
  });

  it('types 401, 403 and 404 responses', () => {
    const base = { headers: {}, bodyText: '' };
    expect(classify({ ...base, path: '/2.0/user', status: 401 })).toEqual({ kind: 'error', error: { kind: 'AuthExpired', refreshable: true } });
    expect(classify({ ...base, path: '/2.0/user', status: 403, bodyText: '{"error":{"message":"Your credentials lack one or more required privilege scopes."}}' })).toEqual({
      kind: 'error',
      error: { kind: 'Forbidden', cause: 'missing_scope' },
    });
    expect(classify({ ...base, path: '/2.0/repositories/ws/r/pullrequests/3', status: 404 })).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'pull_request' } });
    expect(classify({ ...base, path: '/2.0/repositories/ws/r/commit/abc', status: 404 })).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'commit' } });
    expect(classify({ ...base, path: '/2.0/repositories/ws/r', status: 404 })).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'repository' } });
  });
});

describe('viewer and capabilities', () => {
  it('reads the viewer and normalised emails', async () => {
    useFixtures('viewer');
    const { adapter } = setup();
    expect(await adapter.getViewer(signal())).toEqual({
      externalAccountId: '557058:00000000-0000-4000-8000-000000000001',
      username: 'octocat',
      displayName: 'Octo Cat',
      instanceBaseUrl: 'https://bitbucket.org',
      emails: { status: 'available', value: [{ email: 'octocat@example.com', verified: true }, { email: 'octo.unconfirmed@example.com', verified: false }] },
    });
  });

  it('reports emails as unavailable when the email list is forbidden, and falls back to the uuid', async () => {
    useFixtures('viewer-emails-403');
    const { adapter } = setup();
    const v = await adapter.getViewer(signal());
    expect(v.externalAccountId).toBe('{00000000-0000-4000-8000-000000000005}');
    expect(v.emails).toEqual({ status: 'unavailable', reason: 'insufficient_permission' });
  });

  it('resolves the static capability matrix and semantics', async () => {
    const { adapter } = setup();
    const caps = await adapter.resolveCapabilities(signal());
    expect(caps.states['commitStats']).toMatchObject({
      support: 'partial',
      costHint: 'expensive',
      optIn: { requestsPerItem: 1, requestsPerHour: 800, skipMergeCommits: true },
      display: { label: 'Line stats (opt-in)', caveat: 'One API request per commit; off by default' },
    });
    expect(caps.states['reviews']).toMatchObject({ support: 'computed', display: { caveat: 'Derived from pull request activity' } });
    expect(caps.states['languages']).toMatchObject({ support: 'partial', display: { label: 'Primary language label' } });
    expect(caps.states['contributionCalendar']).toMatchObject({ support: 'unavailable', reason: 'provider_does_not_support' });
    expect(caps.states['commitVerification']).toMatchObject({ support: 'unavailable', reason: 'provider_does_not_support' });
    expect(caps.states['pullRequests']?.display.caveat).toBe(
      "Bitbucket's pull request read scope also permits comments; Open Developer Wrapped only sends read requests.",
    );
    expect(caps.semantics).toEqual({
      commitDateKind: 'unknown',
      commitWalk: 'graph_closure',
      prListing: 'per_repo',
      languageMeasure: 'label',
      branchExclude: true,
      dateCaveat:
        'Bitbucket reports one commit date without saying whether it is the author or the committer date, so times can differ from your local history.',
      walkCostCap: { defaultMaxPages: 300 },
    });
    expect(caps.semantics.walkCostCap?.defaultMaxPages).toBe(300);
    expect(caps.semantics).not.toHaveProperty('authorFilteredWalk');
  });
});

describe('manifest', () => {
  it('offers no app passwords and allows no write route besides the OAuth token exchange', () => {
    expect(bitbucketManifest.authMethods.map((m) => m.id)).toEqual([AUTH_METHOD.apiToken, AUTH_METHOD.oauth]);
    expect(JSON.stringify(bitbucketManifest.authMethods).toLowerCase()).not.toContain('app password');
    const nonGet = bitbucketManifest.allowedRoutes.filter((r) => r.method !== 'GET');
    expect(nonGet).toEqual([{ category: 'token', method: 'POST', pathPattern: '/site/oauth2/access_token', origin: 'auth' }]);
    expect(bitbucketManifest.allowedRoutes.every((r) => r.category === 'read' || r.category === 'token')).toBe(true);
  });

  it('lists source file sizes but can never request a file', () => {
    const allowed = (path: string, query: Record<string, string>): boolean => {
      const url = new URL(`${REPOS}${path}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      try {
        assertRequestAllowed({ manifest: bitbucketManifest, baseUrl: new URL(API), categories: ['read'] }, { method: 'GET', url, headers: {} });
        return true;
      } catch (e) {
        expect(e).toBeInstanceOf(RouteDeniedError);
        return false;
      }
    };
    expect(allowed('/src/HEAD/', SOURCE_LISTING)).toBe(true);
    for (const path of ['/src/HEAD/README.md', '/src/HEAD/src/a.ts', '/src/HEAD/%2e/README.md', '/src/main/', '/src']) expect(allowed(path, SOURCE_LISTING)).toBe(false);
    expect(allowed('/src/HEAD/', {})).toBe(false);
    expect(allowed('/src/HEAD/', { ...SOURCE_LISTING, format: 'rendered' })).toBe(false);
  });
});
