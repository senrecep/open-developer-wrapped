// GitLab adapter reads against synthetic MSW exchanges: viewer e-mails, keyset and offset pagination (resume, hostile
// next links), commits, merge requests (viewer, repo, reviewed with the EE approver phase), merge instants, reviews,
// contributed repositories, repository lookup, capability resolution by edition/version and transport retries.
import { available, notCollected, toInstantUtc, unavailable } from '@odw/domain';
import { createTestDeps, type TestDeps } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GitlabAdapter } from './adapter.js';
import { createGitlabProvider } from './index.js';
import { CE_REVIEWS, STATIC_CAPABILITIES } from './manifest.js';
import { isProviderFailure, type Credentials, type Cursor, type ProviderError, type PullRequestQuery, type PullRequestDTO, type RepoRef } from './sdk-seam.js';
import {
  HELLO,
  MR7,
  RANGE,
  ROOT,
  SHA,
  conn,
  drain,
  factory,
  get,
  items,
  json,
  lifecycle,
  makeDeps,
  oauthCredentials,
  patCredentials,
  prRef,
  signal,
  useExchanges,
  useFixtures,
  type Edition,
} from './test-support/gitlab.js';

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

function setup(edition: Edition = 'ce', creds: Credentials = patCredentials(), externalAccountId: string | null = '4001'): { deps: TestDeps; adapter: GitlabAdapter } {
  const f = factory(edition);
  const deps = makeDeps(edition, creds, f);
  const adapter = f.create(deps, conn(edition, creds.authMethodId, externalAccountId)) as GitlabAdapter;
  return { deps, adapter };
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

const paths = (deps: TestDeps): string[] => deps.requests.map((r) => decodeURIComponent(`${r.url.pathname}${r.url.search}`));
const CE = ROOT.ce;
const API = '/gitlab/api/v4';

const project = (id: number, full: string, visibility = 'private', kind = 'group'): Record<string, unknown> => ({
  id,
  name: full.slice(full.lastIndexOf('/') + 1),
  path: full.slice(full.lastIndexOf('/') + 1),
  path_with_namespace: full,
  description: '',
  default_branch: 'main',
  visibility,
  created_at: '2025-01-01T00:00:00.000Z',
  last_activity_at: '2026-05-01T00:00:00.000Z',
  web_url: `${CE}/${full}`,
  namespace: { id: id + 100, kind, path: full.split('/')[0], full_path: full.slice(0, full.lastIndexOf('/')) },
});

const user = (id: number): Record<string, unknown> => ({ id, username: id === 4001 ? 'octocat' : `octocat-${id - 4000}`, name: `Octo ${id}` });

const mr = (iid: number, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 70000 + iid,
  iid,
  project_id: 1001,
  title: `Change ${iid}`,
  state: 'opened',
  draft: false,
  author: user(4001),
  reviewers: [],
  created_at: '2026-05-01T08:00:00.000Z',
  updated_at: '2026-05-02T08:00:00.000Z',
  merged_at: null,
  closed_at: null,
  references: { full: `octo-group/hello-world!${iid}` },
  ...o,
});

const commit = (s: string, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: s,
  parent_ids: [],
  message: 'Add greeting',
  author_name: 'Octo Cat',
  author_email: 'octocat@example.com',
  authored_date: '2026-05-01T12:00:00.000+02:00',
  committer_name: 'Octo Cat',
  committer_email: 'octocat@example.com',
  committed_date: '2026-05-01T12:30:00.000+02:00',
  ...o,
});

const metadata = (version: string, enterprise: boolean): ReturnType<typeof json> => json({ version, revision: 'abc', enterprise });
const notFound = json({ message: '404 Not Found' }, {}, 404);
const KEYSET = 'membership=true&simple=true&pagination=keyset&order_by=id&sort=asc&per_page=100';
const keysetLink = (idAfter: string, root = CE): Record<string, string> => ({
  link: `<${root}/api/v4/projects?id_after=${idAfter}&membership=true&order_by=id&pagination=keyset&per_page=100&simple=true&sort=asc>; rel="next"`,
});

describe('getViewer', () => {
  it('collects the primary, commit, confirmed and private commit e-mails without duplicates', async () => {
    useExchanges([
      get('ce', '/api/v4/user', json({ ...user(4001), name: 'Octo Cat', email: 'Octo@Example.com', commit_email: 'octocat@example.com' })),
      get(
        'ce',
        '/api/v4/user/emails',
        json([
          { email: 'octo.secondary@example.org', confirmed_at: '2026-01-01T00:00:00.000Z' },
          { email: 'OCTOCAT@example.com', confirmed_at: null },
          { email: 'pending@example.org', confirmed_at: null },
        ]),
        'per_page=100',
      ),
    ]);
    const { adapter } = setup();
    expect(await adapter.getViewer(signal())).toEqual({
      externalAccountId: '4001',
      username: 'octocat',
      displayName: 'Octo Cat',
      instanceBaseUrl: CE,
      emails: available([
        { email: 'octo@example.com', verified: true },
        { email: 'octocat@example.com', verified: true },
        { email: 'octo.secondary@example.org', verified: true },
        { email: 'pending@example.org', verified: false },
        { email: '4001-octocat@users.noreply.gitlab.example.com', verified: true },
      ]),
    });
  });

  it('keeps the addresses known from /user when the token may not list e-mails', async () => {
    useExchanges([
      get('ce', '/api/v4/user', json({ ...user(4001), email: 'octocat@example.com', commit_email: 'commits@example.com' })),
      get('ce', '/api/v4/user/emails', json({ message: '403 Forbidden' }, {}, 403), 'per_page=100'),
    ]);
    const { deps, adapter } = setup();
    expect((await adapter.getViewer(signal())).emails).toEqual(
      available([
        { email: 'octocat@example.com', verified: true },
        { email: 'commits@example.com', verified: true },
        { email: '4001-octocat@users.noreply.gitlab.example.com', verified: true },
      ]),
    );
    expect(JSON.stringify(deps.logs)).toContain('viewer_emails');
  });

  it('reports e-mails as unavailable only when the list is refused and no address is known', async () => {
    useExchanges([
      get('ce', '/api/v4/user', json({ id: 4001, username: 'not a path segment', name: 'Octo Cat' })),
      get('ce', '/api/v4/user/emails', json({ message: '403 Forbidden' }, {}, 403), 'per_page=100'),
    ]);
    const { adapter } = setup();
    expect((await adapter.getViewer(signal())).emails).toEqual(unavailable('insufficient_permission'));
  });

  it('builds the private commit address from the host name, without a non-default port', async () => {
    const root = 'https://gitlab.example.com:8443';
    const f = createGitlabProvider({ baseUrl: root });
    const deps = createTestDeps({ manifest: f.manifest, baseUrl: root, credentials: patCredentials() });
    const adapter = f.create(deps, { ...conn('ce'), instanceBaseUrl: root }) as GitlabAdapter;
    useExchanges([
      { request: { method: 'GET', url: `${root}/api/v4/user` }, response: json({ ...user(4001), email: 'octocat@example.com' }) },
      { request: { method: 'GET', url: `${root}/api/v4/user/emails?per_page=100` }, response: json([]) },
    ]);
    expect((await adapter.getViewer(signal())).emails).toEqual(
      available([
        { email: 'octocat@example.com', verified: true },
        { email: '4001-octocat@users.noreply.gitlab.example.com', verified: true },
      ]),
    );
  });
});

