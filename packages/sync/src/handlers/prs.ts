// prs and pr.details: the viewer's pull requests, then per pull request its commits, reviews and review comments
// (§12.4 "PRs and reviews"). The prs job also walks pull requests opened by others that the viewer reviewed (review
// contributions, §3.9), when the adapter lists them; for those only the viewer's own reviews and review comments are
// kept, and no commit list is read. Titles follow the prTitle setting (§11.4); bodies are never requested.
//
// How pull requests are listed follows the connection's resolved `semantics.prListing`:
// - 'viewer_authored': one connection-wide walk of the viewer's pull requests (plus the reviewed walk above);
// - 'per_repo': one walk per tracked repository over every state, newest-updated first. Only pull requests the viewer
//   opened (read in full) or took part in (read like reviewed ones) are stored; everyone else's are dropped unread.
// A merge instant the listing cannot say ('not_collected') is read in pr.details through `getPullRequestMergeInfo`,
// and an available merge instant is never replaced by a later listing that does not carry one.
import { createHash } from 'node:crypto';
import {
  normalizeEmail,
  toSensitiveText,
  type Availability,
  type CapabilitySemantics,
  type InstantUtc,
  type PullRequestState,
} from '@odw/domain';
import {
  isProviderFailure,
  isRetryableProviderError,
  type Cursor,
  type PullRequestDTO,
  type PullRequestMergeInfoDTO,
  type PullRequestQuery,
  type PullRequestRef,
  type RepoRef,
  type ReviewCommentDTO,
  type ReviewDTO,
} from '@odw/provider-sdk';
import {
  developerTimeZone,
  getCheckpoint,
  id,
  recordIssue,
  resolveIssues,
  sensitiveSettings,
  upsertCheckpoint,
} from '../store.js';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';
import type { HandlerContext, HandlerResult } from './context.js';

/** Incremental PR walks re-read this much before the high watermark (§12.4, issues 38 and 61). */
export const PR_OVERLAP_MS = 7 * MS_PER_DAY;

const STREAM = 'prs';
/** Checkpoint and source stream of pull requests found through the viewer's review contributions. */
const REVIEWED_STREAM = 'reviewed_prs';

/** Every pull request state; per-repo listings ask for all of them explicitly (some providers default to open only). */
const PR_STATES: Record<PullRequestState, true> = { open: true, merged: true, closed: true };
const ALL_PR_STATES = Object.keys(PR_STATES) as PullRequestState[];

/**
 * SQL condition, inside an upsert's DO UPDATE, that keeps the stored merge instant of table alias `t`: the stored row
 * has an available merge date and the incoming one is not available (a listing that cannot say it). An available
 * null (an open pull request) is not kept, so a pull request that merges later can still get its date.
 */
const keepStoredMerge = (t: string): string =>
  `excluded.merged_at_status <> 'available' AND ${t}.merged_at_status = 'available' AND ${t}.merged_at IS NOT NULL`;
const mergeColumn = (t: string, col: string): string =>
  `${col} = CASE WHEN ${keepStoredMerge(t)} THEN ${t}.${col} ELSE excluded.${col} END`;

/**
 * A commit count pr.details derived from a complete commit list (a provider whose listing has no count, such as
 * Bitbucket) survives a later listing that carries none; a listing that does carry a count always wins.
 */
const COUNT_FROM_KEY = 'commitCountFrom';
const COUNT_FROM_COMMITS = 'commits';
const countColumn = (col: string): string =>
  `${col} = CASE WHEN excluded.commit_count_status <> 'available' AND pull_request.commit_count_status = 'available'
     THEN pull_request.${col} ELSE excluded.${col} END`;
/**
 * A pull request someone else opened, kept only because the viewer reviewed or took part in it: its commits are not
 * the developer's work, so its commit count is never collected ('out_of_scope'), whatever an earlier listing stored.
 * A row the viewer's own walk stored ('prs') keeps its count.
 */
const reviewedCountColumn = (col: string): string =>
  `${col} = CASE WHEN json_extract(pull_request.source_json, '$.stream') = '${STREAM}' THEN pull_request.${col} ELSE excluded.${col} END`;
const OUT_OF_SCOPE = 'out_of_scope';

function statusOf(a: Availability<unknown>): [string, string | null] {
  if (a.status === 'unavailable') return ['unavailable', a.reason];
  if (a.status === 'not_collected') return ['not_collected', a.reason ?? null];
  return ['available', null];
}

function value<T>(a: Availability<T>): T | null {
  return a.status === 'available' ? a.value : null;
}

