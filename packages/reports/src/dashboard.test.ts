// Dashboard view model: one test per tile state and section state, plus header, heatmap and streak-detail goldens.
import { describe, expect, it } from 'vitest';
import { DEV_EMAIL, FixtureBuilder, PROV_ALPHA, PROV_BETA, instant, makeParams, sha, yearParams } from '@odw/analytics/test-support';
import { computeStory, type AnalyticsInput, type CoAuthorRow } from '@odw/analytics';
import {
  CO_AUTHORED_LABEL,
  CO_AUTHORED_NOTE,
  DASHBOARD_KPI_ORDER,
  GENERIC_DATE_KIND_CAVEAT,
  HEADLINE_KPIS,
  KPI_ORDER,
  buildDashboard,
  coAuthoredCoverageDetail,
  formatNumber,
  linesCoverageDetail,
  linesCoverageFootnote,
  largestRemainder,
  notCollectedCta,
  periodLabel,
  staleDetail,
  type DashboardKpiId,
  type DashboardViewModel,
  type TileModel,
} from './index.js';
import { ALL_NOT_DETECTED_MESSAGE, LONGEST_STREAK_CARRIED_OVER, LONGEST_STREAK_MAY_BE_LONGER, NOT_DETECTED_REASON, OTHER_LANGUAGES, languagesModel, monthlyModel } from './dashboard.js';
import { buildWrapped } from './wrapped.js';
import { UNKNOWN_LANGUAGE_LABEL, wrappedLanguageRows } from './language-rows.js';
import { asConnectionId, type CapabilitySemantics } from '@odw/domain';

const CTX = { syncIssues: [], availableYears: [2025, 2026] };
const NOW = '2026-12-05T12:00:00Z';

function tile(vm: DashboardViewModel, id: DashboardKpiId): TileModel {
  const t = vm.kpis.find((k) => k.id === id);
  if (t === undefined) throw new Error(`missing tile ${id}`);
  return t;
}

/** Three commits on 2026-03-02/03/04 (UTC), all cells of 2026 synced. */
function basic(): FixtureBuilder {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  f.commit('r1', '2026-03-02T10:00:00Z', { additions: 10, deletions: 2 });
  f.commit('r1', '2026-03-03T10:00:00Z', { additions: 5, deletions: 0 });
  f.commit('r1', '2026-03-04T10:00:00Z', { additions: 1, deletions: 1 });
  f.cells('r1', ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'], 'synced');
  return f;
}

describe('kpi tiles', () => {
  it('has exactly nine readings in dashboard order with about-data anchors; Wrapped keeps its eight KPI ids', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(vm.kpis.map((k) => k.id)).toEqual(['commits', 'active_days', 'current_streak', 'longest_streak', 'active_repos', 'prs_opened', 'prs_merged', 'reviews_given', 'lines_changed']);
    expect(vm.kpis.map((k) => k.id)).toEqual([...DASHBOARD_KPI_ORDER]);
    expect(KPI_ORDER).toHaveLength(8);
    expect(vm.headline).toEqual(['commits', 'active_days', 'longest_streak', 'prs_opened', 'prs_merged', 'reviews_given']);
    expect(vm.headline).toEqual([...HEADLINE_KPIS]);
    expect(tile(vm, 'prs_opened').aboutHref).toBe('/about-data#prs-opened');
    expect(tile(vm, 'active_days').aboutHref).toBe('/about-data#active-days');
    expect(vm.schemaVersion).toBe(1);
    expect(vm.state).toBe('ready');
  });

  it('value: counts with full coverage', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'commits').state).toEqual({ kind: 'value', value: 3, display: '3' });
    // 10+2 + 5+0 + 1+1 = 19 lines.
    expect(tile(vm, 'lines_changed').state).toEqual({ kind: 'value', value: 19, display: '19' });
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 3, display: '3' });
    expect(tile(vm, 'longest_streak').detail).toBeNull();
  });

  it('zero: available but nothing in the period', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'prs_merged').state).toEqual({ kind: 'zero' });
    expect(tile(vm, 'reviews_given').state).toEqual({ kind: 'zero' });
    expect(tile(vm, 'prs_opened').state).toEqual({ kind: 'zero' });
  });

  it("active days reads 'of <days in period>'", () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    // 2026-01-01 .. 2026-12-05 inclusive = 339 elapsed days.
    expect(tile(vm, 'active_days').detail).toBe('of 339 days');
    expect(tile(vm, 'active_days').unit).toBe('days');
  });

  it('partial: a failing month with commits makes the commit count a lower bound', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1', { fullName: 'octo-org/alpha' }).repo('r2', 'c1', { fullName: 'octo-org/beta' });
    for (let i = 1; i <= 12; i += 1) f.commit('r1', `2026-04-${String(i).padStart(2, '0')}T09:00:00Z`);
    f.commit('r2', '2026-05-01T09:00:00Z');
    f.cells('r1', ['2026-04'], 'synced').cells('r2', ['2026-05'], 'failed', { reason: 'rate_limited' });
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    // 12 + 1 = 13 commits; r2's May cell failed.
    expect(tile(vm, 'commits').state).toEqual({ kind: 'partial', lowerBound: 13, display: '≥ 13', missingRepos: [{ fullName: 'octo-org/beta', reason: 'rate_limited' }] });
    // PR counts are never partial.
    expect(tile(vm, 'prs_merged').state).toEqual({ kind: 'zero' });
    expect(vm.coverage).toEqual({ ratio: 0.5, blocking: false, failingRepos: [{ fullName: 'octo-org/beta', reason: 'rate_limited' }] });
  });

  it('partial (persona 6): a blocking failed month gives a lower bound on every partial KPI', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').repo('r2', 'c1');
    for (const d of ['02', '03', '04']) f.commit('r1', `2026-03-${d}T10:00:00Z`, { additions: 1, deletions: 0 });
    f.commit('r2', '2026-04-06T10:00:00Z', { additions: 1, deletions: 0 });
    f.commit('r2', '2026-04-07T10:00:00Z', { additions: 1, deletions: 0 });
    f.cells('r1', ['2026-03'], 'synced');
    f.cells('r2', ['2026-04'], 'failed', { reason: 'provider_error', pushedInMonth: true });
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    const missingRepos = [{ fullName: 'octo-org/r2', reason: 'provider_error' }];
    // 3 + 2 = 5 commits on 5 days in 2 repositories, 5 lines.
    expect(tile(vm, 'commits').state).toEqual({ kind: 'partial', lowerBound: 5, display: '≥ 5', missingRepos });
    expect(tile(vm, 'active_days').state).toEqual({ kind: 'partial', lowerBound: 5, display: '≥ 5', missingRepos });
    expect(tile(vm, 'active_repos').state).toEqual({ kind: 'partial', lowerBound: 2, display: '≥ 2', missingRepos });
    expect(tile(vm, 'lines_changed').state).toEqual({ kind: 'partial', lowerBound: 5, display: '≥ 5', missingRepos });
    // Streaks are not lower bounds.
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 3, display: '3' });
    expect(vm.coverage).toEqual({ ratio: 0.5, blocking: true, failingRepos: missingRepos });
  });

  it('current streak detail flags stale data', () => {
    // Commits on Dec 3-5; last sync 2026-12-03 08:30Z is 51.5 h before now.
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: '2026-12-03T08:30:00Z' }).repo('r1', 'c1');
    for (const d of ['03', '04', '05']) f.commit('r1', `2026-12-${d}T10:00:00Z`);
    f.cells('r1', ['2026-12'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'current_streak').state).toEqual({ kind: 'value', value: 3, display: '3' });
    expect(tile(vm, 'current_streak').detail).toBe('stale: last sync 2026-12-03 08:30 UTC');
    expect(staleDetail(null)).toBe('stale: never synced');
  });

  it('unavailable: lists the providers without the capability and their caveat', () => {
    const f = new FixtureBuilder()
      .connection('c1', PROV_ALPHA, { capabilities: { states: { reviews: { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Reviews', caveat: 'Reviews are not exposed by this provider.' } } } } })
      .repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.cells('r1', ['2026-03'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'reviews_given').state).toEqual({
      kind: 'unavailable',
      reason: 'provider_does_not_support',
      providerIds: [PROV_ALPHA],
      caveat: 'Reviews are not exposed by this provider.',
      aboutHref: '/about-data#reviews-given',
    });
  });

  it('not_collected: never-synced connection asks for a sync; a past period has no current streak', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'commits').state).toEqual({ kind: 'not_collected', reason: 'not_synced_yet', cta: { label: 'Run a sync', href: '/sync' } });
    expect(vm.header.stale).toBe(true);
    expect(vm.header.lastSyncAt).toBeNull();

    const past = buildDashboard(basic().build(), yearParams(2025, NOW), CTX);
    expect(tile(past, 'current_streak').state).toEqual({ kind: 'not_collected', reason: 'out_of_range', cta: { label: 'Outside the selected period', href: '' } });
  });

  it('maps every not-collected reason to its call to action', () => {
    expect(notCollectedCta('not_synced_yet')).toEqual({ label: 'Run a sync', href: '/sync' });
    expect(notCollectedCta('disabled_by_user')).toEqual({ label: 'Enable in connections', href: '/connections' });
    expect(notCollectedCta('expensive_opt_in')).toEqual({ label: 'Enable line stats in Connections', href: '/connections' });
    expect(notCollectedCta('out_of_range')).toEqual({ label: 'Outside the selected period', href: '' });
    expect(notCollectedCta('out_of_scope')).toEqual({ label: 'Outside what this account can see', href: '' });
  });

  it('identity_unresolved: no confirmed alias for the connection', () => {
    const f = basic();
    f.aliases = [];
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    for (const id of KPI_ORDER) {
      expect(tile(vm, id).state).toEqual({ kind: 'identity_unresolved', cta: { label: 'Confirm your emails', href: '/identity' } });
    }
  });

  it('formats thousands with en-US separators', () => {
    expect(formatNumber(1_234_567)).toBe('1,234,567');
    expect(formatNumber(999)).toBe('999');
    expect(formatNumber(1000)).toBe('1,000');
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { additions: 1200, deletions: 34 });
    f.cells('r1', ['2026-03'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'lines_changed').state).toEqual({ kind: 'value', value: 1234, display: '1,234' });
  });
});

