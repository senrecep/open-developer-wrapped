// Wrapped honesty (P5 review): unavailable data never renders as 0, partial counts read as lower bounds, the
// archetype "because" lines quote the numbers the card's own evaluations carry, and the always-shown screens stay shown.
import { describe, expect, it } from 'vitest';
import { computeStory, type ArchetypeChoice } from '@odw/analytics';
import { FixtureBuilder, PERSONA_IDS, PROV_ALPHA, makeParams, monthRange, persona, yearParams, type PersonaId } from '@odw/analytics/test-support';
import { formatNumber } from './dashboard.js';
import { activitySentences, buildWrapped } from './wrapped.js';
import type { ArchetypeCard, InsightText, WrappedFigure, WrappedScreen, WrappedScreenId, WrappedViewModel } from './wrapped-types.js';

const NOW = '2026-12-05T12:00:00Z';
const CTX = { displayName: 'Octo Cat', scopeLabel: 'All branches', kind: 'wrapped' as const };

function shown<I extends WrappedScreenId>(vm: WrappedViewModel, id: I): Extract<WrappedScreen, { id: I }> {
  const slot = vm.screens.find((s) => s.id === id);
  if (slot?.state !== 'shown') throw new Error(`${id} is not shown: ${JSON.stringify(slot)}`);
  return slot.screen as Extract<WrappedScreen, { id: I }>;
}

/** Every visible sentence: titles, aria summaries, because lines, notes and insight texts. */
function sentences(vm: WrappedViewModel): string[] {
  const out: string[] = vm.insights.map((i) => i.text);
  for (const s of vm.screens) {
    if (s.state !== 'shown') continue;
    out.push(s.screen.title, s.screen.ariaSummary, ...s.screen.notes);
    if (s.screen.id === 'archetype') out.push(s.screen.archetype.because, ...s.screen.archetype.runnersUp.map((r) => r.because));
  }
  return out;
}

/** One connection whose commits capability is unavailable, with 30 merged pull requests in 2025. */
function commitsUnavailable(): WrappedViewModel {
  const b = new FixtureBuilder()
    .connection('c1', PROV_ALPHA, { capabilities: { states: { commits: { support: 'unavailable', display: { label: 'commits', caveat: 'This account does not report commits.' } } } } })
    .account(PROV_ALPHA)
    .repo('r1', 'c1')
    .cells('r1', monthRange('2024-12', '2025-12'));
  for (let i = 1; i <= 30; i++) {
    const d = `2025-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`;
    b.pr('r1', { number: i, createdAt: `${d}T09:00:00Z`, state: 'merged', mergedAt: `${d}T15:00:00Z` });
  }
  return buildWrapped(b.build(), yearParams(2025, NOW), CTX);
}

/** Data only outside the period: 30 commits in 2024, Wrapped for 2025. */
function zeroPeriod(): WrappedViewModel {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-01', '2025-12'));
  for (let i = 0; i < 30; i++) b.commit('r1', `2024-05-${String(1 + (i % 27)).padStart(2, '0')}T10:00:00Z`);
  return buildWrapped(b.build(), yearParams(2025, NOW), CTX);
}

/**
 * Enough activity for nine of the eleven rules to be decided, none of which matches: 120 daytime weekday commits over
 * 24 weeks, spread across five repositories, plus 5 reviews and 5 authored pull requests.
 */
function decidedButUnmatched(): FixtureBuilder {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA);
  for (let r = 1; r <= 5; r++) b.repo(`r${r}`, 'c1').cells(`r${r}`, monthRange('2024-01', '2025-12'));
  let n = 0;
  for (let d = Date.UTC(2025, 0, 6); n < 120; d += 86_400_000) {
    const date = new Date(d);
    if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue;
    b.commit(`r${1 + (n % 5)}`, `${date.toISOString().slice(0, 10)}T13:00:00Z`);
    n++;
  }
  for (let i = 1; i <= 5; i++) b.pr('r1', { number: i, createdAt: `2025-02-0${i}T10:00:00Z`, state: 'open' });
  for (let i = 1; i <= 5; i++) b.review('c1', { canonicalPr: `cpr-upstream-${i}`, at: `2025-03-0${i}T10:00:00Z` });
  return b;
}

