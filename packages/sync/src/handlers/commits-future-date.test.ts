// §12.4 checkpoint rules: the largest commit date is kept as maxObservedDate; a date > now + 1 day raises
// `future_dated_commit` and the commit is still stored. Synthetic data only.
import type { CommitDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, repo, sha, type Harness } from '../test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const DAY = 24 * 60 * 60 * 1000;

function dated(n: number, parents: number[], date: string): CommitDTO {
  const c = commit(n, parents, 'ext-k1');
  return {
    ...c,
    authorDate: { status: 'available', value: date },
    committerDate: { status: 'available', value: date },
    providerDate: date,
  } as CommitDTO;
}

/** main: 1 ← 2, where commit 2 carries `date`. */
async function syncWith(dateOf: (now: number) => string): Promise<string> {
  h = createHarness({ repos: [repo(1)] });
  const date = dateOf(h.clock.now().getTime());
  h.script.graphs = new Map([
    ['r1', { branches: [{ name: 'main', tipSha: sha(2) }], commits: [commit(1, [], 'ext-k1'), dated(2, [1], date)] }],
  ]);
  h.addConnection('k1');
  const e = h.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  return date;
}

function futureIssue() {
  const r = h.handle.sqlite
    .prepare("SELECT stream, detail_json, resolved_at FROM sync_issue WHERE code = 'future_dated_commit'")
    .get() as { stream: string; detail_json: string; resolved_at: string | null } | undefined;
  return r === undefined ? undefined : { stream: r.stream, detail: JSON.parse(r.detail_json) as unknown, open: r.resolved_at === null };
}

const maxObserved = () =>
  (
    h.handle.sqlite.prepare("SELECT max_observed_date AS d FROM sync_checkpoint WHERE stream = 'commits@main'").get() as {
      d: string | null;
    }
  ).d;

const stored = (s: string) => h.handle.sqlite.prepare('SELECT sha FROM repo_seen_sha WHERE sha = ?').get(s) !== undefined;

describe('future-dated commits', () => {
  it('a date of exactly now + 1 day raises nothing and is the max observed date', async () => {
    const date = await syncWith((now) => new Date(now + DAY).toISOString());
    expect(futureIssue()).toBeUndefined();
    expect(maxObserved()).toBe(date);
    expect(stored(sha(2))).toBe(true);
  });

  it('a date of now + 1 day + 1 s raises future_dated_commit with the SHA prefix; the commit is stored', async () => {
    const date = await syncWith((now) => new Date(now + DAY + 1000).toISOString());
    expect(futureIssue()).toEqual({ stream: 'commits', detail: { sha: sha(2).slice(0, 12), date }, open: true });
    expect(maxObserved()).toBe(date);
    expect(stored(sha(2))).toBe(true);
    expect(h.handle.sqlite.prepare('SELECT closed FROM repo_seen_sha WHERE sha = ?').get(sha(2))).toEqual({ closed: 1 });
  });
});