describe('listRepositories (keyset)', () => {
  const pageOne = get('ce', '/api/v4/projects', json([project(1001, 'octo-group/hello-world'), project(1002, 'octocat/notes', 'public', 'user')], keysetLink('1002')), KEYSET);
  const pageTwo = get('ce', '/api/v4/projects', json([project(1003, 'octo-group/sub/tools', 'internal')]), `${KEYSET}&id_after=1002`);

  it('maps projects and follows id_after from the Link header', async () => {
    useExchanges([pageOne, pageTwo]);
    const { deps, adapter } = setup();
    const pages = await drain(adapter.listRepositories({}, signal()));
    expect(pages.map((p) => p.items.length)).toEqual([2, 1]);
    expect(pages[1]?.next).toBeUndefined();
    expect(pages[0]?.serverDate).toBe('2026-06-01T00:00:00.000Z');
    expect(pages[0]?.items[0]).toEqual({
      externalRepositoryId: '1001',
      owner: { externalOwnerId: '1101', kind: 'group', login: 'octo-group' },
      name: 'hello-world',
      fullName: 'octo-group/hello-world',
      description: null,
      visibility: 'private',
      isFork: unavailable('provider_does_not_support'),
      isArchived: unavailable('provider_does_not_support'),
      webUrl: `${CE}/octo-group/hello-world`,
      defaultBranch: 'main',
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    });
    expect(pages[0]?.items[1]).toMatchObject({ owner: { kind: 'user', login: 'octocat' }, visibility: 'public' });
    expect(pages[1]?.items[0]).toMatchObject({ fullName: 'octo-group/sub/tools', owner: { login: 'octo-group/sub' }, visibility: 'internal' });
    expect(paths(deps)).toEqual([`${API}/projects?${KEYSET}`, `${API}/projects?${KEYSET}&id_after=1002`]);
  });

  it('resumes from a cursor with only the id_after value', async () => {
    useExchanges([pageOne, pageTwo]);
    const first = await drain(setup().adapter.listRepositories({}, signal()));
    const cursor = first[0]?.next;
    expect(cursor).toBeDefined();
    useExchanges([pageTwo]);
    const { deps, adapter } = setup();
    expect((await items(adapter.listRepositories({ cursor: cursor! }, signal()))).map((r) => r.externalRepositoryId)).toEqual(['1003']);
    expect(deps.requests).toHaveLength(1);
  });

  it('refuses hostile or broken next links and foreign cursors', async () => {
    const run = (link: string): Promise<unknown> => {
      useExchanges([get('ce', '/api/v4/projects', json([project(1001, 'octo-group/hello-world')], { link }), KEYSET)]);
      return drain(setup().adapter.listRepositories({}, signal()));
    };
    expect(await failure(run('<https://evil.example.org/gitlab/api/v4/projects?id_after=1001>; rel="next"'))).toEqual({ kind: 'InvalidResponse', detail: 'next_link' });
    expect(await failure(run('<https://gitlab.example.com/api/v4/projects?id_after=1001>; rel="next"'))).toEqual({ kind: 'InvalidResponse', detail: 'next_link' });
    expect(await failure(run(`<${CE}/api/v4/projects?id_after=x1>; rel="next"`))).toEqual({ kind: 'InvalidResponse', detail: 'pagination' });
    expect(await failure(run(`<${CE}/api/v4/projects?page=2>; rel="next"`))).toEqual({ kind: 'InvalidResponse', detail: 'pagination' });
    useExchanges([]);
    const branchesCursor = Buffer.from(JSON.stringify({ k: 'branches', s: '1001', page: 2 })).toString('base64url') as Cursor;
    expect(await failure(drain(setup().adapter.listRepositories({ cursor: branchesCursor }, signal())))).toMatchObject({ kind: 'InvalidResponse' });
    expect(await failure(drain(setup().adapter.listRepositories({ cursor: 'not a cursor' as Cursor }, signal())))).toMatchObject({ kind: 'InvalidResponse' });
  });
});

