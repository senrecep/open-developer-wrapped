// Public lookup view model builder (P1 fast lane). The calendar goes through @odw/analytics like a synced account's
// calendar does (same per-day rules, label and caveat); everything else is the provider's own count, carried as such.
// No rank, percentile, archetype or per-commit metric is derived: an aggregate cannot support them honestly.
import {
  addDays,
  asConnectionId,
  asDeveloperId,
  daysBetween,
  parseCivilDate,
  parseInstantUtc,
  type CapabilityKey,
  type CapabilityState,
  type CivilDate,
  type ProviderId,
  type ResolvedCapabilities,
} from '@odw/domain';
import { computeAnalytics, type AnalyticsInput, type AnalyticsParams } from '@odw/analytics';
import {
  LOOKUP_EVENTS_UNAVAILABLE_METRICS,
  LOOKUP_REPOS_UNAVAILABLE_METRICS,
  LOOKUP_UNAVAILABLE_METRICS,
  LOOKUP_VIEW_VERSION,
  type LookupBasis,
  type LookupRepoCoverage,
  type LookupViewModel,
} from './lookup-types.js';

export interface LookupSource {
  provider: ProviderId;
  instance: string;
  providerName: string;
  externalId: string;
  login: string;
  profileUrl: string;
  year: number;
  /** Range read: [from, to) as ISO instants (UTC). */
  from: string;
  to: string;
  fetchedAt: string;
  calendar: ReadonlyArray<{ date: string; count: number }>;
  calendarLabel: string;
  calendarCaveat: string;
  /** `restricted`: null when the source has no private-contribution count (a public event feed). */
  totals: { commits: number; pullRequests: number; reviews: number; issues: number; restricted: number | null; repositoriesWithCommits: number };
  topRepositories: ReadonlyArray<{ nameWithOwner: string; commits: number; language: string | null }>;
  repositoriesTruncated: boolean;
  /**
   * Set when the figures are counted from a public event feed instead of a contribution calendar (see LookupBasis).
   * `coverageStart` is a civil date (YYYY-MM-DD) or null.
   */
  basis?: Omit<LookupBasis, 'coverageStart'> & { coverageStart: string | null };
  /** Set when the figures are counted repository by repository with the user's own token (see LookupRepoCoverage). */
  repoCoverage?: LookupRepoCoverage;
}

const CAPABILITY_KEYS: readonly CapabilityKey[] = [
  'repositories',
  'branches',
  'commits',
  'commitStats',
  'prStats',
  'pullRequests',
  'reviews',
  'reviewComments',
  'languages',
  'contributionCalendar',
  'commitVerification',
];

function capabilities(s: LookupSource): ResolvedCapabilities {
  const states = {} as Record<CapabilityKey, CapabilityState>;
  for (const key of CAPABILITY_KEYS) {
    states[key] =
      key === 'contributionCalendar'
        ? { support: 'native', display: { label: s.calendarLabel, caveat: s.calendarCaveat } }
        : { support: 'unavailable', reason: 'provider_does_not_support', display: { label: key } };
  }
  return {
    manifestVersion: 'lookup-aggregate',
    resolvedAt: parseInstantUtc(s.fetchedAt),
    states,
    semantics: {
      commitDateKind: 'unknown',
      commitWalk: 'filtered_by_author',
      prListing: 'viewer_authored',
      languageMeasure: 'label',
      calendarLabel: s.calendarLabel,
      calendarCaveat: s.calendarCaveat,
    },
  };
}

function longestRun(daily: ReadonlyArray<{ date: CivilDate; count: number }>): number {
  let best = 0;
  let run = 0;
  let prev: CivilDate | null = null;
  for (const d of daily) {
    if (d.count <= 0) {
      run = 0;
      prev = null;
      continue;
    }
    run = prev !== null && daysBetween(prev, d.date) === 1 ? run + 1 : 1;
    prev = d.date;
    if (run > best) best = run;
  }
  return best;
}

