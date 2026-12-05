import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, pullRequest, repo, sha, type Harness } from '../test-support/harness.js';

let h: Harness;
const MSG = 'fix(api)!: x\n\nCo-authored-by: A <a@example.test>';
afterEach(() => h.close());

const TABLES = [
  'repo_seen_sha',
  'commit_observation',
  'canonical_commit',
  'commit_attribution',
  'repository',
  'coverage_item',
  'sync_checkpoint',
  'sync_issue',
];
const n = (x: Harness, sql: string) => (x.handle.sqlite.prepare(sql).get() as { n: number }).n;

function graphHarness(): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      [
        'r1',
        {
          branches: [
            { name: 'feat', tipSha: sha(4) },
            { name: 'main', tipSha: sha(3) },
          ],
          commits: [
            commit(1, [], 'ext-k1'),
            commit(2, [1], 'someone-else'),
            commit(3, [2], 'ext-k1', MSG),
            commit(4, [2], 'ext-k1'),
          ],
        },
      ],
    ]),
  });
  x.addConnection('k1');
  return x;
}

async function sync(x: Harness): Promise<void> {
  const e = x.newEngine();
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  await e.stop();
}

describe('repo.commits', () => {
  it('walks every branch, keeps reachability, observes and attributes only the developer commits', async () => {
    h = graphHarness();
    await sync(h);
    expect(n(h, 'SELECT COUNT(*) AS n FROM repo_seen_sha WHERE closed = 1 AND reachable = 1')).toBe(4);
    const onMain = h.handle.sqlite
      .prepare('SELECT sha FROM repo_seen_sha WHERE on_default_branch = 1 ORDER BY sha')
      .all() as Array<{ sha: string }>;
    expect(onMain.map((r) => r.sha)).toEqual([sha(1), sha(2), sha(3)]);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_observation')).toBe(3);
    expect(n(h, "SELECT COUNT(*) AS n FROM commit_attribution WHERE attribution_path = 'provider_account'")).toBe(3);
    expect(n(h, 'SELECT COUNT(*) AS n FROM canonical_commit WHERE is_merge = 0')).toBe(3);
    const obs = h.handle.sqlite
      .prepare(
        'SELECT message_mode, message_len, conventional_type, co_authors_json FROM commit_observation WHERE sha = ?',
      )
      .get(sha(3));
    expect(obs).toEqual({
      message_mode: 'not_collected',
      message_len: MSG.length,
      conventional_type: 'fix',
      co_authors_json: '["a@example.test"]',
    });
  });

  it('default settings leave zero commit_observation rows with message_text', async () => {
    h = graphHarness();
    await sync(h);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_observation')).toBeGreaterThan(0);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_observation WHERE message_text IS NOT NULL')).toBe(0);
  });

  it('run-twice leaves identical row counts across the sync tables', async () => {
    h = graphHarness();
    await sync(h);
    const first = Object.fromEntries(TABLES.map((t) => [t, n(h, `SELECT COUNT(*) AS n FROM ${t}`)]));
    await sync(h);
    expect(Object.fromEntries(TABLES.map((t) => [t, n(h, `SELECT COUNT(*) AS n FROM ${t}`)]))).toEqual(first);
  });

  it('a repository answering NotFound becomes lost, raises access_lost and shows as unreachable coverage', async () => {
    h = graphHarness();
    h.script.notFound = new Set(['r1']);
    await sync(h);
    expect(h.handle.sqlite.prepare('SELECT access_state FROM repository').get()).toEqual({ access_state: 'lost' });
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'access_lost' AND resolved_at IS NULL")).toBe(1);
    // §12.7: a lost repository is repository state plus an issue, not a failed item; the job and the run stay clean.
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'repo.commits' AND state <> 'succeeded'")).toBe(0);
    expect(h.handle.sqlite.prepare('SELECT outcome FROM sync_run').all()).toEqual([{ outcome: 'ok' }]);
    const e = h.newEngine();
    expect(e.coverage('k1').unreachable).toEqual([
      {
        fullName: 'octocat/repo-1',
        reason: 'not_found_or_no_access',
        source: 'membership',
      },
    ]);
  });

  it('asks the provider for branch names, never a SHA as CommitQuery.ref (P2-C1)', async () => {
    h = graphHarness();
    const refs: string[] = [];
    h.script.beforeCommitsPage = (info) => {
      refs.push(info.ref);
    };
    await sync(h);
    expect(new Set(refs)).toEqual(new Set(['feat', 'main']));
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE resolved_at IS NULL")).toBe(0);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_attribution')).toBe(3);
  });

  it('a partial branch listing never clears reachable and leaves the run partial (P2-C2)', async () => {
    h = graphHarness();
    await sync(h);
    const reach = (s: number) => h.handle.sqlite.prepare('SELECT reachable FROM repo_seen_sha WHERE sha = ?').get(sha(s));
    expect(reach(4)).toEqual({ reachable: 1 });
    const g = h.script.graphs?.get('r1');
    if (g === undefined) throw new Error('graph missing');
    g.branches = [...g.branches].reverse(); // main first: the cut-short listing returns main only
    h.script.partialBranches = new Set(['r1']);
    await sync(h);
    expect(reach(4)).toEqual({ reachable: 1 });
    expect(
      n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'partial_listing' AND stream = 'branches' AND resolved_at IS NULL"),
    ).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_run WHERE outcome = 'partial'")).toBe(1);
    // A complete listing without feat clears it and resolves the issue.
    delete h.script.partialBranches;
    g.branches = g.branches.filter((b) => b.name === 'main');
    await sync(h);
    expect(reach(4)).toEqual({ reachable: 0 });
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'partial_listing' AND resolved_at IS NULL")).toBe(0);
  });

  it('a stored private repository that later answers 404 is kept, marked lost and listed unreachable (EC12)', async () => {
    h = graphHarness();
    h.script.repos = [repo(1, { visibility: 'private' })];
    await sync(h);
    expect(h.handle.sqlite.prepare('SELECT visibility FROM canonical_repository').get()).toEqual({ visibility: 'private' });
    const stored = n(h, 'SELECT COUNT(*) AS n FROM commit_attribution');
    expect(stored).toBe(3);
    h.script.notFound = new Set(['r1']);
    await sync(h);
    expect(h.handle.sqlite.prepare('SELECT access_state FROM repository').get()).toEqual({ access_state: 'lost' });
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'access_lost' AND resolved_at IS NULL")).toBe(1);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_attribution')).toBe(stored);
    expect(h.newEngine().coverage('k1').unreachable).toEqual([
      { fullName: 'octocat/repo-1', reason: 'not_found_or_no_access', source: 'membership' },
    ]);
    // Access comes back: the same repository is accessible again and the issue resolves.
    delete h.script.notFound;
    await sync(h);
    expect(h.handle.sqlite.prepare('SELECT access_state FROM repository').get()).toEqual({ access_state: 'accessible' });
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'access_lost' AND resolved_at IS NULL")).toBe(0);
  });
});