describe('getRepository', () => {
  it('serves projects already listed without a request', async () => {
    useExchanges([get('ce', '/api/v4/projects', json([project(1001, 'octo-group/hello-world')]), KEYSET)]);
    const { deps, adapter } = setup();
    await drain(adapter.listRepositories({}, signal()));
    expect((await adapter.getRepository('Octo-Group/Hello-World', signal())).externalRepositoryId).toBe('1001');
    expect(deps.requests).toHaveLength(1);
  });

  it('searches by the last path segment and matches the full name exactly', async () => {
    useExchanges([
      get(
        'ce',
        '/api/v4/projects',
        json([project(1060, 'other-group/hello-world'), project(1061, 'octo-group/sub/hello-world')]),
        'search=hello-world&search_namespaces=true&simple=true&per_page=100',
      ),
    ]);
    const { adapter } = setup();
    expect((await adapter.getRepository('octo-group/sub/hello-world', signal())).externalRepositoryId).toBe('1061');
    expect(await failure(adapter.getRepository('octo-group/hello-world', signal()))).toEqual({ kind: 'NotFound', resource: 'repository' });
  });

  it('rejects names that cannot be a project path without a request', async () => {
    useExchanges([]);
    const { deps, adapter } = setup();
    for (const name of ['hello-world', 'octo-group/', 'octo-group/a b', 'octo-group/a%2Fb']) {
      expect(await failure(adapter.getRepository(name, signal()))).toEqual({ kind: 'NotFound', resource: 'repository' });
    }
    expect(deps.requests).toHaveLength(0);
  });
});