describe('unavailable data never renders as 0 (P5-R1-01)', () => {
  it('commits unavailable everywhere: lead with pull requests, and no sentence prints a missing count', () => {
    const vm = commitsUnavailable();
    const total = shown(vm, 'total_activity');
    expect(total.lead).toBe('pull_requests');
    expect(total.commits.kind).toBe('unavailable');
    expect(total.activeDays.kind).toBe('unavailable');
    for (const t of sentences(vm)) {
      expect(t).not.toMatch(/\b0 (commits?|active days?)\b/);
      expect(t).not.toMatch(/streak of 0\b/);
      expect(t).not.toMatch(/Not available (commits|active days|pull requests|reviews)/);
    }
    expect(shown(vm, 'archetype').ariaSummary).not.toMatch(/\b0\b/);
    expect(shown(vm, 'summary').ariaSummary).not.toMatch(/\b0\b/);
  });

  it('commits unavailable: an unknown active-day count does not make the year quiet', () => {
    expect(commitsUnavailable().quietYear).toBe(false);
  });
});

describe('partial coverage reads as a lower bound in the archetype lines (P5-R1-02)', () => {
  it.each(['partial_coverage', 'blocking_coverage'] as const)('%s', (id) => {
    const vm = buildWrapped(persona(id).input, persona(id).params, CTX);
    expect(shown(vm, 'total_activity').commits.kind).toBe('lower_bound');
    const card = shown(vm, 'archetype').archetype;
    for (const line of [card.because, ...card.runnersUp.map((r) => r.because)]) {
      // A line is either scoped to the collected data as a whole, or every partial count in it reads "at least N".
      if (/could be collected/.test(line)) continue;
      expect(line).not.toMatch(/%/);
      for (const m of line.matchAll(/(\d[\d,]*) (commits?|active days?|repositories|days)\b/g)) {
        expect(line.slice(Math.max(0, m.index - 9), m.index), line).toBe('at least ');
      }
    }
  });
});

/** A persona with its first synced commit cell in a month starting with `month` flipped to not_synced: a non-blocking gap. */
function withGap(id: PersonaId, month: string) {
  const p = persona(id);
  let flipped = false;
  const coverage = p.input.coverage.map((cell) => {
    if (flipped || !cell.month.startsWith(month) || cell.status !== 'synced') return cell;
    flipped = true;
    return { ...cell, status: 'not_synced' as const };
  });
  if (!flipped) throw new Error(`${id} has no synced cell in ${month}`);
  return buildWrapped({ ...p.input, coverage }, p.params, CTX);
}

describe('partial coverage reads as a lower bound in the insight texts (P5-R2-01)', () => {
  const PR_INSIGHTS = new Set(['review_balance', 'fast_merges']);
  const cases: [string, () => WrappedViewModel][] = [
    ['streak_keeper with a 2025-06 gap', () => withGap('streak_keeper', '2025-06')],
    ['sprinter with a 2025-06 gap', () => withGap('sprinter', '2025-06')],
    ['polyglot with a gap', () => withGap('polyglot', '2025-0')],
    ['night_owl with a 2025-06 gap', () => withGap('night_owl', '2025-06')],
    ['partial_coverage', () => buildWrapped(persona('partial_coverage').input, persona('partial_coverage').params, CTX)],
    ['blocking_coverage', () => buildWrapped(persona('blocking_coverage').input, persona('blocking_coverage').params, CTX)],
  ];
  it.each(cases)('%s', (_name, build) => {
    const vm = build();
    expect(vm.coverage.note).not.toBeNull();
    const texts: { id: string; text: string }[] = [...vm.insights];
    for (const s of vm.screens) {
      if (s.state !== 'shown') continue;
      const sc = s.screen as { insight?: InsightText | null; insights?: InsightText[] };
      texts.push(...(sc.insight ? [sc.insight] : []), ...(sc.insights ?? []));
    }
    let checked = 0;
    for (const t of texts) {
      if (PR_INSIGHTS.has(t.id)) continue;
      checked += 1;
      // A commit-based insight is either scoped to the collected data as a whole, or every count in it reads "at least N".
      if (t.text.startsWith('In the data that could be collected, ')) continue;
      expect(t.text, t.id).not.toMatch(/%|×/);
      for (const m of t.text.matchAll(/(\d[\d,]*)[ -](commits?|active days?|days?|languages?|repositories|new repositor(?:y|ies))\b/g)) {
        expect(t.text.slice(Math.max(0, m.index - 9), m.index), t.text).toBe('at least ');
      }
    }
    if (_name.includes('gap')) expect(checked).toBeGreaterThan(0);
  });

  it('the reported sentences: peak month and top repository under a gap', () => {
    const sk = shown(withGap('streak_keeper', '2025-06'), 'busiest_month');
    expect(sk.count.kind).toBe('lower_bound');
    expect(sk.insight?.text).toMatch(/^In the data that could be collected, March was your peak month: /);
    const sp = withGap('sprinter', '2025-06');
    expect(shown(sp, 'top_repos').insight?.text).toMatch(/^In the data that could be collected, octo-org\/s1 received \d+% of your commits\.$/);
  });

  it('a language count over a share threshold is scoped under a gap', () => {
    const t = withGap('polyglot', '2025-0').insights.find((i) => i.id === 'polyglot');
    expect(t?.text).toMatch(/^In the data that could be collected, you worked across \d+ languages, each at least 5% of your activity-weighted repository mix\.$/);
    expect(t?.text).not.toMatch(/wrote code|of your code/);
  });

  it('without a gap the insight texts are unscoped', () => {
    for (const t of buildWrapped(persona('sprinter').input, persona('sprinter').params, CTX).insights) {
      expect(t.text).not.toMatch(/could be collected|at least/);
    }
  });
});