describe('longest streak detail (goldens A and B)', () => {
  const LA_NOW = '2026-03-31T12:00:00Z';

  it("golden A: 'may be longer' when the Dec-2025 cell is not synced", () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
    for (const at of ['2025-12-29T20:00:00Z', '2025-12-30T20:00:00Z', '2026-01-01T07:30:00Z', '2026-01-01T20:00:00Z', '2026-01-02T20:00:00Z', '2026-01-03T20:00:00Z']) f.commit('ra', at);
    f.cells('ra', ['2025-12'], 'not_synced').cells('ra', ['2026-01', '2026-02', '2026-03'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, LA_NOW, { timezone: 'America/Los_Angeles' }), CTX);
    // Jan 1-3 local = 3 days inside 2026.
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 3, display: '3' });
    expect(tile(vm, 'longest_streak').detail).toBe('may be longer');
  });

  it('golden A in UTC: the run starts in the period, so only the Dec-2025 sync state decides the detail', () => {
    const build = (dec: 'synced' | 'not_synced') => {
      const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
      for (const at of ['2025-12-29T20:00:00Z', '2025-12-30T20:00:00Z', '2026-01-01T07:30:00Z', '2026-01-01T20:00:00Z', '2026-01-02T20:00:00Z', '2026-01-03T20:00:00Z']) f.commit('ra', at);
      f.cells('ra', ['2025-12'], dec).cells('ra', ['2026-01', '2026-02', '2026-03'], 'synced');
      return f.build();
    };
    // UTC days: Dec 29, 30, Jan 1, 2, 3; Dec 31 is empty → Jan 1-3 = 3 days, not continuing from 2025.
    const synced = buildDashboard(build('synced'), yearParams(2026, LA_NOW), CTX);
    expect(tile(synced, 'longest_streak').state).toEqual({ kind: 'value', value: 3, display: '3' });
    expect(tile(synced, 'longest_streak').detail).toBeNull();
    // ra is active in Jan 1-7 and its Dec-2025 cell is not synced → previous-period data unavailable.
    const notSynced = buildDashboard(build('not_synced'), yearParams(2026, LA_NOW), CTX);
    expect(tile(notSynced, 'longest_streak').detail).toBe('may be longer');
  });

  it('golden B 2026: synced cells and a streak inside the year → no detail', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('rb', 'c1');
    for (let d = Date.parse('2025-11-23T12:00:00Z'); d <= Date.parse('2026-01-02T12:00:00Z'); d += 86_400_000) f.commit('rb', new Date(d).toISOString());
    for (const dd of ['02', '03', '04', '05', '06']) f.commit('rb', `2026-03-${dd}T12:00:00Z`);
    f.cells('rb', ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, LA_NOW), CTX);
    // March 2-6 = 5 days beats the clipped Jan 1-2 tail.
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 5, display: '5' });
    expect(tile(vm, 'longest_streak').detail).toBeNull();
  });

  // One rule with Wrapped and the share card (kpiIsLowerBound / streakMayBeLonger).
  const JUN_NOW = '2026-06-30T12:00:00Z';
  const days = (from: string, to: string): string[] => {
    const out: string[] = [];
    for (let d = Date.parse(`${from}T12:00:00Z`); d <= Date.parse(`${to}T12:00:00Z`); d += 86_400_000) out.push(new Date(d).toISOString());
    return out;
  };
  const fixtures = {
    // Previous period not collected, but the run sits in mid-year away from any uncollected month: not a lower bound.
    prevUncollectedMidYear: () => {
      const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
      for (const at of ['2026-01-05T12:00:00Z', ...days('2026-03-02', '2026-03-06')]) f.commit('ra', at);
      f.cells('ra', ['2025-12'], 'not_synced').cells('ra', ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'], 'synced');
      return f.build();
    },
    // An uncollected month right after the run (the run ends on its last day): may be longer.
    unsyncedNextToRun: () => {
      const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
      for (const at of days('2026-03-27', '2026-03-31')) f.commit('ra', at);
      f.cells('ra', ['2025-12', '2026-01', '2026-02', '2026-03', '2026-05', '2026-06'], 'synced').cells('ra', ['2026-04'], 'not_synced');
      return f.build();
    },
    // The run began in a collected previous period: its in-period length is exact, so not a lower bound.
    carriedOverCollected: () => {
      const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('ra', 'c1');
      for (const at of days('2025-12-20', '2026-01-10')) f.commit('ra', at);
      f.cells('ra', ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'], 'synced');
      return f.build();
    },
  };

  it('previous period not collected but the run is mid-year → no detail', () => {
    const vm = buildDashboard(fixtures.prevUncollectedMidYear(), yearParams(2026, JUN_NOW), CTX);
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 5, display: '5' });
    expect(tile(vm, 'longest_streak').detail).toBeNull();
  });

  it("an uncollected month next to the run → 'may be longer'", () => {
    const vm = buildDashboard(fixtures.unsyncedNextToRun(), yearParams(2026, JUN_NOW), CTX);
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 5, display: '5' });
    expect(tile(vm, 'longest_streak').detail).toBe(LONGEST_STREAK_MAY_BE_LONGER);
  });

  it('a run carried over from a collected previous period is not a lower bound', () => {
    const vm = buildDashboard(fixtures.carriedOverCollected(), yearParams(2026, JUN_NOW), CTX);
    expect(tile(vm, 'longest_streak').state).toEqual({ kind: 'value', value: 10, display: '10' });
    expect(tile(vm, 'longest_streak').detail).toBe(LONGEST_STREAK_CARRIED_OVER);
  });

  it('parity: the dashboard detail is a lower bound exactly when the Wrapped longest-streak figure is', () => {
    const cases = Object.entries(fixtures).map(([name, build]) => ({ name, input: build() }));
    for (const { name, input } of cases) {
      const params = yearParams(2026, JUN_NOW);
      const dash = buildDashboard(input, params, CTX);
      const wrapped = buildWrapped(input, params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
      const summary = wrapped.screens.find((x) => x.id === 'summary');
      if (summary?.state !== 'shown' || summary.screen.id !== 'summary') throw new Error(`${name}: summary should be shown`);
      const fig = summary.screen.tiles.find((t) => t.id === 'longest_streak')?.figure;
      expect(fig?.kind === 'lower_bound', name).toBe(tile(dash, 'longest_streak').detail === LONGEST_STREAK_MAY_BE_LONGER);
      expect(computeStory(input, params).signals.streakMayBeLonger, name).toBe(fig?.kind === 'lower_bound');
    }
  });
});