function hashKey(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * Upserts a pull request row. `stream` is the walk that found it; a row the viewer's own walk ('prs') stored keeps that
 * source when the reviewed walk sees it again, so pr.details keeps reading it in full. A stored available merge
 * instant (and its method) survives an incoming listing that does not carry one, on both the row and the canonical
 * pull request.
 */
function upsertPullRequest(ctx: HandlerContext, repositoryId: string, pr: PullRequestDTO, stream: string = STREAM): string {
  const { store, conn } = ctx;
  const [mergedS, mergedR] = statusOf(pr.mergedAt);
  const merged = value(pr.mergedAt);
  store.run(
    `INSERT INTO canonical_pull_request (id, provider, instance_base_url, external_repository_id, number, state, created_at,
       merged_at_status, merged_at_reason, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider, instance_base_url, external_repository_id, number) DO UPDATE SET state = excluded.state,
       created_at = excluded.created_at, ${mergeColumn('canonical_pull_request', 'merged_at_status')},
       ${mergeColumn('canonical_pull_request', 'merged_at_reason')}, ${mergeColumn('canonical_pull_request', 'merged_at')}`,
    id(ctx.nowMs()),
    conn.provider,
    conn.instanceBaseUrl,
    pr.repo.externalRepositoryId,
    pr.number,
    pr.state,
    pr.createdAt,
    mergedS,
    mergedR,
    merged,
  );
  const canonical = store.get<{ id: string }>(
    `SELECT id FROM canonical_pull_request WHERE provider = ? AND instance_base_url = ? AND external_repository_id = ? AND number = ?`,
    conn.provider,
    conn.instanceBaseUrl,
    pr.repo.externalRepositoryId,
    pr.number,
  ) as { id: string };
  const title = toSensitiveText(pr.title, sensitiveSettings(store).prTitle);
  const [draftS, draftR] = statusOf(pr.isDraft);
  const draft = value(pr.isDraft);
  const [closedS, closedR] = statusOf(pr.closedAt);
  const reviewedOnly = stream === REVIEWED_STREAM;
  const [countS, countR] = reviewedOnly ? ['not_collected', OUT_OF_SCOPE] : statusOf(pr.commitCount);
  const count = reviewedOnly ? null : value(pr.commitCount);
  const countCol = reviewedOnly ? reviewedCountColumn : countColumn;
  const [linesS, linesR] = statusOf(pr.stats.additions);
  const [filesS, filesR] = statusOf(pr.stats.changedFiles);
  const additions = value(pr.stats.additions);
  const deletions = value(pr.stats.deletions);
  store.run(
    `INSERT INTO pull_request (id, connection_id, repository_id, number, canonical_pull_request_id, external_id, author_user_id,
       author_login, state, original_state, draft_status, draft_reason, draft, created_at, updated_at, closed_at_status,
       closed_at_reason, closed_at, commit_count_status, commit_count_reason, commit_count, merged_at_status,
       merged_at_reason, merged_at, merged_at_method, title_mode, title_text, lines_status, lines_reason, additions,
       deletions, files_status, files_reason, changed_files, source_json, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (connection_id, repository_id, number) DO UPDATE SET canonical_pull_request_id = excluded.canonical_pull_request_id,
       external_id = excluded.external_id, author_user_id = excluded.author_user_id, author_login = excluded.author_login,
       state = excluded.state, original_state = excluded.original_state, draft_status = excluded.draft_status,
       draft_reason = excluded.draft_reason, draft = excluded.draft, created_at = excluded.created_at,
       updated_at = excluded.updated_at, closed_at_status = excluded.closed_at_status, closed_at_reason = excluded.closed_at_reason,
       closed_at = excluded.closed_at, ${countCol('commit_count_status')}, ${countCol('commit_count_reason')},
       ${countCol('commit_count')},
       ${mergeColumn('pull_request', 'merged_at_status')}, ${mergeColumn('pull_request', 'merged_at_reason')},
       ${mergeColumn('pull_request', 'merged_at')}, ${mergeColumn('pull_request', 'merged_at_method')},
       title_mode = excluded.title_mode,
       title_text = excluded.title_text, lines_status = excluded.lines_status, lines_reason = excluded.lines_reason,
       additions = excluded.additions, deletions = excluded.deletions, files_status = excluded.files_status,
       files_reason = excluded.files_reason, changed_files = excluded.changed_files,
       source_json = CASE WHEN json_extract(pull_request.source_json, '$.stream') = '${STREAM}' THEN pull_request.source_json
         ELSE excluded.source_json END,
       fetched_at = excluded.fetched_at`,
    id(ctx.nowMs()),
    conn.id,
    repositoryId,
    pr.number,
    canonical.id,
    pr.externalPullRequestId,
    pr.author.externalUserId ?? null,
    pr.author.username ?? null,
    pr.state,
    pr.originalState,
    draftS,
    draftR,
    draft === null ? null : draft ? 1 : 0,
    pr.createdAt,
    pr.updatedAt ?? null,
    closedS,
    closedR,
    value(pr.closedAt),
    countS,
    countR,
    count,
    mergedS,
    mergedR,
    merged,
    pr.mergedAtMethod ?? null,
    title.mode,
    title.mode === 'stored' ? title.text : null,
    linesS,
    linesR,
    linesS === 'available' ? additions : null,
    linesS === 'available' ? deletions : null,
    filesS,
    filesR,
    value(pr.stats.changedFiles),
    JSON.stringify({ stream }),
    ctx.now(),
  );
  return (
    store.get<{ id: string }>(
      'SELECT id FROM pull_request WHERE connection_id = ? AND repository_id = ? AND number = ?',
      conn.id,
      repositoryId,
      pr.number,
    ) as { id: string }
  ).id;
}

/** The connection's stored `semantics.prListing`; 'viewer_authored' when capabilities are missing or malformed. */
function prListing(ctx: HandlerContext): CapabilitySemantics['prListing'] {
  const row = ctx.store.get<{ capabilities_json: string | null }>(
    'SELECT capabilities_json FROM provider_connection WHERE id = ?',
    ctx.conn.id,
  );
  if (row?.capabilities_json == null) return 'viewer_authored';
  try {
    const caps = JSON.parse(row.capabilities_json) as { semantics?: { prListing?: unknown } } | null;
    return caps?.semantics?.prListing === 'per_repo' ? 'per_repo' : 'viewer_authored';
  } catch {
    return 'viewer_authored';
  }
}

/**
 * prs: with 'per_repo' listing semantics, one walk per tracked repository (`perRepoPullRequests`). Otherwise the
 * viewer's walk: the initial walk reads newest-created first down to rangeStart; later walks read newest-updated first
 * down to the high watermark minus the overlap. A page's rows and the resume cursor commit in one transaction.
 */
export async function pullRequests(ctx: HandlerContext): Promise<HandlerResult> {
  if (prListing(ctx) === 'per_repo') return perRepoPullRequests(ctx);
  const { store, conn, adapter } = ctx;
  const key = { connectionId: conn.id, repositoryId: null, stream: STREAM };
  const cp = getCheckpoint(store, conn.id, null, STREAM);
  const rangeStart: InstantUtc = (cp?.rangeStart as InstantUtc | undefined) ?? initialRangeStart(ctx.clockNow(), developerTimeZone(store, conn.developerId));
  const watermark = cp?.highWatermark ?? null;
  const incremental = watermark !== null;
  const since: InstantUtc = watermark !== null ? addMs(watermark, -PR_OVERLAP_MS) : rangeStart;
  const queryHash = hashKey([STREAM, incremental ? 'updated_desc' : 'created_desc', since]);
  const resume = cp !== undefined && cp.status === 'in_progress' && cp.queryHash === queryHash ? cp.cursor : null;
  const q: PullRequestQuery = {
    scope: 'viewer',
    states: ['open', 'merged', 'closed'],
    order: incremental ? 'updated_desc' : 'created_desc',
    ...(incremental ? { updatedSince: since } : { createdSince: since }),
    ...(resume !== null ? { cursor: resume as Cursor } : {}),
  };
  upsertCheckpoint(store, key, { queryHash, rangeStart, status: 'in_progress', ...(resume === null ? { cursor: null } : {}) }, ctx.now());
  let maxSeen = cp?.maxObservedDate ?? null;
  let untracked = 0;
  let result: HandlerResult = 'succeeded';
  const details: string[] = [];
  for await (const page of adapter.listPullRequests(q, ctx.signal)) {
    store.tx(() => {
      for (const pr of page.items) {
        if (pr.author.externalUserId !== undefined && pr.author.externalUserId !== conn.externalAccountId) continue;
        const stamp = pr.updatedAt ?? pr.createdAt;
        if (!incremental && pr.createdAt < rangeStart) continue;
        if (incremental && stamp < since) continue;
        const repo = store.get<{ id: string; excluded: number }>(
          `SELECT id, excluded_by_user AS excluded FROM repository WHERE connection_id = ? AND external_repository_id = ?
             AND access_state = 'accessible'`,
          conn.id,
          pr.repo.externalRepositoryId,
        );
        if (repo === undefined) {
          untracked += 1;
          continue;
        }
        if (repo.excluded === 1) continue;
        details.push(upsertPullRequest(ctx, repo.id, pr));
        if (maxSeen === null || stamp > maxSeen) maxSeen = stamp;
      }
      upsertCheckpoint(
        store,
        key,
        { cursor: page.next ?? null, ...(maxSeen !== null ? { maxObservedDate: maxSeen } : {}) },
        ctx.now(),
      );
    });
    if (page.partial !== undefined) {
      result = 'partial';
      recordIssue(
        store,
        { ...key, runId: ctx.runId, code: 'partial_listing', detail: { reason: page.partial.reason } },
        ctx.now(),
      );
    }
    for (const prId of details.splice(0)) ctx.enqueue({ type: 'pr.details', payload: { pullRequestId: prId } });
  }
  if (untracked > 0) {
    // PRs in repositories this connection does not list (others' repositories) are counted, not stored.
    recordIssue(store, { ...key, runId: ctx.runId, code: 'pr_repository_not_tracked', detail: { count: untracked } }, ctx.now());
  }
  upsertCheckpoint(
    store,
    key,
    {
      cursor: null,
      status: result === 'partial' ? 'partial' : 'idle',
      lastCompletedAt: ctx.now(),
      // The next walk starts from the newest timestamp seen, or from this run when nothing was seen yet.
      highWatermark: maxSeen ?? ctx.now(),
    },
    ctx.now(),
  );
  const reviewed = await reviewedPullRequests(ctx);
  return result === 'partial' || reviewed === 'partial' ? 'partial' : 'succeeded';
}

interface TrackedRepoRow {
  id: string;
  ext: string;
  full_name: string;
  default_branch: string | null;
}

/**
 * Per-repo listing (semantics.prListing 'per_repo'): every accessible, non-excluded repository of the connection, in
 * id order, each with its own checkpoint. The job is partial when any repository's listing was.
 */
async function perRepoPullRequests(ctx: HandlerContext): Promise<HandlerResult> {
  const repos = ctx.store.all<TrackedRepoRow>(
    `SELECT id, external_repository_id AS ext, full_name, default_branch FROM repository
     WHERE connection_id = ? AND access_state = 'accessible' AND excluded_by_user = 0 ORDER BY id`,
    ctx.conn.id,
  );
  let result: HandlerResult = 'succeeded';
  for (const repo of repos) {
    if ((await repoPullRequests(ctx, repo)) === 'partial') result = 'partial';
  }
  return result;
}

/** How a listed pull request relates to the viewer: opened it, took part in it, or neither (not stored). */
function viewerRole(ctx: HandlerContext, pr: PullRequestDTO): 'authored' | 'participated' | null {
  const me = ctx.conn.externalAccountId;
  // Strict: on a shared repository an author without a provider id could be anyone.
  if (pr.author.externalUserId !== undefined && pr.author.externalUserId === me) return 'authored';
  if (pr.participants?.some((p) => p.user.externalUserId !== undefined && p.user.externalUserId === me)) return 'participated';
  return null;
}

/**
 * One repository's pull requests, newest-updated first, from the checkpoint's high watermark minus the overlap (the
 * range start on the first walk), every state asked for explicitly. Paging stops at the first item updated before that
 * bound. The viewer's own pull requests are stored and read in full by pr.details; those the viewer took part in are
 * stored under the reviewed stream, so pr.details keeps only the viewer's own reviews and comments on them; all others
 * are dropped. Every page commits its rows and the resume cursor together; the watermark moves only when the
 * repository's listing completes without a partial page. A repository answering NotFound or Forbidden records an
 * `access_lost` issue and the walk goes on with the next one.
 */
async function repoPullRequests(ctx: HandlerContext, repo: TrackedRepoRow): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  const key = { connectionId: conn.id, repositoryId: repo.id, stream: STREAM };
  const cp = getCheckpoint(store, conn.id, repo.id, STREAM);
  const rangeStart: InstantUtc = (cp?.rangeStart as InstantUtc | undefined) ?? initialRangeStart(ctx.clockNow(), developerTimeZone(store, conn.developerId));
  const watermark = cp?.highWatermark ?? null;
  const since: InstantUtc = watermark !== null ? addMs(watermark, -PR_OVERLAP_MS) : rangeStart;
  const queryHash = hashKey([STREAM, 'per_repo', since]);
  const resume = cp !== undefined && cp.status === 'in_progress' && cp.queryHash === queryHash ? cp.cursor : null;
  const ref: RepoRef = {
    externalRepositoryId: repo.ext,
    fullName: repo.full_name,
    ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
  };
  const q: PullRequestQuery = {
    scope: { repo: ref },
    states: [...ALL_PR_STATES],
    order: 'updated_desc',
    updatedSince: since,
    ...(resume !== null ? { cursor: resume as Cursor } : {}),
  };
  upsertCheckpoint(store, key, { queryHash, rangeStart, status: 'in_progress', ...(resume === null ? { cursor: null } : {}) }, ctx.now());
  // Newest update stamp listed in the window (anyone's pull request), so a busy repository's next walk starts recent.
  let maxSeen = cp?.maxObservedDate ?? null;
  let partial = false;
  const details: string[] = [];
  try {
    for await (const page of adapter.listPullRequests(q, ctx.signal)) {
      const reachedBound = store.tx(() => {
        let older = false;
        for (const pr of page.items) {
          const stamp = pr.updatedAt ?? pr.createdAt;
          if (stamp < since) {
            older = true;
            continue;
          }
          // A conforming adapter lists only the queried repository; anything else is not this repository's row.
          if (pr.repo.externalRepositoryId !== repo.ext) continue;
          if (maxSeen === null || stamp > maxSeen) maxSeen = stamp;
          const role = viewerRole(ctx, pr);
          if (role === null) continue;
          details.push(upsertPullRequest(ctx, repo.id, pr, role === 'authored' ? STREAM : REVIEWED_STREAM));
        }
        upsertCheckpoint(
          store,
          key,
          { cursor: older ? null : (page.next ?? null), ...(maxSeen !== null ? { maxObservedDate: maxSeen } : {}) },
          ctx.now(),
        );
        return older;
      });
      if (page.partial !== undefined) {
        partial = true;
        recordIssue(store, { ...key, runId: ctx.runId, code: 'partial_listing', detail: { reason: page.partial.reason } }, ctx.now());
      }
      for (const prId of details.splice(0)) ctx.enqueue({ type: 'pr.details', payload: { pullRequestId: prId } });
      if (reachedBound) break;
    }
  } catch (e) {
    if (!isProviderFailure(e) || (e.error.kind !== 'NotFound' && e.error.kind !== 'Forbidden')) throw e;
    // The repository is gone or no longer readable: this walk records it and moves on; the watermark stays put.
    recordIssue(store, { ...key, runId: ctx.runId, code: 'access_lost', detail: { kind: e.error.kind } }, ctx.now());
    upsertCheckpoint(store, key, { cursor: null, status: 'failed' }, ctx.now());
    return 'partial';
  }
  resolveIssues(store, { ...key, codes: partial ? ['access_lost'] : ['access_lost', 'partial_listing'] }, ctx.now());
  upsertCheckpoint(
    store,
    key,
    {
      cursor: null,
      status: partial ? 'partial' : 'idle',
      lastCompletedAt: ctx.now(),
      // A partial listing keeps the previous watermark (or none), so the next walk reads the same range again.
      ...(partial ? {} : { highWatermark: maxSeen ?? ctx.now() }),
    },
    ctx.now(),
  );
  return partial ? 'partial' : 'succeeded';
}

