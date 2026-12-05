// §12.4 checkpoint rules: a process killed after page 1 of a 3-page branch walk resumes on a new engine over the
// same database and ends in the state of an uninterrupted sync. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const x of harnesses.splice(0)) {
    await x.engine.stop();
    x.close();
  }
});

/** main: six commits (three pages of two), a third of them by someone else; feat forks from commit 4. */
function setup(): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      [
        'r1',
        {
          branches: [
            { name: 'main', tipSha: sha(6) },
            { name: 'feat', tipSha: sha(7) },
          ],
          commits: [
            ...[1, 2, 3, 4, 5, 6].map((n) => commit(n, n === 1 ? [] : [n - 1], n % 3 === 0 ? 'someone-else' : 'ext-k1')),
            commit(7, [4], 'ext-k1'),
          ],
        },
      ],
    ]),
  });
  x.addConnection('k1');
  harnesses.push(x);
  return x;
}

function snapshot(x: Harness) {
  const q = (sql: string) => x.handle.sqlite.prepare(sql).all();
  return {
    seen: q(
      `SELECT sha, parents_json, author_user_id, closed, old_run, is_boundary, reachable, on_default_branch
         FROM repo_seen_sha ORDER BY sha`,
    ),
    observations: q('SELECT sha, author_user_id, provider_date, source_json FROM commit_observation ORDER BY sha'),
    canonical: q('SELECT sha, activity_at, is_merge FROM canonical_commit ORDER BY sha'),
    attribution: q('SELECT developer_id, sha, attribution_path FROM commit_attribution ORDER BY sha'),
    checkpoints: q(
      `SELECT stream, cursor, query_hash, status, walk_mode, last_tip_sha, restart_count, incomplete_runs
         FROM sync_checkpoint WHERE repository_id IS NOT NULL ORDER BY stream`,
    ),
    issues: q('SELECT code, stream FROM sync_issue WHERE resolved_at IS NULL ORDER BY code, stream'),
  };
}

describe('kill and resume', () => {
  it('a walk killed after page 1 resumes on a new engine and equals an uninterrupted sync', async () => {
    const reference = setup();
    reference.engine.start();
    reference.engine.requestSync('k1', 'initial');
    await reference.engine.settled();

    const h = setup();
    h.script.commitQueries = [];
    let block = true;
    let reached!: () => void;
    const atPage = new Promise<void>((r) => (reached = r));
    h.script.beforeCommitsPage = (info, signal) => {
      if (!block || info.ref !== 'main' || info.fields !== 'graph' || info.page !== 1) return undefined;
      reached();
      return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const e1 = h.engine;
    e1.start();
    e1.requestSync('k1', 'initial');
    await atPage;
    // Page 1 (two commits) is stored with its cursor; nothing is closed yet.
    expect(h.count('repo_seen_sha')).toBe(2);
    await e1.stop(); // the process dies mid-walk
    const cp = h.handle.sqlite
      .prepare("SELECT cursor, status, incomplete_runs FROM sync_checkpoint WHERE stream = 'commits@main'")
      .get();
    expect(cp).toEqual({ cursor: '2', status: 'in_progress', incomplete_runs: 0 });

    block = false;
    h.reopen();
    const e2 = h.newEngine();
    e2.start();
    await e2.settled();

    expect(snapshot(h)).toEqual(snapshot(reference));
    const dupes = h.handle.sqlite
      .prepare('SELECT COUNT(*) - COUNT(DISTINCT repository_id || sha) AS n FROM repo_seen_sha')
      .get() as { n: number };
    expect(dupes.n).toBe(0);
    const obsDupes = h.handle.sqlite
      .prepare('SELECT COUNT(*) - COUNT(DISTINCT repository_id || sha) AS n FROM commit_observation')
      .get() as { n: number };
    expect(obsDupes.n).toBe(0);
    expect(
      h.handle.sqlite
        .prepare("SELECT status, cursor, incomplete_runs FROM sync_checkpoint WHERE stream = 'commits@main'")
        .get(),
    ).toEqual({ status: 'idle', cursor: null, incomplete_runs: 0 });
    // The resumed walk continued from the stored cursor: no request restarted main from its tip.
    expect((h.script.commitQueries ?? []).filter((q) => q.ref === 'main' && q.fields === 'graph')).toEqual([
      { ref: 'main', fields: 'graph' },
      { ref: 'main', fields: 'graph', cursor: '2' },
    ]);
    expect(h.count('commit_attribution')).toBe(5);
  });
});