describe('sections', () => {
  it('ready: monthly commits and the punch card in weekStartsOn order', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    if (vm.monthly.state !== 'ready') throw new Error('monthly should be ready');
    expect(vm.monthly.data.points).toHaveLength(12);
    expect(vm.monthly.data.points[2]).toEqual({ month: '2026-03', label: 'Mar', value: 3, elapsed: true, record: true });
    if (vm.punchCard.state !== 'ready') throw new Error('punch card should be ready');
    expect(vm.punchCard.data.weekdays).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    // 2026-03-02 Mon, 03 Tue, 04 Wed, each at 10:00.
    expect(vm.punchCard.data.cells[0]?.[10]).toBe(1);
    expect(vm.punchCard.data.cells[1]?.[10]).toBe(1);
    expect(vm.punchCard.data.cells[2]?.[10]).toBe(1);
    expect(vm.punchCard.data.max).toBe(1);
    expect(vm.topRepos).toEqual({
      state: 'ready',
      data: { rows: [{ label: 'octo-org/r1', fullNames: ['octo-org/r1'], commits: 3, prs: 0, share: 1, primaryLanguage: null, activeDays: 3 }], totalRepos: 1 },
    });
  });

  it('empty: no pull requests or reviews in the period', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(vm.prFunnel).toEqual({ state: 'empty', message: 'No pull requests in this period.' });
    expect(vm.prLifetime).toEqual({ state: 'empty', message: 'No merged pull requests in this period.' });
    expect(vm.reviewDonut).toEqual({ state: 'empty', message: 'No reviews in this period.' });
  });

  it('unavailable: languages on a connection without the capability carry its caveat', () => {
    const f = new FixtureBuilder()
      .connection('c1', PROV_ALPHA, { capabilities: { states: { languages: { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Languages', caveat: 'No language data.' } } } } })
      .repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.cells('r1', ['2026-03'], 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.languages).toEqual({ state: 'unavailable', reason: 'provider_does_not_support', caveat: 'No language data.' });
  });

  it('not_collected: a never-synced connection asks for a sync', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }).repo('r1', 'c1');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.monthly).toEqual({ state: 'not_collected', reason: 'not_synced_yet', cta: { label: 'Run a sync', href: '/sync' } });
    expect(vm.prFunnel).toEqual({ state: 'not_collected', reason: 'not_synced_yet', cta: { label: 'Run a sync', href: '/sync' } });
  });

  it('ready: pull request funnel, lifetime, review donut and languages', () => {
    const f = basic().repo('r2', 'c1');
    f.pr('r1', { number: 1, createdAt: '2026-03-01T00:00:00Z', mergedAt: '2026-03-01T10:00:00Z' });
    f.pr('r1', { number: 2, createdAt: '2026-03-05T00:00:00Z', state: 'open', isDraft: true });
    f.pr('r2', { number: 7, createdAt: '2026-03-06T00:00:00Z', authorEmail: 'hubot@example.com', authorAccount: 'hubot-id' });
    f.review('c1', { canonicalPr: 'cpr-canon-r2-7', at: '2026-03-06T12:00:00Z', state: 'approved' });
    f.language('r1', 'TypeScript', 'bytes', 300).language('r1', 'css', 'bytes', 100);
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.prFunnel).toEqual({ state: 'ready', data: { opened: 2, merged: 1, closed: 0, open: 1, draft: 1, mergedDateUnknown: 0 } });
    // One merged PR, 10 h from creation to merge.
    expect(vm.prLifetime).toEqual({ state: 'ready', data: { medianHours: 10, p90Hours: 10 } });
    expect(vm.reviewDonut).toEqual({ state: 'ready', data: { byState: [{ state: 'approved', count: 1 }], total: 1, prsReviewed: 1 } });
    expect(tile(vm, 'reviews_given').state).toEqual({ kind: 'value', value: 1, display: '1' });
    expect(tile(vm, 'prs_merged').state).toEqual({ kind: 'value', value: 1, display: '1' });
    if (vm.languages.state !== 'ready') throw new Error('languages should be ready');
    // r1 bytes 300/100 → TypeScript 0.75, CSS 0.25 (r2 only has a PR by someone else, so no weight).
    expect(vm.languages.data.shares).toEqual([
      { language: 'TypeScript', share: 0.75, percent: 75, kind: 'language' },
      { language: 'CSS', share: 0.25, percent: 25, kind: 'language' },
    ]);
    expect(vm.languages.data.notDetected).toBeNull();
    if (vm.topRepos.state !== 'ready') throw new Error('top repos should be ready');
    expect(vm.topRepos.data.rows[0]?.primaryLanguage).toBe('TypeScript');
    expect(vm.languages.data.approximate).toBe(false);
  });
});