/** Resume state of the reviewed walk: the range end it started with and the provider cursor. */
interface ReviewedResume {
  to: InstantUtc;
  next: string;
}

function parseResume(raw: string | null): ReviewedResume | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<ReviewedResume>;
    return typeof v.to === 'string' && typeof v.next === 'string' ? { to: v.to, next: v.next } : null;
  } catch {
    return null;
  }
}

/**
 * Pull requests opened by others that the viewer reviewed (§3.9 reviews given, §12.4): the first walk covers
 * [rangeStart, now], later walks [high watermark − overlap, now]. They are stored like the viewer's pull requests
 * (metadata only) and get a pr.details job, which keeps only the viewer's own reviews and comments on them. Pull
 * requests in repositories this connection does not track are counted, not stored. No-op when the adapter cannot
 * list review contributions.
 */
async function reviewedPullRequests(ctx: HandlerContext): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.listReviewedPullRequests === undefined) return 'succeeded';
  const list = adapter.listReviewedPullRequests.bind(adapter);
  const key = { connectionId: conn.id, repositoryId: null, stream: REVIEWED_STREAM };
  const cp = getCheckpoint(store, conn.id, null, REVIEWED_STREAM);
  const rangeStart: InstantUtc =
    (cp?.rangeStart as InstantUtc | undefined) ?? initialRangeStart(ctx.clockNow(), developerTimeZone(store, conn.developerId));
  const watermark = cp?.highWatermark ?? null;
  const from: InstantUtc = watermark !== null ? addMs(watermark, -PR_OVERLAP_MS) : rangeStart;
  const queryHash = hashKey([REVIEWED_STREAM, from]);
  const resume = cp !== undefined && cp.status === 'in_progress' && cp.queryHash === queryHash ? parseResume(cp.cursor) : null;
  const to: InstantUtc = resume?.to ?? (ctx.now() as InstantUtc);
  upsertCheckpoint(store, key, { queryHash, rangeStart, status: 'in_progress', ...(resume === null ? { cursor: null } : {}) }, ctx.now());
  let untracked = 0;
  let result: HandlerResult = 'succeeded';
  const details: string[] = [];
  const q = { from, to, ...(resume !== null ? { cursor: resume.next as Cursor } : {}) };
  let failed = false;
  try {
    for await (const page of list(q, ctx.signal)) {
      store.tx(() => {
        for (const pr of page.items) {
          // The viewer's own pull requests belong to the prs walk above.
          if (pr.author.externalUserId !== undefined && pr.author.externalUserId === conn.externalAccountId) continue;
          const repo = store.get<{ id: string; excluded: number }>(
            `SELECT id, excluded_by_user AS excluded FROM repository WHERE connection_id = ? AND external_repository_id = ?
               AND access_state = 'accessible'`,
            conn.id,
            pr.repo.externalRepositoryId,
          );
          if (repo === undefined) {
            untracked += 1;
            continue;
          }
          if (repo.excluded === 1) continue;
          details.push(upsertPullRequest(ctx, repo.id, pr, REVIEWED_STREAM));
        }
        upsertCheckpoint(
          store,
          key,
          { cursor: page.next === undefined ? null : JSON.stringify({ to, next: page.next } satisfies ReviewedResume) },
          ctx.now(),
        );
      });
      if (page.partial !== undefined) {
        result = 'partial';
        recordIssue(store, { ...key, runId: ctx.runId, code: 'partial_listing', detail: { reason: page.partial.reason } }, ctx.now());
      }
      for (const prId of details.splice(0)) ctx.enqueue({ type: 'pr.details', payload: { pullRequestId: prId } });
    }
  } catch (e) {
    // The listing failing for a lasting reason (a refused query, a malformed answer) costs only the reviews given;
    // abort, auth and retryable failures still end the job so the engine handles them. The watermark stays put.
    if (!isProviderFailure(e) || e.error.kind === 'AuthExpired' || isRetryableProviderError(e.error)) throw e;
    failed = true;
    result = 'partial';
    recordIssue(store, { ...key, runId: ctx.runId, code: 'reviewed_listing_failed', detail: { kind: e.error.kind } }, ctx.now());
  }
  if (untracked > 0) {
    recordIssue(
      store,
      { ...key, runId: ctx.runId, code: 'reviewed_pr_repository_not_tracked', detail: { count: untracked } },
      ctx.now(),
    );
  } else {
    resolveIssues(store, { ...key, codes: ['reviewed_pr_repository_not_tracked'] }, ctx.now());
  }
  if (result === 'succeeded') resolveIssues(store, { ...key, codes: ['partial_listing', 'reviewed_listing_failed'] }, ctx.now());
  upsertCheckpoint(
    store,
    key,
    {
      cursor: null,
      status: result === 'partial' ? 'partial' : 'idle',
      lastCompletedAt: ctx.now(),
      // A failed listing keeps the previous watermark (or none), so the next run reads the same range again.
      ...(failed ? {} : { highWatermark: to }),
    },
    ctx.now(),
  );
  return result;
}

