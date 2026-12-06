// Behaviour tests for computeAnalytics: exclusions, scope, orphans, fork credit, gates, YoY, PR edge cases, config hash.
import { describe, expect, it } from 'vitest';
import { asDeveloperId } from '@odw/domain';
import { buildCanonical, computeAnalytics, configHash } from './index.js';
import { DEV_EMAIL, DEVELOPER_ID, FixtureBuilder, OTHER_EMAIL, PROV_ALPHA, PROV_BETA, instant, makeParams, sha, value, yearParams } from './test-support/index.js';

const NOW = '2026-12-05T12:00:00Z';
const Y2026 = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];

function commits(r: ReturnType<typeof computeAnalytics>): number {
  return value(r.commits.total).value;
}

describe('exclusions', () => {
  /** SHA 1 lives in r1 and r2 (different lineages); SHA 2 only in r1. r2 is excluded. */
  function shared() {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').repo('r2', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', {}, sha(1));
    f.commit('r2', '2026-03-02T10:00:00Z', {}, sha(1));
    f.commit('r1', '2026-03-03T10:00:00Z', {}, sha(2));
    f.cells('r1', ['2026-03'], 'synced').cells('r2', ['2026-03'], 'synced');
    f.excluded = ['r2'];
    return f.build();
  }

  it('sha_set removes every copy of an excluded repository’s SHAs', () => {
    // SHA 1 is in excluded r2 → dropped everywhere; SHA 2 stays.
    expect(commits(computeAnalytics(shared(), yearParams(2026, NOW, { exclusionMode: 'sha_set' })))).toBe(1);
  });

  it('this_copy_only removes only the excluded copy', () => {
    // SHA 1 still counts through r1.
    expect(commits(computeAnalytics(shared(), yearParams(2026, NOW, { exclusionMode: 'this_copy_only' })))).toBe(2);
  });
});

describe('branch scope and orphans', () => {
  function input() {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.commit('r1', '2026-03-03T10:00:00Z', { onDefaultBranch: false });
    f.commit('r1', '2026-03-04T10:00:00Z', { reachable: false, onDefaultBranch: false });
    f.cells('r1', ['2026-03'], 'synced');
    return f.build();
  }

  it('all_branches counts reachable commits; orphans are a separate opt-in count', () => {
    const r = computeAnalytics(input(), yearParams(2026, NOW));
    // Mar 2 + Mar 3 reachable; Mar 4 unreachable.
    expect(commits(r)).toBe(2);
    expect(r.commits.orphaned).toEqual({ status: 'not_collected', reason: 'disabled_by_user' });
    const withOrphans = computeAnalytics(input(), yearParams(2026, NOW, { includeOrphaned: true }));
    expect(withOrphans.commits.orphaned).toEqual({ status: 'available', value: 1 });
    expect(commits(withOrphans)).toBe(2);
  });

  it('default_branch scope (global or per-repository override) counts only default-branch commits', () => {
    expect(commits(computeAnalytics(input(), yearParams(2026, NOW, { scope: 'default_branch' })))).toBe(1);
    expect(commits(computeAnalytics(input(), yearParams(2026, NOW, { overrides: { r1: 'default_branch' } })))).toBe(1);
  });
});

describe('fork credit', () => {
  function input() {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('up', 'c1').repo('fork', 'c1', { isFork: true });
    f.commit('up', '2026-03-02T10:00:00Z', {}, sha(1));
    f.commit('fork', '2026-03-02T10:00:00Z', {}, sha(1));
    f.cells('up', ['2026-03'], 'synced').cells('fork', ['2026-03'], 'synced');
    return f.build();
  }

  it('upstream credits only the non-fork repository; both credits each lineage; the total counts once', () => {
    const up = computeAnalytics(input(), yearParams(2026, NOW, { forkCredit: 'upstream' }));
    expect(commits(up)).toBe(1);
    expect(value(up.commits.byRepoGroup).map((l) => [l.label, l.commits])).toEqual([['octo-org/up', 1]]);
    const both = computeAnalytics(input(), yearParams(2026, NOW, { forkCredit: 'both' }));
    expect(commits(both)).toBe(1);
    expect(value(both.commits.byRepoGroup).map((l) => [l.label, l.commits])).toEqual([
      ['octo-org/fork', 1],
      ['octo-org/up', 1],
    ]);
  });
});

