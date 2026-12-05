// §12.4 "Why this terminates", §17.1 K12: `walk_not_converging` after 3 restarts or 5 consecutive incomplete runs.
// Synthetic data only.
import { ProviderFailure } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

/** main: six commits, three pages of two. */
function setup(): Harness {
  const x = createHarness({
    repos: [repo(1)],
    graphs: new Map([
      [
        'r1',
        {
          branches: [{ name: 'main', tipSha: sha(6) }],
          commits: [1, 2, 3, 4, 5, 6].map((n) => commit(n, n === 1 ? [] : [n - 1], 'ext-k1')),
        },
      ],
    ]),
  });
  x.addConnection('k1');
  return x;
}

/** Every graph page after the first fails for good (the job fails, the run ends with the walk incomplete). */
function failAfterFirstPage(x: Harness): void {
  x.script.beforeCommitsPage = (info) => {
    if (info.fields === 'graph' && info.page >= 1) throw new ProviderFailure({ kind: 'Forbidden', cause: 'org_policy' });
  };
}

async function run(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

function checkpoint(x: Harness) {
  return x.handle.sqlite
    .prepare("SELECT restart_count, incomplete_runs, status FROM sync_checkpoint WHERE stream = 'commits@main'")
    .get() as { restart_count: number; incomplete_runs: number; status: string };
}

function issue(x: Harness) {
  const r = x.handle.sqlite
    .prepare("SELECT detail_json, resolved_at FROM sync_issue WHERE code = 'walk_not_converging' AND stream = 'commits@main'")
    .get() as { detail_json: string; resolved_at: string | null } | undefined;
  return r === undefined ? undefined : { detail: JSON.parse(r.detail_json) as unknown, resolved: r.resolved_at !== null };
}

describe('walk_not_converging', () => {
  it('is raised at exactly 3 restarts (cursor loss), not at 2, and resolved when the walk completes', async () => {
    h = setup();
    h.script.staleCursors = true;
    failAfterFirstPage(h);
    await run(h);
    expect(checkpoint(h)).toMatchObject({ restart_count: 0, incomplete_runs: 1 });
    await run(h);
    await run(h);
    expect(checkpoint(h)).toMatchObject({ restart_count: 2, incomplete_runs: 3 });
    expect(issue(h)).toBeUndefined();
    await run(h);
    expect(checkpoint(h)).toMatchObject({ restart_count: 3, incomplete_runs: 4 });
    expect(issue(h)).toEqual({ detail: { restarts: 3, incompleteRuns: 4 }, resolved: false });

    delete h.script.beforeCommitsPage;
    await run(h);
    expect(checkpoint(h)).toEqual({ restart_count: 0, incomplete_runs: 0, status: 'idle' });
    expect(issue(h)?.resolved).toBe(true);
  });

  it('is raised at exactly 5 consecutive incomplete runs, not at 4', async () => {
    h = setup();
    failAfterFirstPage(h);
    for (let i = 0; i < 4; i++) await run(h);
    expect(checkpoint(h)).toMatchObject({ restart_count: 0, incomplete_runs: 4 });
    expect(issue(h)).toBeUndefined();
    await run(h);
    expect(checkpoint(h)).toMatchObject({ restart_count: 0, incomplete_runs: 5 });
    expect(issue(h)).toEqual({ detail: { restarts: 0, incompleteRuns: 5 }, resolved: false });
  });

  it('a retried transient failure does not count as an incomplete run', async () => {
    h = setup();
    let fail = true;
    h.script.beforeCommitsPage = (info) => {
      if (fail && info.fields === 'graph' && info.page >= 1) {
        fail = false;
        throw new ProviderFailure({ kind: 'Transient', status: 502, retryable: true });
      }
    };
    const e = h.engine;
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    h.clock.advance(60 * 60 * 1000);
    await new Promise((r) => setImmediate(r));
    await e.settled();
    expect(checkpoint(h)).toEqual({ restart_count: 0, incomplete_runs: 0, status: 'idle' });
  });
});