/** Builds the allow-listed lookup view model. Throws when the source is malformed (bad dates). */
export function buildLookupViewModel(s: LookupSource): LookupViewModel {
  const start = parseCivilDate(s.from.slice(0, 10));
  const yearEnd = parseCivilDate(`${s.year + 1}-01-01`);
  const toInstant = parseInstantUtc(s.to);
  const toDay = parseCivilDate(s.to.slice(0, 10));
  // A range that ends inside a day still covers that day.
  const endExclusive = s.to.slice(11) === '00:00:00.000Z' ? toDay : addDays(toDay, 1);
  const connectionId = asConnectionId('lookup');
  const developerId = asDeveloperId('lookup');

  const input: AnalyticsInput = {
    developer: { id: developerId, displayName: s.login, timezone: 'UTC', weekStartsOn: 1, weekendDays: [6, 0] },
    aliases: [
      {
        developerId,
        alias: { kind: 'provider_account', provider: s.provider, instanceBaseUrl: s.instance, externalUserId: s.externalId, username: s.login },
        status: 'confirmed',
        source: 'connected_account',
      },
    ],
    observations: [],
    manualAttributions: [],
    repoShas: [],
    pullRequests: [],
    reviews: [],
    reviewComments: [],
    languages: [],
    calendar: s.calendar.map((d) => ({
      connectionId,
      date: d.date,
      count: d.count,
      source: {
        provider: s.provider,
        connectionId,
        instanceBaseUrl: s.instance,
        externalId: s.externalId,
        endpoint: 'lookup:contributionsCollection',
        fetchedAt: parseInstantUtc(s.fetchedAt),
        syncRunId: 'lookup',
        contractVersion: 'lookup-aggregate',
        mapperVersion: 1,
      },
    })),
    repositories: [],
    groups: [],
    connections: [{ connectionId, providerId: s.provider, providerPriority: 0, lastSuccessfulSyncAt: parseInstantUtc(s.fetchedAt), status: 'active' }],
    capabilities: { [connectionId]: capabilities(s) },
    coverage: [],
    excludedRepositoryIds: [],
  };
  const params: AnalyticsParams = {
    period: { kind: 'year', start, endExclusive: yearEnd },
    timezone: 'UTC',
    weekStartsOn: 1,
    weekendDays: [6, 0],
    dateBasis: 'author',
    scope: 'all_branches',
    repoScopeOverrides: {},
    exclusionMode: 'sha_set',
    forkCredit: 'upstream',
    includeOrphaned: false,
    activeDayBasis: 'all_events',
    now: toInstant,
  };
  const result = computeAnalytics(input, params);
  const c = result.contributions;
  if (c.status !== 'available') throw new Error('lookup calendar unavailable');

  const daily = c.value.daily.filter((d) => d.date >= start && d.date < endExclusive).map((d) => ({ date: parseCivilDate(d.date), count: d.count }));
  const months = new Map<string, number>();
  for (const d of daily) months.set(d.date.slice(0, 7), (months.get(d.date.slice(0, 7)) ?? 0) + d.count);
  const lastMonth = addDays(endExclusive, -1).slice(0, 7);
  const byMonth: Array<{ month: string; count: number }> = [];
  for (let m = 1; m <= 12; m++) {
    const key = `${s.year}-${String(m).padStart(2, '0')}`;
    if (key > lastMonth) break;
    byMonth.push({ month: key, count: months.get(key) ?? 0 });
  }
  let busiest: { date: CivilDate; count: number } | null = null;
  for (const d of daily) if (d.count > 0 && (busiest === null || d.count > busiest.count)) busiest = d;

  const view: LookupViewModel = {
    version: LOOKUP_VIEW_VERSION,
    lane: 'aggregate',
    account: { login: s.login, profileUrl: s.profileUrl },
    providerName: s.providerName,
    year: s.year,
    period: { start, endExclusive, complete: endExclusive >= yearEnd },
    fetchedAt: parseInstantUtc(s.fetchedAt),
    contributions: {
      total: daily.reduce((sum, d) => sum + d.count, 0),
      label: c.value.calendarLabel ?? s.calendarLabel,
      caveat: c.value.caveat,
      activeDays: daily.filter((d) => d.count > 0).length,
      longestStreak: longestRun(daily),
      busiestDay: busiest,
      byMonth,
      daily,
    },
    providerCounts: {
      commits: { value: s.totals.commits },
      pullRequests: { value: s.totals.pullRequests },
      reviews: { value: s.totals.reviews },
      issues: { value: s.totals.issues },
    },
    privateContributions: s.totals.restricted,
    topRepositories: {
      items: s.topRepositories.map((r) => ({ name: r.nameWithOwner, commits: r.commits, language: r.language })),
      lowerBound: s.repositoriesTruncated,
      repositoriesWithCommits: s.totals.repositoriesWithCommits,
    },
    unavailable: s.repoCoverage !== undefined ? LOOKUP_REPOS_UNAVAILABLE_METRICS : s.basis === undefined ? LOOKUP_UNAVAILABLE_METRICS : LOOKUP_EVENTS_UNAVAILABLE_METRICS,
  };
  // Added last and only for an event-feed report, so a calendar report's stored bytes (and ETag) stay as they were.
  if (s.basis !== undefined) {
    const b = s.basis;
    view.basis = {
      kind: 'events',
      approximate: true,
      partial: b.partial,
      coverageStart: b.coverageStart === null ? null : parseCivilDate(b.coverageStart),
      noData: b.noData,
      retentionLabel: b.retentionLabel,
      countLabels: {
        commits: [b.countLabels.commits[0], b.countLabels.commits[1]],
        pullRequests: [b.countLabels.pullRequests[0], b.countLabels.pullRequests[1]],
        reviews: [b.countLabels.reviews[0], b.countLabels.reviews[1]],
        issues: [b.countLabels.issues[0], b.countLabels.issues[1]],
      },
    };
  }
  // Added last and only for a report counted repository by repository, for the same reason.
  if (s.repoCoverage !== undefined) {
    const r = s.repoCoverage;
    if (![r.repositoriesRead, r.repositoriesTotal].every((n) => Number.isInteger(n) && n >= 0) || r.repositoriesRead > r.repositoriesTotal) {
      throw new Error('lookup repository coverage malformed');
    }
    view.repoCoverage = {
      kind: 'repos',
      partial: r.partial,
      repositoriesRead: r.repositoriesRead,
      repositoriesTotal: r.repositoriesTotal,
      commitsLowerBound: true,
      countLabels: {
        commits: [r.countLabels.commits[0], r.countLabels.commits[1]],
        pullRequests: [r.countLabels.pullRequests[0], r.countLabels.pullRequests[1]],
      },
    };
  }
  return view;
}
