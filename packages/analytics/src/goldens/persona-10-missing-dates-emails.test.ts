// Persona 10: commits without emails, without author dates, from bots and from other people.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, DEV_ACCOUNT, FixtureBuilder, OTHER_EMAIL, PROV_ALPHA, headline, yearParams } from '../test-support/index.js';

describe('persona: commits missing dates or emails', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1');
  // A: no email, but the provider account matches a confirmed alias → attributed.
  f.commit('r1', '2026-09-01T10:00:00Z', { email: null, account: DEV_ACCOUNT });
  // C: no author or committer date; the provider date of unknown kind is used → attributed, kind 'unknown'.
  f.commit('r1', '2026-09-02T10:00:00Z', { authorAt: null, committerAt: null, providerDateKind: 'unknown' });
  // B: no email and no account → not attributed.
  f.commit('r1', '2026-09-03T10:00:00Z', { email: null });
  // D: someone else.
  f.commit('r1', '2026-09-04T10:00:00Z', { email: OTHER_EMAIL });
  // E: a bot using the developer's email never matches.
  f.commit('r1', '2026-09-05T10:00:00Z', { isBot: true });
  f.cells('r1', ['2026-09'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW));

  it('headline numbers', () => {
    // Only A (Sep 1) and C (Sep 2) count → 2 commits, 2 days, run of 2; (r1, 09) synced.
    expect(headline(r)).toEqual({ commits: 2, activeDays: 2, longestStreak: 2, coverageRatio: 1 });
  });

  it('the unknown date kind is flagged', () => {
    expect(r.commits.unknownDateKindCount).toBe(1);
  });
});
