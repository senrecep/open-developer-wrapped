// Persona 5: reviews far outnumber authored work.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: reviewer-heavy', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  f.commit('r1', '2026-05-04T10:00:00Z');
  f.pr('r1', { number: 1, createdAt: '2026-05-04T11:00:00Z', mergedAt: '2026-05-05T11:00:00Z' });
  // Six PRs by someone else (PR rows not stored), reviewed May 4-9; the one on May 6 collapsed twice.
  for (let i = 1; i <= 6; i += 1) {
    f.review('c1', { canonicalPr: `cpr-other-${i}`, at: `2026-05-0${i + 3}T12:00:00Z`, state: i <= 4 ? 'approved' : 'changes_requested', multiplicity: i === 3 ? 2 : 1 });
  }
  // A review on the developer's own PR is not "reviews given".
  f.review('c1', { canonicalPr: 'cpr-canon-r1-1', at: '2026-05-05T09:00:00Z', state: 'commented' });
  f.cells('r1', ['2026-05'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    expect(headline(r)).toEqual({ commits: 1, activeDays: 1, longestStreak: 1, coverageRatio: 1 });
  });

  it('reviews given and the authored-vs-reviewed ratio', () => {
    // 6 distinct non-authored PRs; events 5·1 + 2 = 7; approvals: PRs 1-4 with PR 3 counted twice = 5.
    expect(value(r.reviews.prsReviewed)).toBe(6);
    expect(value(r.reviews.reviewEvents)).toBe(7);
    expect(value(r.reviews.approvals)).toBe(5);
    // §10.2: reviewsGiven / prsAuthored. 1 authored + 6 reviewed = 7 ≥ 5 → ratio 6 / 1.
    expect(value(r.reviews.authoredVsReviewedRatio)).toBe(6);
    expect(value(r.reviews.byState)).toEqual([
      { state: 'approved', count: 5 },
      { state: 'changes_requested', count: 2 },
    ]);
    // PR 1 lived 24 h.
    expect(value(r.pullRequests.lifetimeMedianHours)).toBe(24);
  });
});
