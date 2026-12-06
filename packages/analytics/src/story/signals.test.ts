// Direct tests of the story signals derived from real fixtures (computeStory), at the window and rule edges.
import { describe, expect, it } from 'vitest';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, monthRange, withCreatedAt, yearParams } from '../test-support/index.js';
import { computeStory } from './index.js';

const params = yearParams(2025, DEFAULT_NOW);

function base(repos: string[], from = '2024-12'): FixtureBuilder {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA);
  for (const r of repos) b.repo(r, 'c1').cells(r, monthRange(from, '2025-12'));
  return b;
}

describe('computeSignals', () => {
  it('night (22:00-03:59) and early (05:00-08:59) windows count author-time commits only', () => {
    const b = base(['r1']);
    const times = ['21:59', '22:00', '03:59', '04:00', '04:59', '05:00', '08:59', '09:00'];
    times.forEach((t, i) => b.commit('r1', `2025-03-${String(i + 3).padStart(2, '0')}T${t}:00Z`));
    b.commit('r1', '2025-03-20T23:00:00Z', { authorAt: null, committerAt: null, providerDateKind: 'unknown' });
    const s = computeStory(b.build(), params).signals;
    expect(s.totalCommits).toBe(9);
    expect(s.commitsWithAuthorTime).toBe(8);
    expect(s.nightCommits).toBe(2);
    expect(s.earlyCommits).toBe(2);
    expect(s.unknownDateKindShare).toBeCloseTo(1 / 9);
  });

  it('new repositories: decidable by createdAt in the period or by coverage reaching back a year', () => {
    const b = base(['n1', 'n2', 'n3']);
    for (const r of ['n1', 'n2', 'n3']) b.commit(r, '2025-05-06T14:00:00Z');
    let input = b.build();
    for (const r of ['n1', 'n2', 'n3']) input = withCreatedAt(input, r, '2025-04-01T00:00:00Z');
    const story = computeStory(input, params);
    expect(story.signals.newRepos).toEqual({ decidable: 3, active: 3, qualifying: 3 });
    expect(story.insights.find((i) => i.id === 'new_repos')).toMatchObject({ count: 3 });

    const old = base(['o1', 'o2'], '2023-12');
    old.commit('o1', '2024-06-04T14:00:00Z');
    old.commit('o1', '2025-06-03T14:00:00Z');
    old.commit('o2', '2025-06-03T14:00:00Z');
    expect(computeStory(old.build(), params).signals.newRepos).toEqual({ decidable: 2, active: 2, qualifying: 1 });

    const late = base(['l1']);
    late.commit('l1', '2025-06-03T14:00:00Z');
    expect(computeStory(late.build(), params).signals.newRepos).toEqual({ decidable: 0, active: 1, qualifying: 0 });
  });

  it('streakMayBeLonger: an unsynced month of an active repository touching the streak', () => {
    const build = (gap: boolean): boolean => {
      const b = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
      const months = monthRange('2024-12', '2025-12');
      b.cells('r1', gap ? months.filter((m) => m !== '2025-02') : months);
      if (gap) b.cells('r1', ['2025-02'], 'not_synced');
      for (let d = 25; d <= 31; d += 1) b.commit('r1', `2025-01-${d}T14:00:00Z`);
      return computeStory(b.build(), params).signals.streakMayBeLonger;
    };
    expect(build(true)).toBe(true);
    expect(build(false)).toBe(false);
  });

  it('prMergedAtUnknownShare: merged PRs of the period without a usable merge date', () => {
    const b = base(['r1']);
    b.commit('r1', '2025-03-03T14:00:00Z');
    [1, 2, 3].forEach((n) => b.pr('r1', { number: n, createdAt: '2025-03-04T10:00:00Z', state: 'merged', mergedAt: 'unknown' }));
    b.pr('r1', { number: 4, createdAt: '2025-03-04T10:00:00Z', mergedAt: '2025-03-04T12:00:00Z', additions: 7, deletions: 3 });
    const s = computeStory(b.build(), params).signals;
    expect(s.prMergedAtUnknownShare).toBeCloseTo(0.75);
    expect(s.biggestPr).toEqual({ repositoryFullName: 'octo-org/r1', number: 4, measure: 'lines', value: 10 });
  });
});
