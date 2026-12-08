// Share view model builder (report §11.5): an allow-list projection of the Wrapped story. It reads counts, shares,
// dates and the names the owner chose to reveal; it never reads emails, commit messages, pull request titles,
// descriptions or any other SensitiveText. Every string field of the result is a RevealedName, LanguageName or
// ShareProviderKey minted in names.ts. Pure: the same analytics pass as buildWrapped (computeStory), time from params.
import { addDays, toLocalDate, type Availability, type CivilDate, type InstantUtc } from '@odw/domain';
import { computeStory, type AnalyticsInput, type AnalyticsParams, type AnalyticsResult, type LineageCount, type StorySignals } from '@odw/analytics';
import { hasData, kpiIsLowerBound } from '../dashboard.js';
import { wrappedLanguageRows } from '../language-rows.js';
import { WRAPPED_THRESHOLDS, hoursHidden, periodHeatmap, wrappedFlags } from '../wrapped.js';
import { initialsOf, languageGroupName, revealName, toLanguageName, toShareProviderKey } from './names.js';
import {
  SHARE_KPI_ORDER,
  type ShareActivityHiddenReason,
  type ShareBuildResult,
  type ShareComposerInfo,
  type ShareDate,
  type ShareFigure,
  type ShareKpiId,
  type ShareOptions,
  type ShareProviderKey,
  type ShareRepoName,
  type ShareViewModel,
} from './types.js';

export interface ShareBuildContext {
  displayName: string;
  kind: 'wrapped';
}

/** Bucket floors for rounded counts; a count under the first floor reads "under 10" (floor 0). */
export const SHARE_BUCKET_FLOORS: readonly number[] = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];

/** Repositories on the card. */
export const SHARE_MAX_TOP_REPOS = 3;
/** Languages on the card. */
export const SHARE_MAX_LANGUAGES = 3;

function availableOr<T>(a: Availability<T>, fallback: T): T {
  return a.status === 'available' ? a.value : fallback;
}

/** True when `a` failed for a reason other than "nothing to divide by" (an empty but supported metric). */
function failed(a: Availability<unknown>): boolean {
  return a.status !== 'available' && !(a.status === 'unavailable' && a.reason === 'zero_denominator');
}

function shareDate(d: CivilDate | string): ShareDate {
  return { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)) };
}

function permille(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 1000) : 0;
}

export function bucketFloor(v: number): number {
  let floor = 0;
  for (const f of SHARE_BUCKET_FLOORS) if (f <= v) floor = f;
  return floor;
}

function rounded(f: ShareFigure, round: boolean): ShareFigure {
  if (!round || f.kind === 'bucket') return f;
  return { kind: 'bucket', floor: bucketFloor(f.value), lowerBound: f.lowerBound };
}

/**
 * A count as a share figure, by the same rule as the Wrapped figures: an available count marked as a lower bound (a
 * partial count while coverage has gaps, or a streak that may be longer) keeps that mark; "nothing to divide by" is a real
 * 0; any other failure leaves the figure out (null).
 */
function figureOf(a: Availability<number>, lowerBound: boolean): ShareFigure | null {
  if (a.status === 'available') return { kind: 'exact', value: a.value, lowerBound: lowerBound && a.value > 0 };
  if (a.status === 'unavailable' && a.reason === 'zero_denominator') return { kind: 'exact', value: 0, lowerBound: false };
  return null;
}

function kpiValues(r: AnalyticsResult): Record<ShareKpiId, Availability<number>> {
  const len = <T extends { length: number }>(a: Availability<T>): Availability<number> => (a.status === 'available' ? { status: 'available', value: a.value.length } : a);
  return {
    commits: r.commits.total.status === 'available' ? { status: 'available', value: r.commits.total.value.value } : r.commits.total,
    active_days: r.activity.activeDays,
    longest_streak: len(r.activity.longestStreak),
    prs_opened: r.pullRequests.authored,
    prs_merged: r.pullRequests.merged,
    reviews_given: r.reviews.prsReviewed,
  };
}

/** Repository visibility, failing closed: public only when every entry for the id says 'public'. */
function publicRepositoryIds(input: AnalyticsInput): ReadonlySet<string> {
  const pub = new Set<string>();
  const other = new Set<string>();
  for (const repo of input.repositories) (repo.visibility === 'public' ? pub : other).add(repo.id);
  for (const id of other) pub.delete(id);
  return pub;
}