describe('header', () => {
  it('labels year, month and custom periods', () => {
    expect(periodLabel(yearParams(2026, NOW).period)).toBe('2026');
    expect(periodLabel(makeParams({ now: NOW, kind: 'month', start: '2026-03-01', endExclusive: '2026-04-01' }).period)).toBe('March 2026');
    expect(periodLabel(makeParams({ now: NOW, kind: 'custom', start: '2026-02-10', endExclusive: '2026-03-01' }).period)).toBe('2026-02-10 – 2026-02-28');
  });

  it('reports selection, scope, last sync and staleness', () => {
    const f = new FixtureBuilder()
      .connection('c1', PROV_ALPHA, { lastSync: '2026-12-05T06:00:00Z' })
      .connection('c2', PROV_BETA, { lastSync: '2026-12-01T00:00:00Z' })
      .repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    const params = { ...yearParams(2026, NOW, { overrides: { r1: 'default_branch' } }), connectionIds: [f.connections[1]!.connectionId] };
    const vm = buildDashboard(f.build(), params, { syncIssues: [{ code: 'rate_limited', fullName: null, count: 2 }], availableYears: [2024, 2026, 2025] });
    expect(vm.header.scope).toBe('mixed');
    // Passed through as given by the caller.
    expect(vm.header.availableYears).toEqual([2024, 2026, 2025]);
    expect(vm.header.providers.map((p) => [p.providerId, p.selected])).toEqual([
      [PROV_ALPHA, false],
      [PROV_BETA, true],
    ]);
    // Only the selected connection counts: last sync 2026-12-01, more than 24 h before now.
    expect(vm.header.lastSyncAt).toBe('2026-12-01T00:00:00.000Z');
    expect(vm.header.stale).toBe(true);
    expect(vm.syncIssues).toEqual([{ code: 'rate_limited', fullName: null, count: 2 }]);

    const fresh = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(fresh.header.scope).toBe('all_branches');
    // 06:00Z vs now 12:00Z = 6 h.
    expect(fresh.header.stale).toBe(false);
    expect(fresh.providerSplit).toEqual([{ connectionId: 'c1', providerId: PROV_ALPHA, commits: 3, prsMerged: 0, reviewsGiven: 0 }]);
  });

  it('is empty without connections or data rows', () => {
    expect(buildDashboard(new FixtureBuilder().build(), yearParams(2026, NOW), CTX).state).toBe('empty');
    expect(buildDashboard(new FixtureBuilder().connection('c1', PROV_ALPHA).build(), yearParams(2026, NOW), CTX).state).toBe('empty');
  });
});