describe('commits', () => {
  const page1 = get('ce', '/api/v4/projects/1001/repository/commits', json([commit(SHA.a, { parent_ids: [SHA.b] })], { 'x-next-page': '2' }), 'ref_name=main&per_page=100');
  const page2 = get('ce', '/api/v4/projects/1001/repository/commits', json([commit(SHA.b)], { 'x-next-page': '' }), 'ref_name=main&per_page=100&page=2');

  it('walks offset pages and normalises dates; graph mode drops the message', async () => {
    useExchanges([page1, page2]);
    const { adapter } = setup();
    const pages = await drain(adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal()));
    expect(pages.map((p) => p.items.length)).toEqual([1, 1]);
    expect(pages[0]?.items[0]).toEqual({
      sha: SHA.a,
      parentShas: [SHA.b],
      author: { provider: 'gitlab', instanceBaseUrl: CE, email: 'octocat@example.com', displayName: 'Octo Cat' },
      committer: { provider: 'gitlab', instanceBaseUrl: CE, email: 'octocat@example.com', displayName: 'Octo Cat' },
      authorDate: available('2026-05-01T10:00:00.000Z'),
      authorDateRaw: '2026-05-01T12:00:00.000+02:00',
      committerDate: available('2026-05-01T10:30:00.000Z'),
      providerDate: '2026-05-01T10:00:00.000Z',
      providerDateKind: 'author',
      message: null,
      stats: { additions: notCollected('expensive_opt_in'), deletions: notCollected('expensive_opt_in'), changedFiles: notCollected('expensive_opt_in') },
      verification: unavailable('provider_does_not_support'),
      coAuthors: [],
    });
  });

  const TRAILERS = 'Pair work\n\nBody.\n\nCo-authored-by: Pair One <Pair.One@Example.com>\nco-authored-by: Pair Two <pair2@example.org>\nCo-authored-by: Octo Cat <OctoCat@example.com>\nCo-authored-by: No Email';
  const trailerPage = get(
    'ce',
    '/api/v4/projects/1001/repository/commits',
    json([commit(SHA.a, { message: TRAILERS }), commit(SHA.b), commit(SHA.c, { message: null }), commit(SHA.d, { message: undefined })], { 'x-next-page': '' }),
    'ref_name=main&per_page=100',
  );
  const PAIRS = [
    { email: 'pair.one@example.com', externalUserId: null },
    { email: 'pair2@example.org', externalUserId: null },
  ];

  it('graph mode: co-authors come from the trailers although the message is dropped; the primary author is excluded', async () => {
    useExchanges([trailerPage]);
    const [a, b, c, d] = await items(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal()));
    expect(a).toMatchObject({ sha: SHA.a, message: null, coAuthors: PAIRS });
    expect(b).toMatchObject({ sha: SHA.b, message: null, coAuthors: [] });
    // No message in the listing: no co-author information, the key is absent.
    expect(c?.message).toBeNull();
    expect(c).not.toHaveProperty('coAuthors');
    expect(d).not.toHaveProperty('coAuthors');
    expect(JSON.stringify([a, b, c, d])).not.toContain('Pair work');
  });

  it('full mode: the same co-authors next to the message', async () => {
    useExchanges([trailerPage]);
    const [a, b] = await items(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'full' }, signal()));
    expect(a).toMatchObject({ message: TRAILERS, coAuthors: PAIRS });
    expect(b).toMatchObject({ message: 'Add greeting', coAuthors: [] });
  });

  it.each(['ce', 'ee'] as const)('%s happy fixture: two trailers become coAuthors (graph and full), the self-trailer is dropped', async (edition) => {
    for (const fields of ['graph', 'full'] as const) {
      useFixtures(`${edition}/happy`);
      const [a, b, c] = await items(setup(edition).adapter.listCommits(HELLO, { ref: 'main', fields }, signal()));
      expect(a?.coAuthors).toEqual(PAIRS);
      expect(a?.message === null).toBe(fields === 'graph');
      expect(b?.coAuthors).toEqual([]);
      expect(c?.coAuthors).toEqual([]);
    }
  });

  it('resumes from the page cursor and keeps the message in full mode', async () => {
    useExchanges([page1, page2]);
    const first = await drain(setup().adapter.listCommits(HELLO, { ref: { all: true }, fields: 'full' }, signal()));
    expect(first[0]?.items[0]).toMatchObject({ message: 'Add greeting' });
    useExchanges([page2]);
    const { deps, adapter } = setup();
    expect((await items(adapter.listCommits(HELLO, { ref: 'main', fields: 'full', cursor: first[0]!.next! }, signal()))).map((c) => c.sha)).toEqual([SHA.b]);
    expect(deps.requests).toHaveLength(1);
    // A cursor of another branch is refused.
    expect(await failure(drain(setup().adapter.listCommits(HELLO, { ref: 'develop', fields: 'full', cursor: first[0]!.next! }, signal())))).toEqual({
      kind: 'InvalidResponse',
      detail: 'cursor',
    });
  });

  it('refuses exclusions, a missing branch and unsafe branch names without a request', async () => {
    useExchanges([]);
    const { deps, adapter } = setup();
    const noDefault: RepoRef = { externalRepositoryId: '1001', fullName: 'octo-group/hello-world' };
    expect(await failure(drain(adapter.listCommits(HELLO, { ref: 'main', exclude: ['develop'], fields: 'graph' }, signal())))).toEqual({ kind: 'Unsupported', capability: 'commits' });
    expect(await failure(drain(adapter.listCommits(noDefault, { ref: { all: true }, fields: 'graph' }, signal())))).toEqual({ kind: 'Unsupported', capability: 'commits' });
    expect(await failure(drain(adapter.listCommits(HELLO, { ref: 'bad\nref', fields: 'graph' }, signal())))).toEqual({ kind: 'InvalidResponse', detail: 'ref_name' });
    expect(await failure(drain(adapter.listCommits({ ...HELLO, externalRepositoryId: '../1' }, { ref: 'main', fields: 'graph' }, signal())))).toEqual({
      kind: 'InvalidResponse',
      detail: 'repository_id',
    });
    expect(deps.requests).toHaveLength(0);
  });

  it('rejects unreadable or non-advancing X-Next-Page values', async () => {
    const run = (next: string): Promise<unknown> => {
      useExchanges([get('ce', '/api/v4/projects/1001/repository/commits', json([commit(SHA.a)], { 'x-next-page': next }), 'ref_name=main&per_page=100')]);
      return drain(setup().adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal()));
    };
    expect(await failure(run('two'))).toEqual({ kind: 'InvalidResponse', detail: 'pagination' });
    expect(await failure(run('1'))).toEqual({ kind: 'InvalidResponse', detail: 'pagination' });
  });

  it('never reads X-Total or X-Total-Pages: a misleading total does not stop the walk', async () => {
    const totals = { 'x-total': '1', 'x-total-pages': '1', 'x-per-page': '100', 'x-page': '1' };
    useExchanges([
      get('ce', '/api/v4/projects/1001/repository/commits', json([commit(SHA.a, { parent_ids: [SHA.b] })], { ...totals, 'x-next-page': '2' }), 'ref_name=main&per_page=100'),
      get('ce', '/api/v4/projects/1001/repository/commits', json([commit(SHA.b)], { ...totals, 'x-page': '2', 'x-next-page': '' }), 'ref_name=main&per_page=100&page=2'),
    ]);
    const { deps, adapter } = setup();
    expect((await items(adapter.listCommits(HELLO, { ref: 'main', fields: 'graph' }, signal()))).map((c) => c.sha)).toEqual([SHA.a, SHA.b]);
    expect(deps.requests).toHaveLength(2);
    // And a total that promises more pages never makes the walk read past the last one.
    useExchanges([get('ce', '/api/v4/projects/1001/repository/branches', json([{ name: 'main', commit: { id: SHA.a } }], { 'x-total': '500', 'x-total-pages': '5', 'x-next-page': '' }), 'per_page=100')]);
    const single = setup();
    expect(await items(single.adapter.listBranches(HELLO, {}, signal()))).toEqual([{ name: 'main', tipSha: SHA.a }]);
    expect(single.deps.requests).toHaveLength(1);
  });

  it('falls back to the Link page parameter when X-Next-Page is absent', async () => {
    useExchanges([
      get('ce', '/api/v4/projects/1001/repository/branches', json([{ name: 'feature/greeting', commit: { id: SHA.d } }], { link: `<${CE}/api/v4/projects/1001/repository/branches?page=2&per_page=100>; rel="next"` }), 'per_page=100'),
      get('ce', '/api/v4/projects/1001/repository/branches', json([{ name: 'main', commit: { id: SHA.a.toUpperCase() } }]), 'per_page=100&page=2'),
    ]);
    const { adapter } = setup();
    expect(await items(adapter.listBranches(HELLO, {}, signal()))).toEqual([
      { name: 'feature/greeting', tipSha: SHA.d },
      { name: 'main', tipSha: SHA.a },
    ]);
  });

  it('reads stats and details per commit; a missing commit is settled, not retried', async () => {
    useExchanges([
      get('ce', `/api/v4/projects/1001/repository/commits/${SHA.a}`, json(commit(SHA.a, { stats: { additions: 12, deletions: 3, total: 15 } })), 'stats=true'),
      get('ce', `/api/v4/projects/1001/repository/commits/${SHA.c}`, notFound, 'stats=true'),
    ]);
    const { adapter } = setup();
    const stats = await items(adapter.getCommitStats(HELLO, [SHA.a, SHA.c], signal()));
    expect(stats[0]).toEqual({
      sha: SHA.a,
      stats: { additions: available(12), deletions: available(3), changedFiles: unavailable('provider_does_not_support') },
      detail: { message: 'Add greeting', verification: unavailable('provider_does_not_support'), authorDateRaw: '2026-05-01T12:00:00.000+02:00' },
    });
    const gone = unavailable('commit_not_found', 'commit returned 404');
    expect(stats[1]).toEqual({ sha: SHA.c, stats: { additions: gone, deletions: gone, changedFiles: gone } });
    const details = await drain(adapter.getCommitDetails(HELLO, [SHA.a, SHA.c], signal()));
    expect(details[0]?.items[0]).toMatchObject({ sha: SHA.a, detail: { message: 'Add greeting' } });
    expect(details[1]).toEqual({ items: [], partial: { reason: 'commit_not_found', affected: [SHA.c] } });
  });
});

