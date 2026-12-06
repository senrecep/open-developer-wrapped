import type { InstantUtc } from '@odw/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, createHarness, pullRequest, repo, sha, type Harness, type Script } from '../test-support/harness.js';

let h: Harness;
afterEach(() => h.close());

const n = (x: Harness, sql: string, ...p: unknown[]) => (x.handle.sqlite.prepare(sql).get(...p) as { n: number }).n;
const rows = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).all(...p) as T[];

const ME = 'ext-k1';
const at = (s: string): InstantUtc => s as InstantUtc;
const reviewer = { provider: 'synthetic-provider', instanceBaseUrl: 'https://api.example.test', externalUserId: 'rev-1', username: 'octocat-2' };

function fullScript(): Script {
  return {
    repos: [repo(1), repo(2)],
    graphs: new Map([
      [
        'r1',
        {
          branches: [{ name: 'main', tipSha: sha(3) }],
          commits: [commit(1, [], ME), commit(2, [1], 'someone-else'), commit(3, [2], ME)],
        },
      ],
    ]),
    prs: [
      pullRequest(1, 1, ME, 10),
      pullRequest(2, 2, ME, 20, { state: 'open', originalState: 'OPEN', mergedAt: { status: 'available', value: null } }),
      pullRequest(3, 1, 'someone-else', 15),
      pullRequest(4, 9, ME, 16),
    ],
    prDetails: new Map([
      [
        1,
        {
          shas: [sha(3)],
          reviews: [
            { externalId: 'rv-1', reviewer, state: 'approved', eventDate: { status: 'available', value: at('2026-01-11T00:00:00.000Z') } },
            { reviewer, state: 'commented', eventDate: { status: 'available', value: at('2026-01-11T01:00:00.000Z') } },
            { reviewer, state: 'commented', eventDate: { status: 'available', value: at('2026-01-11T01:00:00.000Z') } },
          ],
          comments: [{ externalId: 'c-1', author: reviewer, createdAt: at('2026-01-11T00:30:00.000Z'), kind: 'inline' }],
        },
      ],
    ]),
    languages: new Map([['r1', [{ language: 'TypeScript', kind: 'bytes', value: 1200 }, { language: 'CSS', kind: 'bytes', value: 30 }]]]),
    calendar: {
      days: [
        { date: '2026-01-02', count: 3 },
        { date: '2026-02-03', count: 0 },
        { date: '2027-01-01', count: 9 },
      ],
      restrictedContributionsCount: 4,
    },
    stats: new Map([
      [sha(1), [5, 1, 1]],
      [sha(3), [7, 2, 3]],
    ]),
    prQueries: [],
  };
}

async function sync(x: Harness): Promise<void> {
  const e = x.newEngine();
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  await e.stop();
}

function harness(script: Script = fullScript()): Harness {
  const x = createHarness(script);
  x.addConnection('k1');
  return x;
}

