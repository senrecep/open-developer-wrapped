// Lookup view model: the calendar runs through analytics, provider counts stay provider counts, the projection holds
// only allow-listed fields, and nothing ranks or invents a metric the aggregate cannot support.
import { describe, expect, it } from 'vitest';
import type { ProviderId } from '@odw/domain';
import { buildLookupViewModel, type LookupSource } from './lookup.js';
import { LOOKUP_UNAVAILABLE_METRICS } from './lookup-types.js';

function source(over: Partial<LookupSource> = {}): LookupSource {
  return {
    provider: 'example' as ProviderId,
    instance: 'https://api.example.test',
    providerName: 'Example',
    externalId: '583231',
    login: 'octocat',
    profileUrl: 'https://example.test/octocat',
    year: 2026,
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-03-10T12:00:00.000Z',
    fetchedAt: '2026-03-10T12:00:00.000Z',
    calendar: [
      { date: '2026-01-01', count: 2 },
      { date: '2026-01-02', count: 1 },
      { date: '2026-01-03', count: 4 },
      { date: '2026-01-05', count: 0 },
      { date: '2026-02-10', count: 3 },
      { date: '2026-03-10', count: 1 },
    ],
    calendarLabel: 'Example contributions',
    calendarCaveat: 'Calendar caveat.',
    totals: { commits: 9, pullRequests: 2, reviews: 1, issues: 0, restricted: 5, repositoriesWithCommits: 3 },
    topRepositories: [{ nameWithOwner: 'octocat/hello-world', commits: 6, language: 'TypeScript' }],
    repositoriesTruncated: false,
    ...over,
  };
}

describe('buildLookupViewModel', () => {
  it('derives contribution figures from the calendar only, inside the period', () => {
    const vm = buildLookupViewModel(source());
    expect(vm.period).toEqual({ start: '2026-01-01', endExclusive: '2026-03-11', complete: false });
    expect(vm.contributions).toMatchObject({
      total: 11,
      label: 'Example contributions',
      caveat: 'Calendar caveat.',
      activeDays: 5,
      longestStreak: 3,
      busiestDay: { date: '2026-01-03', count: 4 },
      byMonth: [
        { month: '2026-01', count: 7 },
        { month: '2026-02', count: 3 },
        { month: '2026-03', count: 1 },
      ],
    });
  });

  it('a past year is complete and lists twelve months', () => {
    const vm = buildLookupViewModel(source({ year: 2025, from: '2025-01-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z', calendar: [{ date: '2025-12-31', count: 1 }] }));
    expect(vm.period).toEqual({ start: '2025-01-01', endExclusive: '2026-01-01', complete: true });
    expect(vm.contributions.byMonth).toHaveLength(12);
    expect(vm.contributions.total).toBe(1);
  });

  it('carries the provider counts as provider counts and private work as a count only', () => {
    const vm = buildLookupViewModel(source({ repositoriesTruncated: true }));
    expect(vm.providerCounts).toEqual({ commits: { value: 9 }, pullRequests: { value: 2 }, reviews: { value: 1 }, issues: { value: 0 } });
    expect(vm.privateContributions).toBe(5);
    expect(vm.topRepositories).toEqual({ items: [{ name: 'octocat/hello-world', commits: 6, language: 'TypeScript' }], lowerBound: true, repositoriesWithCommits: 3 });
    expect(vm.unavailable).toEqual(LOOKUP_UNAVAILABLE_METRICS);
  });

  it('holds exactly the allow-listed fields: no id, no instance, no rank or percentile', () => {
    const vm = buildLookupViewModel(source());
    expect(Object.keys(vm).sort()).toEqual(
      ['account', 'contributions', 'fetchedAt', 'lane', 'period', 'privateContributions', 'providerCounts', 'providerName', 'topRepositories', 'unavailable', 'version', 'year'].sort(),
    );
    expect(Object.keys(vm.account).sort()).toEqual(['login', 'profileUrl']);
    const text = JSON.stringify(vm);
    expect(text).not.toContain('583231');
    expect(text).not.toContain('api.example.test');
    expect(text).not.toMatch(/rank|percentile|archetype/i);
  });
});