describe('listPullRequests', () => {
  it('lists the viewer merge requests newest first with created_after and filters states', async () => {
    useExchanges([
      get(
        'ce',
        '/api/v4/merge_requests',
        json([mr(9, { state: 'locked' }), mr(8, { state: 'merged', merged_at: '2026-05-03T10:00:00.000+00:00' }), mr(3, { state: 'closed', closed_at: '2026-05-04T00:00:00Z' })]),
        `scope=created_by_me&state=all&order_by=created_at&sort=desc&created_after=${RANGE.from}&per_page=100`,
      ),
    ]);
    const { adapter } = setup();
    const all = await items(adapter.listPullRequests({ scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'created_desc', createdSince: RANGE.from }, signal()));
    expect(all.map((p) => [p.number, p.state, p.originalState])).toEqual([
      [9, 'open', 'locked'],
      [8, 'merged', 'merged'],
      [3, 'closed', 'closed'],
    ]);
    expect(all[1]).toMatchObject({ repo: { externalRepositoryId: '1001', fullName: 'octo-group/hello-world' }, mergedAt: available('2026-05-03T10:00:00.000Z'), mergedAtMethod: 'native' });
    expect(all[2]?.closedAt).toEqual(available('2026-05-04T00:00:00.000Z'));
    useExchanges([
      get('ce', '/api/v4/merge_requests', json([mr(9, { state: 'locked' }), mr(8, { state: 'merged' })]), `scope=created_by_me&state=all&order_by=created_at&sort=desc&created_after=${RANGE.from}&per_page=100`),
    ]);
    const merged = await items(setup().adapter.listPullRequests({ scope: 'viewer', states: ['merged'], order: 'created_desc', createdSince: RANGE.from }, signal()));
    expect(merged.map((p) => p.number)).toEqual([8]);
    // Merged before GitLab recorded merged_at: derived later by getPullRequestMergeInfo.
    expect(merged[0]?.mergedAt).toEqual(notCollected('not_synced_yet'));
  });

  it('lists one project with the known repository reference and resumes from its cursor', async () => {
    const q = 'state=all&order_by=updated_at&sort=desc&updated_after=2026-05-01T00:00:00.000Z&per_page=100';
    useExchanges([
      get('ce', '/api/v4/projects/1001/merge_requests', json([mr(5, { references: null })], { 'x-next-page': '2' }), q),
      get('ce', '/api/v4/projects/1001/merge_requests', json([mr(4, { references: null })], { 'x-next-page': '' }), `${q}&page=2`),
    ]);
    const query: PullRequestQuery = { scope: { repo: HELLO }, states: ['open'], order: 'updated_desc', updatedSince: toInstantUtc(Date.parse('2026-05-01T00:00:00.000Z')) };
    const { adapter } = setup();
    const pages = await drain(adapter.listPullRequests(query, signal()));
    expect(pages.flatMap((p) => p.items.map((i) => [i.number, i.repo]))).toEqual([
      [5, HELLO],
      [4, HELLO],
    ]);
    useExchanges([get('ce', '/api/v4/projects/1001/merge_requests', json([mr(4, { references: null })], { 'x-next-page': '' }), `${q}&page=2`)]);
    expect((await items(setup().adapter.listPullRequests({ ...query, cursor: pages[0]!.next! }, signal()))).map((p) => p.number)).toEqual([4]);
    // The cursor is bound to its query.
    expect(await failure(drain(setup().adapter.listPullRequests({ scope: 'viewer', states: ['open'], order: 'updated_desc', cursor: pages[0]!.next! }, signal())))).toEqual({
      kind: 'InvalidResponse',
      detail: 'cursor',
    });
  });

  it('rejects a cross-project merge request without a usable reference', async () => {
    useExchanges([get('ce', '/api/v4/merge_requests', json([mr(5, { references: { full: '!5' } })]), 'scope=created_by_me&state=all&order_by=updated_at&sort=desc&per_page=100')]);
    expect(await failure(items(setup().adapter.listPullRequests({ scope: 'viewer', states: ['open'], order: 'updated_desc' }, signal())))).toEqual({
      kind: 'InvalidResponse',
      detail: 'schema:merge_request_reference',
    });
  });
});