interface PrRow {
  id: string;
  number: number;
  /** Source walk of the row: 'prs' (the viewer's own pull request) or 'reviewed_prs'. */
  stream: string | null;
  external_id: string;
  canonical_pull_request_id: string;
  state: PullRequestState;
  merged_at_status: string;
  merged_at: string | null;
  repo_ext: string;
  full_name: string;
  default_branch: string | null;
}

/**
 * Writes a merge instant read through `getPullRequestMergeInfo` onto the pull request row and its canonical pull
 * request. What the provider answers is stored as is (an unavailable answer stays unavailable, never filled in from
 * another date), except that an available merge date already stored is not replaced by a non-available answer.
 */
function storeMergeInfo(ctx: HandlerContext, pr: PrRow, info: PullRequestMergeInfoDTO): void {
  const [status, reason] = statusOf(info.mergedAt);
  const mergedAt = value(info.mergedAt);
  const method = mergedAt !== null ? (info.mergedAtMethod ?? null) : null;
  const keep = `? <> 'available' AND merged_at_status = 'available' AND merged_at IS NOT NULL`;
  ctx.store.run(
    `UPDATE pull_request SET merged_at_status = ?, merged_at_reason = ?, merged_at = ?, merged_at_method = ?
     WHERE id = ? AND NOT (${keep})`,
    status,
    reason,
    mergedAt,
    method,
    pr.id,
    status,
  );
  ctx.store.run(
    `UPDATE canonical_pull_request SET merged_at_status = ?, merged_at_reason = ?, merged_at = ? WHERE id = ? AND NOT (${keep})`,
    status,
    reason,
    mergedAt,
    pr.canonical_pull_request_id,
    status,
  );
}