describe('attribution', () => {
  it('a manual attribution credits a commit by an unknown author', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    const s = f.commit('r1', '2026-03-02T10:00:00Z', { email: OTHER_EMAIL });
    f.cells('r1', ['2026-03'], 'synced');
    expect(commits(computeAnalytics(f.build(), yearParams(2026, NOW)))).toBe(0);
    f.manualAttributions.push({ developerId: DEVELOPER_ID, sha: s, attributionPath: 'manual' });
    // Another developer's manual row is ignored.
    f.manualAttributions.push({ developerId: asDeveloperId('someone-else'), sha: s, attributionPath: 'manual' });
    const input = f.build();
    expect(commits(computeAnalytics(input, yearParams(2026, NOW)))).toBe(1);
    expect(buildCanonical(input, yearParams(2026, NOW)).attribution.get(s)).toBe('manual');
  });

  it('takes stats from the first copy in (priority, connection, repository) order and flags a conflict', () => {
    const f = new FixtureBuilder().connection('c2', PROV_BETA, { priority: 1 }).connection('c1', PROV_ALPHA, { priority: 0 }).repo('rb', 'c2').repo('ra', 'c1');
    f.commit('rb', '2026-03-02T10:00:00Z', { additions: 5, deletions: 1 }, sha(4));
    f.commit('ra', '2026-03-02T10:00:00Z', { additions: 3, deletions: 1 }, sha(4));
    const c = buildCanonical(f.build(), yearParams(2026, NOW)).commits.get(sha(4));
    // c1 has priority 0 → its additions 3 win; additions differ (3 vs 5) → conflict; deletions agree.
    expect(c?.stats.additions).toEqual({ status: 'available', value: 3 });
    expect(c?.stats.deletions).toEqual({ status: 'available', value: 1 });
    expect(c?.statsConflict).toBe(true);
    expect(c?.observationCount).toBe(2);
  });

  it('reports a parent mismatch between copies of one SHA', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').repo('r2', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { parents: 1 }, sha(9));
    f.commit('r2', '2026-03-02T10:00:00Z', { parents: 2 }, sha(9));
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(r.issues).toEqual([{ code: 'sha_parent_mismatch', sha: sha(9) }]);
  });
});

describe('capability gates', () => {
  it('not_synced_yet when no selected connection has synced', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(r.commits.total).toEqual({ status: 'not_collected', reason: 'not_synced_yet' });
    expect(r.pullRequests.merged).toEqual({ status: 'not_collected', reason: 'not_synced_yet' });
  });

  it('identity_unresolved when there is no confirmed alias', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.aliases = [];
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(r.commits.total).toEqual({ status: 'unavailable', reason: 'identity_unresolved' });
    expect(r.identity.unresolvedConnectionIds).toEqual(['c1']);
  });

  it('an unsupported capability carries the connection’s reason; another connection can supply it', () => {
    const noStats = { capabilities: { states: { commitStats: { support: 'unavailable' as const, reason: 'provider_does_not_support' as const } } } };
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, noStats).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { additions: 3, deletions: 1 });
    f.cells('r1', ['2026-03'], 'synced');
    expect(computeAnalytics(f.build(), yearParams(2026, NOW)).lines.added).toEqual({ status: 'unavailable', reason: 'provider_does_not_support' });

    f.connection('c2', PROV_BETA).repo('r2', 'c2');
    f.commit('r2', '2026-03-03T10:00:00Z', { additions: 7, deletions: 2 });
    f.cells('r2', ['2026-03'], 'synced');
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(r.lines.added.status).toBe('available');
    // Commit counts are split per connection: one commit each.
    expect(r.perConnection.map((p) => [p.connectionId, value(p.commits)])).toEqual([
      ['c1', 1],
      ['c2', 1],
    ]);
  });
});

