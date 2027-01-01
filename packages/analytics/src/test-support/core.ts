// Test-only fixture builders for @odw/analytics and @odw/reports. Synthetic data only: opaque provider ids
// 'prov-alpha' / 'prov-beta', example.com addresses, octocat-style logins. Imports only @odw/domain.
import {
  asConnectionId,
  asDeveloperId,
  available,
  notCollected,
  parseCivilDate,
  parseInstantUtc,
  toSha,
  unavailable,
  type Availability,
  type CapabilityKey,
  type CapabilityMap,
  type CapabilityState,
  type CivilDate,
  type CommitObservation,
  type ConnectionId,
  type ContributorRef,
  type InstantUtc,
  type LanguageStat,
  type ProviderId,
  type PullRequest,
  type Repository,
  type ResolvedCapabilities,
  type Review,
  type ReviewState,
  type Sha,
  type SourceRecord,
} from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams, ConnectionInfo, CoverageCell, RepoScope } from '../types.js';

export const PROV_ALPHA: ProviderId = 'prov-alpha';
export const PROV_BETA: ProviderId = 'prov-beta';
export const BASE_URL = 'https://code.example.com';
export const DEV_EMAIL = 'octocat@example.com';
export const DEV_ACCOUNT = 'octocat-id';
export const OTHER_EMAIL = 'hubot@example.com';
export const DEVELOPER_ID = asDeveloperId('dev-1');
/** Default `now` for goldens: 2026-12-05T12:00:00Z. */
export const DEFAULT_NOW = parseInstantUtc('2026-12-05T12:00:00Z');