describe('listReviewedPullRequests', () => {
  const common = `scope=all&updated_after=${RANGE.from}&updated_before=${RANGE.to}&order_by=updated_at&sort=desc`;
  const reviewerPage = get(
    'ee',
    '/api/v4/merge_requests',
    json([mr(12, { author: user(4002), reviewers: [user(4001)] }), mr(13, { author: user(4001), reviewers: [user(4001)] })]),
    `${common}&reviewer_id=4001&per_page=100`,
  );
  const approverPage = get(
    'ee',
    '/api/v4/merge_requests',
    json([mr(12, { author: user(4002), reviewers: [user(4001)] }), mr(5, { author: user(4003), reviewers: [user(4004)] }), mr(6, { author: user(4001) })]),
    `${common}&approved_by_ids[]=4001&per_page=100`,
  );

  it('EE: reviewer phase, then the approver phase without duplicates or own merge requests', async () => {
    useExchanges([reviewerPage, get('ee', '/api/v4/metadata', metadata('17.6.1-ee', true)), approverPage]);
    const { adapter } = setup('ee');
    const pages = await drain(adapter.listReviewedPullRequests({ ...RANGE }, signal()));
    expect(pages.map((p) => p.items.map((i: PullRequestDTO) => i.number))).toEqual([[12], [5]]);
    expect(pages[0]?.next).toBeDefined();
    expect(pages[1]?.next).toBeUndefined();
    // Resuming at the approver phase sends only the approver request.
    useExchanges([get('ee', '/api/v4/metadata', metadata('17.6.1-ee', true)), approverPage]);
    const resumed = setup('ee');
    expect((await items(resumed.adapter.listReviewedPullRequests({ ...RANGE, cursor: pages[0]!.next! }, signal()))).map((p) => p.number)).toEqual([5]);
    expect(paths(resumed.deps).filter((p) => p.includes('merge_requests'))).toEqual([`/api/v4/merge_requests?${common}&approved_by_ids[]=4001&per_page=100`]);
  });

  it('EE: a resume inside the reviewer phase continues into the approver phase', async () => {
    const reviewerPage2 = get('ee', '/api/v4/merge_requests', json([mr(14, { author: user(4003), reviewers: [user(4001)] })], { 'x-next-page': '' }), `${common}&reviewer_id=4001&per_page=100&page=2`);
    useExchanges([
      get('ee', '/api/v4/merge_requests', json([mr(12, { author: user(4002), reviewers: [user(4001)] })], { 'x-next-page': '2' }), `${common}&reviewer_id=4001&per_page=100`),
      reviewerPage2,
      get('ee', '/api/v4/metadata', metadata('17.6.1-ee', true)),
      approverPage,
    ]);
    const first = await drain(setup('ee').adapter.listReviewedPullRequests({ ...RANGE }, signal()));
    expect(first.map((p) => p.items.map((i) => i.number))).toEqual([[12], [14], [5]]);
    useExchanges([reviewerPage2, get('ee', '/api/v4/metadata', metadata('17.6.1-ee', true)), approverPage]);
    const resumed = setup('ee');
    const pages = await drain(resumed.adapter.listReviewedPullRequests({ ...RANGE, cursor: first[0]!.next! }, signal()));
    expect(pages.map((p) => p.items.map((i) => i.number))).toEqual([[14], [5]]);
    expect(paths(resumed.deps).filter((p) => p.includes('merge_requests'))).toEqual([
      `/api/v4/merge_requests?${common}&reviewer_id=4001&per_page=100&page=2`,
      `/api/v4/merge_requests?${common}&approved_by_ids[]=4001&per_page=100`,
    ]);
  });

  it('CE: reviewer phase only (CE ignores approved_by_ids)', async () => {
    useExchanges([
      get('ce', '/api/v4/merge_requests', json([mr(12, { author: user(4002), reviewers: [user(4001)] })]), `${common}&reviewer_id=4001&per_page=100`),
      get('ce', '/api/v4/metadata', metadata('17.6.1', false)),
    ]);
    const { deps, adapter } = setup('ce');
    const pages = await drain(adapter.listReviewedPullRequests({ ...RANGE }, signal()));
    expect(pages).toHaveLength(1);
    expect(pages[0]?.next).toBeUndefined();
    expect(paths(deps).some((p) => p.includes('approved_by_ids'))).toBe(false);
  });

  it('needs the viewer id of the connection', async () => {
    useExchanges([]);
    expect(await failure(drain(setup('ee', patCredentials(), null).adapter.listReviewedPullRequests({ ...RANGE }, signal())))).toEqual({
      kind: 'Unsupported',
      capability: 'reviews',
    });
  });
});

describe('getPullRequestMergeInfo', () => {
  const mrUrl = '/api/v4/projects/1001/merge_requests/7';

  it('uses merged_at, else the merge or squash commit date, else unavailable; not merged is null', async () => {
    const run = async (body: Record<string, unknown>, extra: Parameters<typeof useExchanges>[0] = []): Promise<unknown> => {
      useExchanges([get('ce', mrUrl, json(body)), ...extra]);
      return setup().adapter.getPullRequestMergeInfo(MR7, signal());
    };
    expect(await run(mr(7, { state: 'merged', merged_at: '2026-05-20T12:00:00.123456Z' }))).toEqual({ mergedAt: available('2026-05-20T12:00:00.123Z'), mergedAtMethod: 'native' });
    expect(await run(mr(7, { state: 'opened' }))).toEqual({ mergedAt: available(null) });
    expect(await run(mr(7, { state: 'merged', merge_commit_sha: SHA.e }), [get('ce', `/api/v4/projects/1001/repository/commits/${SHA.e}`, json(commit(SHA.e)))])).toEqual({
      mergedAt: available('2026-05-01T10:30:00.000Z'),
      mergedAtMethod: 'merge_commit_date',
    });
    expect(await run(mr(7, { state: 'merged', squash_commit_sha: SHA.f }), [get('ce', `/api/v4/projects/1001/repository/commits/${SHA.f}`, json(commit(SHA.f, { committed_date: null })))])).toEqual({
      mergedAt: available('2026-05-01T10:00:00.000Z'),
      mergedAtMethod: 'merge_commit_date',
    });
    expect(await run(mr(7, { state: 'merged' }))).toEqual({ mergedAt: unavailable('provider_does_not_support') });
  });

  it('validates the merge request number before sending', async () => {
    useExchanges([]);
    const { deps, adapter } = setup();
    expect(await failure(adapter.getPullRequestMergeInfo({ ...MR7, number: -1 }, signal()))).toEqual({ kind: 'InvalidResponse', detail: 'merge_request_iid' });
    expect(deps.requests).toHaveLength(0);
  });
});