/** Every persona with one synced cell flipped to not_synced in the first month that leaves a coverage gap in its period. */
function gapCases(): [string, WrappedViewModel][] {
  const months = ['2025', '2026'].flatMap((y) => Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`));
  const out: [string, WrappedViewModel][] = [];
  for (const id of PERSONA_IDS) {
    for (const month of months) {
      if (!persona(id).input.coverage.some((cell) => cell.month.startsWith(month) && cell.status === 'synced')) continue;
      const vm = withGap(id, month);
      if (vm.status !== 'ready' || vm.coverage.note === null) continue;
      out.push([`${id} with a ${month} gap`, vm]);
      break;
    }
  }
  return out;
}

describe('partial coverage reads as a lower bound in every archetype line (P5-R3-02 polyglot)', () => {
  const cases = gapCases();
  it('covers the archetypes that the honesty rule applies to', () => {
    const chosen = new Set(cases.map(([, vm]) => shown(vm, 'archetype').archetype.id));
    expect(chosen.has('polyglot')).toBe(true);
    expect(cases.length).toBeGreaterThan(5);
  });
  it.each(cases)('%s', (_name, vm) => {
    expect(vm.coverage.note).not.toBeNull();
    const card = shown(vm, 'archetype').archetype;
    for (const line of [card.because, ...card.runnersUp.map((r) => r.because)]) {
      // A line is either scoped to the collected data as a whole, or every partial count in it reads "at least N".
      if (line.startsWith('In the data that could be collected, ')) continue;
      expect(line).not.toMatch(/%|×/);
      for (const m of line.matchAll(/(\d[\d,]*)[ -](commits?|active days?|days?|languages?|repositor(?:y|ies)|weeks?)\b/g)) {
        expect(line.slice(Math.max(0, m.index - 9), m.index), line).toBe('at least ');
      }
    }
  });

  it('the reported sentence: the Polyglot line under a gap is scoped, matching the scoped insight', () => {
    const vm = withGap('polyglot', '2025-0');
    const card = shown(vm, 'archetype').archetype;
    expect(card.id).toBe('polyglot');
    expect(card.because).toMatch(/^In the data that could be collected, you worked across \d+ languages, each at least 5% of your activity-weighted repository mix\.$/);
    expect(shown(vm, 'languages').insights.find((i) => i.id === 'polyglot')?.text).toBe(card.because);
  });
});

describe('archetype fallback is honest about thin data (P5-C2)', () => {
  it('a period with no activity but data elsewhere says there was not enough data', () => {
    const card = shown(zeroPeriod(), 'archetype').archetype;
    expect(card.id).toBe('builder');
    expect(card.fallbackNote).toBe('Not enough data for a specific archetype.');
    expect(card.because).not.toMatch(/pattern standing out/);
  });

  it('no_rule_matched is kept for a year where most rules were decided and none matched', () => {
    const b = decidedButUnmatched();
    const params = yearParams(2025, NOW);
    const { archetype } = computeStory(b.build(), params);
    expect(archetype.chosen).toBe('builder');
    expect(archetype.fallbackReason).toBe('no_rule_matched');
    const card = shown(buildWrapped(b.build(), params, CTX), 'archetype').archetype;
    expect(card.because).toBe('You made 120 commits on 120 active days without one pattern standing out.');
    expect(card.fallbackNote).toBe('No archetype rule matched your activity.');
  });
});

describe('always-shown screens (P5 section B, P5-C5)', () => {
  const vms: Array<[string, () => WrappedViewModel]> = [
    ...PERSONA_IDS.filter((id) => id !== 'no_data').map((id): [string, () => WrappedViewModel] => [id, () => buildWrapped(persona(id).input, persona(id).params, CTX)]),
    ['commits_unavailable', commitsUnavailable],
    ['zero_period', zeroPeriod],
    ['decided_but_unmatched', () => buildWrapped(decidedButUnmatched().build(), yearParams(2025, NOW), CTX)],
  ];
  it.each(vms)('%s: welcome, total_activity, archetype and summary are shown', (_name, make) => {
    const vm = make();
    expect(vm.status).toBe('ready');
    for (const id of ['welcome', 'total_activity', 'archetype', 'summary'] as const) expect(vm.screens.find((s) => s.id === id)?.state, id).toBe('shown');
  });

  it('a period without activity shows real zeros on total_activity', () => {
    const total = shown(zeroPeriod(), 'total_activity');
    expect(total.commits).toEqual({ kind: 'value', value: 0, display: '0' });
    expect(total.activeDays).toEqual({ kind: 'value', value: 0, display: '0' });
    expect(total.lead).toBe('commits');
  });

  it('a period with pull requests but no commits leads with pull requests and still shows a real zero for commits', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-01', '2025-12'));
    for (let i = 0; i < 30; i++) b.commit('r1', `2024-05-${String(1 + (i % 27)).padStart(2, '0')}T10:00:00Z`);
    for (let i = 1; i <= 3; i++) b.pr('r1', { number: i, createdAt: `2025-06-0${i}T09:00:00Z`, state: 'merged', mergedAt: `2025-06-0${i}T15:00:00Z` });
    const total = shown(buildWrapped(b.build(), yearParams(2025, NOW), CTX), 'total_activity');
    expect(total.lead).toBe('pull_requests');
    expect(total.commits).toEqual({ kind: 'value', value: 0, display: '0' });
    expect(total.prsOpened).toEqual({ kind: 'value', value: 3, display: '3' });
  });
});

describe('monthly YoY wording (P5-C3)', () => {
  it('a monthly report compares with the previous month and says so', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2025-01', '2026-03'));
    for (let i = 1; i <= 10; i++) b.commit('r1', `2026-02-${String(i).padStart(2, '0')}T10:00:00Z`);
    for (let i = 1; i <= 20; i++) b.commit('r1', `2026-03-${String(i).padStart(2, '0')}T10:00:00Z`);
    for (let i = 1; i <= 5; i++) b.commit('r1', `2025-03-${String(i).padStart(2, '0')}T10:00:00Z`);
    const params = makeParams({ now: NOW, start: '2026-03-01', endExclusive: '2026-04-01', kind: 'month' });
    const vm = buildWrapped(b.build(), params, { ...CTX, kind: 'monthly' });
    expect(vm.yoy?.text).toBe('Commits rose 100% compared with the previous month (10 to 20).');
  });
});

describe('fast merges insight respects the hidden time to merge (P5-C4)', () => {
  it('no insight quotes a median the pull requests screen hides', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-12', '2025-12'));
    for (let i = 0; i < 40; i++) b.commit('r1', `2025-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}T10:00:00Z`);
    for (let i = 1; i <= 10; i++) b.pr('r1', { number: i, createdAt: `2025-03-${String(i).padStart(2, '0')}T10:00:00Z`, state: 'merged', mergedAt: `2025-03-${String(i).padStart(2, '0')}T12:00:00Z` });
    for (let i = 11; i <= 25; i++) b.pr('r1', { number: i, createdAt: `2025-04-${String(i).padStart(2, '0')}T10:00:00Z`, state: 'merged', mergedAt: 'unknown' });
    const vm = buildWrapped(b.build(), yearParams(2025, NOW), CTX);
    const pr = shown(vm, 'pull_requests');
    expect(pr.medianTimeToMerge).toBeNull();
    expect(pr.lifetimeHiddenReason).not.toBeNull();
    expect(pr.insights.map((i) => i.id)).not.toContain('fast_merges');
    expect(vm.insights.map((i) => i.id)).not.toContain('fast_merges');
  });
});

// ---------- because lines quote the card's own numbers (P5-R1-04) ----------

function metric(card: ArchetypeCard, id: ArchetypeChoice, key: string): number {
  const v = card.evaluations.find((e) => e.id === id)?.metrics.find((m) => m.key === key)?.value;
  if (v === null || v === undefined) throw new Error(`${id}.${key} has no value`);
  return v;
}

const pctOf = (x: number): string => `${Math.round(x * 100)}%`;

function figureText(f: WrappedFigure): string {
  if (f.kind === 'value') return formatNumber(f.value);
  if (f.kind === 'lower_bound') return `at least ${formatNumber(f.value)}`;
  throw new Error(`figure ${f.kind} has no number`);
}

/** The numbers the "because" line of `id` must contain, read from the evaluations and figures of the same view model. */
function expectedNumbers(vm: WrappedViewModel, card: ArchetypeCard, id: ArchetypeChoice): string[] {
  const total = shown(vm, 'total_activity');
  switch (id) {
    case 'reviewer':
      return [formatNumber(metric(card, id, 'reviews_given')), formatNumber(metric(card, id, 'prs_authored'))];
    case 'streak_keeper':
      return [formatNumber(metric(card, id, 'longest_streak')), figureText(total.activeDays)];
    case 'night_owl':
      return [pctOf((metric(card, id, 'night_lift') * 6) / 24)];
    case 'early_bird':
      return [pctOf((metric(card, id, 'early_lift') * 4) / 24)];
    case 'weekend_warrior':
      return [formatNumber(metric(card, id, 'active_days'))];
    case 'shipper':
      return [formatNumber(metric(card, id, 'prs_merged'))];
    case 'polyglot':
      return [formatNumber(metric(card, id, 'languages_at_5pct'))];
    case 'deep_diver':
      return [pctOf(metric(card, id, 'top_lineage_share'))];
    case 'explorer':
      return [formatNumber(metric(card, id, 'lineages_with_3_commits'))];
    case 'sprinter':
      return [pctOf(metric(card, id, 'top_four_weeks_share'))];
    case 'steady_builder':
      return [formatNumber(metric(card, id, 'elapsed_weeks'))];
    case 'builder':
      return total.commits.kind === 'value' || total.commits.kind === 'lower_bound' ? [figureText(total.commits)] : [];
  }
}

describe('archetype because lines quote the evaluation metrics in every persona (P5-R1-04)', () => {
  it.each(PERSONA_IDS.filter((id) => id !== 'no_data') as Exclude<PersonaId, 'no_data'>[])('%s', (id) => {
    const vm = buildWrapped(persona(id).input, persona(id).params, CTX);
    const card = shown(vm, 'archetype').archetype;
    const lines: Array<[ArchetypeChoice, string]> = [[card.id, card.because], ...card.runnersUp.map((r): [ArchetypeChoice, string] => [r.id, r.because])];
    for (const [rule, line] of lines) {
      const numbers = expectedNumbers(vm, card, rule);
      expect(numbers.length, `${rule}`).toBeGreaterThan(0);
      for (const n of numbers) expect(line, `${id} ${rule}`).toContain(n);
    }
    if (card.id === 'steady_builder') {
      const m = /you committed in ([\d,]+) of ([\d,]+) weeks/i.exec(card.because);
      expect(m).not.toBeNull();
      expect(Number(m?.[1]) / Number(m?.[2])).toBeCloseTo(metric(card, 'steady_builder', 'active_week_ratio'), 3);
    }
  });
});

/**
 * `night` author-dated commits at 23:00 and `others` commits at 12:00 of the given date kind, every other day of 2025
 * in one repository with full coverage.
 */
function nightMix(others: number, kind: 'committer' | 'unknown', night = 60): WrappedViewModel {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-01', '2025-12'));
  const day = (i: number) => new Date(Date.UTC(2025, 0, 2 + i * 2)).toISOString().slice(0, 10);
  for (let i = 0; i < night; i++) b.commit('r1', `${day(i)}T23:00:00Z`);
  for (let i = 0; i < others; i++) {
    const at = `${day(i)}T12:00:00Z`;
    b.commit('r1', at, kind === 'committer' ? { authorAt: null, providerDateKind: 'committer' } : { authorAt: null, committerAt: null, providerDateKind: 'unknown' });
  }
  return buildWrapped(b.build(), { ...yearParams(2025, NOW), timezone: 'UTC' }, CTX);
}

describe('the night-work share names its basis (P5-R3-01 night_work)', () => {
  it('commits without an author time: the share is of the commits with one, and says so', () => {
    const vm = nightMix(60, 'committer');
    expect(shown(vm, 'total_activity').commits).toMatchObject({ kind: 'value', value: 120 });
    const t = vm.insights.find((i) => i.id === 'night_work');
    expect(t?.text).toBe('100% of your commits with a recorded author time were made between 22:00 and 04:00.');
    const day = shown(vm, 'busiest_day');
    expect(day.hours).not.toBeNull();
    expect(day.insights.find((i) => i.id === 'night_work')?.text).toBe(t?.text);
  });

  it('every commit has an author time: the plain wording stays', () => {
    const t = nightMix(0, 'committer').insights.find((i) => i.id === 'night_work');
    expect(t?.text).toBe('100% of your commits were made between 22:00 and 04:00.');
  });

  it('hours hidden by unknown date kinds: night_work is dropped from the view model, not only from the screen', () => {
    const vm = nightMix(80, 'unknown');
    expect(shown(vm, 'busiest_day').hours).toBeNull();
    expect(shown(vm, 'busiest_day').insights.map((i) => i.id)).not.toContain('night_work');
    expect(vm.insights.map((i) => i.id)).not.toContain('night_work');
  });

  it('the Night Owl line names the same basis', () => {
    const card = shown(nightMix(40, 'committer', 120), 'archetype').archetype;
    expect(card.id).toBe('night_owl');
    expect(card.because).toBe('100% of your commits with a recorded author time were made between 22:00 and 04:00.');
    expect(shown(nightMix(0, 'committer', 120), 'archetype').archetype.because).toBe('100% of your commits were made between 22:00 and 04:00.');
  });
});

describe('the providers overlap is scoped under coverage gaps (P5-R3-02 venn)', () => {
  /** The first 2025 month whose flipped cell leaves the multi-provider persona with a gap and the providers screen shown. */
  function multiWithGap(): WrappedViewModel {
    for (let m = 1; m <= 12; m++) {
      const month = `2025-${String(m).padStart(2, '0')}`;
      if (!persona('multi_provider').input.coverage.some((cell) => cell.month === month && cell.status === 'synced')) continue;
      const vm = withGap('multi_provider', month);
      if (vm.coverage.note !== null && vm.screens.find((s) => s.id === 'providers')?.state === 'shown') return vm;
    }
    throw new Error('multi_provider has no month that leaves a gap');
  }

  it('the count of the host with the gap is a lower bound and the overlap counts carry a visible scope note', () => {
    const screen = shown(multiWithGap(), 'providers');
    // Only the host whose month is missing is a lower bound; the other one was read in full.
    expect(screen.providers.map((p) => p.commits.kind).sort()).toEqual(['lower_bound', 'value']);
    expect(screen.venn.length).toBeGreaterThan(0);
    // An "only on X" group can shrink once the missing data arrives (a commit moves into an overlap), so its count is
    // no lower bound: the overlap is scoped to the collected data instead.
    expect(screen.vennNote).toMatch(/^In the data that could be collected\b/);
    expect(screen.ariaSummary).toContain(screen.vennNote as string);
  });

  it('without a gap there is no scope note', () => {
    const screen = shown(buildWrapped(persona('multi_provider').input, persona('multi_provider').params, CTX), 'providers');
    expect(screen.vennNote).toBeNull();
  });
});

/** Commits on distinct days: `counts` maps a 2025 month number to its commit count. */
function monthlyInput(counts: Readonly<Record<number, number>>) {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-12', '2025-12'));
  for (const [month, n] of Object.entries(counts)) {
    for (let d = 1; d <= n; d++) b.commit('r1', `2025-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}T10:00:00Z`);
  }
  return b.build();
}
function monthlyCommits(counts: Readonly<Record<number, number>>): WrappedViewModel {
  return buildWrapped(monthlyInput(counts), yearParams(2025, NOW), CTX);
}

describe('a tied busiest month is not reported as "more than any other month" (P6 wording)', () => {
  it('two months with the same peak count are both named and both marked', () => {
    const counts = { 3: 10, 5: 10, 7: 2, 9: 2 };
    // The engine still selects a peak_month insight for one of the tied months (10 is 1.67 times the median of 6).
    expect(computeStory(monthlyInput(counts), yearParams(2025, NOW)).insights.map((i) => i.id)).toContain('peak_month');
    const vm = monthlyCommits(counts);
    const screen = shown(vm, 'busiest_month');
    expect(screen.title).toBe('March and May tied as your busiest months');
    expect(screen.ariaSummary).toBe('March 2025 and May 2025 each had 10 commits; no month had more.');
    expect(screen.monthLabel).toBe('March 2025 and May 2025');
    expect(screen.bars.filter((b) => b.peak).map((b) => b.month)).toEqual(['2025-03', '2025-05']);
    expect(sentences(vm).join(' ')).not.toContain('more than any other month');
    expect(vm.insights.map((i) => i.id)).not.toContain('peak_month');
  });

  it('three tied months read as a list', () => {
    const screen = shown(monthlyCommits({ 2: 8, 6: 8, 9: 8 }), 'busiest_month');
    expect(screen.title).toBe('February, June and September tied as your busiest months');
    expect(screen.bars.filter((b) => b.peak)).toHaveLength(3);
  });

  it('a unique peak keeps the plain wording and its insight', () => {
    const vm = monthlyCommits({ 3: 15, 5: 5, 7: 5, 9: 5 });
    const screen = shown(vm, 'busiest_month');
    expect(screen.title).toBe('March was your busiest month');
    expect(screen.ariaSummary).toBe('March 2025 had 15 commits, more than any other month.');
    expect(screen.bars.filter((b) => b.peak).map((b) => b.month)).toEqual(['2025-03']);
    expect(vm.insights.map((i) => i.id)).toContain('peak_month');
  });
});

describe('the total-activity summary reads grammatically for every availability (P6 wording)', () => {
  const BROKEN = [/not available opened/, /not available given/, /not collected yet opened/, /not collected yet given/, /\bis not\b/];

  function activity(vm: WrappedViewModel): string {
    const text = shown(vm, 'total_activity').ariaSummary;
    for (const p of BROKEN) expect(text).not.toMatch(p);
    return text;
  }

  function withReviews(capability?: 'unavailable'): FixtureBuilder {
    const caps =
      capability === undefined ? {} : { capabilities: { states: { reviews: { support: capability, display: { label: 'reviews', caveat: 'This account does not report reviews.' } } } } };
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA, caps).account(PROV_ALPHA).repo('r1', 'c1').cells('r1', monthRange('2024-12', '2025-12'));
    for (let d = 1; d <= 20; d++) b.commit('r1', `2025-04-${String(d).padStart(2, '0')}T10:00:00Z`);
    for (let i = 1; i <= 3; i++) b.pr('r1', { number: i, createdAt: `2025-04-0${i}T09:00:00Z`, state: 'open' });
    if (capability === undefined) b.review('c1', { canonicalPr: 'cpr-upstream-1', at: '2025-04-05T10:00:00Z' });
    return b;
  }

  it('every figure available: one sentence, no missing-figure clause', () => {
    expect(activity(buildWrapped(withReviews().build(), yearParams(2025, NOW), CTX))).toBe('20 commits, 20 active days, 3 pull requests opened and 1 review given.');
  });

  it('one figure unavailable: the others, then "<name> are not available."', () => {
    expect(activity(buildWrapped(withReviews('unavailable').build(), yearParams(2025, NOW), CTX))).toBe(
      '20 commits, 20 active days and 3 pull requests opened. Reviews given are not available.',
    );
  });

  it('commits unavailable: the counts that exist come first and the missing ones are named', () => {
    const text = activity(commitsUnavailable());
    expect(text).toMatch(/^30 pull requests opened/);
    expect(text).toContain('Commits and active days are not available.');
    expect(text).not.toMatch(/\b0 commits\b/);
  });

  it('nothing synced yet: no figure, and every name reads "not collected yet"', () => {
    const b = new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }).account(PROV_ALPHA).repo('r1', 'c1');
    for (let d = 1; d <= 5; d++) b.commit('r1', `2025-04-0${d}T10:00:00Z`);
    expect(activity(buildWrapped(b.build(), yearParams(2025, NOW), CTX))).toBe(
      'No activity figures are available. Commits, active days, pull requests opened and reviews given are not collected yet.',
    );
  });

  it('unavailable and not collected together: two sentences, each with a plural verb', () => {
    const unavailable: WrappedFigure = { kind: 'unavailable', display: 'Not available', caveat: 'Not reported.', providerIds: [] };
    const notCollected: WrappedFigure = { kind: 'not_collected', display: 'Not collected yet', reason: 'not_synced_yet', cta: { label: 'Sync', href: '/connections' } };
    const exact: WrappedFigure = { kind: 'value', value: 1, display: '1' };
    expect(
      activitySentences([
        { figure: exact, one: 'commit', name: 'commits' },
        { figure: unavailable, one: 'active day', name: 'active days' },
        { figure: notCollected, one: 'pull request', suffix: ' opened', name: 'pull requests opened' },
        { figure: unavailable, one: 'review', suffix: ' given', name: 'reviews given' },
      ]),
    ).toBe('1 commit. Active days and reviews given are not available. Pull requests opened are not collected yet.');
  });
});

describe('language and provider sentences name their basis (owner decisions D1, D2, D4)', () => {
  const cases: [string, WrappedViewModel][] = [
    ...PERSONA_IDS.filter((id) => id !== 'no_data').map((id): [string, WrappedViewModel] => [id, buildWrapped(persona(id).input, persona(id).params, CTX)]),
    ...gapCases(),
  ];
  it.each(cases)('%s', (_name, vm) => {
    for (const t of sentences(vm)) expect(t).not.toMatch(/wrote code|of your code|of your work/);
    const slot = vm.screens.find((s) => s.id === 'languages');
    if (slot?.state !== 'shown' || slot.screen.id !== 'languages') return;
    const rows = slot.screen.languages;
    expect(rows.map((r) => r.name)).not.toContain('Other/none');
    expect(rows.filter((r) => r.kind === 'language').length).toBeLessThanOrEqual(6);
    for (const r of rows) {
      expect(Number.isInteger(r.percent)).toBe(true);
      if (r.kind !== 'unknown') expect(r.percent).toBeGreaterThan(0);
    }
    expect(rows.reduce((a, r) => a + (r.percent ?? 0), 0)).toBe(100);
  });
});

describe('the streak_keeper line qualifies the streak by the same rule as the glance tile (owner decision D5)', () => {
  const cases: [string, WrappedViewModel][] = [
    ...PERSONA_IDS.filter((id) => id !== 'no_data').map((id): [string, WrappedViewModel] => [id, buildWrapped(persona(id).input, persona(id).params, CTX)]),
    ...gapCases(),
  ];
  it('says "at least" exactly when the longest-streak tile is a lower bound', () => {
    let checked = 0;
    for (const [name, vm] of cases) {
      const card = shown(vm, 'archetype').archetype;
      const line = card.id === 'streak_keeper' ? card.because : card.runnersUp.find((r) => r.id === 'streak_keeper')?.because;
      const tile = shown(vm, 'summary').tiles.find((t) => t.id === 'longest_streak');
      if (line === undefined || tile === undefined) continue;
      checked += 1;
      expect(line.startsWith('You kept a streak of at least '), name).toBe(tile.figure.kind === 'lower_bound');
    }
    expect(checked).toBeGreaterThan(0);
  });
});

describe('the streak insight qualifies the streak by the same rule as the glance tile and the streak screen', () => {
  const cases: [string, WrappedViewModel][] = [
    ...PERSONA_IDS.filter((id) => id !== 'no_data').map((id): [string, WrappedViewModel] => [id, buildWrapped(persona(id).input, persona(id).params, CTX)]),
    ...gapCases(),
  ];
  it('says "at least" exactly when the streak may be longer', () => {
    let checked = 0;
    let lowerBound = 0;
    for (const [name, vm] of cases) {
      const slot = vm.screens.find((s) => s.id === 'longest_streak');
      if (slot?.state !== 'shown' || slot.screen.id !== 'longest_streak' || slot.screen.insight === null) continue;
      const tile = shown(vm, 'summary').tiles.find((t) => t.id === 'longest_streak');
      checked += 1;
      const atLeast = slot.screen.insight.text.includes('streak of at least ');
      expect(atLeast, name).toBe(slot.screen.mayBeLonger);
      expect(atLeast, name).toBe(tile?.figure.kind === 'lower_bound');
      if (atLeast) lowerBound += 1;
    }
    expect(checked).toBeGreaterThan(0);
    expect(lowerBound).toBeGreaterThan(0);
  });
});