describe('year over year', () => {
  function input(prev: number, cur: number) {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    for (let i = 0; i < prev; i += 1) f.commit('r1', `2025-03-${String(i + 1).padStart(2, '0')}T10:00:00Z`);
    for (let i = 0; i < cur; i += 1) f.commit('r1', `2026-03-${String(i + 1).padStart(2, '0')}T10:00:00Z`);
    f.cells('r1', ['2025-03', '2026-03'], 'synced');
    return f.build();
  }

  it('compares when coverage is complete and the previous value is at least 10', () => {
    const r = computeAnalytics(input(20, 25), yearParams(2026, NOW));
    const m = value(r.yoy).metrics.find((x) => x.metric === 'commits');
    // (25 − 20) / 20 = 0.25.
    expect(m).toEqual({ metric: 'commits', current: 25, previous: 20, comparable: true, reason: null, deltaRatio: 0.25 });
  });

  it('withholds the delta when the previous value is below 10', () => {
    const r = computeAnalytics(input(5, 25), yearParams(2026, NOW));
    const m = value(r.yoy).metrics.find((x) => x.metric === 'commits');
    expect(m).toEqual({ metric: 'commits', current: 25, previous: 5, comparable: false, reason: 'previous_below_threshold', deltaRatio: null });
  });

  it('withholds the delta when coverage is below 90 %', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    for (let i = 0; i < 12; i += 1) f.commit('r1', `2025-03-${String(i + 1).padStart(2, '0')}T10:00:00Z`);
    for (let i = 0; i < 12; i += 1) f.commit('r1', `2026-03-${String(i + 1).padStart(2, '0')}T10:00:00Z`);
    // 2025-03 cell missing → previous coverage 0.
    f.cells('r1', ['2026-03'], 'synced');
    const m = value(computeAnalytics(f.build(), yearParams(2026, NOW)).yoy).metrics.find((x) => x.metric === 'commits');
    expect(m?.reason).toBe('coverage_below_threshold');
  });

  it('year-to-date compares against the same elapsed span of the previous year', () => {
    // Today 2026-03-10: the previous window is 2025-01-01..2025-03-10.
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: '2026-03-10T06:00:00Z' }).repo('r1', 'c1');
    for (let i = 0; i < 12; i += 1) f.commit('r1', `2025-03-0${(i % 9) + 1}T${String(10 + Math.floor(i / 9)).padStart(2, '0')}:00:00Z`);
    f.commit('r1', '2025-03-20T10:00:00Z');
    for (let i = 0; i < 12; i += 1) f.commit('r1', `2026-03-0${(i % 9) + 1}T${String(10 + Math.floor(i / 9)).padStart(2, '0')}:00:00Z`);
    f.cells('r1', ['2025-03', '2026-03'], 'synced');
    const y = value(computeAnalytics(f.build(), yearParams(2026, '2026-03-10T12:00:00Z')).yoy);
    expect(y.previousPeriod).toEqual({ start: '2025-01-01', endExclusive: '2026-01-01', periodEnd: '2025-03-11' });
    // 2025-03-20 is after the elapsed span → 12 vs 12.
    expect(y.metrics.find((x) => x.metric === 'commits')).toEqual({ metric: 'commits', current: 12, previous: 12, comparable: true, reason: null, deltaRatio: 0 });
  });
});

describe('pull requests', () => {
  it('counts merged-date-unknown separately and needs a known draft flag', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.pr('r1', { number: 1, createdAt: '2026-03-01T00:00:00Z', state: 'merged', mergedAt: 'unknown' });
    f.pr('r1', { number: 2, createdAt: '2026-03-02T00:00:00Z', mergedAt: '2026-03-03T00:00:00Z' });
    f.pr('r1', { number: 3, createdAt: '2026-03-04T00:00:00Z', state: 'open', isDraft: null });
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(r.pullRequests.authored).toEqual({ status: 'available', value: 3 });
    expect(r.pullRequests.merged).toEqual({ status: 'available', value: 1 });
    expect(r.pullRequests.mergedDateUnknown).toEqual({ status: 'available', value: 1 });
    expect(r.pullRequests.open).toEqual({ status: 'available', value: 1 });
    expect(r.pullRequests.draft).toEqual({ status: 'unavailable', reason: 'provider_does_not_support' });
    // PR 2: 24 h.
    expect(r.pullRequests.lifetimeMedianHours).toEqual({ status: 'available', value: 24 });
  });
});

