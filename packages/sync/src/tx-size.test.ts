// S7 launch condition 3: a worker transaction writes about one provider page (~100 rows), so the web process's short
// busy timeout is never exceeded. Counts the rows written by every outermost transaction of a full sync of one
// developer with more commits and calendar days than one page holds. The fixture drives discovery, the default-branch
// commit walk (pages, walk completion, reachability), attribution, the calendar and coverage; it does not cover PRs,
// commit stats or detail, or the filtered walk. Synthetic data only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROMOTE_CHUNK } from './observation.js';
import { Store, WRITE_CHUNK } from './store.js';
import { BASE_URL, commit, createHarness, PROVIDER, repo, sha, type Harness } from './test-support/index.js';

/** One chunk plus the job, checkpoint and issue rows written with it. */
const MAX_ROWS_PER_TX = WRITE_CHUNK + 10;
const COMMITS = 150;
const DAYS = 150;

const harnesses: Harness[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const x of harnesses.splice(0)) x.close();
});

function setup(author = 'ext-k1'): Harness {
  const commits = Array.from({ length: COMMITS }, (_, i) => commit(i + 1, i === 0 ? [] : [i], author));
  const days = Array.from({ length: DAYS }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    count: i % 4,
  }));
  const h = createHarness({
    repos: [repo(1)],
    graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(COMMITS) }], commits }]]),
    calendar: { days, restrictedContributionsCount: 0 },
  });
  harnesses.push(h);
  h.addConnection('k1');
  return h;
}

function snapshot(h: Harness) {
  const q = (sql: string) => h.handle.sqlite.prepare(sql).all();
  return {
    seen: q('SELECT sha, closed, old_run, is_boundary, reachable, on_default_branch FROM repo_seen_sha ORDER BY sha'),
    checkpoints: q(
      `SELECT stream, cursor, query_hash, status, walk_mode, last_tip_sha, restart_count, incomplete_runs
         FROM sync_checkpoint ORDER BY stream, repository_id`,
    ),
    attribution: q('SELECT developer_id, sha, attribution_path FROM commit_attribution ORDER BY sha'),
    observations: q('SELECT sha, author_user_id FROM commit_observation ORDER BY sha'),
    canonical: q('SELECT sha, activity_at FROM canonical_commit ORDER BY sha'),
    days: q('SELECT date, count FROM contribution_day ORDER BY date'),
  };
}

async function syncToEnd(h: Harness): Promise<void> {
  h.engine.start();
  h.engine.requestSync('k1', 'initial');
  for (let i = 0; i < 50; i++) {
    const open = h.handle.sqlite
      .prepare("SELECT COUNT(*) AS n FROM sync_job WHERE state IN ('queued','running','waiting','retry_scheduled')")
      .get() as { n: number };
    if (open.n === 0) break;
    h.clock.advance(60_000);
    await new Promise<void>((r) => setImmediate(r));
  }
  await h.engine.settled();
}


/** Counts the rows written by every outermost Store transaction while active (see the first test). */
function measureTransactions(): number[] {
  let depth = 0;
  let rows = 0;
  const sizes: number[] = [];
  const tx = Store.prototype.tx;
  const run = Store.prototype.run;
  vi.spyOn(Store.prototype, 'tx').mockImplementation(function <T>(this: Store, fn: () => T): T {
    if (depth === 0) rows = 0;
    depth++;
    try {
      return tx.call(this, fn) as T;
    } finally {
      depth--;
      if (depth === 0) sizes.push(rows);
    }
  });
  // A set-based statement can touch many rows: rows changed are counted, and at least one per statement.
  vi.spyOn(Store.prototype, 'run').mockImplementation(function (this: Store, q: string, ...params) {
    const changes = run.call(this, q, ...params);
    if (depth > 0) rows += Math.max(1, changes);
    // A write outside any transaction is its own transaction.
    else sizes.push(Math.max(1, changes));
    return changes;
  });
  return sizes;
}

/**
 * Every commit is authored by an account the developer has not claimed yet, so the sync stores them as graph rows
 * only. Claiming it afterwards makes reattribute() promote and attribute all of them, more than one chunk.
 */
async function unclaimedHistory(): Promise<Harness> {
  const h = setup('ext-unclaimed');
  await syncToEnd(h);
  expect(h.count('commit_attribution')).toBe(0);
  h.handle.sqlite
    .prepare(
      `INSERT INTO identity_alias (id, developer_id, kind, provider, instance_base_url, external_user_id, username, status, source, confirmed_at)
       VALUES ('alias-claimed', 'dev-1', 'provider_account', ?, ?, 'ext-unclaimed', 'octocat', 'confirmed', 'manual', '2026-06-01T00:00:00.000Z')`,
    )
    .run(PROVIDER, BASE_URL);
  return h;
}

