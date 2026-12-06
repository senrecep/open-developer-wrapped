// P5 calibration personas (§10.7, §10.8, §13.3): one per archetype plus the edge cases the Wrapped must survive.
// Synthetic data only (octocat@example.com, opaque provider ids). Every persona covers calendar year 2025 with
// now = DEFAULT_NOW (2026-12-05), timezone UTC, weeks starting Monday, unless it says otherwise.
import { addDays, type CivilDate } from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams } from '../types.js';
import { DEFAULT_NOW, FixtureBuilder, PROV_ALPHA, PROV_BETA, instant, makeParams, monthRange, yearParams } from './core.js';

export type PersonaId =
  | 'reviewer'
  | 'streak_keeper'
  | 'night_owl'
  | 'early_bird'
  | 'weekend_warrior'
  | 'shipper'
  | 'polyglot'
  | 'deep_diver'
  | 'explorer'
  | 'sprinter'
  | 'steady_builder'
  | 'builder'
  | 'quiet'
  | 'partial_coverage'
  | 'blocking_coverage'
  | 'multi_provider'
  | 'unknown_date_kind'
  | 'label_only_languages'
  | 'monthly'
  | 'no_data';

export interface Persona {
  id: PersonaId;
  input: AnalyticsInput;
  params: AnalyticsParams;
  kind: 'wrapped' | 'monthly';
}


const YEAR = 2025;
/** Synced from December 2024 on: the month before the period is collected, the rangeStart is too late for new repos. */
const SYNCED_MONTHS = monthRange('2024-12', '2025-12');

function d(s: string): CivilDate {
  return s as CivilDate;
}

/** `count` dates from `from`, `step` days apart. */
function every(from: string, count: number, step: number): CivilDate[] {
  return Array.from({ length: count }, (_, i) => addDays(d(from), i * step));
}

/** The first `count` dates on or after `from` whose weekday (0 = Sunday) is in `weekdays`. */
function onWeekdays(from: string, count: number, weekdays: readonly number[]): CivilDate[] {
  const out: CivilDate[] = [];
  for (let cur = d(from); out.length < count; cur = addDays(cur, 1)) {
    if (weekdays.includes(new Date(`${cur}T00:00:00Z`).getUTCDay())) out.push(cur);
  }
  return out;
}

const MON_FRI = [1, 2, 3, 4, 5];

function at(date: CivilDate, time = '14:00'): string {
  return `${date}T${time}:00Z`;
}

/** One alpha connection with `repos` repositories, every one synced over SYNCED_MONTHS. */
function base(repos: readonly string[]): FixtureBuilder {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA);
  for (const r of repos) b.repo(r, 'c1').cells(r, SYNCED_MONTHS);
  return b;
}

function year(id: PersonaId, b: FixtureBuilder): Persona {
  return { id, input: b.build(), params: yearParams(YEAR, DEFAULT_NOW), kind: 'wrapped' };
}

function reviewer(): Persona {
  const b = base(['r1']);
  for (const date of onWeekdays('2025-01-07', 40, [2])) b.commit('r1', at(date));
  every('2025-01-08', 10, 28).forEach((date, i) => b.pr('r1', { number: i + 1, createdAt: at(date, '10:00') }));
  every('2025-01-09', 30, 9).forEach((date, i) => b.review('c1', { canonicalPr: `cpr-upstream-${i + 1}`, at: at(date, '16:00') }));
  return year('reviewer', b);
}

function streakKeeper(): Persona {
  const b = base(['r1']);
  for (const date of every('2025-03-03', 45, 1)) b.commit('r1', at(date));
  for (const date of every('2025-06-02', 20, 7)) b.commit('r1', at(date));
  return year('streak_keeper', b);
}

function hourly(id: PersonaId, time: string): Persona {
  const b = base(['r1']);
  for (const date of every('2025-01-01', 120, 3)) b.commit('r1', at(date, time));
  return year(id, b);
}

function weekendWarrior(): Persona {
  const b = base(['r1']);
  for (const date of onWeekdays('2025-01-04', 40, [6, 0])) b.commit('r1', at(date));
  for (const date of onWeekdays('2025-01-07', 10, [2])) b.commit('r1', at(date));
  return year('weekend_warrior', b);
}

function shipper(): Persona {
  const b = base(['r1']);
  for (const date of onWeekdays('2025-01-07', 30, [2])) b.commit('r1', at(date));
  every('2025-01-02', 55, 6).forEach((date, i) =>
    b.pr('r1', { number: i + 1, createdAt: at(date, '10:00'), mergedAt: at(date, '13:00'), commitCount: 2 + (i % 3), additions: 40 + i, deletions: 5 }),
  );
  return year('shipper', b);
}