describe('asOf: an instant cut for frozen reports (P5-R3-03)', () => {
  function build(): FixtureBuilder {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-06-15T09:00:00Z');
    f.commit('r1', '2026-06-15T15:00:00Z');
    f.pr('r1', { number: 1, createdAt: '2026-06-01T00:00:00Z', mergedAt: '2026-06-15T16:00:00Z' });
    f.pr('r1', { number: 2, createdAt: '2026-06-15T14:00:00Z', state: 'open' });
    f.review('c1', { canonicalPr: 'cpr-upstream-9', at: '2026-06-15T10:00:00Z' });
    f.review('c1', { canonicalPr: 'cpr-upstream-9', at: '2026-06-15T17:00:00Z', id: 'rv-late' });
    return f;
  }

  it('drops commits, PRs and reviews after the instant and reopens a PR merged after it', () => {
    const r = computeAnalytics(build().build(), { ...yearParams(2026, NOW), asOf: instant('2026-06-15T12:00:00Z') });
    expect(commits(r)).toBe(1);
    expect(r.pullRequests.authored).toEqual({ status: 'available', value: 1 });
    expect(r.pullRequests.merged).toEqual({ status: 'available', value: 0 });
    expect(r.pullRequests.open).toEqual({ status: 'available', value: 1 });
    expect(r.reviews.reviewEvents).toEqual({ status: 'available', value: 1 });
  });

  it('leaves the result unchanged when asOf is unset', () => {
    const r = computeAnalytics(build().build(), yearParams(2026, NOW));
    expect(commits(r)).toBe(2);
    expect(r.pullRequests.authored).toEqual({ status: 'available', value: 2 });
    expect(r.pullRequests.merged).toEqual({ status: 'available', value: 1 });
    expect(r.reviews.reviewEvents).toEqual({ status: 'available', value: 2 });
  });
});

describe('authored vs reviewed ratio (§10.2: reviewsGiven / prsAuthored)', () => {
  function input(authored: number, reviewed: number) {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    for (let i = 1; i <= authored; i += 1) f.pr('r1', { number: i, createdAt: `2026-03-0${i}T10:00:00Z` });
    for (let i = 1; i <= reviewed; i += 1) f.review('c1', { canonicalPr: `cpr-other-${i}`, at: `2026-04-0${i}T10:00:00Z` });
    return computeAnalytics(f.build(), yearParams(2026, NOW));
  }

  it('divides reviews given by PRs authored', () => {
    // 2 authored, 6 reviewed → 6 / 2.
    expect(input(2, 6).reviews.authoredVsReviewedRatio).toEqual({ status: 'available', value: 3 });
  });

  it('is 0 when nothing was reviewed and at least 5 PRs were authored', () => {
    expect(input(5, 0).reviews.authoredVsReviewedRatio).toEqual({ status: 'available', value: 0 });
  });

  it('is zero_denominator when nothing was authored', () => {
    expect(input(0, 5).reviews.authoredVsReviewedRatio).toEqual({ status: 'unavailable', reason: 'zero_denominator' });
  });

  it('is insufficient_data below 5 PRs in total', () => {
    expect(input(1, 3).reviews.authoredVsReviewedRatio).toEqual({ status: 'unavailable', reason: 'insufficient_data' });
  });
});

describe('contributions', () => {
  it('sums the contribution calendar inside the elapsed period', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { capabilities: { calendarLabel: 'Contributions', calendarCaveat: 'Provider-defined.' } });
    f.contribution('c1', '2026-03-02', 4).contribution('c1', '2026-03-03', 1).contribution('c1', '2025-12-31', 9);
    const c = value(computeAnalytics(f.build(), yearParams(2026, NOW)).contributions);
    // 4 + 1; 2025-12-31 is outside 2026.
    expect(c.total).toBe(5);
    expect(c.calendarLabel).toBe('Contributions');
    expect(c.caveat).toBe('Provider-defined.');
  });
});

