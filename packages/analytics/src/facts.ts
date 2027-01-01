// Period-independent facts: per-commit inclusion (§10.1), the developer's PRs, reviews and comments, and the
// all-time activity-day map that streaks are computed from.
import type {
  Availability,
  CanonicalCommit,
  CivilDate,
  CommitObservation,
  ConnectionId,
  InstantUtc,
  ProviderId,
  PullRequest,
  Review,
  ReviewComment,
  Sha,
} from '@odw/domain';
import { buildAliasIndex, buildCanonical, groupObservations, matchRef, priorityOf, type AliasIndex } from './canonical.js';
import { localDateOrNull, localHour } from './calendar.js';
import { readableCoverage } from './readable-coverage.js';
import { buildSelection, type Selection } from './selection.js';
import type { AnalyticsInput, AnalyticsParams, CanonicalBuild, CoverageCell, RepoShaState } from './types.js';

export type CommitStatus = 'in_scope' | 'orphaned' | 'out_of_scope' | 'excluded' | 'unselected';

export interface CommitFact {
  sha: Sha;
  commit: CanonicalCommit;
  attributed: boolean;
  date: CivilDate;
  hour: number;
  status: CommitStatus;
  /** Selected, non-excluded memberships. */
  eligibleRepos: string[];
  /** Eligible memberships in scope (all_branches → reachable; default_branch → onDefaultBranch). */
  scopedRepos: string[];
  /** Scoped memberships credited for per-repo rankings (forkCredit). */
  creditedRepos: string[];
  /** Providers of the observations in eligible repositories. */
  providers: ProviderId[];
  connections: ConnectionId[];
  isRoot: boolean;
  verification: Availability<{ verified: boolean; reason?: string }>;
  /** Message stats exist only when the message was parsed (co-author trailers available). */
  messageParsed: boolean;
  /** Why the message is missing when it was not parsed (`not_collected` preferred over `unavailable`); null when parsed. */
  messageMissing: Availability<never> | null;
  messageLength: number;
  conventionalType: string | null;
}

export interface PrFact {
  pr: PullRequest;
  created: CivilDate;
  /** Merge date when usable; null when not merged; 'unknown' when merged without a usable date. */
  merged: { at: InstantUtc; date: CivilDate } | null | 'unknown';
  closed: CivilDate | null;
  /** Selected connections that observed this canonical PR. */
  connections: ConnectionId[];
}

export interface ReviewFact {
  review: Review;
  date: CivilDate | null;
  repositoryId: string | null;
  onOwnPr: boolean;
  /** Connections that observed the review (or its PR). */
  connections: ConnectionId[];
}