function reviewKey(r: ReviewDTO): { key: string; kind: 'native' | 'derived' } {
  if (r.externalId !== undefined) return { key: r.externalId, kind: 'native' };
  const who = r.reviewer.externalUserId ?? r.reviewer.username ?? normalizeEmail(r.reviewer.email ?? '');
  return { key: hashKey(['review', who, r.state, value(r.eventDate)]), kind: 'derived' };
}

function commentKey(c: ReviewCommentDTO): { key: string; kind: 'native' | 'derived' } {
  if (c.externalId !== undefined) return { key: c.externalId, kind: 'native' };
  const who = c.author.externalUserId ?? c.author.username ?? normalizeEmail(c.author.email ?? '');
  return { key: hashKey(['comment', who, c.kind, c.createdAt]), kind: 'derived' };
}

function storeReviews(ctx: HandlerContext, pr: PrRow, reviews: ReviewDTO[], prune: boolean): void {
  const { store, conn } = ctx;
  const multiplicity = new Map<string, number>();
  const byKey = new Map<string, { r: ReviewDTO; kind: 'native' | 'derived' }>();
  for (const r of reviews) {
    const k = reviewKey(r);
    multiplicity.set(k.key, (multiplicity.get(k.key) ?? 0) + 1);
    byKey.set(k.key, { r, kind: k.kind });
  }
  for (const [key, { r, kind }] of byKey) {
    const [dateS, dateR] = statusOf(r.eventDate);
    const email = r.reviewer.email === undefined ? null : normalizeEmail(r.reviewer.email) || null;
    store.run(
      `INSERT INTO review (id, canonical_pull_request_id, review_key, id_kind, state, event_date_status, event_date_reason,
         event_date, multiplicity, reviewer_user_id, reviewer_login, reviewer_email_norm, connection_id, source_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (canonical_pull_request_id, review_key) DO UPDATE SET state = excluded.state,
         event_date_status = excluded.event_date_status, event_date_reason = excluded.event_date_reason,
         event_date = excluded.event_date, multiplicity = excluded.multiplicity, reviewer_user_id = excluded.reviewer_user_id,
         reviewer_login = excluded.reviewer_login, reviewer_email_norm = excluded.reviewer_email_norm,
         connection_id = excluded.connection_id, source_json = excluded.source_json`,
      id(ctx.nowMs()),
      pr.canonical_pull_request_id,
      key,
      kind,
      r.state,
      dateS,
      dateR,
      value(r.eventDate),
      multiplicity.get(key) ?? 1,
      r.reviewer.externalUserId ?? null,
      r.reviewer.username ?? null,
      email,
      conn.id,
      JSON.stringify({ stream: 'reviews' }),
    );
  }
  if (!prune) return;
  const keep = [...byKey.keys()];
  store.run(
    `DELETE FROM review WHERE canonical_pull_request_id = ? AND connection_id = ?
       AND review_key NOT IN (SELECT value FROM json_each(?))`,
    pr.canonical_pull_request_id,
    conn.id,
    JSON.stringify(keep),
  );
}