function polyglot(): Persona {
  const langs = ['TypeScript', 'Go', 'Rust', 'Python', 'Kotlin'];
  const repos = langs.map((_, i) => `p${i + 1}`);
  const b = base(repos);
  repos.forEach((r, i) => b.language(r, langs[i] ?? 'Other', 'bytes', 1000));
  onWeekdays('2025-01-01', 60, [1, 3, 5]).forEach((date, i) => b.commit(repos[i % 5] ?? 'p1', at(date)));
  return year('polyglot', b);
}

function deepDiver(): Persona {
  const b = base(['deep', 'side']);
  onWeekdays('2025-01-01', 120, MON_FRI).forEach((date, i) => b.commit(i % 4 === 3 ? 'side' : 'deep', at(date)));
  return year('deep_diver', b);
}

function explorer(): Persona {
  const repos = Array.from({ length: 16 }, (_, i) => `x${String(i + 1).padStart(2, '0')}`);
  const b = base(repos);
  onWeekdays('2025-01-01', 112, MON_FRI).forEach((date, i) => b.commit(repos[i % 16] ?? 'x01', at(date)));
  return year('explorer', b);
}

function sprinter(): Persona {
  const repos = ['s1', 's2', 's3'];
  const b = base(repos);
  let i = 0;
  const commit = (date: CivilDate): void => {
    b.commit(repos[i % 3] ?? 's1', at(date));
    i += 1;
  };
  for (const date of onWeekdays('2025-03-03', 20, MON_FRI)) for (let k = 0; k < 3; k += 1) commit(date);
  for (const date of every('2025-01-07', 8, 7)) commit(date);
  for (const date of every('2025-04-01', 37, 7)) commit(date);
  return year('sprinter', b);
}

function steadyBuilder(): Persona {
  const b = base(['r1']);
  for (const date of every('2025-01-01', 50, 7)) b.commit('r1', at(date));
  return year('steady_builder', b);
}

function builder(): Persona {
  const b = base(['r1']);
  for (const date of onWeekdays('2025-01-01', 30, MON_FRI)) b.commit('r1', at(date));
  return year('builder', b);
}

/** 8 commits on 6 days, a 2-day streak, two repositories with byte languages, no PRs, no reviews. */
function quiet(): Persona {
  const b = base(['q1', 'q2']).language('q1', 'TypeScript', 'bytes', 800).language('q2', 'Go', 'bytes', 200);
  const plan: Array<[string, string]> = [
    ['2025-02-10', 'q1'],
    ['2025-02-10', 'q1'],
    ['2025-02-11', 'q1'],
    ['2025-04-15', 'q1'],
    ['2025-04-15', 'q2'],
    ['2025-06-20', 'q1'],
    ['2025-09-03', 'q2'],
    ['2025-11-12', 'q1'],
  ];
  for (const [date, repo] of plan) b.commit(repo, at(d(date)));
  return year('quiet', b);
}

/** The builder's commits with February never synced: coverage < 1, not blocking. */
function partialCoverage(): Persona {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).repo('r1', 'c1');
  b.cells('r1', SYNCED_MONTHS.filter((m) => m !== '2025-02'));
  b.cells('r1', ['2025-02'], 'not_synced');
  for (const date of onWeekdays('2025-01-01', 60, MON_FRI)) b.commit('r1', at(date));
  return year('partial_coverage', b);
}

/** A repository pushed to in May whose May sync failed: the blocking rule fires. */
function blockingCoverage(): Persona {
  const b = base(['r1']).repo('r2', 'c1');
  b.cells('r2', SYNCED_MONTHS.filter((m) => m !== '2025-05'));
  b.cells('r2', ['2025-05'], 'failed', { reason: 'access_lost', pushedInMonth: true });
  for (const date of onWeekdays('2025-01-06', 60, [1, 3])) b.commit('r1', at(date));
  return year('blocking_coverage', b);
}

