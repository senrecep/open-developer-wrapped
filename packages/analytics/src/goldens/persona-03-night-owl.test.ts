// Persona 3: late-night commits in Europe/Istanbul (UTC+3, no DST), bucketed by local date and hour.
import { describe, expect, it } from 'vitest';
import { computeAnalytics } from '../index.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, headline, value, yearParams } from '../test-support/index.js';

describe('persona: night owl', () => {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  f.commit('r1', '2026-04-01T20:30:00Z'); // 23:30 local, Apr 1
  f.commit('r1', '2026-04-02T21:15:00Z'); // 00:15 local, Apr 3
  f.commit('r1', '2026-04-03T22:00:00Z'); // 01:00 local, Apr 4
  f.commit('r1', '2026-04-05T10:00:00Z'); // 13:00 local, Apr 5
  f.cells('r1', ['2026-04'], 'synced');
  const r = computeAnalytics(f.build(), yearParams(2026, DEFAULT_NOW, { timezone: 'Europe/Istanbul' }));

  it('headline numbers', () => {
    // Local days Apr 1, 3, 4, 5 → 4 active days; longest run Apr 3-5 = 3; one expected cell, synced.
    expect(headline(r)).toEqual({ commits: 4, activeDays: 4, longestStreak: 3, coverageRatio: 1 });
  });

  it('hours are local', () => {
    const hours = value(r.commits.byHour);
    // One commit each at 23, 0, 1 and 13 local.
    expect([hours[23], hours[0], hours[1], hours[13]]).toEqual([1, 1, 1, 1]);
    expect(hours.reduce((s, n) => s + n, 0)).toBe(4);
    // All hours tie at 1: the earliest hour (0) wins.
    expect(value(r.activity.busiestHour)).toEqual({ hour: 0, count: 1 });
  });
});
