// prs and pr.details: the viewer's pull requests, then per pull request its commits, reviews and review comments
// (§12.4 "PRs and reviews"). The prs job also walks pull requests opened by others that the viewer reviewed (review
// contributions, §3.9), when the adapter lists them; for those only the viewer's own reviews and review comments are
// kept, and no commit list is read. Titles follow the prTitle setting (§11.4); bodies are never requested.
import { createHash } from 'node:crypto';
import { normalizeEmail, toSensitiveText, type Availability, type InstantUtc } from '@odw/domain';
import {
  isProviderFailure,
  isRetryableProviderError,
  type Cursor,
  type PullRequestDTO,
  type PullRequestQuery,
  type PullRequestRef,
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
 * source when the reviewed walk sees it again, so pr.details keeps reading it in full.
 */
function upsertPullRequest(ctx: HandlerContext, repositoryId: string, pr: PullRequestDTO, stream: string = STREAM): string {
  const { store, conn } = ctx;
  const [mergedS, mergedR] = statusOf(pr.mergedAt);
  const merged = value(pr.mergedAt);
  store.run(
    `INSERT INTO canonical_pull_request (id, provider, instance_base_url, external_repository_id, number, state, created_at,
       merged_at_status, merged_at_reason, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider, instance_base_url, external_repository_id, number) DO UPDATE SET state = excluded.state,
       created_at = excluded.created_at, merged_at_status = excluded.merged_at_status,
       merged_at_reason = excluded.merged_at_reason, merged_at = excluded.merged_at`,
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
  const [countS, countR] = statusOf(pr.commitCount);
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
       closed_at = excluded.closed_at, commit_count_status = excluded.commit_count_status,
       commit_count_reason = excluded.commit_count_reason, commit_count = excluded.commit_count,
       merged_at_status = excluded.merged_at_status, merged_at_reason = excluded.merged_at_reason,
       merged_at = excluded.merged_at, merged_at_method = excluded.merged_at_method, title_mode = excluded.title_mode,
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
    value(pr.commitCount),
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

/**
 * prs: the initial walk reads newest-created first down to rangeStart; later walks read newest-updated first down to
 * the high watermark minus the overlap. A page's rows and the resume cursor commit in one transaction.
 */
export async function pullRequests(ctx: HandlerContext): Promise<HandlerResult> {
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
  repo_ext: string;
  full_name: string;
  default_branch: string | null;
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

/** pr.details: replaces a pull request's commit list, reviews and review comments with what the provider lists now. */
export async function pullRequestDetails(ctx: HandlerContext, payload: { pullRequestId: string }): Promise<HandlerResult> {
  const { store, conn, adapter, signal } = ctx;
  const pr = store.get<PrRow>(
    `SELECT p.id, p.number, json_extract(p.source_json, '$.stream') AS stream, p.external_id, p.canonical_pull_request_id,
       r.external_repository_id AS repo_ext, r.full_name, r.default_branch FROM pull_request p JOIN repository r ON r.id = p.repository_id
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
  if (reviewedOnly) {
    if (reviews !== null) reviews.items = reviews.items.filter((r) => mine(r.reviewer));
    if (comments !== null) comments.items = comments.items.filter((c) => mine(c.author));
  }
  store.tx(() => {
    if (shas !== null) {
      if (shas.partial !== null) partials.push(`commits:${shas.partial}`);
      else store.run('DELETE FROM pr_commit WHERE pull_request_id = ?', pr.id);
      for (const s of new Set(shas.items)) {
        store.run('INSERT INTO pr_commit (pull_request_id, sha) VALUES (?, ?) ON CONFLICT DO NOTHING', pr.id, s);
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

