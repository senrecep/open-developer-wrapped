// The fast-lane share card: an allow-list over the stored lookup view model (no private count, no rank), the
// provider's own label and caveat verbatim, honest partial and "so far" wording, and every size and theme.
import type { ProviderId } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { lookupCardData, renderLookupCardSvg } from './lookup-card.js';
import { buildLookupViewModel, type LookupSource } from './lookup.js';
import { CARD_THEMES } from './share/card/themes.js';

const PRIVATE = 987_654;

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
      { date: '2026-02-10', count: 3 },
    ],
    calendarLabel: 'Example contributions',
    calendarCaveat: 'Counts only what the provider shows on the public profile.',
    totals: { commits: 9, pullRequests: 2, reviews: 1, issues: 0, restricted: PRIVATE, repositoriesWithCommits: 3 },
    topRepositories: [{ nameWithOwner: 'octocat/hello-world', commits: 6, language: 'TypeScript' }],
    repositoriesTruncated: true,
    ...over,
  };
}

const payload = (over: Partial<LookupSource> = {}) => JSON.parse(JSON.stringify(buildLookupViewModel(source(over)))) as Record<string, unknown>;

describe('lookupCardData', () => {
  it('picks only the drawn fields: never the private count', () => {
    const d = lookupCardData(payload())!;
    expect(d).not.toBeNull();
    expect(JSON.stringify(d)).not.toContain(String(PRIVATE));
    expect(Object.keys(d).sort()).toEqual(
      ['activeDays', 'caveat', 'complete', 'counts', 'label', 'login', 'longestStreak', 'months', 'partial', 'providerName', 'repositories', 'total', 'year'].sort(),
    );
    expect(d).toMatchObject({ login: 'octocat', label: 'Example contributions', complete: false, partial: true, repositories: [{ name: 'octocat/hello-world', commits: 6 }] });
  });

  it('refuses another schema version or a wrong shape', () => {
    expect(lookupCardData(null)).toBeNull();
    expect(lookupCardData({ ...payload(), version: 999 })).toBeNull();
    expect(lookupCardData({ ...payload(), account: { login: 42 } })).toBeNull();
    const p = payload();
    (p['contributions'] as Record<string, unknown>)['total'] = -1;
    expect(lookupCardData(p)).toBeNull();
  });

  it('accepts every valid shape: the provider\'s full caveat, a year without activity and the longest login', () => {
    // A null here would leave a live page without its card, so valid stored copies must always draw.
    const p = payload();
    const c = p['contributions'] as Record<string, unknown>;
    c['caveat'] = 'x'.repeat(400);
    Object.assign(c, { total: 0, activeDays: 0, longestStreak: 0, byMonth: [] });
    p['topRepositories'] = { items: [], lowerBound: false, repositoriesWithCommits: 0 };
    (p['account'] as Record<string, unknown>)['login'] = 'a'.repeat(39);
    const d = lookupCardData(p);
    expect(d).not.toBeNull();
    expect(renderLookupCardSvg(d!, { size: 'landscape', theme: 'paper' })).toContain(`@${'a'.repeat(39)}`);
  });
});

describe('renderLookupCardSvg', () => {
  it('draws the provider label and caveat verbatim, "so far" and "partial list", and no private count or rank in any size or theme', () => {
    const d = lookupCardData(payload())!;
    for (const size of ['landscape', 'square', 'story'] as const) {
      for (const theme of CARD_THEMES) {
        const svg = renderLookupCardSvg(d, { size, theme });
        expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
        expect(svg).toContain('@octocat');
        expect(svg).toContain('Example contributions');
        expect(svg).toContain('2026 so far');
        expect(svg).toContain('Counted by Example');
        expect(svg).toContain('partial list');
        expect(svg).toContain('Counts only what the provider shows');
        expect(svg).not.toContain(String(PRIVATE));
        expect(svg).not.toContain('987,654');
        expect(svg).not.toMatch(/percentile|rank|top \d+ ?%/i);
      }
    }
  });

  it('a complete past year drops "so far"; a full repository list drops "partial list"', () => {
    const d = lookupCardData(payload({ year: 2025, from: '2025-01-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z', calendar: [{ date: '2025-12-31', count: 1 }], repositoriesTruncated: false }))!;
    const svg = renderLookupCardSvg(d, { size: 'landscape', theme: 'paper' });
    expect(svg).toContain('>2025<');
    expect(svg).not.toContain('so far');
    expect(svg).not.toContain('partial list');
  });

  it('escapes markup in a repository name', () => {
    const d = { ...lookupCardData(payload())!, repositories: [{ name: 'octocat/<script>', commits: 1 }] };
    expect(renderLookupCardSvg(d, { size: 'landscape', theme: 'paper' })).not.toContain('<script>');
  });
});

describe('events basis (an event-feed provider)', () => {
  const basis = {
    kind: 'events' as const,
    approximate: true as const,
    partial: false,
    coverageStart: null,
    noData: false,
    retentionLabel: 'Example event retention',
    countLabels: { commits: ['pushed commit', 'pushed commits'], pullRequests: ['merge request', 'merge requests'], reviews: ['approval', 'approvals'], issues: ['issue', 'issues'] },
  } as const;

  it('labels every figure approximate and public events, never draws repositories or a private count', () => {
    const d = lookupCardData(payload({ basis, totals: { commits: 9, pullRequests: 2, reviews: 1, issues: 0, restricted: 0, repositoriesWithCommits: 3 }, topRepositories: [] }))!;
    expect(d).not.toBeNull();
    const svg = renderLookupCardSvg(d, { size: 'landscape', theme: 'paper' });
    expect(svg).toContain('Fast report · public events');
    expect(svg).toContain('Approximate, from Example');
    expect(svg).toContain('pushed commits');
    expect(renderLookupCardSvg(d, { size: 'story', theme: 'paper' })).toContain('Public events per month');
    expect(svg).not.toContain('Top public repositories');
    expect(svg).not.toMatch(/percentile|rank|top \d+ ?%/i);
  });

  it('a cut-short read says partial; a year that straddles the retention names its coverage start', () => {
    const d = lookupCardData(payload({ basis: { ...basis, partial: true, coverageStart: '2023-06-16' }, year: 2023, from: '2023-06-16T00:00:00.000Z', to: '2024-01-01T00:00:00.000Z', calendar: [{ date: '2023-07-01', count: 1 }] }))!;
    const svg = renderLookupCardSvg(d, { size: 'landscape', theme: 'paper' });
    expect(svg).toContain('public events · partial');
    expect(svg).toContain('No data before 2023-06-16 (Example event retention).');
  });

  it('a "no data" year (past the event retention) draws no card at all, never zeros; a malformed basis neither', () => {
    expect(lookupCardData(payload({ basis: { ...basis, noData: true }, calendar: [] }))).toBeNull();
    const p = payload({ basis });
    expect(lookupCardData({ ...p, basis: { ...(p['basis'] as object), kind: 'calendar' } })).toBeNull();
    expect(lookupCardData({ ...p, basis: { ...(p['basis'] as object), partial: 'yes' } })).toBeNull();
    expect(lookupCardData({ ...p, basis: 'events' })).toBeNull();
  });
});