/** A lineage is public only when every member repository is known and public ('internal' and unknown are private). */
function lineageIsPublic(l: LineageCount, pub: ReadonlySet<string>): boolean {
  return l.repositoryIds.length > 0 && l.repositoryIds.every((id) => pub.has(id));
}

/** The first path segment of a full name ("acme/tool" → "acme"); null without one. */
function ownerOf(fullName: string): string | null {
  const i = fullName.indexOf('/');
  return i > 0 ? fullName.slice(0, i) : null;
}

/**
 * A revealed private repository's name. Owners stay hidden unless the owner option is on (§11.5 "Org or workspace
 * names: hidden for private repos"), so without it only the last path segment is shown: never the owner, and never
 * a subgroup of a nested path.
 */
function revealedRepoName(fullName: string, withOwner: boolean): string {
  if (withOwner) return fullName;
  const segments = fullName.split('/').filter((x) => x !== '');
  return segments[segments.length - 1] ?? fullName;
}

/**
 * Whether any non-public repository contributed to the activity pattern of the period (heatmap and hour profile).
 * Fails closed: without a per-repository ranking the period counts as private unless every repository is public, and
 * under the all-events day basis any pull request, review or review comment of the period on a repository that is not
 * known to be public counts as private (these are not filtered by author here, so the check can only over-hide).
 */
function privateActivity(input: AnalyticsInput, params: AnalyticsParams, r: AnalyticsResult, pub: ReadonlySet<string>): boolean {
  const ranking = r.commits.byRepoGroup;
  if (ranking.status !== 'available') {
    if (input.repositories.some((repo) => !pub.has(repo.id))) return true;
  } else if (ranking.value.some((l) => l.commits + l.prs + l.reviews > 0 && !lineageIsPublic(l, pub))) {
    return true;
  }
  if (params.activeDayBasis !== 'all_events') return false;
  const { start, endExclusive } = params.period;
  const inPeriod = (at: InstantUtc | string): boolean => {
    let d: string;
    try {
      d = toLocalDate(at as InstantUtc, params.timezone);
    } catch {
      return true;
    }
    return d >= start && d < endExclusive;
  };
  const prRepo = new Map<string, string>();
  for (const pr of input.pullRequests) {
    const prev = prRepo.get(pr.canonicalPullRequestId);
    if (prev === undefined || !pub.has(pr.repositoryId)) prRepo.set(pr.canonicalPullRequestId, pr.repositoryId);
    if (pub.has(pr.repositoryId)) continue;
    const merged = pr.mergedAt.status === 'available' ? pr.mergedAt.value : null;
    if (inPeriod(pr.createdAt) || (merged !== null && inPeriod(merged))) return true;
  }
  const onPrivatePr = (canonicalPullRequestId: string): boolean => {
    const repo = prRepo.get(canonicalPullRequestId);
    return repo === undefined || !pub.has(repo);
  };
  for (const rv of input.reviews) if (rv.eventDate.status === 'available' && inPeriod(rv.eventDate.value) && onPrivatePr(rv.canonicalPullRequestId)) return true;
  for (const cm of input.reviewComments) if (inPeriod(cm.createdAt) && onPrivatePr(cm.canonicalPullRequestId)) return true;
  return false;
}

/**
 * The language rows of the card, derived from the Wrapped rows (wrappedLanguageRows: raw activity-weighted shares,
 * whole percents by largest remainder summing to 100), so a named language reads the same percent as on Wrapped. The
 * first SHARE_MAX_LANGUAGES named rows whose names pass the language-name pattern stay; every other named row (a name
 * that fails the pattern included) and Wrapped's own 'Other languages' row fold into one 'Other languages' row (left
 * out at 0%); 'Unknown language' is carried as Wrapped has it (kept at 0% while its share is above 0). The percents of
 * the rows still add up to 100. Empty when no named language is left to show.
 */
