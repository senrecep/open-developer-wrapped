// Wrapped view model (§13.3, K2): golden screens per calibration persona plus the P5 acceptance properties.
import { describe, expect, it } from 'vitest';
import { DEFAULT_NOW, FixtureBuilder, PERSONA_IDS, PROV_ALPHA, PROV_BETA, monthRange, permuteInput, yearParams, persona, type Persona, type PersonaId } from '@odw/analytics/test-support';
import { buildDashboard } from './dashboard.js';
import { WRAPPED_SCREEN_ORDER, buildWrapped, wrappedDigest } from './wrapped.js';
import type { WrappedFigure, WrappedScreen, WrappedScreenId, WrappedViewModel } from './wrapped-types.js';
import type { TileState } from './types.js';

function wrap(p: Persona): WrappedViewModel {
  return buildWrapped(p.input, p.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: p.kind });
}

function shown<I extends WrappedScreenId>(vm: WrappedViewModel, id: I): Extract<WrappedScreen, { id: I }> {
  const slot = vm.screens.find((s) => s.id === id);
  if (slot?.state !== 'shown') throw new Error(`${id} is not shown`);
  return slot.screen as Extract<WrappedScreen, { id: I }>;
}

/** Golden: the shown screens, and every skipped screen as `-id:reason`, in screen order. */
const GOLDEN: Record<Exclude<PersonaId, 'no_data'>, string> = {
  reviewer: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold pull_requests -providers:single_provider archetype summary',
  streak_keeper: 'welcome total_activity busiest_month busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  night_owl: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  early_bird: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  weekend_warrior: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  shipper: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold pull_requests -providers:single_provider archetype summary',
  polyglot: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos languages -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  deep_diver: 'welcome total_activity busiest_month busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  explorer: 'welcome total_activity busiest_month busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  sprinter: 'welcome total_activity busiest_month busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  steady_builder: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  builder: 'welcome total_activity -busiest_month:below_threshold busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  quiet: 'welcome total_activity -busiest_month:below_threshold -busiest_day:below_threshold -longest_streak:below_threshold top_repos languages -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  partial_coverage: 'welcome total_activity busiest_month busiest_day longest_streak top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  blocking_coverage: 'welcome total_activity -busiest_month:coverage_blocking -busiest_day:coverage_blocking -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  multi_provider: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold pull_requests providers archetype summary',
  unknown_date_kind: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos -languages:below_threshold -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  label_only_languages: 'welcome total_activity busiest_month busiest_day -longest_streak:below_threshold top_repos languages -pull_requests:no_pull_requests -providers:single_provider archetype summary',
  monthly: 'welcome total_activity -busiest_month:period_too_short busiest_day longest_streak top_repos languages -pull_requests:no_pull_requests -providers:single_provider archetype summary',
};

const SUPERLATIVE = /\b(busiest|longest|record|peak|most|top|best|biggest)\b/i;
const PROVIDER_NAMES = /github|gitlab|bitbucket/i;

/** Every string in the view model with its key path; `providerId(s)` fields are the only place ids may appear. */
function strings(v: unknown, path = ''): Array<{ path: string; value: string }> {
  if (typeof v === 'string') return [{ path, value: v }];
  if (Array.isArray(v)) return v.flatMap((x, i) => strings(x, `${path}[${i}]`));
  if (v !== null && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => strings(x, path === '' ? k : `${path}.${k}`));
  return [];
}

function tileNumber(t: TileState): number | null {
  if (t.kind === 'value') return t.value;
  if (t.kind === 'partial') return t.lowerBound;
  if (t.kind === 'zero') return 0;
  return null;
}

function figureNumber(f: WrappedFigure): number | null {
  return f.kind === 'value' || f.kind === 'lower_bound' ? f.value : null;
}

