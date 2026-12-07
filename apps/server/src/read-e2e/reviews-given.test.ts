// Reviews given end to end (§3.9, §10.2, §12.4): the developer reviews pull requests other people opened. Sync must
// store those pull requests (found through the viewer's review contributions) with only the developer's own reviews
// and comments on them, and the dashboard analytics must count them as reviews given. Third-party reviews and
// comments on those pull requests, and their commit lists, are not collected. Synthetic data only.
import { computeAnalytics, type AnalyticsResult } from '@odw/analytics';
import { capabilities } from '@odw/analytics/test-support';
import { analyticsSettings } from '@odw/db';
import { buildDashboard } from '@odw/reports';
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import type { PullRequestDTO, ReviewCommentDTO, ReviewDTO } from '@odw/provider-sdk';
import { BASE_URL, PROVIDER, createHarness, pullRequest, repo, sha, type Harness } from '@odw/sync/test-support';
import { afterEach, describe, expect, it } from 'vitest';
import { buildParams, developerTimezone } from '../read-model/dashboard.js';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { parseDashboardQuery } from '../read-model/query.js';

const ME = 'ext-k1';
const person = (id: string) => ({ provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: id, username: id });
const at = (s: string): InstantUtc => s as InstantUtc;

function review(id: string, who: string, state: ReviewDTO['state'], when: string): ReviewDTO {
  return { externalId: id, reviewer: person(who), state, eventDate: { status: 'available', value: at(when) } };
}

function comment(id: string, who: string, when: string): ReviewCommentDTO {
  return { externalId: id, author: person(who), createdAt: at(when), kind: 'inline' };
}

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

/**
 * r1 is tracked. PR 1 is the developer's own. PRs 5 and 6 were opened by someone else and reviewed by the developer
 * (6 twice); PR 7 lives in a repository this connection does not track. Third parties review and comment as well.
 */
function world(): Harness {
  const theirs = (n: number, repoN: number, day: number): PullRequestDTO => pullRequest(n, repoN, 'octo-other', day);
  const x = createHarness({
    repos: [repo(1)],
    capabilities: capabilities(),
    prs: [pullRequest(1, 1, ME, 10)],
    reviewedPrs: [
      { pr: theirs(5, 1, 20), reviewedAt: '2026-01-21T10:00:00.000Z' },
      { pr: theirs(6, 1, 30), reviewedAt: '2026-02-01T10:00:00.000Z' },
      { pr: theirs(7, 9, 40), reviewedAt: '2026-02-10T10:00:00.000Z' },
    ],
    prDetails: new Map([
      [1, { shas: [sha(1)], reviews: [review('rv-1-a', 'octo-third', 'approved', '2026-01-11T00:00:00.000Z')], comments: [] }],
      [
        5,
        {
          shas: [sha(50)],
          reviews: [
            review('rv-5-me', ME, 'approved', '2026-01-21T10:00:00.000Z'),
            review('rv-5-third', 'octo-third', 'changes_requested', '2026-01-21T11:00:00.000Z'),
          ],
          comments: [comment('cm-5-me', ME, '2026-01-21T09:00:00.000Z'), comment('cm-5-third', 'octo-third', '2026-01-21T09:30:00.000Z')],
        },
      ],
      [
        6,
        {
          shas: [sha(60)],
          reviews: [
            review('rv-6-me-1', ME, 'commented', '2026-01-31T10:00:00.000Z'),
            review('rv-6-me-2', ME, 'approved', '2026-02-01T10:00:00.000Z'),
          ],
          comments: [],
        },
      ],
    ]),
    reviewedQueries: [],
    detailCalls: [],
  });
  x.addConnection('k1');
  return x;
}

async function sync(x: Harness): Promise<void> {
  x.engine.start();
  x.engine.requestSync('k1', 'manual');
  await x.engine.settled();
}

function analytics(x: Harness): AnalyticsResult {
  const now = toInstantUtc(x.clock.now());
  const parsed = parseDashboardQuery(new URLSearchParams('year=2026'), { timezone: developerTimezone(x.db), now });
  if (!parsed.ok) throw new Error('query did not parse');
  const input = loadAnalyticsInput(x.db, { now: x.clock.now() });
  return computeAnalytics(input, buildParams(parsed.query, input, analyticsSettings.get(x.db), now));
}

function dashboard(x: Harness) {
  const now = toInstantUtc(x.clock.now());
  const parsed = parseDashboardQuery(new URLSearchParams('year=2026'), { timezone: developerTimezone(x.db), now });
  if (!parsed.ok) throw new Error('query did not parse');
  const input = loadAnalyticsInput(x.db, { now: x.clock.now() });
  return buildDashboard(input, buildParams(parsed.query, input, analyticsSettings.get(x.db), now), { syncIssues: [], availableYears: [2026] });
}

