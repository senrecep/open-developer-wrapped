// Canonical PR dedup and the selection filter (§10.2): the copy a canonical PR is counted through is picked among the
// selected, non-excluded copies, so filtering to one connection or repository never drops a PR that this connection
// or repository observed. Exclusion mirrors the commit rule (§10.1 rule 4, issue 70): under `sha_set` a canonical PR
// observed in an excluded repository leaves every aggregate; under `this_copy_only` only that copy does.
// Synthetic data only.
import { asConnectionId, type ReviewComment } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from './index.js';
import { BASE_URL, DEV_EMAIL, FixtureBuilder, OTHER_EMAIL, PROV_ALPHA, instant, sha, value, yearParams } from './test-support/index.js';
import type { AnalyticsInput, AnalyticsParams, AnalyticsResult } from './types.js';

const NOW = '2026-12-05T12:00:00Z';
const OWN_PR = 'cpr-canon-shared-7';
const OTHER_PR = 'cpr-canon-shared-8';

/**
 * Connections c1 (priority 0) and c2 (priority 1) see one repository through r1 and r2. Both observe commit 1, the
 * developer's merged PR #7, someone else's PR #8, the developer's review of #8 and one review comment on #8.
 */
function world(): AnalyticsInput {
  const f = new FixtureBuilder()
    .connection('c1', PROV_ALPHA, { priority: 0 })
    .connection('c2', PROV_ALPHA, { priority: 1 })
    .repo('r1', 'c1', { canonical: 'canon-shared', fullName: 'octo-org/shared' })
    .repo('r2', 'c2', { canonical: 'canon-shared', fullName: 'octo-org/shared' });
  for (const r of ['r1', 'r2']) {
    f.commit(r, '2026-03-02T10:00:00Z', {}, sha(1));
    f.pr(r, { number: 7, createdAt: '2026-03-01T10:00:00Z', mergedAt: '2026-03-03T10:00:00Z' });
    f.pr(r, { number: 8, createdAt: '2026-03-04T10:00:00Z', authorEmail: OTHER_EMAIL, state: 'open' });
    f.cells(r, ['2026-03'], 'synced');
  }
  for (const c of ['c1', 'c2']) {
    f.review(c, { canonicalPr: OTHER_PR, at: '2026-03-05T10:00:00Z', id: 'rv-8' });
    const connectionId = asConnectionId(c);
    const comment: ReviewComment = {
      id: 'cm-8',
      idKind: 'native',
      pullRequestId: `pr-${OTHER_PR}`,
      canonicalPullRequestId: OTHER_PR,
      author: { provider: PROV_ALPHA, instanceBaseUrl: BASE_URL, email: DEV_EMAIL },
      createdAt: instant('2026-03-05T11:00:00Z'),
      kind: 'general',
      source: {
        provider: PROV_ALPHA,
        connectionId,
        instanceBaseUrl: BASE_URL,
        externalId: 'cm-8',
        endpoint: 'fixture',
        fetchedAt: instant('2026-01-01T00:00:00Z'),
        syncRunId: 'run-1',
        contractVersion: '1.0.0',
        mapperVersion: 1,
      },
    };
    f.reviewComments.push(comment);
  }
  return f.build();
}

function run(input: AnalyticsInput, extra: Partial<AnalyticsParams> = {}): AnalyticsResult {
  return computeAnalytics(input, { ...yearParams(2026, NOW), ...extra });
}

function headline(r: AnalyticsResult) {
  const per = (c: string) => r.perConnection.find((p) => p.connectionId === c);
  return {
    commits: value(r.commits.total).value,
    authored: value(r.pullRequests.authored),
    merged: value(r.pullRequests.merged),
    open: value(r.pullRequests.open),
    prsReviewed: value(r.reviews.prsReviewed),
    reviewComments: value(r.reviews.reviewComments),
    c2: per('c2') === undefined ? null : { prsMerged: value(per('c2')!.prsMerged), reviewsGiven: value(per('c2')!.reviewsGiven) },
  };
}

const ONE = { commits: 1, authored: 1, merged: 1, open: 0, prsReviewed: 1, reviewComments: 1 };

describe('canonical PR copy is picked among the selected copies', () => {
  it('unfiltered: every canonical PR counts once', () => {
    expect(headline(run(world()))).toEqual({ ...ONE, c2: { prsMerged: 1, reviewsGiven: 1 } });
  });

  it('filtered to the lower-priority connection, its PRs, reviews and comments still count', () => {
    expect(headline(run(world(), { connectionIds: [asConnectionId('c2')] }))).toEqual({ ...ONE, c2: { prsMerged: 1, reviewsGiven: 1 } });
  });

  it('filtered to the lower-priority repository, its PRs, reviews and comments still count', () => {
    expect(headline(run(world(), { repositoryIds: ['r2'] }))).toEqual({ ...ONE, c2: { prsMerged: 1, reviewsGiven: 1 } });
    // Each copy is credited to its own lineage: the PR sits in r2's repository group.
    const groups = value(run(world(), { repositoryIds: ['r2'] }).commits.byRepoGroup);
    expect(groups.map((g) => [g.label, g.commits, g.prs, g.reviews])).toEqual([['octo-org/shared', 1, 1, 1]]);
  });

  it('filtered to the higher-priority connection, the counts are the same', () => {
    expect(headline(run(world(), { connectionIds: [asConnectionId('c1')] }))).toEqual({ ...ONE, c2: null });
  });
});

describe('exclusion of one copy mirrors the commit rule', () => {
  for (const excluded of ['r1', 'r2']) {
    it(`sha_set: excluding ${excluded} removes the PR, its review and comment like the shared commit`, () => {
      const input = { ...world(), excludedRepositoryIds: [excluded] };
      const r = headline(run(input, { exclusionMode: 'sha_set' }));
      expect(r).toMatchObject({ authored: 0, merged: 0, prsReviewed: 0, reviewComments: 0 });
      // The shared commit is gone too (§10.1 rule 4).
      expect(r.commits).toBe(0);
    });

    it(`this_copy_only: excluding ${excluded} keeps the PR through the other copy`, () => {
      const input = { ...world(), excludedRepositoryIds: [excluded] };
      expect(headline(run(input, { exclusionMode: 'this_copy_only' }))).toMatchObject(ONE);
    });
  }
});
