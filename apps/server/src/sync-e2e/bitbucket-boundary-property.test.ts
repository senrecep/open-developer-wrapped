// Property over 50 seeded random commit graphs (mulberry32, one repository each, one account): after the initial sync
// with boundary K = 2 and three-commit walk pages, the in-range commits observed in each repository equal the oracle
// (the new commits some branch reaches), every one of them is closed, and no parent is reported missing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbRandomWorld, bitbucketWorld, randomRepo } from './fixtures/index.js';
import { createE2eHarness, type E2eConnectionView, type E2eHarness } from './harness.js';

const SEEDS = Array.from({ length: 50 }, (_, i) => i + 1);
const RANGE_START = '2025-01-01';

describe('random commit graphs (50 seeds)', () => {
  const { world, expected } = bbRandomWorld(SEEDS);
  let h: E2eHarness;
  let connection: E2eConnectionView;
  let observed: Map<string, Set<string>>;
  let closed: Map<string, Set<string>>;

  beforeAll(async () => {
    const server = bitbucketWorld(world);
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler], boundaryK: 2 });
    const cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
    const group = (rows: Array<{ repo: string; sha: string }>) => {
      const out = new Map<string, Set<string>>();
      for (const r of rows) out.set(r.repo, (out.get(r.repo) ?? new Set()).add(r.sha));
      return out;
    };
    observed = group(
      h.handle.sqlite
        .prepare('SELECT r.full_name AS repo, o.sha FROM commit_observation o JOIN repository r ON r.id = o.repository_id WHERE o.provider_date >= ?')
        .all(RANGE_START) as Array<{ repo: string; sha: string }>,
    );
    closed = group(
      h.handle.sqlite.prepare('SELECT r.full_name AS repo, s.sha FROM repo_seen_sha s JOIN repository r ON r.id = s.repository_id WHERE s.closed = 1').all() as Array<{ repo: string; sha: string }>,
    );
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  });

  it('finishes every job and raises no issue', () => {
    expect(h.unmatched).toEqual([]);
    const sync = h.engine.view({ connectionId: connection.id });
    expect(sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, repo: j.repoFullName, state: j.state }))).toEqual([]);
    expect(sync.issues.map((i) => ({ code: i.code, repo: i.repoFullName }))).toEqual([]);
  });

  it.each(SEEDS)('seed %i: observed in-range commits equal the oracle and are all closed', (seed) => {
    const repo = randomRepo(seed);
    const want = expected.get(repo) ?? new Set<string>();
    expect(observed.get(repo) ?? new Set()).toEqual(want);
    const done = closed.get(repo) ?? new Set<string>();
    expect([...want].filter((sha) => !done.has(sha))).toEqual([]);
  });
});