export interface Facts {
  build: CanonicalBuild;
  selection: Selection;
  /** Coverage cells with the lost repository copies resolved (see readableCoverage). */
  coverage: CoverageCell[];
  aliases: AliasIndex;
  commits: CommitFact[];
  /** Authored, selected, non-excluded PRs (deduplicated per canonical PR). */
  prs: PrFact[];
  /** The developer's reviews on selected, non-excluded PRs (deduplicated). */
  reviews: ReviewFact[];
  comments: Array<{ comment: ReviewComment; date: CivilDate; repositoryId: string | null; onOwnPr: boolean }>;
  /** Canonical ids of every PR the developer authored (any repository). */
  authoredCanonical: ReadonlySet<string>;
  /** All-time activity per local date. */
  days: Map<CivilDate, { events: number; commits: number }>;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildFacts(input: AnalyticsInput, params: AnalyticsParams): Facts {
  const build = buildCanonical(input, params);
  const selection = buildSelection(input, params);
  const aliases = buildAliasIndex(input.aliases);
  const groups = groupObservations(input);
  const priority = priorityOf(input);
  const shaState = new Map<string, RepoShaState>();
  for (const r of input.repoShas) shaState.set(`${r.repositoryId}\u0000${r.sha.toLowerCase()}`, r);
  const tz = params.timezone;
  const asOfMs = params.asOf === undefined ? null : Date.parse(params.asOf);
  /** True for an instant after params.asOf (never when asOf is unset). */
  const afterAsOf = (at: string): boolean => asOfMs !== null && Date.parse(at) > asOfMs;

  const commits: CommitFact[] = [];
  for (const [sha, commit] of build.commits) {
    if (afterAsOf(commit.activityAt)) continue;
    const obs: CommitObservation[] = groups.get(sha) ?? [];
    const date = localDateOrNull(commit.activityAt, tz);
    if (date === null) continue;
    const members = build.repoMembership.get(sha) ?? [];
    const attributed = build.attribution.has(sha);
    const selected = members.filter((r) => selection.isSelected(r));
    // sha_set (default): a SHA observed in any excluded repository leaves every aggregate (issue 70).
    const shaExcluded = params.exclusionMode === 'sha_set' && members.some((r) => selection.isExcluded(r));
    const eligible = shaExcluded ? [] : selected.filter((r) => !selection.isExcluded(r));
    const reach = (r: string): RepoShaState | undefined => shaState.get(`${r}\u0000${sha}`);
    const scoped = eligible.filter((r) => {
      const s = reach(r);
      if (s === undefined) return false;
      return selection.scopeOf(r) === 'all_branches' ? s.reachable : s.onDefaultBranch;
    });
    let status: CommitStatus;
    if (selected.length === 0) status = 'unselected';
    else if (eligible.length === 0) status = 'excluded';
    else if (scoped.length > 0) status = 'in_scope';
    else if (eligible.every((r) => reach(r)?.reachable !== true)) status = 'orphaned';
    else status = 'out_of_scope';
    const nonForks = scoped.filter((r) => !selection.isFork(r));
    const credited = params.forkCredit === 'upstream' && nonForks.length > 0 ? nonForks : scoped;
    // Providers and connections of the eligible copies (repository → connection → provider).
    const connections = [
      ...new Set(eligible.map((r) => selection.connectionOfRepo(r)).filter((c): c is ConnectionId => c !== undefined)),
    ].sort(cmp);
    const providers = [
      ...new Set(connections.map((c) => selection.providerOfConnection(c)).filter((p): p is ProviderId => p !== undefined)),
    ].sort();
    const verification = obs.find((o) => o.verification.status === 'available')?.verification ?? obs[0]?.verification;
    const parsed = obs.find((o) => o.coAuthors.status === 'available');
    let messageMissing: Availability<never> | null = null;
    if (parsed === undefined) {
      for (const o of obs) {
        const m = o.coAuthors;
        if (m.status === 'available') continue;
        if (messageMissing === null || (messageMissing.status !== 'not_collected' && m.status === 'not_collected')) messageMissing = m;
      }
    }
    commits.push({
      sha,
      commit,
      attributed,
      date,
      hour: localHour(commit.activityAt, tz),
      status,
      eligibleRepos: eligible,
      scopedRepos: scoped,
      creditedRepos: credited,
      providers,
      connections,
      isRoot: obs.every((o) => o.parentShas.length === 0),
      verification: verification ?? { status: 'not_collected' },
      messageParsed: parsed !== undefined,
      messageMissing,
      messageLength: parsed?.messageLength ?? 0,
      conventionalType: parsed?.conventionalType ?? null,
    });
  }

  // PRs: one per canonical PR. sha_set (default): a canonical PR observed in any excluded repository leaves every
  // aggregate, like a SHA (§10.1 rule 4, issue 70); this_copy_only drops only the excluded copy.
  const prExcluded = new Set<string>();
  if (params.exclusionMode === 'sha_set') {
    for (const pr of input.pullRequests) if (selection.isExcluded(pr.repositoryId)) prExcluded.add(pr.canonicalPullRequestId);
  }
  const prUsable = (pr: PullRequest): boolean =>
    selection.isSelected(pr.repositoryId) && !selection.isExcluded(pr.repositoryId) && !prExcluded.has(pr.canonicalPullRequestId);
  const prConnections = new Map<string, Set<ConnectionId>>();
  for (const pr of input.pullRequests) {
    if (!prUsable(pr)) continue;
    const set = prConnections.get(pr.canonicalPullRequestId) ?? new Set<ConnectionId>();
    set.add(pr.connectionId);
    prConnections.set(pr.canonicalPullRequestId, set);
  }
  const connectionsOfPr = (canonicalId: string): ConnectionId[] => [...(prConnections.get(canonicalId) ?? [])].sort(cmp);
  // The copy a canonical PR is counted through is the first usable one in (providerPriority, connectionId, id) order,
  // so the selection filter runs before dedup: a filter that keeps only a lower-priority copy keeps the PR. When no
  // copy is usable the first copy still stands for the PR (authorship and the review/comment lookups need it).
  const prByCanonical = new Map<string, PullRequest>();
  const sortedPrs = [...input.pullRequests].sort(
    (a, b) => priority(a.connectionId) - priority(b.connectionId) || cmp(a.connectionId, b.connectionId) || cmp(a.id, b.id),
  );
  for (const pr of sortedPrs) {
    const held = prByCanonical.get(pr.canonicalPullRequestId);
    if (held === undefined || (!prUsable(held) && prUsable(pr))) prByCanonical.set(pr.canonicalPullRequestId, pr);
  }
  // A review or comment whose PR row is missing passes the connection filter only, and no repository filter.
  const usableWithoutRepo = (pr: PullRequest | undefined, connectionId: ConnectionId): boolean =>
    pr !== undefined
      ? prUsable(pr)
      : selection.connectionIds.has(connectionId) && params.repositoryIds === undefined && params.repositoryGroupIds === undefined;
  const authoredCanonical = new Set<string>();
  const prs: PrFact[] = [];
  for (const stored of prByCanonical.values()) {
    if (matchRef(stored.author, aliases) === null) continue;
    authoredCanonical.add(stored.canonicalPullRequestId);
    if (!prUsable(stored) || afterAsOf(stored.createdAt)) continue;
    const pr = asOfPr(stored, afterAsOf);
    const created = localDateOrNull(pr.createdAt, tz);
    if (created === null) continue;
    let merged: PrFact['merged'] = null;
    if (pr.state === 'merged' || (pr.mergedAt.status === 'available' && pr.mergedAt.value !== null)) {
      const m = pr.mergedAt;
      const at = m.status === 'available' ? m.value : null;
      const mDate = at === null ? null : localDateOrNull(at, tz);
      // A merge_commit_date earlier than createdAt is rejected (§10.2); the PR goes to "merged, date unknown".
      const rejected = at !== null && pr.mergedAtMethod === 'merge_commit_date' && at < pr.createdAt;
      merged = at === null || mDate === null || rejected ? 'unknown' : { at, date: mDate };
    }
    const closedAt = pr.state === 'closed' && pr.closedAt.status === 'available' ? pr.closedAt.value : null;
    prs.push({
      pr,
      created,
      merged,
      closed: closedAt === null ? null : localDateOrNull(closedAt, tz),
      connections: connectionsOfPr(pr.canonicalPullRequestId),
    });
  }

  // Reviews: the developer's, deduplicated per (canonical PR, review id).
  const seenReview = new Set<string>();
  const reviews: ReviewFact[] = [];
  const sortedReviews = [...input.reviews].sort(
    (a, b) =>
      priority(a.source.connectionId) - priority(b.source.connectionId) ||
      cmp(a.source.connectionId, b.source.connectionId) ||
      cmp(a.canonicalPullRequestId, b.canonicalPullRequestId) ||
      cmp(a.id, b.id),
  );
  for (const review of sortedReviews) {
    if (matchRef(review.reviewer, aliases) === null) continue;
    if (review.eventDate.status === 'available' && afterAsOf(review.eventDate.value)) continue;
    const key = `${review.canonicalPullRequestId}\u0000${review.id}`;
    if (seenReview.has(key)) continue;
    const pr = prByCanonical.get(review.canonicalPullRequestId);
    if (!usableWithoutRepo(pr, review.source.connectionId)) continue;
    const repositoryId = pr?.repositoryId ?? null;
    seenReview.add(key);
    const date = review.eventDate.status === 'available' ? localDateOrNull(review.eventDate.value, tz) : null;
    const reviewConnections = pr !== undefined ? connectionsOfPr(review.canonicalPullRequestId) : [review.source.connectionId];
    reviews.push({
      review,
      date,
      repositoryId,
      onOwnPr: authoredCanonical.has(review.canonicalPullRequestId),
      connections: reviewConnections,
    });
  }

  const seenComment = new Set<string>();
  const comments: Facts['comments'] = [];
  for (const comment of input.reviewComments) {
    if (matchRef(comment.author, aliases) === null || afterAsOf(comment.createdAt)) continue;
    const key = `${comment.canonicalPullRequestId}\u0000${comment.id}`;
    if (seenComment.has(key)) continue;
    const pr = prByCanonical.get(comment.canonicalPullRequestId);
    if (!usableWithoutRepo(pr, comment.source.connectionId)) continue;
    const repositoryId = pr?.repositoryId ?? null;
    const date = localDateOrNull(comment.createdAt, tz);
    if (date === null) continue;
    seenComment.add(key);
    comments.push({ comment, date, repositoryId, onOwnPr: authoredCanonical.has(comment.canonicalPullRequestId) });
  }

  const days = new Map<CivilDate, { events: number; commits: number }>();
  const bump = (d: CivilDate, isCommit: boolean, n = 1): void => {
    const cur = days.get(d) ?? { events: 0, commits: 0 };
    cur.events += n;
    if (isCommit) cur.commits += n;
    days.set(d, cur);
  };
  for (const c of commits) if (isCounted(c)) bump(c.date, true);
  for (const p of prs) {
    bump(p.created, false);
    if (p.merged !== null && p.merged !== 'unknown') bump(p.merged.date, false);
  }
  for (const r of reviews) if (r.date !== null) bump(r.date, false, Math.max(1, r.review.multiplicity));
  for (const c of comments) bump(c.date, false);

  return { build, selection, coverage: readableCoverage(input, selection), aliases, commits, prs, reviews, comments, authoredCanonical, days };
}

/**
 * A pull request as it stood at params.asOf: a merge or close dated after it had not happened yet, so the pull
 * request was open. A merge without a usable date cannot be placed in time and is kept.
 */
function asOfPr(pr: PullRequest, afterAsOf: (at: string) => boolean): PullRequest {
  const m = pr.mergedAt;
  const c = pr.closedAt;
  const mergedLater = m.status === 'available' && m.value !== null && afterAsOf(m.value);
  const closedLater = c.status === 'available' && c.value !== null && afterAsOf(c.value);
  if (!mergedLater && !(closedLater && pr.state === 'closed')) return pr;
  return { ...pr, state: 'open', mergedAt: { status: 'available', value: null }, closedAt: { status: 'available', value: null } };
}

/** Counted commits (§10.1): attributed, in scope, non-merge. */
export function isCounted(c: CommitFact): boolean {
  return c.attributed && c.status === 'in_scope' && !c.commit.isMerge;
}