export const ALL_CAPABILITIES: readonly CapabilityKey[] = [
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

export function instant(s: string): InstantUtc {
  return parseInstantUtc(s);
}

export function day(s: string): CivilDate {
  return parseCivilDate(s);
}

/** Deterministic 40-hex SHA from a small integer. */
export function sha(n: number): Sha {
  return toSha(n.toString(16).padStart(40, '0'));
}

function source(provider: ProviderId, connectionId: ConnectionId, externalId: string): SourceRecord {
  return {
    provider,
    connectionId,
    instanceBaseUrl: BASE_URL,
    externalId,
    endpoint: 'fixture',
    fetchedAt: instant('2026-01-01T00:00:00Z'),
    syncRunId: 'run-1',
    contractVersion: '1.0.0',
    mapperVersion: 1,
  };
}

export interface CapabilityOverrides {
  states?: Partial<Record<CapabilityKey, Partial<CapabilityState>>>;
  calendarLabel?: string;
  calendarCaveat?: string;
}

/** Every capability native unless overridden. */
export function capabilities(o: CapabilityOverrides = {}): ResolvedCapabilities {
  const states = {} as CapabilityMap;
  for (const key of ALL_CAPABILITIES) {
    const over = o.states?.[key];
    const base: CapabilityState = { support: 'native', display: { label: key } };
    states[key] = over === undefined ? base : { ...base, ...over, display: over.display ?? base.display };
  }
  const semantics: ResolvedCapabilities['semantics'] = {
    commitDateKind: 'author',
    commitWalk: 'graph_closure',
    prListing: 'viewer_authored',
    languageMeasure: 'bytes',
  };
  if (o.calendarLabel !== undefined) semantics.calendarLabel = o.calendarLabel;
  if (o.calendarCaveat !== undefined) semantics.calendarCaveat = o.calendarCaveat;
  return { manifestVersion: '1', resolvedAt: instant('2026-01-01T00:00:00Z'), states, semantics };
}

export interface ConnectionOptions {
  priority?: number;
  lastSync?: string | null;
  capabilities?: CapabilityOverrides;
  /** The provider account the connection reads as (ConnectionInfo.accountKey); unset: its own account. */
  accountKey?: string;
}

export interface RepoOptions {
  fullName?: string;
  canonical?: string;
  isFork?: boolean;
  accessState?: Repository['accessState'];
}

export interface CommitOptions {
  /** Author email; default the developer's. `null` = no email. */
  email?: string | null;
  /** Provider account id of the author. */
  account?: string;
  isBot?: boolean;
  parents?: number;
  /** Author date; default = `at`. `null` = author date unavailable. */
  authorAt?: string | null;
  committerAt?: string | null;
  providerDateKind?: 'author' | 'committer' | 'unknown';
  additions?: number | null;
  deletions?: number | null;
  reachable?: boolean;
  onDefaultBranch?: boolean;
  verified?: boolean | null;
  messageLength?: number;
  conventionalType?: string;
  coAuthorEmails?: string[] | null;
}

export interface PrOptions {
  number: number;
  createdAt: string;
  state?: 'open' | 'merged' | 'closed';
  mergedAt?: string | null | 'unknown';
  closedAt?: string | null;
  isDraft?: boolean | null;
  authorEmail?: string;
  authorAccount?: string | null;
  commitCount?: number;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  canonical?: string;
}

export interface ReviewOptions {
  canonicalPr: string;
  at: string | null;
  state?: ReviewState;
  reviewerAccount?: string;
  multiplicity?: number;
  id?: string;
}

const avail = <T>(v: T | null | undefined): Availability<T> => (v === null || v === undefined ? notCollected() : available(v));

/** Fluent builder for an AnalyticsInput. Repositories must be added before their commits. */
export class FixtureBuilder {
  readonly connections: ConnectionInfo[] = [];
  readonly caps: Record<ConnectionId, ResolvedCapabilities> = {};
  readonly repositories: Repository[] = [];
  readonly observations: CommitObservation[] = [];
  readonly repoShas: AnalyticsInput['repoShas'] = [];
  readonly pullRequests: PullRequest[] = [];
  readonly reviews: Review[] = [];
  readonly coverage: CoverageCell[] = [];
  readonly languages: LanguageStat[] = [];
  readonly calendar: AnalyticsInput['calendar'] = [];
  readonly groups: AnalyticsInput['groups'] = [];
  readonly reviewComments: AnalyticsInput['reviewComments'] = [];
  readonly manualAttributions: AnalyticsInput['manualAttributions'] = [];
  excluded: string[] = [];
  aliases: AnalyticsInput['aliases'] = [
    { developerId: DEVELOPER_ID, alias: { kind: 'email', email: DEV_EMAIL }, status: 'confirmed', source: 'manual' },
  ];
  private nextSha = 1;

  connection(id: string, providerId: ProviderId, o: ConnectionOptions = {}): this {
    const connectionId = asConnectionId(id);
    this.connections.push({
      connectionId,
      providerId,
      providerPriority: o.priority ?? this.connections.length,
      lastSuccessfulSyncAt: o.lastSync === null ? null : instant(o.lastSync ?? '2026-12-05T06:00:00Z'),
      status: 'active',
      ...(o.accountKey === undefined ? {} : { accountKey: o.accountKey }),
    });
    this.caps[connectionId] = capabilities(o.capabilities);
    return this;
  }

  /** Adds a confirmed provider_account alias for `providerId`. */
  account(providerId: ProviderId, externalUserId = DEV_ACCOUNT): this {
    this.aliases.push({
      developerId: DEVELOPER_ID,
      alias: { kind: 'provider_account', provider: providerId, instanceBaseUrl: BASE_URL, externalUserId },
      status: 'confirmed',
      source: 'connected_account',
    });
    return this;
  }

  repo(id: string, connection: string, o: RepoOptions = {}): this {
    const conn = this.conn(connection);
    this.repositories.push({
      id,
      connectionId: conn.connectionId,
      canonicalRepositoryId: o.canonical ?? `canon-${id}`,
      ownerId: 'owner-1',
      provider: conn.providerId,
      externalRepositoryId: `ext-${id}`,
      name: id,
      fullName: o.fullName ?? `octo-org/${id}`,
      description: notCollected(),
      visibility: 'public',
      webUrl: `${BASE_URL}/octo-org/${id}`,
      isFork: available(o.isFork ?? false),
      isArchived: available(false),
      accessState: o.accessState ?? 'accessible',
      source: source(conn.providerId, conn.connectionId, `ext-${id}`),
    });
    return this;
  }

  /** Adds one commit observation; returns its SHA. `shaValue` reuses a SHA (same commit in another repository). */
  commit(repoId: string, at: string, o: CommitOptions = {}, shaValue?: Sha): Sha {
    const r = this.repositories.find((x) => x.id === repoId);
    if (r === undefined) throw new Error(`unknown repo ${repoId}`);
    const s = shaValue ?? sha(this.nextSha++);
    const author: ContributorRef = { provider: r.provider, instanceBaseUrl: BASE_URL };
    const email = o.email === undefined ? DEV_EMAIL : o.email;
    if (email !== null) author.email = email;
    if (o.account !== undefined) author.externalUserId = o.account;
    if (o.isBot !== undefined) author.isBot = o.isBot;
    const authorAt = o.authorAt === undefined ? at : o.authorAt;
    const committerAt = o.committerAt === undefined ? at : o.committerAt;
    const parents = Array.from({ length: o.parents ?? 1 }, (_, i) => sha(0xfff000 + i));
    const obs: CommitObservation = {
      connectionId: r.connectionId,
      repositoryId: r.id,
      sha: s,
      author,
      coAuthors:
        o.coAuthorEmails === null
          ? notCollected()
          : available((o.coAuthorEmails ?? []).map((e) => ({ provider: r.provider, instanceBaseUrl: BASE_URL, email: e }))),
      authorDate: authorAt === null ? unavailable('provider_does_not_support') : available(instant(authorAt)),
      authorTzOffsetMinutes: notCollected(),
      committerDate: committerAt === null ? unavailable('provider_does_not_support') : available(instant(committerAt)),
      providerDate: instant(at),
      providerDateKind: o.providerDateKind ?? 'author',
      parentShas: parents,
      message: { mode: 'not_collected' },
      messageLength: o.messageLength ?? 20,
      stats: {
        additions: o.additions === null ? notCollected('expensive_opt_in') : available(o.additions ?? 10),
        deletions: o.deletions === null ? notCollected('expensive_opt_in') : available(o.deletions ?? 2),
        changedFiles: available(1),
      },
      verification: o.verified === null || o.verified === undefined ? notCollected() : available({ verified: o.verified }),
      source: source(r.provider, r.connectionId, s),
    };
    if (o.conventionalType !== undefined) obs.conventionalType = o.conventionalType;
    this.observations.push(obs);
    this.repoShas.push({ repositoryId: r.id, sha: s, reachable: o.reachable ?? true, onDefaultBranch: o.onDefaultBranch ?? o.reachable ?? true });
    return s;
  }

  pr(repoId: string, o: PrOptions): this {
    const r = this.repositories.find((x) => x.id === repoId);
    if (r === undefined) throw new Error(`unknown repo ${repoId}`);
    const state = o.state ?? (o.mergedAt !== undefined && o.mergedAt !== null ? 'merged' : 'open');
    const author: ContributorRef = { provider: r.provider, instanceBaseUrl: BASE_URL, email: o.authorEmail ?? DEV_EMAIL };
    if (o.authorAccount !== undefined && o.authorAccount !== null) author.externalUserId = o.authorAccount;
    const mergedAt: Availability<InstantUtc | null> =
      o.mergedAt === 'unknown' ? unavailable('provider_does_not_support') : available(o.mergedAt === undefined || o.mergedAt === null ? null : instant(o.mergedAt));
    this.pullRequests.push({
      id: `pr-${repoId}-${o.number}`,
      canonicalPullRequestId: o.canonical ?? `cpr-${r.canonicalRepositoryId}-${o.number}`,
      connectionId: r.connectionId,
      repositoryId: r.id,
      provider: r.provider,
      externalPullRequestId: `ext-pr-${o.number}`,
      number: o.number,
      author,
      title: { mode: 'not_collected' },
      state,
      originalState: state,
      isDraft: avail(o.isDraft),
      createdAt: instant(o.createdAt),
      mergedAt,
      mergedAtMethod: 'native',
      closedAt: available(o.closedAt === undefined || o.closedAt === null ? null : instant(o.closedAt)),
      commitCount: avail(o.commitCount),
      stats: { additions: avail(o.additions), deletions: avail(o.deletions), changedFiles: avail(o.changedFiles) },
      source: source(r.provider, r.connectionId, `ext-pr-${o.number}`),
    });
    return this;
  }

  /** A review by the developer (matched by the developer's email unless `reviewerAccount` is given). */
  review(connection: string, o: ReviewOptions): this {
    const conn = this.conn(connection);
    const reviewer: ContributorRef = { provider: conn.providerId, instanceBaseUrl: BASE_URL };
    if (o.reviewerAccount !== undefined) reviewer.externalUserId = o.reviewerAccount;
    else reviewer.email = DEV_EMAIL;
    const id = o.id ?? `rv-${this.reviews.length + 1}`;
    this.reviews.push({
      id,
      idKind: 'native',
      pullRequestId: `pr-${o.canonicalPr}`,
      canonicalPullRequestId: o.canonicalPr,
      reviewer,
      state: o.state ?? 'approved',
      eventDate: o.at === null ? unavailable('provider_does_not_support') : available(instant(o.at)),
      multiplicity: o.multiplicity ?? 1,
      source: source(conn.providerId, conn.connectionId, id),
    });
    return this;
  }

  /** Coverage cells for one repository and several months. */
  cells(repoId: string, months: readonly string[], status: CoverageCell['status'] = 'synced', o: { reason?: string; pushedInMonth?: boolean; caveat?: CoverageCell['caveat'] } = {}): this {
    const r = this.repositories.find((x) => x.id === repoId);
    if (r === undefined) throw new Error(`unknown repo ${repoId}`);
    for (const month of months) {
      const cell: CoverageCell = { repositoryId: r.id, connectionId: r.connectionId, fullName: r.fullName, month, status, pushedInMonth: o.pushedInMonth ?? false };
      if (o.reason !== undefined) cell.reason = o.reason;
      if (o.caveat !== undefined) cell.caveat = o.caveat;
      this.coverage.push(cell);
    }
    return this;
  }

  language(repoId: string, language: string, kind: LanguageStat['kind'], value: number, asOf = '2026-11-30'): this {
    const r = this.repositories.find((x) => x.id === repoId);
    if (r === undefined) throw new Error(`unknown repo ${repoId}`);
    this.languages.push({ repositoryId: r.id, language, kind, value, asOfDate: day(asOf), source: source(r.provider, r.connectionId, `lang-${repoId}`) });
    return this;
  }

  contribution(connection: string, date: string, count: number): this {
    const conn = this.conn(connection);
    this.calendar.push({ connectionId: conn.connectionId, date, count, source: source(conn.providerId, conn.connectionId, `cal-${date}`) });
    return this;
  }

  build(): AnalyticsInput {
    return {
      developer: { id: DEVELOPER_ID, displayName: 'Octo Cat', timezone: 'UTC', weekStartsOn: 1, weekendDays: [6, 0] },
      aliases: this.aliases,
      observations: this.observations,
      manualAttributions: this.manualAttributions,
      repoShas: this.repoShas,
      pullRequests: this.pullRequests,
      reviews: this.reviews,
      reviewComments: this.reviewComments,
      languages: this.languages,
      calendar: this.calendar,
      repositories: this.repositories,
      groups: this.groups,
      connections: this.connections,
      capabilities: this.caps,
      coverage: this.coverage,
      excludedRepositoryIds: this.excluded,
    };
  }

  private conn(id: string): ConnectionInfo {
    const c = this.connections.find((x) => x.connectionId === id);
    if (c === undefined) throw new Error(`unknown connection ${id}`);
    return c;
  }
}

export interface ParamsOptions {
  /** Required: every golden pins time explicitly. */
  now: string;
  start: string;
  endExclusive: string;
  kind?: AnalyticsParams['period']['kind'];
  timezone?: string;
  weekStartsOn?: 0 | 1;
  scope?: RepoScope;
  overrides?: Record<string, RepoScope>;
  includeOrphaned?: boolean;
  activeDayBasis?: AnalyticsParams['activeDayBasis'];
  exclusionMode?: AnalyticsParams['exclusionMode'];
  forkCredit?: AnalyticsParams['forkCredit'];
  dateBasis?: AnalyticsParams['dateBasis'];
}

export function makeParams(o: ParamsOptions): AnalyticsParams {
  return {
    period: { kind: o.kind ?? 'year', start: day(o.start), endExclusive: day(o.endExclusive) },
    timezone: o.timezone ?? 'UTC',
    weekStartsOn: o.weekStartsOn ?? 1,
    weekendDays: [6, 0],
    dateBasis: o.dateBasis ?? 'author',
    scope: o.scope ?? 'all_branches',
    repoScopeOverrides: o.overrides ?? {},
    exclusionMode: o.exclusionMode ?? 'sha_set',
    forkCredit: o.forkCredit ?? 'upstream',
    includeOrphaned: o.includeOrphaned ?? false,
    activeDayBasis: o.activeDayBasis ?? 'commits_only',
    now: instant(o.now),
  };
}

/** Year-period params. */
export function yearParams(year: number, now: string, o: Partial<ParamsOptions> = {}): AnalyticsParams {
  return makeParams({ ...o, now, start: `${year}-01-01`, endExclusive: `${year + 1}-01-01`, kind: 'year' });
}

/** Months `YYYY-MM` from `from` to `to`, inclusive. */
export function monthRange(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  for (;;) {
    const s = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
    out.push(s);
    if (s >= to) break;
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** The four headline numbers every persona asserts; null when the metric is not available. */
export interface Headline {
  commits: number | null;
  activeDays: number | null;
  longestStreak: number | null;
  coverageRatio: number | null;
}

export function headline(r: {
  commits: { total: Availability<{ value: number }> };
  activity: { activeDays: Availability<number>; longestStreak: Availability<{ length: number }> };
  coverage: { ratio: Availability<number> };
}): Headline {
  return {
    commits: r.commits.total.status === 'available' ? r.commits.total.value.value : null,
    activeDays: r.activity.activeDays.status === 'available' ? r.activity.activeDays.value : null,
    longestStreak: r.activity.longestStreak.status === 'available' ? r.activity.longestStreak.value.length : null,
    coverageRatio: r.coverage.ratio.status === 'available' ? r.coverage.ratio.value : null,
  };
}

/** Unwraps an available value or throws (tests only). */
export function value<T>(a: Availability<T>): T {
  if (a.status !== 'available') throw new Error(`expected available, got ${JSON.stringify(a)}`);
  return a.value;
}