describe('reviews and comments', () => {
  const ref = (u: number): Record<string, unknown> => ({ provider: 'gitlab', instanceBaseUrl: ROOT.ee, externalUserId: String(u), username: `octocat-${u - 4000}` });

  it('EE: approvals dated by approved_at or the approval system note, then reviewer states', async () => {
    useFixtures('ee/happy');
    const { adapter } = setup('ee');
    const reviews = await items(adapter.listReviews(MR7, signal()));
    expect(reviews).toMatchObject([
      { reviewer: ref(4002), state: 'approved', eventDate: available('2026-05-21T09:00:00.000Z') },
      { reviewer: ref(4003), state: 'approved', eventDate: available('2026-05-21T10:00:00.000Z') },
      { reviewer: ref(4002), state: 'reviewed', eventDate: unavailable('provider_does_not_support') },
      { reviewer: ref(4003), state: 'changes_requested', eventDate: unavailable('provider_does_not_support') },
    ]);
    expect(reviews).toHaveLength(4);
  });

  it('CE: approvals answer 404, reviewer states remain and no discussion is read', async () => {
    useFixtures('ce/happy');
    const { deps, adapter } = setup('ce');
    const reviews = await items(adapter.listReviews(MR7, signal()));
    expect(reviews.map((r) => r.state)).toEqual(['reviewed', 'changes_requested']);
    expect(paths(deps).some((p) => p.includes('/discussions'))).toBe(false);
  });

  it('an approval without a date or a matching note has an unavailable date', async () => {
    useExchanges([
      get('ce', '/api/v4/projects/1001/merge_requests/7/approvals', json({ approved_by: [{ user: user(4002), approved_at: null }] })),
      get('ce', '/api/v4/projects/1001/merge_requests/7/discussions', json([{ notes: [{ id: 1, system: true, author: user(4003), created_at: '2026-05-21T10:00:00Z', body: 'approved this merge request' }] }]), 'per_page=100'),
      get('ce', '/api/v4/projects/1001/merge_requests/7/reviewers', notFound),
    ]);
    expect(await items(setup().adapter.listReviews(MR7, signal()))).toMatchObject([{ state: 'approved', eventDate: unavailable('provider_does_not_support') }]);
  });

  it('lists non-system notes as inline or general comments without their bodies', async () => {
    useFixtures('ee/happy');
    const comments = await items(setup('ee').adapter.listReviewComments(MR7, signal()));
    expect(comments.map((c) => [c.externalId, c.kind])).toEqual([
      ['9001', 'inline'],
      ['9003', 'general'],
    ]);
    expect(JSON.stringify(comments)).not.toMatch(/"body"/);
  });
});

describe('languages, calendar, merge request commits', () => {
  it('reports languages as percentages and the calendar as unavailable without a request', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/languages', json({ TypeScript: 81.5, Shell: 18.5, ' ': 0 }))]);
    const { deps, adapter } = setup();
    expect(await adapter.getLanguages(HELLO, signal())).toEqual(
      available([
        { language: 'TypeScript', kind: 'percentage', value: 81.5 },
        { language: 'Shell', kind: 'percentage', value: 18.5 },
      ]),
    );
    expect(await adapter.getContributionCalendar({ ...RANGE }, signal())).toEqual(unavailable('provider_does_not_support'));
    expect(deps.requests).toHaveLength(1);
  });

  it('lists merge request commit shas', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/merge_requests/7/commits', json([{ id: SHA.a }, { id: SHA.b }]), 'per_page=100')]);
    expect(await items(setup().adapter.listPullRequestCommits(MR7, {}, signal()))).toEqual([SHA.a, SHA.b]);
  });
});

describe('listContributedRepositories', () => {
  it('merges push events and authored merge requests, resolves projects and reports lost access', async () => {
    useExchanges([
      get(
        'ce',
        '/api/v4/events',
        json([{ project_id: 1001 }, { project_id: 1050 }, { project_id: 1001 }, { project_id: 1099 }, { project_id: null }]),
        'action=pushed&after=2025-05-31&before=2026-06-02&sort=asc&per_page=100',
      ),
      get(
        'ce',
        '/api/v4/merge_requests',
        json([mr(7), mr(3, { project_id: 1002, references: { full: 'octocat/notes!3' } }), mr(9, { project_id: 1098, references: { full: 'gone/project!9' } })]),
        `scope=created_by_me&state=all&created_after=${RANGE.from}&created_before=${RANGE.to}&per_page=100`,
      ),
      get('ce', '/api/v4/projects/1001', json(project(1001, 'octo-group/hello-world'))),
      get('ce', '/api/v4/projects/1050', json(project(1050, 'other-group/upstream', 'internal'))),
      get('ce', '/api/v4/projects/1099', notFound),
      get('ce', '/api/v4/projects/1002', json(project(1002, 'octocat/notes', 'public', 'user'))),
      get('ce', '/api/v4/projects/1098', json({ message: '403 Forbidden' }, {}, 403)),
    ]);
    const { adapter } = setup();
    const pages = await drain(adapter.listContributedRepositories({ ...RANGE }, signal()));
    expect(pages).toEqual([
      {
        items: [
          { fullName: 'octo-group/hello-world', externalRepositoryId: '1001', isPrivate: true, source: 'contributions' },
          { fullName: 'other-group/upstream', externalRepositoryId: '1050', isPrivate: true, source: 'contributions' },
          { fullName: 'octocat/notes', externalRepositoryId: '1002', isPrivate: false, source: 'pr_search' },
        ],
        partial: { reason: 'access_lost', affected: ['1099', '1098'] },
      },
    ]);
    // Resolved projects feed getRepository without another request.
    expect((await adapter.getRepository('other-group/upstream', signal())).visibility).toBe('internal');
  });
});