function storeComments(ctx: HandlerContext, pr: PrRow, comments: ReviewCommentDTO[], prune: boolean): void {
  const { store, conn } = ctx;
  const keys = new Set<string>();
  for (const c of comments) {
    const k = commentKey(c);
    if (keys.has(k.key)) continue;
    keys.add(k.key);
    store.run(
      `INSERT INTO review_comment (id, canonical_pull_request_id, comment_key, id_kind, kind, author_user_id, author_login,
         created_at, connection_id, source_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (canonical_pull_request_id, comment_key) DO UPDATE SET kind = excluded.kind,
         author_user_id = excluded.author_user_id, author_login = excluded.author_login, created_at = excluded.created_at,
         connection_id = excluded.connection_id, source_json = excluded.source_json`,
      id(ctx.nowMs()),
      pr.canonical_pull_request_id,
      k.key,
      k.kind,
      c.kind,
      c.author.externalUserId ?? null,
      c.author.username ?? null,
      c.createdAt,
      conn.id,
      JSON.stringify({ stream: 'review_comments' }),
    );
  }
  if (!prune) return;
  store.run(
    `DELETE FROM review_comment WHERE canonical_pull_request_id = ? AND connection_id = ?
       AND comment_key NOT IN (SELECT value FROM json_each(?))`,
    pr.canonical_pull_request_id,
    conn.id,
    JSON.stringify([...keys]),
  );
}

