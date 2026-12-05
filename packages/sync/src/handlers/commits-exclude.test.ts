// §12.4 step 3 (rev4): per-branch walks exclude the default branch where the provider supports it, and fall back to
// an include-only re-walk when the excluded stream ends with pending SHAs. Synthetic data only.
import { ProviderFailure, type CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const OLD = '2020-03-01T00:00:00.000Z';
const EXCLUDE_CAPS = { semantics: { branchExclude: true } };

/** A commit whose dates lie before rangeStart − 30 d. */
function oldCommit(n: number, parents: number[]): CommitDTO {
  const c = commit(n, parents, 'ext-k1');
  return {
    ...c,
    authorDate: { status: 'available', value: OLD },
    committerDate: { status: 'available', value: OLD },
    providerDate: OLD,
  } as CommitDTO;
}

/** main: 1 ← 2 ← 3 ← 4 (old) ← 5 ← 6 (new). With K = 2 main's walk closes 6, 5, 4 and the boundary 3. */
const MAIN_HISTORY = [oldCommit(1, []), oldCommit(2, [1]), oldCommit(3, [2]), oldCommit(4, [3]), commit(5, [4], 'ext-k1'), commit(6, [5], 'ext-k1')];

function setup(branches: Array<{ name: string; tip: number }>, extra: CommitDTO[], caps: unknown = EXCLUDE_CAPS): Harness {
  const x = createHarness(
    {
      repos: [repo(1)],
      capabilities: caps,
      commitQueries: [],
      graphs: new Map([
        [
          'r1',
          {
            branches: branches.map((b) => ({ name: b.name, tipSha: sha(b.tip) })),
            commits: [...MAIN_HISTORY, ...extra],
          },
        ],
      ]),
    },
    { commitWalk: { boundaryK: 2 } },
  );
  x.addConnection('k1');
  return x;
}

async function run(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const graphQueries = (x: Harness, ref: string) =>
  (x.script.commitQueries ?? []).filter((q) => q.ref === ref && q.fields === 'graph');

function checkpoint(x: Harness, stream: string) {
  return x.handle.sqlite
    .prepare(
      'SELECT walk_mode, cursor, status, restart_count, incomplete_runs FROM sync_checkpoint WHERE stream = ? AND repository_id IS NOT NULL',
    )
    .get(stream) as
    | { walk_mode: string | null; cursor: string | null; status: string; restart_count: number; incomplete_runs: number }
    | undefined;
}

const openIssues = (x: Harness, code: string) =>
  (x.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_issue WHERE code = ? AND resolved_at IS NULL').get(code) as {
    n: number;
  }).n;

const closedShas = (x: Harness) =>
  new Set(
    (x.handle.sqlite.prepare('SELECT sha FROM repo_seen_sha WHERE closed = 1').all() as Array<{ sha: string }>).map(
      (r) => r.sha,
    ),
  );

describe('repo.commits with branch exclude (§12.4 step 3)', () => {
  it('a branch forked above main boundary completes on its excluded stream alone', async () => {
    h = setup(
      [
        { name: 'main', tip: 6 },
        { name: 'feat', tip: 7 },
      ],
      [commit(7, [6], 'ext-k1')],
    );
    await run(h);
    expect(graphQueries(h, 'main')).toEqual([{ ref: 'main', fields: 'graph' }]);
    expect(graphQueries(h, 'feat')).toEqual([{ ref: 'feat', fields: 'graph', exclude: ['main'] }]);
    expect(checkpoint(h, 'commits@main')?.walk_mode).toBe('default');
    expect(checkpoint(h, 'commits@feat')).toMatchObject({ walk_mode: 'excluded', status: 'idle', cursor: null });
    expect(openIssues(h, 'missing_parent')).toBe(0);
    expect(closedShas(h)).toEqual(new Set([sha(3), sha(4), sha(5), sha(6), sha(7)]));
  });

  it('case A: a tip below main boundary gives an empty excluded stream and one include-only re-walk', async () => {
    h = setup(
      [
        { name: 'main', tip: 6 },
        { name: 'old', tip: 2 },
      ],
      [],
    );
    await run(h);
    expect(graphQueries(h, 'old')).toEqual([
      { ref: 'old', fields: 'graph', exclude: ['main'] },
      { ref: 'old', fields: 'graph' },
    ]);
    expect(checkpoint(h, 'commits@old')).toMatchObject({ walk_mode: 'include_only', status: 'idle', cursor: null });
    expect(openIssues(h, 'missing_parent')).toBe(0);
    expect(closedShas(h)).toEqual(new Set([sha(1), sha(2), sha(3), sha(4), sha(5), sha(6)]));
    // The re-walk's completion closed the rows: the next run needs no request for the branch.
    await run(h);
    expect(graphQueries(h, 'old')).toHaveLength(2);
  });

  it('case B: a branch forked below main boundary re-walks include-only; an interrupted re-walk resumes as the re-walk', async () => {
    // fork: 2 ← 8 ← 9 ← 10 (new), forked below main's boundary 3.
    h = setup(
      [
        { name: 'main', tip: 6 },
        { name: 'fork', tip: 10 },
      ],
      [commit(8, [2], 'ext-k1'), commit(9, [8], 'ext-k1'), commit(10, [9], 'ext-k1')],
    );
    let failOnce = true;
    h.script.beforeCommitsPage = (info) => {
      const last = h.script.commitQueries?.at(-1);
      if (!failOnce || info.ref !== 'fork' || info.fields !== 'graph' || last?.exclude !== undefined || info.page !== 1) return;
      failOnce = false;
      throw new ProviderFailure({ kind: 'Forbidden', cause: 'org_policy' });
    };
    await run(h);
    expect(graphQueries(h, 'fork')).toEqual([
      { ref: 'fork', fields: 'graph', exclude: ['main'] },
      { ref: 'fork', fields: 'graph' },
    ]);
    expect(checkpoint(h, 'commits@fork')).toMatchObject({
      walk_mode: 'include_only',
      status: 'in_progress',
      cursor: '2',
      incomplete_runs: 1,
    });
    await run(h);
    // The next run resumes the include-only re-walk from its cursor, not the excluded stream.
    expect(graphQueries(h, 'fork').slice(2)).toEqual([{ ref: 'fork', fields: 'graph', cursor: '2' }]);
    expect(checkpoint(h, 'commits@fork')).toMatchObject({
      walk_mode: 'include_only',
      status: 'idle',
      cursor: null,
      incomplete_runs: 0,
    });
    expect(openIssues(h, 'missing_parent')).toBe(0);
    expect(closedShas(h)).toEqual(new Set([1, 2, 3, 4, 5, 6, 8, 9, 10].map(sha)));
  });

  it('without the branchExclude semantics every walk is a plain branch walk', async () => {
    h = setup(
      [
        { name: 'main', tip: 6 },
        { name: 'old', tip: 2 },
      ],
      [],
      {},
    );
    await run(h);
    expect(graphQueries(h, 'old')).toEqual([{ ref: 'old', fields: 'graph' }]);
    expect(checkpoint(h, 'commits@old')).toMatchObject({ walk_mode: 'default', status: 'idle' });
  });
});