describe('buildWrapped goldens', () => {
  it.each(Object.keys(GOLDEN) as Array<keyof typeof GOLDEN>)('%s', (id) => {
    const vm = wrap(persona(id));
    expect(vm.status).toBe('ready');
    expect(vm.screens.map((s) => s.id)).toEqual(WRAPPED_SCREEN_ORDER);
    expect(vm.screens.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(vm.screens.map((s) => (s.state === 'shown' ? s.id : `-${s.id}:${s.skipReason}`)).join(' ')).toBe(GOLDEN[id]);
    for (const s of vm.screens) {
      if (s.state === 'skipped') expect(s.detail.length).toBeGreaterThan(0);
      else {
        expect(s.screen.id).toBe(s.id);
        expect(s.screen.index).toBe(s.index);
        expect(s.screen.about.href).toMatch(/^\/about-data#[a-z-]+$/);
      }
    }
  });
});

describe('buildWrapped acceptance', () => {
  it('quiet year: 4-6 screens and no superlative in titles, aria summaries or insights', () => {
    const vm = wrap(persona('quiet'));
    expect(vm.quietYear).toBe(true);
    const visible = vm.screens.filter((s) => s.state === 'shown');
    expect(visible.length).toBeGreaterThanOrEqual(4);
    expect(visible.length).toBeLessThanOrEqual(6);
    const texts = [
      ...visible.flatMap((s) => (s.state === 'shown' ? [s.screen.title, s.screen.ariaSummary] : [])),
      ...vm.insights.map((i) => i.text),
      ...strings(visible).filter((x) => /\.text$/.test(x.path)).map((x) => x.value),
    ];
    for (const t of texts) expect(t).not.toMatch(SUPERLATIVE);
    expect(shown(vm, 'top_repos').title).toBe('Where you worked');
    expect(shown(vm, 'summary').ariaSummary).toContain('a streak of 2 days');
  });

  it('no data: status no_data with the connect CTA and no screens', () => {
    const vm = wrap(persona('no_data'));
    expect(vm.status).toBe('no_data');
    expect(vm.screens).toEqual([]);
    expect(vm.noData?.cta).toEqual({ label: 'Connect a provider', href: '/connections' });
    expect(vm.insights).toEqual([]);
    expect(vm.yoy).toBeNull();
  });

  it('monthly: busiest_month is skipped as period_too_short and the period is the month', () => {
    const vm = wrap(persona('monthly'));
    expect(vm.kind).toBe('monthly');
    expect(vm.period).toEqual({ start: '2025-03-01', end: '2025-03-31', label: 'March 2025', kind: 'month' });
    expect(vm.throughDate).toBe('2025-03-31');
    expect(vm.screens[2]).toMatchObject({ id: 'busiest_month', state: 'skipped', skipReason: 'period_too_short' });
  });

  it('blocking coverage: screens 3 and 4 skipped as coverage_blocking, partial counts are lower bounds', () => {
    const vm = wrap(persona('blocking_coverage'));
    expect(vm.screens[2]).toMatchObject({ index: 2, state: 'skipped', skipReason: 'coverage_blocking' });
    expect(vm.screens[3]).toMatchObject({ index: 3, state: 'skipped', skipReason: 'coverage_blocking' });
    expect(vm.coverage).toMatchObject({ blocking: true, note: 'Some data could not be collected' });
    expect(shown(vm, 'welcome').coverageNote).toBe('Some data could not be collected');
    const commits = shown(vm, 'total_activity').commits;
    expect(commits.kind).toBe('lower_bound');
    expect(commits.display).toMatch(/^≥ /);
    expect(vm.insights.map((i) => i.id)).not.toContain('top_repo');
    expect(shown(vm, 'archetype').archetype).toMatchObject({ id: 'builder', fallbackNote: 'Some data could not be collected, so a specific archetype could not be chosen.' });
  });

  it('partial coverage: the welcome note is shown and commits are a lower bound', () => {
    const vm = wrap(persona('partial_coverage'));
    expect(vm.coverage.ratio).toBeLessThan(1);
    expect(vm.coverage.blocking).toBe(false);
    expect(shown(vm, 'welcome').coverageNote).toBe('Some data could not be collected');
    expect(shown(vm, 'total_activity').commits).toMatchObject({ kind: 'lower_bound', note: 'At least this many: some repositories could not be fully read.' });
  });

  it('unknown date kind: hours hidden, neither night_owl nor early_bird', () => {
    const vm = wrap(persona('unknown_date_kind'));
    const day = shown(vm, 'busiest_day');
    expect(day.hours).toBeNull();
    expect(day.hoursHiddenReason).not.toBeNull();
    expect(day.insights.map((i) => i.id)).not.toContain('night_work');
    const card = shown(vm, 'archetype').archetype;
    expect(card.id).not.toBe('night_owl');
    expect(card.id).not.toBe('early_bird');
    expect(card.runnersUp.map((r) => r.id)).not.toContain('night_owl');
    const status = new Map(card.evaluations.map((e) => [e.id, e.status]));
    expect(status.get('night_owl')).toBe('capability_unavailable');
    expect(status.get('early_bird')).toBe('capability_unavailable');
  });

  it('night owl: hours shown, card names the archetype with a numeric reason', () => {
    const vm = wrap(persona('night_owl'));
    expect(shown(vm, 'busiest_day').hours).toHaveLength(24);
    const screen = shown(vm, 'archetype');
    expect(screen.title).toBe('You are a Night Owl');
    expect(screen.archetype.because).toBe('100% of your commits were made between 22:00 and 04:00.');
    expect(screen.archetype.runnersUp.map((r) => r.id)).toEqual(['deep_diver', 'steady_builder']);
    expect(screen.archetype.evaluations).toHaveLength(11);
    for (const e of screen.archetype.evaluations) for (const m of e.metrics) expect(Object.keys(m).sort()).toEqual(['comparator', 'key', 'threshold', 'value']);
  });

  it('label-only languages: approximate with a basis note, polyglot archetype unavailable', () => {
    const vm = wrap(persona('label_only_languages'));
    const lang = shown(vm, 'languages');
    expect(lang.approximate).toBe(true);
    expect(lang.basisNote).not.toBeNull();
    expect(shown(vm, 'archetype').archetype.evaluations.find((e) => e.id === 'polyglot')?.status).toBe('capability_unavailable');
  });

  it('multi-provider: providers screen and the top_provider token', () => {
    const vm = wrap(persona('multi_provider'));
    const screen = shown(vm, 'providers');
    expect(screen.providers.map((p) => p.providerId)).toEqual([PROV_ALPHA, PROV_BETA]);
    expect(screen.venn.some((v) => v.providerIds.length === 2 && v.commits === 5)).toBe(true);
    expect(screen.insight).toMatchObject({ id: 'top_provider', providerId: PROV_ALPHA });
    expect(screen.insight?.text).toContain('{provider}');
    expect(shown(vm, 'welcome').providerIds).toEqual([PROV_ALPHA, PROV_BETA]);
  });

  it('pull requests: shipper shows the median time to merge and the largest PR by lines', () => {
    const pr = shown(wrap(persona('shipper')), 'pull_requests');
    expect(pr.opened).toMatchObject({ kind: 'value', value: 55 });
    expect(pr.merged).toMatchObject({ kind: 'value', value: 55 });
    expect(pr.medianTimeToMerge).toBe('3 hours');
    expect(pr.biggest).toEqual({ label: 'octo-org/r1#55', measure: 'lines', value: 99 });
    expect(pr.insights.map((i) => i.id)).toEqual(['fast_merges']);
  });

  it('fallback runners-up never cite a rule with no progress at all', () => {
    const runners = (id: PersonaId): string[] => shown(wrap(persona(id)), 'archetype').archetype.runnersUp.map((r) => r.id);
    expect(runners('builder')).toEqual(['steady_builder']);
    expect(runners('blocking_coverage')).toEqual([]);
    expect(runners('multi_provider')).toEqual(['steady_builder']);
    for (const id of PERSONA_IDS.filter((x) => x !== 'no_data')) {
      for (const r of shown(wrap(persona(id)), 'archetype').archetype.runnersUp) expect(r.because).not.toMatch(/\b0 (pull requests|languages)\b/);
    }
  });

  it('pull requests: the time to merge is hidden when most merge dates are unknown', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-12', '2025-12'));
    b.commit('r1', '2025-03-03T14:00:00Z');
    [1, 2, 3].forEach((n) => b.pr('r1', { number: n, createdAt: '2025-03-04T10:00:00Z', state: 'merged', mergedAt: 'unknown' }));
    b.pr('r1', { number: 4, createdAt: '2025-03-04T10:00:00Z', mergedAt: '2025-03-04T12:00:00Z' });
    const pr = shown(buildWrapped(b.build(), yearParams(2025, DEFAULT_NOW), { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' }), 'pull_requests');
    expect(pr.medianTimeToMerge).toBeNull();
    expect(pr.lifetimeHiddenReason).toBe('Most merged pull requests have no usable merge date, so the time to merge is not shown.');
  });

  it('languages without any language data are skipped with their own detail', () => {
    const slot = wrap(persona('builder')).screens[6];
    expect(slot).toMatchObject({ id: 'languages', state: 'skipped', skipReason: 'below_threshold', detail: 'Your repositories report no language data yet.' });
  });

  it('summary: at most 6 tiles, none unavailable or not collected, in KPI order', () => {
    for (const id of PERSONA_IDS.filter((x) => x !== 'no_data')) {
      const s = shown(wrap(persona(id)), 'summary');
      expect(s.tiles.length).toBeLessThanOrEqual(6);
      for (const t of s.tiles) expect(['value', 'lower_bound']).toContain(t.figure.kind);
    }
  });

  it('no string field names a provider or carries a provider id', () => {
    for (const id of PERSONA_IDS) {
      for (const { path, value } of strings(wrap(persona(id)))) {
        expect(value, path).not.toMatch(PROVIDER_NAMES);
        if (!/providerIds?(\[\d+\])?$/.test(path)) {
          expect(value, path).not.toContain(PROV_ALPHA);
          expect(value, path).not.toContain(PROV_BETA);
        }
      }
    }
  });

  it('digest: identical for permuted inputs, canonical and timestamp-free', () => {
    for (const id of PERSONA_IDS) {
      const p = persona(id);
      const ref = wrappedDigest(wrap(p));
      for (const seed of [3, 11, 99]) {
        const q = persona(id);
        expect(wrappedDigest(buildWrapped(permuteInput(q.input, seed), q.params, { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: q.kind }))).toBe(ref);
      }
      expect(JSON.parse(ref)).toEqual(JSON.parse(JSON.stringify(wrap(persona(id)))));
    }
    expect(wrappedDigest({ b: 1, a: { d: 2, c: 3 } } as unknown as WrappedViewModel)).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('Wrapped totals equal the dashboard', () => {
    for (const id of PERSONA_IDS.filter((x) => x !== 'no_data')) {
      const p = persona(id);
      const vm = wrap(p);
      const dash = buildDashboard(persona(id).input, p.params, { syncIssues: [], availableYears: [] });
      const kpi = new Map(dash.kpis.map((k) => [k.id as string, tileNumber(k.state)]));
      const total = shown(vm, 'total_activity');
      expect(figureNumber(total.commits), id).toBe(kpi.get('commits'));
      expect(figureNumber(total.activeDays), id).toBe(kpi.get('active_days'));
      for (const t of shown(vm, 'summary').tiles) expect(figureNumber(t.figure), `${id}.${t.id}`).toBe(kpi.get(t.id));
    }
  });
});