describe('pull requests', () => {
  it('stores the viewer PRs of tracked repositories with their commits, reviews and comments', async () => {
    h = harness();
    await sync(h);
    expect(rows<{ number: number; state: string }>(h, 'SELECT number, state FROM pull_request ORDER BY number')).toEqual([
      { number: 1, state: 'merged' },
      { number: 2, state: 'open' },
    ]);
    expect(n(h, 'SELECT COUNT(*) AS n FROM canonical_pull_request')).toBe(2);
    expect(n(h, 'SELECT COUNT(*) AS n FROM pr_commit')).toBe(1);
    const reviews = rows<{ id_kind: string; state: string; multiplicity: number }>(
      h,
      'SELECT id_kind, state, multiplicity FROM review ORDER BY id_kind',
    );
    expect(reviews).toEqual([
      { id_kind: 'derived', state: 'commented', multiplicity: 2 },
      { id_kind: 'native', state: 'approved', multiplicity: 1 },
    ]);
    expect(n(h, 'SELECT COUNT(*) AS n FROM review_comment')).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'pr_repository_not_tracked'")).toBe(1);
    expect(h.script.prQueries?.[0]).toMatchObject({ scope: 'viewer', order: 'created_desc', createdSince: '2025-01-01T00:00:00.000Z' });
  });

  it('stores titles by default and none when the prTitle setting is not_collected', async () => {
    h = harness();
    await sync(h);
    expect(n(h, 'SELECT COUNT(*) AS n FROM pull_request WHERE title_text IS NOT NULL')).toBe(2);
    h.close();
    h = harness();
    h.handle.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES ('privacy.sensitive_fields', ?)")
      .run(JSON.stringify({ prTitle: 'not_collected' }));
    await sync(h);
    expect(n(h, 'SELECT COUNT(*) AS n FROM pull_request')).toBe(2);
    expect(n(h, "SELECT COUNT(*) AS n FROM pull_request WHERE title_text IS NOT NULL OR title_mode <> 'not_collected'")).toBe(0);
  });

  it('walks incrementally from the high watermark minus the overlap on the next run', async () => {
    h = harness();
    await sync(h);
    h.clock.advance(86_400_000);
    await sync(h);
    expect(h.script.prQueries?.[1]).toMatchObject({ order: 'updated_desc', updatedSince: '2026-01-13T00:00:00.000Z' });
  });

  it("a pull request the viewer's own walk stored keeps that source when the reviewed walk lists it too", async () => {
    // An author without a provider id (a deleted account) passes both walks' author filters.
    const ghost = pullRequest(6, 1, ME, 12, {
      author: { provider: 'synthetic-provider', instanceBaseUrl: 'https://api.example.test', username: 'ghost' },
    });
    h = harness({ ...fullScript(), prs: [ghost], reviewedPrs: [{ pr: ghost, reviewedAt: '2026-01-13T00:00:00.000Z' }], detailCalls: [] });
    await sync(h);
    expect(rows(h, "SELECT number, json_extract(source_json, '$.stream') AS stream FROM pull_request")).toEqual([{ number: 6, stream: 'prs' }]);
    expect(h.script.detailCalls).toContain('commits #6');
  });

  it("a reviewed-only pull request stores its commit count as not_collected 'out_of_scope', even when the listing has one", async () => {
    const theirs = pullRequest(7, 1, 'ext-someone-else', 12, { commitCount: { status: 'available', value: 4 } });
    h = harness({ ...fullScript(), reviewedPrs: [{ pr: theirs, reviewedAt: '2026-01-13T00:00:00.000Z' }] });
    await sync(h);
    const stored = () =>
      rows(
        h,
        `SELECT json_extract(source_json, '$.stream') AS stream, commit_count_status AS status, commit_count_reason AS reason,
           commit_count AS count FROM pull_request WHERE number = 7`,
      );
    expect(stored()).toEqual([{ stream: 'reviewed_prs', status: 'not_collected', reason: 'out_of_scope', count: null }]);
    h.clock.advance(86_400_000);
    await sync(h);
    expect(stored()).toEqual([{ stream: 'reviewed_prs', status: 'not_collected', reason: 'out_of_scope', count: null }]);
    // The viewer's own pull requests keep the counts their listing carries.
    expect(n(h, "SELECT COUNT(*) AS n FROM pull_request WHERE json_extract(source_json, '$.stream') = 'prs' AND commit_count_status <> 'available'")).toBe(0);
  });

  it('a lasting failure of the reviewed listing costs only the reviews given and keeps its range for the next run', async () => {
    h = harness({ ...fullScript(), reviewedPrs: [], reviewedQueries: [], reviewedFails: { kind: 'Forbidden', cause: 'unknown' } });
    await sync(h);
    expect(rows(h, 'SELECT number FROM pull_request ORDER BY number')).toEqual([{ number: 1 }, { number: 2 }]);
    expect(rows(h, "SELECT code, detail_json, resolved_at FROM sync_issue WHERE stream = 'reviewed_prs'")).toEqual([
      { code: 'reviewed_listing_failed', detail_json: JSON.stringify({ kind: 'Forbidden' }), resolved_at: null },
    ]);
    expect(rows(h, "SELECT state FROM sync_job WHERE type = 'prs'")).toEqual([{ state: 'partial' }]);
    delete h.script.reviewedFails;
    h.clock.advance(86_400_000);
    await sync(h);
    // No watermark was set: the second run reads the same range from its start, and the issue resolves.
    expect(h.script.reviewedQueries?.map((q) => q.from)).toEqual(['2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z']);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE stream = 'reviewed_prs' AND resolved_at IS NULL")).toBe(0);
  });
});

