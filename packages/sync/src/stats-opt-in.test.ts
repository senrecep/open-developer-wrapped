// Contract 1.1.0 stats opt-in: a capability that declares `optIn` is fetched only after the user turns it on per
// connection; merge commits are skipped when the opt-in says so; a resumed batch asks only for missing SHAs.
// Synthetic data only.
import type { CapabilityOptIn, ConnectionId } from '@odw/domain';
import { setConnectionOptIn } from '@odw/db';
import { ProviderFailure } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { backoffMs, optInPendingCount, statsGate } from './index.js';
import { Store } from './store.js';
import { commit, createHarness, repo, sha, type Harness } from './test-support/index.js';

const OPT_IN: CapabilityOptIn = { requestsPerItem: 1, requestsPerHour: 1000, skipMergeCommits: true };
const CAPS = { states: { commitStats: { support: 'native', costHint: 'per_item', optIn: OPT_IN } } };
const K1 = 'k1' as ConnectionId;

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

/** main: c1 <- c2 <- c3, side: c1 <- c4, merge c5 = (c3, c4); every commit by the connected account. */
function setup(): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      [
        'r1',
        {
          branches: [{ name: 'main', tipSha: sha(5) }],
          commits: [
            commit(1, [], 'ext-k1'),
            commit(2, [1], 'ext-k1'),
            commit(3, [2], 'ext-k1'),
            commit(4, [1], 'ext-k1'),
            commit(5, [3, 4], 'ext-k1', 'Merge side into main'),
          ],
        },
      ],
    ]),
    stats: new Map([1, 2, 3, 4, 5].map((n) => [sha(n), [10 * n, n, 1] as [number, number, number]])),
    capabilities: CAPS,
    statsRequests: [],
  });
  x.addConnection('k1', { capabilities: CAPS });
  return x;
}

async function sync(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const rows = <T>(x: Harness, q: string, ...args: unknown[]) => x.handle.sqlite.prepare(q).all(...args) as T[];
const statsJobs = (x: Harness) => rows<{ n: number }>(x, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'commit.stats'")[0]?.n;
const requested = (x: Harness) => (x.script.statsRequests ?? []).flat();
const withLines = (x: Harness) =>
  rows<{ sha: string }>(x, "SELECT sha FROM commit_observation WHERE lines_status = 'available' ORDER BY sha").map((r) => r.sha);
const enable = (x: Harness, on: boolean) => setConnectionOptIn(x.db, K1, 'commitStats', on, x.clock.now());
const pending = (x: Harness) => optInPendingCount(x.db, 'k1', 'commitStats');

describe('stats opt-in', () => {
  it('disabled: no stats job and no stats call across three syncs; the pending count is still reported', async () => {
    h = setup();
    for (let i = 0; i < 3; i++) await sync(h);
    expect(statsJobs(h)).toBe(0);
    expect(h.script.statsRequests).toEqual([]);
    expect(withLines(h)).toEqual([]);
    expect(statsGate(new Store(h.handle.sqlite), { id: 'k1' }, undefined)).toEqual({ enabled: false, optIn: OPT_IN });
    // Four non-merge commits would be fetched; the merge commit is skipped by the opt-in.
    expect(pending(h)).toBe(4);
    expect(optInPendingCount(h.db, 'k1', 'languages')).toBe(0);
    expect(optInPendingCount(new Store(h.handle.sqlite), 'k1', 'commitStats')).toBe(4);
  });

  it('enabled then synced: stats jobs run, the merge commit is never requested nor re-enqueued', async () => {
    h = setup();
    await sync(h);
    expect(statsJobs(h)).toBe(0);
    expect(enable(h, true)).toBe(true);
    expect(statsGate(new Store(h.handle.sqlite), { id: 'k1' }, { getCommitStats: () => undefined }).enabled).toBe(true);
    await sync(h);
    expect(statsJobs(h)).toBeGreaterThan(0);
    expect(withLines(h)).toEqual([sha(1), sha(2), sha(3), sha(4)]);
    expect(requested(h)).not.toContain(sha(5));
    expect(pending(h)).toBe(0);
    const jobs = statsJobs(h);
    await sync(h);
    await sync(h);
    // Nothing is missing any more except the skipped merge commit: no new job, no new call.
    expect(statsJobs(h)).toBe(jobs);
    expect(requested(h)).not.toContain(sha(5));
    expect(new Set(requested(h)).size).toBe(requested(h).length);
  });

  it('disabled while jobs are queued: the queued batches finish without a provider call', async () => {
    h = setup();
    await sync(h);
    enable(h, true);
    // Queue the batches through reattribute (no run, no provider call), then turn the opt-in off before they run.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.script.beforeStats = () => gate;
    const e = h.engine;
    const result = e.reattribute();
    expect(result.statsJobsEnqueued).toBeGreaterThan(0);
    enable(h, false);
    e.start();
    release();
    await e.settled();
    expect(h.script.statsRequests).toEqual([]);
    expect(withLines(h)).toEqual([]);
    expect(rows<{ state: string }>(h, "SELECT DISTINCT state FROM sync_job WHERE type = 'commit.stats'")).toEqual([
      { state: 'succeeded' },
    ]);
  });

  it('resume: a batch of 100 with 60 already available asks the provider for exactly the 40 missing SHAs', async () => {
    const commits = Array.from({ length: 100 }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'ext-k1'));
    h = createHarness({
      repos: [repo(1)],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: sha(100) }], commits }]]),
      stats: new Map(commits.map((c, i) => [c.sha, [i + 1, 1, 1] as [number, number, number]])),
      statsRequests: [],
    });
    h.addConnection('k1');
    let calls = 0;
    // The first attempt stores 60 rows, then fails; the retry must not ask for them again.
    h.script.beforeStats = () => {
      calls++;
      if (calls === 1) {
        const ids = commits.slice(0, 60).map((c) => c.sha);
        h.handle.sqlite
          .prepare(
            `UPDATE commit_observation SET lines_status = 'available', lines_reason = NULL, additions = 1, deletions = 1
              WHERE sha IN (SELECT value FROM json_each(?))`,
          )
          .run(JSON.stringify(ids));
        throw new ProviderFailure({ kind: 'Transient', status: 503, retryable: true });
      }
    };
    const e = h.engine;
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    // The retry is scheduled with backoff.
    h.clock.advance(backoffMs(1));
    await new Promise((r) => setImmediate(r));
    await e.settled();
    const batches = h.script.statsRequests ?? [];
    expect(batches[0]).toHaveLength(100);
    expect(batches[1]).toHaveLength(40);
    expect(batches[1]).toEqual(commits.slice(60).map((c) => c.sha));
    expect(withLines(h)).toHaveLength(100);
  });
});
