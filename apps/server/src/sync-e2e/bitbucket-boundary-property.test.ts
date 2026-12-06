// Property over 50 seeded random commit graphs (mulberry32, one repository each, one account): after the initial sync
// with boundary K = 2 and three-commit walk pages, the in-range commits observed in each repository equal the oracle
// (the new commits some branch reaches), every one of them is closed, and no parent is reported missing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BB_USERNAME,
  BB_VIEWER,
  METHOD_IDS,
  PROVIDER_IDS,
  bbMainWorld,
  bbRandomWorld,
  bbSha,
  bitbucketWorld,
  randomRepo,
  type BbWorld,
  type BbWorldCommit,
  type BbWorldRepo,
} from './fixtures/index.js';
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

// Trap: late-merged commits dated before the range. Three sibling commits dated years back (each one old commit on its
// own line) sit between the in-range tip merge and their shared in-range parent, so the topological walk (children
// before parents, newest first) meets three old commits in a row (>= K) before the in-range ancestors. The walk must
// not stop there: the in-range ancestors are observed, the real boundary below them still ends the walk, and the old
// siblings are not counted as in-range work.
describe('late old commits above an in-range ancestor', () => {
  const VIEWER_RAW = `Octocat BB <${BB_USERNAME}>`;
  const commit = (n: number, parents: number[], date: string): BbWorldCommit => ({
    hash: bbSha(n),
    parents: parents.map(bbSha),
    date,
    authorRaw: VIEWER_RAW,
    user: BB_VIEWER,
    message: `feat: change ${n}`,
  });
  const OLD = '2020-03-01T00:00:00+00:00';
  const BACKDATED = '2019-06-01T00:00:00+00:00';
  // Real boundary: 0x201 <- 0x202 <- 0x203 (old). In range: 0x204 <- 0x205 (shared ancestor). Siblings 0x206-0x208
  // (backdated) on 0x205, merged by the in-range octopus tip 0x209; 0x20a (in range) on top.
  const commits = [
    commit(0x201, [], OLD),
    commit(0x202, [0x201], OLD),
    commit(0x203, [0x202], OLD),
    commit(0x204, [0x203], '2025-03-01T09:00:00+00:00'),
    commit(0x205, [0x204], '2025-03-02T09:00:00+00:00'),
    commit(0x206, [0x205], BACKDATED),
    commit(0x207, [0x205], BACKDATED),
    commit(0x208, [0x205], BACKDATED),
    commit(0x209, [0x206, 0x207, 0x208], '2025-06-01T09:00:00+00:00'),
    commit(0x20a, [0x209], '2025-06-02T09:00:00+00:00'),
  ];
  const IN_RANGE = new Set([0x204, 0x205, 0x209, 0x20a].map(bbSha));
  const LATE_OLD = [0x206, 0x207, 0x208].map(bbSha);
  let h: E2eHarness;
  let connection: E2eConnectionView;

  beforeAll(async () => {
    const main = bbMainWorld();
    const base = main.repos[0] as BbWorldRepo;
    const world: BbWorld = {
      ...main,
      commitPageSize: 3,
      repos: [{ ...base, slug: 'trap-bb', name: 'trap-bb', uuid: '{0b0b0b0b-0000-4000-8000-0000000000c7}', branches: { main: bbSha(0x20a) }, commits, pullRequests: [] }],
    };
    const server = bitbucketWorld(world);
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler], boundaryK: 2 });
    const cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  });

  const shas = (q: string, ...args: unknown[]): string[] => (h.handle.sqlite.prepare(q).all(...args) as Array<{ sha: string }>).map((r) => r.sha);

  it('does not stop early: every in-range commit is observed and closed, with no job failure or issue', () => {
    expect(h.unmatched).toEqual([]);
    const sync = h.engine.view({ connectionId: connection.id });
    expect(sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => j.type)).toEqual([]);
    expect(sync.issues.map((i) => i.code)).toEqual([]);
    expect(new Set(shas('SELECT sha FROM commit_observation WHERE provider_date >= ? ORDER BY sha', RANGE_START))).toEqual(IN_RANGE);
    const closedShas = new Set(shas('SELECT sha FROM repo_seen_sha WHERE closed = 1'));
    expect([...IN_RANGE].filter((s) => !closedShas.has(s))).toEqual([]);
  });

  it('does not count the late old commits as in-range work', () => {
    const late = h.handle.sqlite
      .prepare(`SELECT sha, provider_date AS at FROM commit_observation WHERE sha IN (${LATE_OLD.map(() => '?').join(', ')}) ORDER BY sha`)
      .all(...LATE_OLD) as Array<{ sha: string; at: string }>;
    expect(late.map((r) => r.sha)).toEqual(LATE_OLD);
    for (const r of late) expect(r.at < RANGE_START).toBe(true);
    const counted = shas(
      `SELECT k.sha FROM canonical_commit k JOIN commit_attribution a ON a.sha = k.sha WHERE k.activity_at >= ? ORDER BY k.sha`,
      RANGE_START,
    );
    expect(new Set(counted)).toEqual(IN_RANGE);
  });
});
