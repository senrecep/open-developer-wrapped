// Persona 4: four repositories with bytes, percentage, label and empty language snapshots.
import { describe, expect, it } from 'vitest';
import { computeAnalytics, OTHER_NONE } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: polyglot', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1').repo('rb', 'c1').repo('rc', 'c1').repo('rd', 'c1');
  f.commit('ra', '2026-06-01T10:00:00Z');
  f.commit('ra', '2026-06-02T10:00:00Z');
  f.commit('rb', '2026-06-03T10:00:00Z');
  f.commit('rc', '2026-06-04T10:00:00Z');
  f.commit('rd', '2026-06-10T10:00:00Z');
  f.pr('rb', { number: 1, createdAt: '2026-06-03T11:00:00Z' });
  f.language('ra', 'typescript', 'bytes', 300).language('ra', 'Go', 'bytes', 100);
  f.language('rb', 'Python', 'percentage', 50).language('rb', 'Rust', 'percentage', 50);
  f.language('rc', 'Kotlin', 'label', 1);
  // rd: languages supported, no rows → available empty map → "Other/none".
  for (const repo of ['ra', 'rb', 'rc', 'rd']) f.cells(repo, ['2026-06'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // 5 commits on Jun 1, 2, 3, 4, 10; longest Jun 1-4 = 4; 4 expected cells, all synced.
    expect(headline(r)).toEqual({ commits: 5, activeDays: 5, longestStreak: 4, coverageRatio: 1 });
  });

  it('activity-weighted language shares', () => {
    const langs = value(r.languages);
    // Weights: ra 2 commits, rb 1 commit + 1 PR = 2, rc 1, rd 1 → Σw = 6.
    // TypeScript 2·0.75/6 = 0.25; Python 2·0.5/6 = Rust = 1/6; Kotlin 1·1/6; Other/none 1/6; Go 2·0.25/6 = 1/12.
    const byName = new Map(langs.value.shares.map((s) => [s.language, s.share]));
    expect(byName.get('TypeScript')).toBeCloseTo(0.25, 12);
    expect(byName.get('Python')).toBeCloseTo(1 / 6, 12);
    expect(byName.get('Rust')).toBeCloseTo(1 / 6, 12);
    expect(byName.get('Kotlin')).toBeCloseTo(1 / 6, 12);
    expect(byName.get(OTHER_NONE)).toBeCloseTo(1 / 6, 12);
    expect(byName.get('Go')).toBeCloseTo(1 / 12, 12);
    expect(langs.value.shares[0]?.language).toBe('TypeScript');
    // label weight 1/6 ≤ 0.3 → not approximate; 4 of 4 weighted repositories covered.
    expect(langs.value.approximate).toBe(false);
    expect(langs.value.basisMix.label).toBeCloseTo(1 / 6, 12);
    expect(langs.coverage).toEqual({ available: 4, total: 4 });
  });
});