describe('heatmaps', () => {
  it('aligns weeks to weekStartsOn and nulls days outside [start, periodEnd)', () => {
    // March 2026 viewed on 2026-03-10: periodEnd = 2026-03-11.
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: '2026-03-10T06:00:00Z' }).repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z');
    f.commit('r1', '2026-03-03T10:00:00Z');
    f.commit('r1', '2026-03-03T11:00:00Z');
    f.commit('r1', '2026-03-04T10:00:00Z');
    f.commit('r1', '2026-03-04T11:00:00Z');
    f.commit('r1', '2026-03-04T12:00:00Z');
    f.commit('r1', '2026-03-05T10:00:00Z');
    for (let i = 0; i < 4; i += 1) f.commit('r1', `2026-03-05T1${i + 1}:00:00Z`);
    f.cells('r1', ['2026-03'], 'synced');
    const params = makeParams({ now: '2026-03-10T12:00:00Z', kind: 'month', start: '2026-03-01', endExclusive: '2026-04-01' });
    const vm = buildDashboard(f.build(), params, CTX);
    const weeks = vm.heatmap.activity.weeks;
    // 2026-03-01 is a Sunday; Monday-aligned weeks start 2026-02-23 and the last one starts 2026-03-30 → 6 weeks.
    expect(weeks).toHaveLength(6);
    expect(weeks[0]?.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(weeks[0]?.[6]).toEqual({ date: '2026-03-01', count: 0, level: 0 });
    // Counts 1, 2, 3, 5 on Mar 2-5: ceil(4·k/4) for k = 1..4 → levels 1, 2, 3, 4.
    expect(weeks[1]?.slice(0, 4).map((c) => c?.level)).toEqual([1, 2, 3, 4]);
    expect(weeks[1]?.slice(0, 4).map((c) => c?.count)).toEqual([1, 2, 3, 5]);
    // 2026-03-10 is the last elapsed day; 03-11 onwards is null.
    expect(weeks[2]?.[1]).toEqual({ date: '2026-03-10', count: 0, level: 0 });
    expect(weeks[2]?.[2]).toBeNull();
    expect(weeks[5]?.every((c) => c === null)).toBe(true);
    expect(vm.heatmap.activity.source).toBe('activity');
    expect(vm.header.period.label).toBe('March 2026');
  });

  it('contributions heatmap is null without the capability and present with it', () => {
    const without = new FixtureBuilder()
      .connection('c1', PROV_ALPHA, { capabilities: { states: { contributionCalendar: { support: 'unavailable', display: { label: 'Calendar' } } } } })
      .repo('r1', 'c1');
    without.commit('r1', '2026-03-02T10:00:00Z');
    expect(buildDashboard(without.build(), yearParams(2026, NOW), CTX).heatmap.contributions).toBeNull();

    const f = basic();
    f.caps[f.connections[0]!.connectionId] = {
      ...f.caps[f.connections[0]!.connectionId]!,
      semantics: { commitDateKind: 'author', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'bytes', calendarLabel: 'Contributions on the provider', calendarCaveat: 'Includes private activity.' },
    };
    f.contribution('c1', '2026-03-02', 4);
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    const c = vm.heatmap.contributions;
    if (c === null) throw new Error('contributions heatmap expected');
    expect(c.source).toBe('contributions');
    expect(c.calendarLabel).toBe('Contributions on the provider');
    expect(c.caveat).toBe('Includes private activity.');
    // The only non-zero day is the busiest: ceil(4·1/1) = level 4.
    expect(c.weeks.flat().find((d) => d?.date === '2026-03-02')).toEqual({ date: '2026-03-02', count: 4, level: 4 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// P4: date-kind caveat and opt-in line stats
// ---------------------------------------------------------------------------------------------------------------

const ALL_MONTHS_2026 = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
const OWN_CAVEAT = 'This code host reports one date per commit without saying whether it is the author or the committer date.';

function semantics(f: FixtureBuilder, connection: string, patch: Partial<CapabilitySemantics>): void {
  const caps = f.caps[asConnectionId(connection)];
  if (caps === undefined) throw new Error(`unknown connection ${connection}`);
  Object.assign(caps.semantics, patch);
}

/** A commit whose only date is the provider date of unknown kind. */
function unknownKindCommit(f: FixtureBuilder, repo: string, at: string): void {
  f.commit(repo, at, { authorAt: null, committerAt: null, providerDateKind: 'unknown' });
}

/** c1 (PROV_ALPHA): two author-dated commits; c2 (PROV_BETA, date kind unknown): `unknown` commits of unknown kind. */
function mixed(unknown: number, o: { ownCaveat?: boolean; betaKindUnknown?: boolean } = {}): FixtureBuilder {
  const f = new FixtureBuilder().connection('c1', PROV_ALPHA).connection('c2', PROV_BETA).repo('r1', 'c1').repo('r2', 'c2');
  f.commit('r1', '2026-03-02T10:00:00Z');
  f.commit('r1', '2026-03-03T10:00:00Z');
  for (let i = 0; i < unknown; i += 1) unknownKindCommit(f, 'r2', `2026-04-${String(i + 1).padStart(2, '0')}T09:00:00Z`);
  f.cells('r1', ALL_MONTHS_2026, 'synced').cells('r2', ALL_MONTHS_2026, 'synced');
  if (o.betaKindUnknown !== false) semantics(f, 'c2', o.ownCaveat === true ? { commitDateKind: 'unknown', dateCaveat: OWN_CAVEAT } : { commitDateKind: 'unknown' });
  return f;
}

describe('date-kind caveat', () => {
  it('is null when no counted commit has a date of unknown kind', () => {
    expect(buildDashboard(basic().build(), yearParams(2026, NOW), CTX).dateKindCaveat).toBeNull();
    // An unknown-kind connection without such commits in the period still gives no caveat (the count decides).
    const vm = buildDashboard(mixed(0).build(), yearParams(2026, NOW), CTX);
    expect(vm.dateKindCaveat).toBeNull();
    expect(vm.heatmap.activity.caveat).toBeNull();
  });

  it('counts the commits and names the providers that declare an unknown date kind (generic text)', () => {
    const vm = buildDashboard(mixed(3).build(), yearParams(2026, NOW), CTX);
    expect(vm.dateKindCaveat).toEqual({ count: 3, text: GENERIC_DATE_KIND_CAVEAT, providerIds: [PROV_BETA] });
    expect(GENERIC_DATE_KIND_CAVEAT).toBe('Some commits come from a provider that does not say which date it reports; their times may be off.');
    // The caveat follows the commits onto the activity heatmap; the commits still count.
    expect(vm.heatmap.activity.caveat).toBe(GENERIC_DATE_KIND_CAVEAT);
    expect(tile(vm, 'commits').state).toEqual({ kind: 'value', value: 5, display: '5' });
  });

  it("uses the first unknown-kind connection's own date caveat", () => {
    const vm = buildDashboard(mixed(1, { ownCaveat: true }).build(), yearParams(2026, NOW), CTX);
    expect(vm.dateKindCaveat).toEqual({ count: 1, text: OWN_CAVEAT, providerIds: [PROV_BETA] });
    expect(vm.heatmap.activity.caveat).toBe(OWN_CAVEAT);
  });

  it('lists each provider once, in connection order', () => {
    const f = mixed(2, { ownCaveat: true }).connection('c3', PROV_BETA).connection('c4', PROV_ALPHA).repo('r3', 'c3').repo('r4', 'c4');
    unknownKindCommit(f, 'r3', '2026-05-04T09:00:00Z');
    unknownKindCommit(f, 'r4', '2026-05-05T09:00:00Z');
    f.cells('r3', ALL_MONTHS_2026, 'synced').cells('r4', ALL_MONTHS_2026, 'synced');
    semantics(f, 'c3', { commitDateKind: 'unknown' });
    semantics(f, 'c4', { commitDateKind: 'unknown', dateCaveat: 'Second caveat.' });
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.dateKindCaveat).toEqual({ count: 4, text: OWN_CAVEAT, providerIds: [PROV_BETA, PROV_ALPHA] });
  });

  it('only counts and names the selected connections', () => {
    const f = mixed(2, { ownCaveat: true });
    const alphaOnly = buildDashboard(f.build(), { ...yearParams(2026, NOW), connectionIds: [asConnectionId('c1')] }, CTX);
    expect(alphaOnly.dateKindCaveat).toBeNull();
    const betaOnly = buildDashboard(f.build(), { ...yearParams(2026, NOW), connectionIds: [asConnectionId('c2')] }, CTX);
    expect(betaOnly.dateKindCaveat).toEqual({ count: 2, text: OWN_CAVEAT, providerIds: [PROV_BETA] });
  });

  it('falls back to the generic text with no provider when no connection declares an unknown date kind', () => {
    // The commit itself has a date of unknown kind, but its connection's semantics say otherwise.
    const vm = buildDashboard(mixed(1, { betaKindUnknown: false }).build(), yearParams(2026, NOW), CTX);
    expect(vm.dateKindCaveat).toEqual({ count: 1, text: GENERIC_DATE_KIND_CAVEAT, providerIds: [] });
  });

  it('a ready punch card has no caveat slot; an unavailable one without its own caveat takes the date caveat', () => {
    const ready = buildDashboard(mixed(1).build(), yearParams(2026, NOW), CTX);
    expect(ready.schemaVersion).toBe(1);
    expect(ready.punchCard.state).toBe('ready');

    const f = mixed(2);
    const beta = f.caps[asConnectionId('c2')];
    const alpha = f.caps[asConnectionId('c1')];
    if (beta === undefined || alpha === undefined) throw new Error('missing capabilities');
    alpha.states.commits = { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Commits' } };
    beta.states.commits = { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Commits' } };
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    // Unknown-kind commits still count toward the caveat even when the commit sections are gated off.
    expect(vm.dateKindCaveat).toEqual({ count: 2, text: GENERIC_DATE_KIND_CAVEAT, providerIds: [PROV_BETA] });
    expect(vm.punchCard).toEqual({ state: 'unavailable', reason: 'provider_does_not_support', caveat: GENERIC_DATE_KIND_CAVEAT });

    const own = mixed(2);
    const ownAlpha = own.caps[asConnectionId('c1')];
    const ownBeta = own.caps[asConnectionId('c2')];
    if (ownAlpha === undefined || ownBeta === undefined) throw new Error('missing capabilities');
    ownAlpha.states.commits = { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Commits', caveat: 'Own commit caveat.' } };
    ownBeta.states.commits = { support: 'unavailable', reason: 'provider_does_not_support', display: { label: 'Commits', caveat: 'Own commit caveat.' } };
    const kept = buildDashboard(own.build(), yearParams(2026, NOW), CTX);
    expect(kept.punchCard).toEqual({ state: 'unavailable', reason: 'provider_does_not_support', caveat: 'Own commit caveat.' });
  });
});

describe('opt-in line stats', () => {
  it('lines tile is not_collected with the Connections call to action when every commit lacks stats', () => {
    const f = new FixtureBuilder()
      .connection('c1', PROV_BETA, {
        capabilities: { states: { commitStats: { support: 'native', costHint: 'expensive', display: { label: 'Line stats' } } } },
      })
      .repo('r1', 'c1');
    f.commit('r1', '2026-03-02T10:00:00Z', { additions: null, deletions: null });
    f.commit('r1', '2026-03-03T10:00:00Z', { additions: null, deletions: null });
    f.cells('r1', ALL_MONTHS_2026, 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'lines_changed').state).toEqual({
      kind: 'not_collected',
      reason: 'expensive_opt_in',
      cta: { label: 'Enable line stats in Connections', href: '/connections' },
    });
    expect(tile(vm, 'lines_changed').detail).toBeNull();
    // Commit counts do not depend on line stats.
    expect(tile(vm, 'commits').state).toEqual({ kind: 'value', value: 2, display: '2' });
  });

  it('a lines total over only some commits says how many commits it covers', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).connection('c2', PROV_BETA).repo('r1', 'c1').repo('r2', 'c2');
    f.commit('r1', '2026-03-02T10:00:00Z', { additions: 4, deletions: 1 });
    f.commit('r2', '2026-03-03T10:00:00Z', { additions: null, deletions: null });
    f.cells('r1', ALL_MONTHS_2026, 'synced').cells('r2', ALL_MONTHS_2026, 'synced');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'lines_changed').state).toEqual({ kind: 'value', value: 5, display: '5' });
    expect(tile(vm, 'lines_changed').detail).toBe('Line stats for 1 of 2 commits');
    expect(tile(vm, 'lines_changed').footnote).toBe('1 commit without stats.');
    // Full coverage gives no detail.
    expect(tile(buildDashboard(basic().build(), yearParams(2026, NOW), CTX), 'lines_changed').detail).toBeNull();
  });

  it('linesCoverageDetail measures against the commits reading; the footnote explains the gap', () => {
    // 8,398 counted commits, 23 of them initial (no parent): 8,375 eligible, all with stats.
    expect(linesCoverageDetail(8375, 8375, 8398)).toBe('Line stats for 8,375 of 8,398 commits');
    expect(linesCoverageFootnote(8375, 8375, 8398)).toBe('23 initial commits have no parent to diff.');
    // 40 more eligible commits without stats.
    expect(linesCoverageDetail(8335, 8375, 8398)).toBe('Line stats for 8,335 of 8,398 commits');
    expect(linesCoverageFootnote(8335, 8375, 8398)).toBe('23 initial commits have no parent to diff; 40 commits without stats.');
    expect(linesCoverageFootnote(4, 4, 5)).toBe('1 initial commit has no parent to diff.');
    expect(linesCoverageDetail(0, 0, 0)).toBeNull();
    expect(linesCoverageDetail(10, 10, 10)).toBeNull();
    expect(linesCoverageFootnote(10, 10, 10)).toBeNull();
  });
});

describe('co-authored tile (P8, beside the KPIs, never in a total)', () => {
  const row = (repositoryId: string, n: number, at: string, coAuthors: CoAuthorRow['coAuthors']): CoAuthorRow => ({
    repositoryId,
    connectionId: asConnectionId('c1'),
    sha: sha(n),
    at: instant(at),
    coAuthors,
  });
  const withRows = (f: FixtureBuilder, rows: CoAuthorRow[] | undefined): AnalyticsInput => ({ ...f.build(), ...(rows === undefined ? {} : { coAuthorRows: rows }) });

  it('is labelled, noted and kept out of the nine readings; totals are unchanged by the co-author rows', () => {
    const rows = [row('r1', 101, '2026-03-05T10:00:00Z', [{ email: DEV_EMAIL, externalUserId: null }]), row('r1', 102, '2026-03-06T10:00:00Z', [{ email: 'pair@example.com', externalUserId: null }])];
    const vm = buildDashboard(withRows(basic(), rows), yearParams(2026, NOW), CTX);
    expect(vm.coAuthored).toEqual({
      id: 'co_authored',
      label: 'Co-authored commits',
      note: 'not included in totals',
      state: { kind: 'value', value: 1, display: '1' },
      detail: null,
      aboutHref: '/about-data#co-authored',
    });
    expect(CO_AUTHORED_LABEL).toBe('Co-authored commits');
    expect(CO_AUTHORED_NOTE).toBe('not included in totals');
    expect(vm.kpis).toHaveLength(9);
    const without = buildDashboard(withRows(basic(), undefined), yearParams(2026, NOW), CTX);
    expect(vm.kpis).toEqual(without.kpis);
    expect(tile(vm, 'commits').state).toEqual({ kind: 'value', value: 3, display: '3' });
  });

  it('is not_collected with the sync call to action when no co-author rows were read', () => {
    const vm = buildDashboard(withRows(basic(), undefined), yearParams(2026, NOW), CTX);
    expect(vm.coAuthored?.state).toEqual({ kind: 'not_collected', reason: 'not_synced_yet', cta: notCollectedCta('not_synced_yet') });
    expect(vm.coAuthored?.detail).toBeNull();
  });

  it('zero when trailers were read and none names the developer; a plain count (not a lower bound) despite coverage gaps', () => {
    const zero = buildDashboard(withRows(basic(), [row('r1', 101, '2026-03-05T10:00:00Z', [])]), yearParams(2026, NOW), CTX);
    expect(zero.coAuthored?.state).toEqual({ kind: 'zero' });
    const f = basic().repo('r2', 'c1');
    f.commit('r2', '2026-05-01T09:00:00Z');
    f.cells('r2', ['2026-05'], 'failed', { reason: 'rate_limited' });
    const rows = [row('r1', 101, '2026-03-05T10:00:00Z', [{ email: DEV_EMAIL, externalUserId: null }]), row('r2', 102, '2026-05-02T10:00:00Z', null)];
    const vm = buildDashboard(withRows(f, rows), yearParams(2026, NOW), CTX);
    expect(tile(vm, 'commits').state.kind).toBe('partial');
    expect(vm.coAuthored?.state).toEqual({ kind: 'value', value: 1, display: '1' });
    expect(vm.coAuthored?.detail).toBe('trailers read in 1 of 2 repositories');
  });

  it('coAuthoredCoverageDetail formats counts and ignores full or missing coverage', () => {
    expect(coAuthoredCoverageDetail({ status: 'available', value: { value: 3, coverage: { available: 1200, total: 1500 } } })).toBe('trailers read in 1,200 of 1,500 repositories');
    expect(coAuthoredCoverageDetail({ status: 'available', value: { value: 3, coverage: { available: 0, total: 1 } } })).toBe('trailers read in 0 of 1 repository');
    expect(coAuthoredCoverageDetail({ status: 'available', value: { value: 3, coverage: { available: 2, total: 2 } } })).toBeNull();
    expect(coAuthoredCoverageDetail({ status: 'not_collected' })).toBeNull();
  });
});

describe('coverage caveats and partial cells (P8)', () => {
  it('lists filtered-mode repositories only when there are any; a partial cell is a failing repo with heuristic_stop', () => {
    const plain = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(plain.coverage).toEqual({ ratio: 1, blocking: false, failingRepos: [] });
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1', { fullName: 'octo-org/alpha' }).repo('r2', 'c1', { fullName: 'octo-org/beta' });
    f.commit('r1', '2026-04-01T09:00:00Z');
    f.commit('r2', '2026-04-02T09:00:00Z');
    f.cells('r1', ['2026-04'], 'synced', { caveat: 'filtered_mode' }).cells('r2', ['2026-04'], 'partial', { reason: 'heuristic_stop' });
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.coverage).toEqual({
      ratio: 0.5,
      blocking: false,
      failingRepos: [{ fullName: 'octo-org/beta', reason: 'heuristic_stop' }],
      caveatRepos: [{ fullName: 'octo-org/alpha', caveat: 'filtered_mode' }],
    });
    expect(tile(vm, 'commits').state).toEqual({ kind: 'partial', lowerBound: 2, display: '≥ 2', missingRepos: [{ fullName: 'octo-org/beta', reason: 'heuristic_stop' }] });
  });
});

const ALL_MONTHS_2025 = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`);

function commitsReading(vm: DashboardViewModel): number {
  const s = tile(vm, 'commits').state;
  if (s.kind === 'value' || s.kind === 'partial') return s.kind === 'value' ? s.value : s.lowerBound;
  return 0;
}

describe('monthly: every month of the year, normal and record', () => {
  it('a full past year has 12 points that sum to the commits reading', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    ALL_MONTHS_2025.forEach((m, i) => {
      for (let k = 0; k <= i % 4; k += 1) f.commit('r1', `${m}-1${k}T10:00:00Z`);
    });
    f.cells('r1', ALL_MONTHS_2025, 'synced');
    const vm = buildDashboard(f.build(), yearParams(2025, NOW), CTX);
    if (vm.monthly.state !== 'ready') throw new Error('monthly should be ready');
    const { points, total, normal, elapsedMonths, normalLabel } = vm.monthly.data;
    expect(points.map((p) => p.label)).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
    expect(points.every((p) => p.elapsed)).toBe(true);
    expect(points.reduce((s, p) => s + p.value, 0)).toBe(total);
    expect(total).toBe(commitsReading(vm));
    expect(elapsedMonths).toBe(12);
    expect(normal).toBe(total / 12);
    expect(normalLabel).toBe('mean of observed months');
    // Apr, Aug and Dec tie at 4 commits; the earliest wins.
    expect(points.filter((p) => p.record).map((p) => p.month)).toEqual(['2025-04']);
  });

  it('mid-year still has 12 points; months after today are not elapsed and read 0', () => {
    const f = basic();
    const vm = buildDashboard(f.build(), yearParams(2026, '2026-06-15T12:00:00Z'), CTX);
    if (vm.monthly.state !== 'ready') throw new Error('monthly should be ready');
    const { points, elapsedMonths, normal, total } = vm.monthly.data;
    expect(points).toHaveLength(12);
    expect(points.slice(0, 6).every((p) => p.elapsed)).toBe(true);
    expect(points.slice(6).every((p) => !p.elapsed && p.value === 0 && !p.record)).toBe(true);
    expect(elapsedMonths).toBe(6);
    expect(normal).toBe(total / 6);
  });

  it('December is present for a window ending on 2026-12-08', () => {
    const f = basic();
    f.commit('r1', '2026-12-07T10:00:00Z');
    const vm = buildDashboard(f.build(), yearParams(2026, '2026-12-08T12:00:00Z'), CTX);
    if (vm.monthly.state !== 'ready') throw new Error('monthly should be ready');
    expect(vm.monthly.data.points[11]).toEqual({ month: '2026-12', label: 'Dec', value: 1, elapsed: true, record: false });
    expect(vm.monthly.data.total).toBe(commitsReading(vm));
  });

  it('monthlyModel: no record when nothing was committed; ties go to the earliest month', () => {
    const zero = monthlyModel([], '2026-01-01' as never, '2027-01-01' as never, '2026-03-10' as never);
    expect(zero.points.some((p) => p.record)).toBe(false);
    expect(zero.elapsedMonths).toBe(3);
    const tie = monthlyModel([{ month: '2026-02', count: 5 }, { month: '2026-03', count: 5 }], '2026-01-01' as never, '2027-01-01' as never, '2027-01-01' as never);
    expect(tie.points.filter((p) => p.record).map((p) => p.month)).toEqual(['2026-02']);
  });
});

describe('reviews: pull requests reviewed vs review submissions', () => {
  it('the donut sums to the submissions; the reading counts pull requests and names both numbers', () => {
    const f = basic().repo('r2', 'c1');
    f.pr('r2', { number: 7, createdAt: '2026-03-06T00:00:00Z', authorEmail: 'hubot@example.com', authorAccount: 'hubot-id' });
    f.pr('r2', { number: 8, createdAt: '2026-03-07T00:00:00Z', authorEmail: 'hubot@example.com', authorAccount: 'hubot-id' });
    f.review('c1', { canonicalPr: 'cpr-canon-r2-7', at: '2026-03-06T12:00:00Z', state: 'changes_requested' });
    f.review('c1', { canonicalPr: 'cpr-canon-r2-7', at: '2026-03-06T15:00:00Z', state: 'commented' });
    f.review('c1', { canonicalPr: 'cpr-canon-r2-7', at: '2026-03-07T09:00:00Z', state: 'approved' });
    f.review('c1', { canonicalPr: 'cpr-canon-r2-8', at: '2026-03-08T09:00:00Z', state: 'approved' });
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    if (vm.reviewDonut.state !== 'ready') throw new Error('donut should be ready');
    const { byState, total, prsReviewed } = vm.reviewDonut.data;
    expect(byState.reduce((s, x) => s + x.count, 0)).toBe(total);
    expect(total).toBe(4);
    expect(prsReviewed).toBe(2);
    const reading = tile(vm, 'reviews_given');
    expect(reading.state).toEqual({ kind: 'value', value: 2, display: '2' });
    expect(reading.unit).toBe('PRs reviewed');
    expect(reading.detail).toBe('4 review submissions');
  });
});

describe('languages: top six plus other, summing to 100', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => ({ language: `Lang${String(i + 1).padStart(2, '0')}`, share: (21 - i) / 400 }));

  it('20 languages give 6 + Other = 7 rows whose percents sum to exactly 100, without zero rows', () => {
    const m = languagesModel(twenty, { approximate: false, caption: 'c', noneRepoCount: 0 });
    expect(m.shares).toHaveLength(7);
    expect(m.shares.map((x) => x.language).slice(0, 6)).toEqual(['Lang01', 'Lang02', 'Lang03', 'Lang04', 'Lang05', 'Lang06']);
    expect(m.shares[6]?.language).toBe(OTHER_LANGUAGES);
    expect(m.shares.reduce((s, x) => s + x.percent, 0)).toBe(100);
    expect(m.shares.every((x) => x.percent > 0)).toBe(true);
    // Raw analytics shares (not renormalised): the rows keep the input's total.
    expect(m.shares.reduce((s, x) => s + x.share, 0)).toBeCloseTo(twenty.reduce((s, x) => s + x.share, 0), 10);
    expect(m.notDetected).toBeNull();
  });

  it('drops rows that round to 0% and still sums to 100', () => {
    const m = languagesModel(
      [
        { language: 'A', share: 0.996 },
        { language: 'B', share: 0.002 },
        { language: 'C', share: 0.002 },
      ],
      { approximate: false, caption: 'c', noneRepoCount: 0 },
    );
    expect(m.shares).toEqual([{ language: 'A', share: 0.996, percent: 100, kind: 'language' }]);
  });

  it('keeps activity in repositories without language data in the band, as Wrapped does (raw shares, not renormalised)', () => {
    const m = languagesModel([{ language: 'Other/none', share: 0.53 }, { language: 'Go', share: 0.3 }, { language: 'Rust', share: 0.17 }], { approximate: false, caption: 'c', noneRepoCount: 4 });
    expect(m.shares.map((x) => [x.language, x.percent, x.kind])).toEqual([
      ['Go', 30, 'language'],
      ['Rust', 17, 'language'],
      [UNKNOWN_LANGUAGE_LABEL, 53, 'unknown'],
    ]);
    expect(m.shares.map((x) => x.share)).toEqual([0.3, 0.17, 0.53]);
    expect(m.notDetected).toEqual({ share: 0.53, percent: 53, repoCount: 4, reason: NOT_DETECTED_REASON });
  });

  it('keeps a tiny unknown share as a 0% row (the web prints "<1%"), never dropping it', () => {
    const m = languagesModel([{ language: 'Other/none', share: 0.003 }, { language: 'Go', share: 0.997 }], { approximate: false, caption: 'c', noneRepoCount: 1 });
    expect(m.shares.map((x) => [x.language, x.percent, x.kind])).toEqual([
      ['Go', 100, 'language'],
      [UNKNOWN_LANGUAGE_LABEL, 0, 'unknown'],
    ]);
    expect(m.notDetected).toMatchObject({ share: 0.003, percent: 0, repoCount: 1 });
  });

  it('reads the same rows as wrappedLanguageRows (one basis, one rounding)', () => {
    const shares = [{ language: 'Other/none', share: 0.004 }, ...twenty.map((x) => ({ ...x, share: x.share * 0.996 }))];
    const m = languagesModel(shares, { approximate: false, caption: 'c', noneRepoCount: 1 });
    expect(m.shares.map((x) => ({ name: x.language, share: x.share, percent: x.percent, kind: x.kind }))).toEqual(wrappedLanguageRows(shares));
    expect(m.notDetected?.percent).toBe(m.shares.find((x) => x.kind === 'unknown')?.percent);
  });

  it('end to end: a repository without language data is counted apart; all-not-detected is an empty section with the reason', () => {
    const f = basic().repo('r2', 'c1');
    f.cells('r2', ['2026-03'], 'synced');
    f.commit('r2', '2026-03-09T10:00:00Z');
    f.language('r1', 'TypeScript', 'bytes', 100);
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    if (vm.languages.state !== 'ready') throw new Error('languages should be ready');
    expect(vm.languages.data.shares).toEqual([
      { language: 'TypeScript', share: 0.75, percent: 75, kind: 'language' },
      { language: UNKNOWN_LANGUAGE_LABEL, share: 0.25, percent: 25, kind: 'unknown' },
    ]);
    expect(vm.languages.data.notDetected).toMatchObject({ repoCount: 1, percent: 25 });
    const none = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(none.languages).toEqual({ state: 'empty', message: ALL_NOT_DETECTED_MESSAGE });
    expect(ALL_NOT_DETECTED_MESSAGE).toContain(NOT_DETECTED_REASON);
  });

  it('parity: the dashboard band reads the Wrapped languages screen percents, and the top row the share card basis', () => {
    const f = basic().repo('r2', 'c1');
    f.cells('r2', ['2026-03'], 'synced');
    f.commit('r2', '2026-03-09T10:00:00Z');
    f.language('r1', 'TypeScript', 'bytes', 300);
    f.language('r1', 'Go', 'bytes', 100);
    const input = f.build();
    const params = yearParams(2026, NOW);
    const vm = buildDashboard(input, params, CTX);
    if (vm.languages.state !== 'ready') throw new Error('languages should be ready');
    const wrapped = buildWrapped(input, params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' });
    const slot = wrapped.screens.find((x) => x.id === 'languages');
    if (slot?.state !== 'shown' || slot.screen.id !== 'languages') throw new Error('languages screen should be shown');
    expect(vm.languages.data.shares.map((x) => [x.language, x.percent, x.kind])).toEqual(slot.screen.languages.map((x) => [x.name, x.percent, x.kind]));
    expect(vm.languages.data.shares.map((x) => x.percent)).toEqual([56, 19, 25]);
    const top = vm.languages.data.shares[0]!;
    // The share card prints round(share · 1000) permille of the same raw share.
    expect(Math.abs(Math.round(top.share * 1000) / 10 - top.percent)).toBeLessThanOrEqual(1);
  });

  it('largestRemainder sums to the unit count', () => {
    expect(largestRemainder([1, 1, 1], 100)).toEqual([34, 33, 33]);
    expect(largestRemainder([0, 0], 100)).toEqual([0, 0]);
    expect(largestRemainder([2, 1], 1000).reduce((s, x) => s + x, 0)).toBe(1000);
  });
});

describe('provider band: commits partitioned by provider', () => {
  it('sums to the commits reading; a commit seen by both providers is one overlap segment', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).connection('c2', PROV_BETA).repo('a1', 'c1').repo('b1', 'c2');
    f.cells('a1', ALL_MONTHS_2026, 'synced').cells('b1', ALL_MONTHS_2026, 'synced');
    f.commit('a1', '2026-03-02T10:00:00Z');
    f.commit('a1', '2026-03-03T10:00:00Z');
    f.commit('b1', '2026-03-04T10:00:00Z');
    const both = f.commit('a1', '2026-03-05T10:00:00Z');
    f.commit('b1', '2026-03-05T10:00:00Z', {}, both);
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    expect(vm.providerBand).not.toBeNull();
    const band = vm.providerBand!;
    expect(band.total).toBe(commitsReading(vm));
    expect(band.total).toBe(4);
    expect(band.segments.reduce((s, x) => s + x.commits, 0)).toBe(band.total);
    expect(band.segments).toContainEqual({ providerIds: [PROV_ALPHA, PROV_BETA], commits: 1 });
    expect(band.segments).toContainEqual({ providerIds: [PROV_ALPHA], commits: 2 });
    // Per connection, the shared commit counts in both.
    expect(vm.providerSplit.map((p) => p.commits)).toEqual([3, 2]);
  });
});

describe('top repositories roster', () => {
  it('rows carry share of the commits reading, primary language and active days; totalRepos counts active repositories', () => {
    const f = basic().repo('r2', 'c1');
    f.cells('r2', ALL_MONTHS_2026, 'synced');
    f.commit('r2', '2026-04-01T10:00:00Z');
    f.language('r2', 'Go', 'bytes', 70).language('r2', 'Shell', 'bytes', 30);
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    if (vm.topRepos.state !== 'ready') throw new Error('top repos should be ready');
    expect(vm.topRepos.data.totalRepos).toBe(2);
    expect(vm.topRepos.data.rows.map((r) => [r.label, r.commits, r.share, r.primaryLanguage, r.activeDays])).toEqual([
      ['octo-org/r1', 3, 0.75, null, 3],
      ['octo-org/r2', 1, 0.25, 'Go', 1],
    ]);
  });
});

describe('records section', () => {
  it('is built from the developer’s own activity: busiest day and longest streak', () => {
    const f = basic();
    f.commit('r1', '2026-03-03T11:00:00Z');
    const vm = buildDashboard(f.build(), yearParams(2026, NOW), CTX);
    if (vm.records.state !== 'ready') throw new Error('records should be ready');
    expect(vm.records.data.busiestDay).toEqual({ date: '2026-03-03', count: 2 });
    expect(vm.records.data.longestStreak).toEqual({ days: 3, start: '2026-03-02', end: '2026-03-04' });
    expect(vm.records.data.currentStreak).toBeNull();
  });

  it('is empty with no commits', () => {
    const f = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
    f.cells('r1', ALL_MONTHS_2026, 'synced');
    expect(buildDashboard(f.build(), yearParams(2026, NOW), CTX).records).toEqual({ state: 'empty', message: 'No records yet for this period.' });
  });
});

describe('no rankings in the dashboard text', () => {
  it('never claims a percentile or a rank against others', () => {
    const vm = buildDashboard(basic().build(), yearParams(2026, NOW), CTX);
    expect(JSON.stringify(vm)).not.toMatch(/top \d+%|percentile|rank(ed|ing)? /i);
  });
});