async function collect<T>(
  pages: AsyncIterable<{ items: T[]; partial?: { reason: string } }>,
): Promise<{ items: T[]; partial: string | null }> {
  const items: T[] = [];
  let partial: string | null = null;
  for await (const p of pages) {
    items.push(...p.items);
    if (p.partial !== undefined) partial = p.partial.reason;
  }
  return { items, partial };
}

/**
 * pr.details: replaces a pull request's commit list, reviews and review comments with what the provider lists now, and
 * reads the merge instant of a merged pull request that has none yet when the adapter can.
 */
export async function pullRequestDetails(ctx: HandlerContext, payload: { pullRequestId: string }): Promise<HandlerResult> {
  const { store, conn, adapter, signal } = ctx;
  const pr = store.get<PrRow>(
    `SELECT p.id, p.number, json_extract(p.source_json, '$.stream') AS stream, p.external_id, p.canonical_pull_request_id,
       p.state, p.merged_at_status, p.merged_at, r.external_repository_id AS repo_ext, r.full_name, r.default_branch
     FROM pull_request p JOIN repository r ON r.id = p.repository_id
     WHERE p.id = ? AND p.connection_id = ? AND r.access_state = 'accessible' AND r.excluded_by_user = 0`,
    payload.pullRequestId,
    conn.id,
  );
  if (pr === undefined) return 'succeeded';
  const ref: PullRequestRef = {
    repo: {
      externalRepositoryId: pr.repo_ext,
      fullName: pr.full_name,
      ...(pr.default_branch ? { defaultBranch: pr.default_branch } : {}),
    },
    number: pr.number,
    externalPullRequestId: pr.external_id,
  };
  const partials: string[] = [];
  // A pull request someone else opened, found through the viewer's review contributions: no commit list, and only the
  // viewer's own reviews and review comments are kept (third parties' activity is not collected).
  const reviewedOnly = pr.stream === REVIEWED_STREAM;
  const mine = (who: { externalUserId?: string | undefined }): boolean =>
    who.externalUserId !== undefined && who.externalUserId === conn.externalAccountId;
  const shas =
    adapter.listPullRequestCommits && !reviewedOnly ? await collect(adapter.listPullRequestCommits(ref, {}, signal)) : null;
  const reviews = adapter.listReviews ? await collect(adapter.listReviews(ref, signal)) : null;
  const comments = adapter.listReviewComments ? await collect(adapter.listReviewComments(ref, signal)) : null;
  // A merged pull request whose listing could not say when it merged: one read for its merge instant. Only pull
  // requests sync kept get here, so this never fans out over a shared repository's other pull requests.
  const lacksMergeDate = pr.state === 'merged' && !(pr.merged_at_status === 'available' && pr.merged_at !== null);
  const mergeInfo =
    adapter.getPullRequestMergeInfo !== undefined && lacksMergeDate ? await adapter.getPullRequestMergeInfo(ref, signal) : null;
  if (reviewedOnly) {
    if (reviews !== null) reviews.items = reviews.items.filter((r) => mine(r.reviewer));
    if (comments !== null) comments.items = comments.items.filter((c) => mine(c.author));
  }
  store.tx(() => {
    if (mergeInfo !== null) storeMergeInfo(ctx, pr, mergeInfo);
    if (shas !== null) {
      if (shas.partial !== null) partials.push(`commits:${shas.partial}`);
      else store.run('DELETE FROM pr_commit WHERE pull_request_id = ?', pr.id);
      const listed = new Set(shas.items);
      for (const s of listed) {
        store.run('INSERT INTO pr_commit (pull_request_id, sha) VALUES (?, ?) ON CONFLICT DO NOTHING', pr.id, s);
      }
      // A listing without a commit count (Bitbucket) gets it from the complete commit list, refreshed on every later
      // pr.details; a count the listing supplied is never replaced, and a partial list is not a count.
      if (shas.partial === null) {
        store.run(
          `UPDATE pull_request SET commit_count_status = 'available', commit_count_reason = NULL, commit_count = ?,
             source_json = json_set(source_json, '$.${COUNT_FROM_KEY}', '${COUNT_FROM_COMMITS}')
           WHERE id = ? AND (commit_count_status <> 'available' OR json_extract(source_json, '$.${COUNT_FROM_KEY}') = '${COUNT_FROM_COMMITS}')`,
          listed.size,
          pr.id,
        );
      }
    }
    if (reviews !== null) {
      if (reviews.partial !== null) partials.push(`reviews:${reviews.partial}`);
      storeReviews(ctx, pr, reviews.items, reviews.partial === null);
    }
    if (comments !== null) {
      if (comments.partial !== null) partials.push(`review_comments:${comments.partial}`);
      storeComments(ctx, pr, comments.items, comments.partial === null);
    }
  });
  if (partials.length === 0) return 'succeeded';
  recordIssue(
    store,
    {
      connectionId: conn.id,
      repositoryId: null,
      runId: ctx.runId,
      stream: 'pr_details',
      code: 'partial_listing',
      detail: { pullRequest: pr.number, reason: partials.join(',') },
    },
    ctx.now(),
  );
  return 'partial';
}