describe('languages, calendar and commit stats', () => {
  it('stores a dated language snapshot and refreshes it only when due', async () => {
    h = harness();
    await sync(h);
    expect(rows<{ language: string; as_of_date: string }>(h, 'SELECT language, as_of_date FROM language_stat ORDER BY language')).toEqual([
      { language: 'CSS', as_of_date: '2026-06-01' },
      { language: 'TypeScript', as_of_date: '2026-06-01' },
    ]);
    // r2 has no language data: an issue, and the job is partial.
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'languages_unavailable'")).toBe(1);
    const jobs = () => n(h, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'repo.languages'");
    const before = jobs();
    await sync(h);
    // r1's snapshot is fresh, so only r2 (no snapshot yet) is enqueued again.
    expect(jobs()).toBe(before + 1);
  });

  it('stores the calendar days of the year and the restricted count; an unavailable calendar is not a failure', async () => {
    h = harness();
    await sync(h);
    expect(rows<{ date: string; count: number }>(h, 'SELECT date, count FROM contribution_day ORDER BY date')).toEqual([
      { date: '2026-01-02', count: 3 },
      { date: '2026-02-03', count: 0 },
    ]);
    expect(rows<{ year: number; count: number }>(h, 'SELECT year, count FROM coverage_restricted ORDER BY year')).toEqual([
      { year: 2025, count: 4 },
      { year: 2026, count: 4 },
    ]);
    h.close();
    h = harness({ ...fullScript(), calendar: 'unavailable' });
    const e = h.newEngine();
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(e.view({ connectionId: 'k1' }).runs[0]?.jobCounts.failed ?? 0).toBe(0);
    await e.stop();
    expect(n(h, 'SELECT COUNT(*) AS n FROM contribution_day')).toBe(0);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_issue WHERE code = 'calendar_unavailable' AND resolved_at IS NULL")).toBe(1);
    expect(n(h, "SELECT COUNT(*) AS n FROM provider_connection WHERE status = 'active'")).toBe(1);
  });

  it('fills line and file stats for the developer commits only', async () => {
    h = harness();
    await sync(h);
    expect(
      rows<{ sha: string; additions: number | null }>(h, 'SELECT sha, additions FROM commit_observation ORDER BY sha'),
    ).toEqual([
      { sha: sha(1), additions: 5 },
      { sha: sha(3), additions: 7 },
    ]);
    expect(
      rows<{ a: number; f: number }>(h, 'SELECT stats_additions AS a, stats_changed_files AS f FROM canonical_commit WHERE sha = ?', sha(3)),
    ).toEqual([{ a: 7, f: 3 }]);
    expect(n(h, "SELECT COUNT(*) AS n FROM sync_job WHERE type = 'commit.stats' AND state = 'succeeded'")).toBe(1);
  });

  it('a second run leaves identical row counts in every new table', async () => {
    const TABLES = [
      'pull_request',
      'canonical_pull_request',
      'pr_commit',
      'review',
      'review_comment',
      'language_stat',
      'contribution_day',
      'coverage_restricted',
      'commit_observation',
      'canonical_commit',
    ];
    h = harness();
    await sync(h);
    const first = TABLES.map((t) => h.count(t));
    await sync(h);
    expect(TABLES.map((t) => h.count(t))).toEqual(first);
    expect(first.every((c) => c > 0)).toBe(true);
  });
});