function languages(r: AnalyticsResult): ShareViewModel['languages'] {
  const l = r.languages;
  if (l.status !== 'available') return [];
  const { coverage } = l.value;
  if (coverage.total === 0 || coverage.available / coverage.total < WRAPPED_THRESHOLDS.languagesMinCoverage) return [];
  const named: ShareViewModel['languages'] = [];
  let other = 0;
  let unknown: ShareViewModel['languages'][number] | null = null;
  for (const row of wrappedLanguageRows(l.value.value.shares)) {
    if (row.kind === 'unknown') {
      unknown = { name: languageGroupName('unknown'), sharePermille: row.percent * 10, kind: 'unknown' };
      continue;
    }
    const name = row.kind === 'language' && named.length < SHARE_MAX_LANGUAGES ? toLanguageName(row.name) : null;
    if (name === null) other += row.percent;
    else named.push({ name, sharePermille: row.percent * 10, kind: 'language' });
  }
  if (named.length === 0) return [];
  return [...named, ...(other > 0 ? [{ name: languageGroupName('other'), sharePermille: other * 10, kind: 'other' as const }] : []), ...(unknown === null ? [] : [unknown])];
}

/**
 * Commits by host (pull requests and reviews are not added in): each host's commit count over the sum of the per-host
 * counts, so the band always adds up to 100%. A commit seen on two hosts counts once on each, so with overlap a host's
 * band share is lower than the Wrapped top_provider insight's, whose basis is distinct commits (the commits total).
 * With no overlap the two bases are equal and the insight rounds as the card does (percentViaPermille), so the leading
 * host reads the same percent on both. Under coverage gaps every commit count is a lower bound, so the split is marked
 * partial.
 */
function providers(s: StorySignals, hide: boolean, gap: boolean): ShareViewModel['providers'] {
  if (hide || s.providersWithActivity < 2) return null;
  const commits = new Map<ShareProviderKey, number>();
  for (const p of s.perProvider) {
    const key = toShareProviderKey(p.providerId);
    if (key === null) continue;
    const n = availableOr(p.commits, 0);
    if (n > 0) commits.set(key, (commits.get(key) ?? 0) + n);
  }
  if (commits.size < 2) return null;
  const total = [...commits.values()].reduce((a, b) => a + b, 0);
  return [...commits]
    .map(([provider, n]) => ({ provider, sharePermille: permille(n, total), partial: gap }))
    .sort((a, b) => b.sharePermille - a.sharePermille || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));
}

function activity(r: AnalyticsResult, s: StorySignals): NonNullable<ShareViewModel['activity']> | null {
  if (failed(r.commits.byHour) || failed(r.activity.activeDays) || hoursHidden(s)) return null;
  const hours = availableOr(r.commits.byHour, [] as number[]);
  const total = hours.reduce((a, b) => a + b, 0);
  const byHourPermille = Array.from({ length: 24 }, (_, h) => permille(hours[h] ?? 0, total));
  return { heatmapStart: shareDate(r.period.start), heatmap: periodHeatmap(r).map((d) => d.level), byHourPermille };
}