describe('config hash', () => {
  it('is stable, ignores the period and now, and changes with the configuration', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.cells('r1', Y2026, 'synced');
    const input = f.build();
    const a = configHash(input, yearParams(2026, NOW));
    expect(configHash(input, yearParams(2026, NOW))).toBe(a);
    expect(configHash(input, makeParams({ now: '2026-06-01T00:00:00Z', kind: 'month', start: '2026-03-01', endExclusive: '2026-04-01' }))).toBe(a);
    expect(configHash(input, yearParams(2026, NOW, { scope: 'default_branch' }))).not.toBe(a);
    expect(computeAnalytics(input, yearParams(2026, NOW)).configHash).toBe(a);
  });
});

describe('message and verification availability (§10: never claim the provider lacks what was only not collected)', () => {
  /** Two counted commits whose message and signature were not collected (promoted rows before their detail batch). */
  function notYetCollected(o: { verified?: boolean | null; coAuthorEmails?: string[] | null } = {}) {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { verified: null, coAuthorEmails: null });
    f.commit('r1', '2026-03-03T10:00:00Z', { verified: o.verified ?? null, coAuthorEmails: o.coAuthorEmails === undefined ? null : o.coAuthorEmails });
    f.cells('r1', ['2026-03'], 'synced');
    return computeAnalytics(f.build(), yearParams(2026, NOW));
  }

  it('reports not_collected, not provider_does_not_support, when no counted commit has the fact yet', () => {
    const r = notYetCollected();
    expect(r.verifiedShare).toEqual({ status: 'not_collected' });
    expect(r.message.medianLength).toEqual({ status: 'not_collected' });
    expect(r.message.conventionalTypes).toEqual({ status: 'not_collected' });
  });

  it('measures the commits that have the fact and reports the rest as coverage', () => {
    const r = notYetCollected({ verified: true, coAuthorEmails: [] });
    expect(r.verifiedShare).toEqual({ status: 'available', value: { value: 1, coverage: { available: 1, total: 2 } } });
    expect(r.message.medianLength).toEqual({ status: 'available', value: { value: 20, coverage: { available: 1, total: 2 } } });
  });
});

describe('co-authored commits (§10.2: not_collected unless the trailers of others’ commits were parsed)', () => {
  // The sync parses message trailers only for commits authored by a non-rejected alias (§12.4 step 4); others' commits
  // are minimal graph rows. A count over the observed commits would be a 0 nobody measured.
  it('is not_collected when only the developer’s own commits were observed', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { coAuthorEmails: [] });
    f.commit('r1', '2026-03-03T10:00:00Z', { coAuthorEmails: ['pair@example.com'] });
    f.cells('r1', ['2026-03'], 'synced');
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(commits(r)).toBe(2);
    expect(r.coAuthored).toEqual({ status: 'not_collected' });
  });

  it('stays not_collected when some unattributed commits (a suggested alias, a stranger) carry parsed trailers', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.aliases.push({ developerId: DEVELOPER_ID, alias: { kind: 'email', email: 'maybe@example.com' }, status: 'suggested', source: 'provider_email_api' });
    f.commit('r1', '2026-03-02T10:00:00Z', { coAuthorEmails: [] });
    f.commit('r1', '2026-03-03T10:00:00Z', { email: 'maybe@example.com', coAuthorEmails: [] });
    f.commit('r1', '2026-03-04T10:00:00Z', { email: OTHER_EMAIL, coAuthorEmails: [DEV_EMAIL] });
    f.cells('r1', ['2026-03'], 'synced');
    const r = computeAnalytics(f.build(), yearParams(2026, NOW));
    expect(commits(r)).toBe(1);
    expect(r.coAuthored).toEqual({ status: 'not_collected' });
  });

  it('keeps the capability gate’s own reason', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    expect(computeAnalytics(f.build(), yearParams(2026, NOW)).coAuthored).toEqual({ status: 'not_collected', reason: 'not_synced_yet' });
  });
});