describe('resolveCapabilities', () => {
  it('EE reports the static capabilities; the probe runs once per adapter', async () => {
    useExchanges([get('ee', '/api/v4/metadata', metadata('17.6.1-ee', true))]);
    const { deps, adapter } = setup('ee');
    const caps = await adapter.resolveCapabilities(signal());
    expect(caps.states).toEqual(STATIC_CAPABILITIES);
    expect(caps.resolvedAt).toBe('2026-06-01T00:00:00.000Z');
    // The commit walk is neither author-filtered server-side nor capped by default (contract 1.2.0 semantics).
    expect(caps.semantics).toEqual({ commitDateKind: 'author', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'percentage', branchExclude: false });
    expect(caps.semantics).not.toHaveProperty('authorFilteredWalk');
    expect(caps.semantics).not.toHaveProperty('walkCostCap');
    await adapter.resolveCapabilities(signal());
    expect(deps.requests).toHaveLength(1);
  });

  it('CE reports reviews as partial', async () => {
    useExchanges([get('ce', '/api/v4/metadata', metadata('17.6.1', false))]);
    const caps = await setup('ce').adapter.resolveCapabilities(signal());
    expect(caps.states['reviews']).toEqual(CE_REVIEWS);
    expect({ ...caps.states, reviews: STATIC_CAPABILITIES['reviews'] }).toEqual(STATIC_CAPABILITIES);
  });

  it('an instance older than 16.0 reports every capability unavailable', async () => {
    useExchanges([get('ce', '/api/v4/metadata', metadata('15.11.13', false))]);
    const caps = await setup('ce').adapter.resolveCapabilities(signal());
    for (const [key, state] of Object.entries(caps.states)) {
      expect(state, key).toEqual({ support: 'unavailable', reason: 'instance_version_too_old', display: { label: STATIC_CAPABILITIES[key]?.display.label, caveat: 'GitLab 16.0 or newer is required' } });
    }
  });

  it('detects EE from an 18.x metadata response, with or without the enterprise flag', async () => {
    for (const body of [{ version: '18.2.1-ee', revision: 'abc', enterprise: true }, { version: '18.2.1-ee', revision: 'abc' }]) {
      useExchanges([get('ce', '/api/v4/metadata', json(body))]);
      const { deps, adapter } = setup('ce');
      expect(await adapter.instance(signal())).toMatchObject({ edition: 'ee', tooOld: false, version: { major: 18, minor: 2, patch: 1 }, versionRaw: '18.2.1-ee' });
      expect((await adapter.resolveCapabilities(signal())).states).toEqual(STATIC_CAPABILITIES);
      expect(paths(deps)).toEqual([`${API}/metadata`]);
    }
    // An 18.x CE instance stays CE.
    useExchanges([get('ce', '/api/v4/metadata', metadata('18.2.1', false))]);
    expect((await setup('ce').adapter.resolveCapabilities(signal())).states['reviews']).toEqual(CE_REVIEWS);
  });

  it('falls back to /version when /metadata is missing, detecting EE from the suffix', async () => {
    useExchanges([get('ce', '/api/v4/metadata', notFound), get('ce', '/api/v4/version', json({ version: '16.11.2-ee', revision: 'abc' }))]);
    expect((await setup('ce').adapter.resolveCapabilities(signal())).states['reviews']).toEqual(STATIC_CAPABILITIES['reviews']);
  });

  it('retries a failed probe on the next call', async () => {
    useExchanges([get('ce', '/api/v4/metadata', json({ message: '403 Forbidden' }, {}, 403)), get('ce', '/api/v4/metadata', metadata('17.6.1', false))]);
    const { adapter } = setup('ce');
    expect(await failure(adapter.resolveCapabilities(signal()))).toEqual({ kind: 'Forbidden', cause: 'unknown' });
    expect((await adapter.resolveCapabilities(signal())).states['reviews']).toEqual(CE_REVIEWS);
  });
});

describe('transport', () => {
  it('refreshes an OAuth credential once on 401 and retries', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/languages', json({ message: '401 Unauthorized' }, {}, 401)), get('ce', '/api/v4/projects/1001/languages', json({ Go: 100 }))]);
    const { deps, adapter } = setup('ce', oauthCredentials());
    expect(await adapter.getLanguages(HELLO, signal())).toEqual(available([{ language: 'Go', kind: 'percentage', value: 100 }]));
    expect(deps.requests).toHaveLength(2);
  });

  it('a second 401 is final, and a PAT 401 is final at once', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/languages', json({ message: '401 Unauthorized' }, {}, 401))]);
    const oauth = setup('ce', oauthCredentials());
    expect(await failure(oauth.adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
    expect(oauth.deps.requests).toHaveLength(2);
    const pat = setup('ce');
    expect(await failure(pat.adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'AuthExpired', refreshable: false });
    expect(pat.deps.requests).toHaveLength(1);
  });

  it('maps 429 with Retry-After and 404 by resource', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/languages', json({ message: 'Retry later' }, { 'retry-after': '7' }, 429)), get('ce', '/api/v4/projects/1001/merge_requests/7', notFound)]);
    const { adapter } = setup();
    expect(await failure(adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'RateLimited', scope: 'primary', retryAfterMs: 7000 });
    expect(await failure(adapter.getPullRequestMergeInfo(prRef(7), signal()))).toEqual({ kind: 'NotFound', resource: 'pull_request' });
  });

  it('maps a 429 without Retry-After from RateLimit-Reset, then from RateLimit-ResetTime (P7-V4)', async () => {
    const limited = (headers: Record<string, string>) => get('ce', '/api/v4/projects/1001/languages', json({ message: 'Retry later' }, headers, 429));
    // The test clock reads 2026-06-01T00:00:00Z (epoch 1780272000).
    useExchanges([
      limited({ 'retry-after': 'soon', 'ratelimit-reset': '1780272090', 'ratelimit-resettime': 'Mon, 01 Jun 2026 00:05:00 GMT' }),
      limited({ 'ratelimit-reset': 'later', 'ratelimit-resettime': 'Mon, 01 Jun 2026 00:05:00 GMT' }),
    ]);
    // A fresh adapter (and clock) per case: the first 429 makes the governor wait out its delay before the next request.
    expect(await failure(setup().adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'RateLimited', scope: 'primary', retryAfterMs: 90_000 });
    expect(await failure(setup().adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'RateLimited', scope: 'primary', retryAfterMs: 300_000 });
  });

  it('rejects a body that does not match the schema without echoing it', async () => {
    useExchanges([get('ce', '/api/v4/projects/1001/languages', json(['TypeScript']))]);
    expect(await failure(setup().adapter.getLanguages(HELLO, signal()))).toEqual({ kind: 'InvalidResponse', detail: 'schema:languages' });
  });
});