describe('buildLookupViewModel: events basis (an event-feed provider)', () => {
  const basis = {
    kind: 'events' as const,
    approximate: true as const,
    partial: true,
    coverageStart: '2023-06-16',
    noData: false,
    retentionLabel: 'Example event retention',
    countLabels: { commits: ['pushed commit', 'pushed commits'], pullRequests: ['merge request', 'merge requests'], reviews: ['approval', 'approvals'], issues: ['issue', 'issues'] },
  } as const;

  it('a calendar report has no basis key at all (its stored bytes and ETag stay as before)', () => {
    const vm = buildLookupViewModel(source());
    expect('basis' in vm).toBe(false);
    expect(Object.keys(vm)).not.toContain('basis');
    expect(JSON.stringify(vm)).not.toContain('basis');
  });

  it('carries the events and approximate labels, partial and coverage, and lists private and repository figures as unavailable', () => {
    const vm = buildLookupViewModel(source({ basis }));
    expect(vm.basis).toEqual({ ...basis, countLabels: { ...basis.countLabels } });
    expect(Object.keys(vm).at(-1)).toBe('basis');
    expect(vm.unavailable).toEqual(expect.arrayContaining(['private_contributions', 'top_repositories']));
    expect(JSON.stringify(vm)).not.toMatch(/rank|percentile|archetype/i);
  });

  it('refuses a malformed coverage date', () => {
    expect(() => buildLookupViewModel(source({ basis: { ...basis, coverageStart: '2023-13-40' } }))).toThrow();
  });
});

describe('buildLookupViewModel: repository coverage (an own-token report counted repository by repository)', () => {
  const repoCoverage = {
    kind: 'repos' as const,
    partial: true,
    repositoriesRead: 20,
    repositoriesTotal: 34,
    commitsLowerBound: true as const,
    countLabels: { commits: ['commit', 'commits'], pullRequests: ['pull request opened', 'pull requests opened'] },
  } as const;
  // The counted commits by day and by repository (each adds up to the commit total), as the Bitbucket lane gives them.
  const repos = (over: Partial<LookupSource> = {}) =>
    source({
      calendar: [
        { date: '2026-01-02', count: 3 },
        { date: '2026-01-03', count: 2 },
        { date: '2026-02-20', count: 4 },
        { date: '2026-03-09', count: 3 },
      ],
      totals: { commits: 12, pullRequests: 3, reviews: 0, issues: 0, restricted: null, repositoriesWithCommits: 2 },
      topRepositories: [
        { nameWithOwner: 'example-org/alpha', commits: 9, language: null },
        { nameWithOwner: 'example-org/beta', commits: 3, language: null },
      ],
      repositoriesTruncated: true,
      repoCoverage,
      ...over,
    });

  it('a calendar report has no repoCoverage key at all', () => {
    expect(Object.keys(buildLookupViewModel(source()))).not.toContain('repoCoverage');
  });

  it('carries the coverage last and lists the calendar, reviews, issues and private count as unavailable (never zero)', () => {
    const vm = buildLookupViewModel(repos());
    expect(vm.repoCoverage).toEqual({ ...repoCoverage, countLabels: { ...repoCoverage.countLabels } });
    expect(Object.keys(vm).at(-1)).toBe('repoCoverage');
    expect(vm.providerCounts).toMatchObject({ commits: { value: 12 }, pullRequests: { value: 3 } });
    expect(vm.unavailable).toEqual(expect.arrayContaining(['contribution_calendar', 'reviews', 'issues', 'private_contributions']));
    // The repositories read are named with their commits, so they are not listed as unavailable.
    expect(vm.unavailable).not.toContain('top_repositories');
    expect(JSON.stringify(vm)).not.toMatch(/rank|percentile|archetype/i);
  });

  it('derives active days, the longest run and commits by month from the counted commits, matching the commit total', () => {
    const vm = buildLookupViewModel(repos());
    const c = vm.contributions;
    expect(c.total).toBe(vm.providerCounts.commits.value);
    expect(c.byMonth).toEqual([
      { month: '2026-01', count: 5 },
      { month: '2026-02', count: 4 },
      { month: '2026-03', count: 3 },
    ]);
    expect(c.byMonth.reduce((sum, m) => sum + m.count, 0)).toBe(vm.providerCounts.commits.value);
    expect([c.activeDays, c.longestStreak]).toEqual([4, 2]);
    expect(c.busiestDay).toEqual({ date: '2026-02-20', count: 4 });
    expect(vm.topRepositories).toEqual({
      items: [
        { name: 'example-org/alpha', commits: 9, language: null },
        { name: 'example-org/beta', commits: 3, language: null },
      ],
      lowerBound: true,
      repositoriesWithCommits: 2,
    });
  });

  it('refuses read more than total, or a negative or fractional count', () => {
    for (const bad of [{ repositoriesRead: 5, repositoriesTotal: 4 }, { repositoriesRead: -1 }, { repositoriesTotal: 1.5 }]) {
      expect(() => buildLookupViewModel(repos({ repoCoverage: { ...repoCoverage, ...bad } }))).toThrow();
    }
  });
});