/** Two providers with activity on each, 5 commits observed on both. */
function multiProvider(): Persona {
  const b = new FixtureBuilder().connection('c1', PROV_ALPHA).connection('c2', PROV_BETA);
  b.repo('a1', 'c1').cells('a1', SYNCED_MONTHS).repo('b1', 'c2').cells('b1', SYNCED_MONTHS);
  for (const date of onWeekdays('2025-01-06', 30, [1])) b.commit('a1', at(date));
  for (const date of onWeekdays('2025-01-07', 20, [2])) b.commit('b1', at(date));
  for (const date of onWeekdays('2025-01-09', 5, [4])) {
    const s = b.commit('a1', at(date));
    b.commit('b1', at(date), {}, s);
  }
  every('2025-02-04', 3, 30).forEach((date, i) => b.pr('b1', { number: i + 1, createdAt: at(date, '10:00') }));
  return year('multi_provider', b);
}

/** Night-time commits whose dates have an unknown kind (no author or committer date). */
function unknownDateKind(): Persona {
  const b = base(['r1']);
  for (const date of every('2025-01-01', 120, 3)) b.commit('r1', at(date, '23:00'), { authorAt: null, committerAt: null, providerDateKind: 'unknown' });
  return year('unknown_date_kind', b);
}

/** The polyglot's activity, with every repository reporting a primary language label only. */
function labelOnlyLanguages(): Persona {
  const langs = ['TypeScript', 'Go', 'Rust', 'Python', 'Kotlin'];
  const repos = langs.map((_, i) => `l${i + 1}`);
  const b = base(repos);
  repos.forEach((r, i) => b.language(r, langs[i] ?? 'Other', 'label', 1));
  onWeekdays('2025-01-01', 60, [1, 3, 5]).forEach((date, i) => b.commit(repos[i % 5] ?? 'l1', at(date)));
  return year('label_only_languages', b);
}

/** March 2025 as a monthly report: 25 commits on 20 weekdays. */
function monthly(): Persona {
  const b = base(['r1']).language('r1', 'TypeScript', 'bytes', 1000);
  onWeekdays('2025-03-03', 20, MON_FRI).forEach((date, i) => {
    b.commit('r1', at(date));
    if (i % 4 === 0) b.commit('r1', at(date, '16:00'));
  });
  return { id: 'monthly', input: b.build(), params: makeParams({ now: DEFAULT_NOW, start: '2025-03-01', endExclusive: '2025-04-01', kind: 'month' }), kind: 'monthly' };
}

/** A connection that never synced and holds nothing. */
function noData(): Persona {
  return year('no_data', new FixtureBuilder().connection('c1', PROV_ALPHA, { lastSync: null }));
}

const BUILDERS: Readonly<Record<PersonaId, () => Persona>> = {
  reviewer,
  streak_keeper: streakKeeper,
  night_owl: () => hourly('night_owl', '23:00'),
  early_bird: () => hourly('early_bird', '07:00'),
  weekend_warrior: weekendWarrior,
  shipper,
  polyglot,
  deep_diver: deepDiver,
  explorer,
  sprinter,
  steady_builder: steadyBuilder,
  builder,
  quiet,
  partial_coverage: partialCoverage,
  blocking_coverage: blockingCoverage,
  multi_provider: multiProvider,
  unknown_date_kind: unknownDateKind,
  label_only_languages: labelOnlyLanguages,
  monthly,
  no_data: noData,
};

export const PERSONA_IDS = Object.keys(BUILDERS) as PersonaId[];

/** A fresh persona (inputs are mutable arrays; build one per test). */
export function persona(id: PersonaId): Persona {
  return BUILDERS[id]();
}

/** Deterministic Fisher-Yates shuffle of every input array (seeded LCG), for order-independence tests. */
export function permuteInput(input: AnalyticsInput, seed: number): AnalyticsInput {
  let state = seed >>> 0 || 1;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const shuffle = <T>(xs: readonly T[]): T[] => {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };
  return {
    ...input,
    aliases: shuffle(input.aliases),
    observations: shuffle(input.observations),
    manualAttributions: shuffle(input.manualAttributions),
    repoShas: shuffle(input.repoShas),
    pullRequests: shuffle(input.pullRequests),
    reviews: shuffle(input.reviews),
    reviewComments: shuffle(input.reviewComments),
    languages: shuffle(input.languages),
    calendar: shuffle(input.calendar),
    repositories: shuffle(input.repositories),
    groups: shuffle(input.groups),
    connections: shuffle(input.connections),
    coverage: shuffle(input.coverage),
    excludedRepositoryIds: shuffle(input.excludedRepositoryIds),
  };
}

/** Sets a repository's createdAt (personas and insight tests). */
export function withCreatedAt(input: AnalyticsInput, repositoryId: string, createdAt: string): AnalyticsInput {
  return { ...input, repositories: input.repositories.map((r) => (r.id === repositoryId ? { ...r, createdAt: instant(createdAt) } : r)) };
}