function reattributed(h: Harness) {
  const q = (sql: string) => h.handle.sqlite.prepare(sql).all();
  return {
    ...snapshot(h),
    jobs: q("SELECT type, dedupe_key, state, run_id IS NULL AS detached FROM sync_job WHERE run_id IS NULL ORDER BY dedupe_key"),
  };
}

describe('worker transaction size', () => {
  it('no sync transaction writes more than about one page of rows', async () => {
    const h = setup();
    let depth = 0;
    let rows = 0;
    const sizes: number[] = [];
    const tx = Store.prototype.tx;
    const run = Store.prototype.run;
    vi.spyOn(Store.prototype, 'tx').mockImplementation(function <T>(this: Store, fn: () => T): T {
      if (depth === 0) rows = 0;
      depth++;
      try {
        return tx.call(this, fn) as T;
      } finally {
        depth--;
        if (depth === 0) sizes.push(rows);
      }
    });
    // A set-based statement can touch many rows: rows changed are counted, and at least one per statement.
    vi.spyOn(Store.prototype, 'run').mockImplementation(function (this: Store, q: string, ...params) {
      const changes = run.call(this, q, ...params);
      if (depth > 0) rows += Math.max(1, changes);
      return changes;
    });

    await syncToEnd(h);

    // The data is larger than one chunk: the bound is met by chunking, not by a small fixture.
    expect(h.count('commit_attribution')).toBe(COMMITS);
    expect(h.count('contribution_day')).toBe(DAYS);
    expect((h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM repo_seen_sha WHERE closed = 1').get() as { n: number }).n).toBe(
      COMMITS,
    );
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_ROWS_PER_TX);
  });

  it('a walk stopped between two chunks of its completion ends like an uninterrupted one', async () => {
    const ref = setup();
    await syncToEnd(ref);
    const expected = snapshot(ref);

    const h = setup();
    const run = Store.prototype.run;
    let closes = 0;
    vi.spyOn(Store.prototype, 'run').mockImplementation(function (this: Store, q: string, ...params) {
      if (q.startsWith('UPDATE repo_seen_sha SET closed = 1') && ++closes === WRITE_CHUNK + 1) throw new Error('stopped');
      return run.call(this, q, ...params);
    });
    await syncToEnd(h);

    expect(closes).toBeGreaterThan(WRITE_CHUNK + 1);
    expect(snapshot(h)).toEqual(expected);
  });

  it('reattribute() after claiming a large history writes no transaction above about one page of rows', async () => {
    const h = await unclaimedHistory();
    const sizes = measureTransactions();

    const result = h.engine.reattribute();

    expect(result).toMatchObject({ promoted: COMMITS, attributed: COMMITS });
    expect(h.count('commit_attribution')).toBe(COMMITS);
    expect(sizes.length).toBeGreaterThan(Math.ceil(COMMITS / PROMOTE_CHUNK));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_ROWS_PER_TX);
  });

  it.each([
    ['in the middle of the promotions', 'INSERT INTO commit_observation', 2 * PROMOTE_CHUNK + 1],
    ['at the first attribution write', 'INSERT INTO commit_attribution', 1],
    ['in the middle of the attribution recompute', 'INSERT INTO commit_attribution', WRITE_CHUNK + 1],
  ])('reattribute() stopped %s is completed by the next call, ending like an uninterrupted one', async (_where, prefix, at) => {
    const ref = await unclaimedHistory();
    const first = ref.engine.reattribute();
    const expected = reattributed(ref);

    const h = await unclaimedHistory();
    const run = Store.prototype.run;
    let seen = 0;
    const spy = vi.spyOn(Store.prototype, 'run').mockImplementation(function (this: Store, q: string, ...params) {
      if (q.trimStart().startsWith(prefix) && ++seen === at) throw new Error('stopped');
      return run.call(this, q, ...params);
    });
    expect(() => h.engine.reattribute()).toThrow('stopped');
    spy.mockRestore();
    // Work committed before the stop stays: the rows are not rolled back as one transaction.
    expect(h.count('commit_observation')).toBeGreaterThan(0);

    const second = h.engine.reattribute();
    expect(reattributed(h)).toEqual(expected);
    expect(second.attributed).toBeGreaterThan(0);
    expect(h.count('commit_attribution')).toBe(first.attributed);
  });
});