describe('contributed repositories outside memberships (P2-C3, report Decision 1)', () => {
  const upstream = repo(9, {
    fullName: 'octo-org/upstream',
    name: 'upstream',
    owner: { externalOwnerId: 'o2', kind: 'organization', login: 'octo-org' },
  });

  function contributedHarness(): Harness {
    const x = graphHarness();
    x.script.graphs?.set('r9', {
      branches: [{ name: 'main', tipSha: sha(23) }],
      commits: [commit(21, [], 'ext-k1'), commit(22, [21], 'someone-else'), commit(23, [22], 'ext-k1')],
    });
    x.script.contributed = {
      items: [
        { fullName: 'OctoCat/Repo-1', isPrivate: null, source: 'pr_search' },
        { fullName: 'octo-org/upstream', externalRepositoryId: 'r9', isPrivate: false, source: 'contributions' },
        { fullName: 'octo-org/gone', isPrivate: null, source: 'pr_search' },
        { fullName: 'octo-org/sso-locked', externalRepositoryId: 'r8', isPrivate: true, source: 'contributions' },
      ],
      outside: [upstream],
      forbidden: new Set(['octo-org/sso-locked']),
    };
    // A pull request in the contributed repository: before discovery it was only counted as untracked.
    x.script.prs = [pullRequest(1, 9, 'ext-k1', 10, { repo: { externalRepositoryId: 'r9', fullName: 'octo-org/upstream' } })];
    return x;
  }

  it('discovers, syncs and reports them with their real source; unreadable ones degrade to coverage rows', async () => {
    h = contributedHarness();
    await sync(h);
    const calls = h.script.contributedCalls ?? [];
    expect(calls[0]).toMatch(/^list \d{4}-\d\d-\d\dT.*\.\.\d{4}-\d\d-\d\dT/);
    // A membership repository matched by name (case-insensitively) is not read again; it gains the source.
    expect(calls.slice(1)).toEqual(['get octo-org/upstream', 'get octo-org/gone', 'get octo-org/sso-locked']);
    const sources = h.handle.sqlite
      .prepare('SELECT full_name, source_json FROM repository ORDER BY full_name')
      .all() as Array<{ full_name: string; source_json: string }>;
    expect(sources).toEqual([
      { full_name: 'octo-org/upstream', source_json: '["contributions"]' },
      { full_name: 'octocat/repo-1', source_json: '["membership","pr_search"]' },
    ]);
    // The contributed repository is walked like any other: two of its three commits are the developer's.
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_attribution')).toBe(5);
    const report = h.newEngine().coverage('k1');
    expect(report.reachableCount).toBe(2);
    expect([...report.unreachable].sort((a, b) => a.fullName.localeCompare(b.fullName))).toEqual([
      { fullName: 'octo-org/gone', reason: 'not_found_or_no_access', source: 'pr_search' },
      { fullName: 'octo-org/sso-locked', reason: 'sso_required', source: 'contributions' },
    ]);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'contributed_repository_unavailable' AND resolved_at IS NULL")).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_run WHERE outcome = 'partial'")).toBe(1);
    expect(n(h, 'SELECT COUNT(*) AS n FROM pull_request')).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'pr_repository_not_tracked'")).toBe(0);

    // The next sync reads only what is still unknown; a contributed repository that is lost keeps its source.
    h.script.contributedCalls = [];
    h.script.notFound = new Set(['r9']);
    await sync(h);
    expect(h.script.contributedCalls.slice(1)).toEqual(['get octo-org/gone', 'get octo-org/sso-locked']);
    expect(h.newEngine().coverage('k1').unreachable).toContainEqual({
      fullName: 'octo-org/upstream',
      reason: 'not_found_or_no_access',
      source: 'contributions',
    });
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_attribution')).toBe(5);
    expect(h.handle.sqlite.prepare("SELECT access_state FROM repository WHERE full_name = 'octo-org/upstream'").get()).toEqual({
      access_state: 'lost',
    });

    // Access comes back: the lost contributed-only repository is read again and becomes accessible.
    h.script.contributedCalls = [];
    delete h.script.notFound;
    await sync(h);
    expect(h.script.contributedCalls).toContain('get octo-org/upstream');
    expect(h.handle.sqlite.prepare("SELECT access_state FROM repository WHERE full_name = 'octo-org/upstream'").get()).toEqual({
      access_state: 'accessible',
    });
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'access_lost' AND resolved_at IS NULL")).toBe(0);
  });

  it('a contributed listing that fails for a lasting reason costs only the contributed repositories', async () => {
    h = contributedHarness();
    if (h.script.contributed) h.script.contributed.listFails = { kind: 'InvalidResponse', detail: 'search_repository_url' };
    await sync(h);
    expect(n(h, 'SELECT COUNT(*) AS n FROM repository')).toBe(1);
    expect(n(h, 'SELECT COUNT(*) AS n FROM commit_attribution')).toBe(3);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'contributed_listing_failed' AND resolved_at IS NULL")).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_run WHERE outcome = 'partial'")).toBe(1);
  });

  it('a partial contributed listing marks the run partial without failing discovery', async () => {
    h = contributedHarness();
    if (h.script.contributed) h.script.contributed.partial = true;
    await sync(h);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE stream = 'contributed_repositories' AND code = 'partial_listing'")).toBe(1);
    expect(n(h, 'SELECT COUNT(*) AS n FROM repository')).toBe(2);
    // A clean pass resolves the stream's issues.
    if (h.script.contributed) {
      h.script.contributed.partial = false;
      h.script.contributed.items = h.script.contributed.items.slice(0, 2);
    }
    await sync(h);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE stream = 'contributed_repositories' AND resolved_at IS NULL")).toBe(0);
  });
});