const rows = <T>(x: Harness, sql: string): T[] => x.handle.sqlite.prepare(sql).all() as T[];

describe('reviews given on pull requests opened by others', () => {
  it('counts them in the analytics: two PRs reviewed, three review events, one comment', async () => {
    h = world();
    await sync(h);
    const r = analytics(h);
    expect(r.reviews.prsReviewed).toEqual({ status: 'available', value: 2 });
    expect(r.reviews.reviewEvents).toEqual({ status: 'available', value: 3 });
    expect(r.reviews.approvals).toEqual({ status: 'available', value: 2 });
    expect(r.reviews.reviewComments).toEqual({ status: 'available', value: 1 });
    // §10.2 reviewsGiven / prsAuthored needs at least five of them together; 2 + 1 is too few.
    expect(r.reviews.authoredVsReviewedRatio).toEqual({ status: 'unavailable', reason: 'insufficient_data' });
    // Others' pull requests are stored, but only the developer's own count as authored or merged.
    expect(r.pullRequests.authored).toMatchObject({ status: 'available', value: 1 });
    expect(r.pullRequests.merged).toEqual({ status: 'available', value: 1 });
  });

  it('reconciles the dashboard: the reading counts pull requests, the donut counts review submissions', async () => {
    h = world();
    await sync(h);
    const vm = dashboard(h);
    const reading = vm.kpis.find((k) => k.id === 'reviews_given');
    expect(reading?.state).toMatchObject({ kind: 'value', value: 2 });
    expect(reading?.unit).toBe('PRs reviewed');
    expect(reading?.detail).toBe('3 review submissions');
    if (vm.reviewDonut.state !== 'ready') throw new Error('expected a review donut');
    expect(vm.reviewDonut.data.total).toBe(3);
    expect(vm.reviewDonut.data.prsReviewed).toBe(2);
    expect(vm.reviewDonut.data.byState.reduce((s, x) => s + x.count, 0)).toBe(vm.reviewDonut.data.total);
  });

  it("stores only the developer's own reviews and comments on others' pull requests, and no commit list", async () => {
    h = world();
    await sync(h);
    expect(rows<{ number: number; author_user_id: string }>(h, 'SELECT number, author_user_id FROM pull_request ORDER BY number')).toEqual([
      { number: 1, author_user_id: ME },
      { number: 5, author_user_id: 'octo-other' },
      { number: 6, author_user_id: 'octo-other' },
    ]);
    expect(rows<{ review_key: string }>(h, 'SELECT review_key FROM review ORDER BY review_key').map((x) => x.review_key)).toEqual([
      'rv-1-a',
      'rv-5-me',
      'rv-6-me-1',
      'rv-6-me-2',
    ]);
    expect(rows<{ comment_key: string }>(h, 'SELECT comment_key FROM review_comment').map((x) => x.comment_key)).toEqual(['cm-5-me']);
    expect(rows<{ sha: string }>(h, 'SELECT sha FROM pr_commit').map((x) => x.sha)).toEqual([sha(1)]);
    expect([...(h.script.detailCalls ?? [])].sort()).toEqual(['comments #1', 'comments #5', 'comments #6', 'commits #1', 'reviews #1', 'reviews #5', 'reviews #6']);
    // The pull request in an untracked repository is counted, not stored.
    expect(rows<{ code: string; detail_json: string }>(h, "SELECT code, detail_json FROM sync_issue WHERE stream = 'reviewed_prs'")).toEqual([
      { code: 'reviewed_pr_repository_not_tracked', detail_json: JSON.stringify({ count: 1 }) },
    ]);
  });

  it('walks the review contributions from the range start, then incrementally from the watermark minus the overlap', async () => {
    h = world();
    await sync(h);
    await h.engine.stop();
    h.clock.advance(86_400_000);
    h.newEngine();
    await sync(h);
    const q = h.script.reviewedQueries ?? [];
    expect(q[0]).toEqual({ from: '2025-01-01T00:00:00.000Z', to: '2026-06-01T00:00:00.000Z' });
    expect(q[1]?.from).toBe('2026-05-25T00:00:00.000Z');
    expect(q[1]?.to).toBe('2026-06-02T00:00:00.000Z');
    // A second run leaves the same rows.
    expect(rows<{ n: number }>(h, 'SELECT COUNT(*) AS n FROM pull_request')).toEqual([{ n: 3 }]);
    expect(rows<{ n: number }>(h, 'SELECT COUNT(*) AS n FROM review')).toEqual([{ n: 4 }]);
  });
});