export function buildShareViewModel(input: AnalyticsInput, params: AnalyticsParams, ctx: ShareBuildContext, options: ShareOptions): ShareBuildResult {
  const story = computeStory(input, params);
  const r = story.result;
  const s = story.signals;
  const { gap, quiet } = wrappedFlags(r, s);
  const pub = publicRepositoryIds(input);
  const reveal = new Set(options.revealPrivateOrdinals);

  // KPIs: the Wrapped figures, in a fixed order; a figure the accounts do not provide is left out.
  const values = kpiValues(r);
  const kpis: ShareViewModel['kpis'] = [];
  for (const id of SHARE_KPI_ORDER) {
    // One rule with the Wrapped glance tiles and streak screen (kpiIsLowerBound): the longest streak is a lower bound
    // whenever it "may be longer", a partial count whenever coverage has gaps.
    const f = figureOf(values[id], kpiIsLowerBound(id, s, gap));
    if (f !== null) kpis.push({ id, figure: rounded(f, options.roundCounts) });
  }

  // Repositories: ordinals follow the analytics ranking (repos.top), separately for private and public lineages.
  const top = availableOr(r.repos.top, []);
  let privateOrdinal = 0;
  let publicOrdinal = 0;
  const ranked = top.map((l) => {
    const isPublic = lineageIsPublic(l, pub);
    const ordinal = isPublic ? ++publicOrdinal : ++privateOrdinal;
    const fullName = l.fullNames[0] ?? l.label;
    return { l, isPublic, ordinal, fullName };
  });
  const composerRepos: ShareComposerInfo['privateRepos'] = ranked.filter((x) => !x.isPublic).map((x) => ({ ordinal: x.ordinal, fullName: x.fullName, org: ownerOf(x.fullName) }));
  const repoName = (x: (typeof ranked)[number]): ShareRepoName => {
    if (x.isPublic) return options.hidePublicNames ? { kind: 'public_hidden', ordinal: x.ordinal } : { kind: 'public', name: revealName(x.l.label) };
    if (reveal.has(x.ordinal)) return { kind: 'private_revealed', name: revealName(revealedRepoName(x.fullName, options.revealPrivateOrgs)) };
    const org = options.revealPrivateOrgs ? ownerOf(x.fullName) : null;
    return { kind: 'private', ordinal: x.ordinal, org: org === null ? null : revealName(org) };
  };
  const onCard = ranked.filter((x) => x.l.commits > 0 && s.totalCommits > 0).slice(0, SHARE_MAX_TOP_REPOS);
  // An owner is on the card when a private entry carries it: inside a revealed full name, or as a hidden entry's org label.
  const cardOwners = onCard.filter((x) => !x.isPublic && options.revealPrivateOrgs && ownerOf(x.fullName) !== null);
  const privateOwnersInNames = cardOwners.filter((x) => reveal.has(x.ordinal)).length;
  const privateOwnerLabels = cardOwners.length - privateOwnersInNames;
  const topRepos: ShareViewModel['topRepos'] = onCard
    .map((x, i) => ({
      position: i + 1,
      name: repoName(x),
      commits: rounded({ kind: 'exact', value: x.l.commits, lowerBound: gap && x.l.commits > 0 }, options.roundCounts),
      sharePermille: permille(x.l.commits, s.totalCommits),
    }));
  const cardPrivate = topRepos.filter((t) => t.name.kind === 'private' || t.name.kind === 'private_revealed');

  // Activity pattern: hidden on request, by default when private repositories contributed, or when it is unknown.
  const hasPrivateActivity = privateActivity(input, params, r, pub);
  let act: ShareViewModel['activity'] = null;
  let hiddenReason: ShareActivityHiddenReason | null = null;
  if (options.activity === 'hide') hiddenReason = 'option';
  else if (options.activity === 'auto' && hasPrivateActivity) hiddenReason = 'private_repos';
  else {
    act = activity(r, s);
    if (act === null) hiddenReason = 'unavailable';
  }

  // A display name that looks like an email address is never printed: the card falls back to initials.
  const useInitials = options.initials || ctx.displayName.includes('@');
  const provs = providers(s, options.hideProviders, gap);
  const ready = input.connections.length > 0 && hasData(input);
  // The card never names a day the data cannot cover yet: an in-progress period ends at today in the developer's
  // timezone (the Wrapped throughDate), never before its own first day.
  const periodEnd = addDays(params.period.endExclusive, -1);
  const through = r.period.todayTz < periodEnd ? r.period.todayTz : periodEnd;
  const shownEnd = through < params.period.start ? params.period.start : through;
  const share: ShareViewModel = {
    schemaVersion: 1,
    reportKind: ctx.kind,
    period: { kind: params.period.kind, start: shareDate(params.period.start), end: shareDate(shownEnd) },
    identity: useInitials ? { kind: 'initials', text: initialsOf(ctx.displayName) } : { kind: 'name', text: revealName(ctx.displayName) },
    quiet,
    kpis,
    topRepos,
    languages: languages(r),
    archetype: ready ? story.archetype.chosen : null,
    providers: provs,
    activity: act,
    redaction: {
      privateRepoCount: cardPrivate.length,
      privateNamesRevealed: cardPrivate.filter((t) => t.name.kind === 'private_revealed').length,
      privateOwnersInNames,
      privateOwnerLabels,
      publicNamesHidden: options.hidePublicNames,
      countsRounded: options.roundCounts,
      activityHidden: act === null,
      activityHiddenReason: hiddenReason,
      providersHidden: options.hideProviders,
      ...(provs === null && !options.hideProviders ? { providersNotShown: s.providersWithActivity >= 2 && s.perProvider.filter((p) => availableOr(p.commits, 0) > 0).length <= 1 ? ('commits_on_one_host' as const) : ('one_provider' as const) } : {}),
      initials: useInitials,
    },
  };
  return {
    share,
    composer: { privateRepos: composerRepos, publicRepoCount: ranked.filter((x) => x.isPublic).length, hasPrivateActivity },
  };
}
