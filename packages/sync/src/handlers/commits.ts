// repo.commits: per-branch frontier walks, reachability, observation pass and attribution (§12.4).
import { normalizeEmail, type Availability } from '@odw/domain';
import { isProviderFailure, type BranchDTO, type CommitDTO, type Cursor, type RepoRef } from '@odw/provider-sdk';
import { parseCommitMessage } from '../message.js';
import {
  getCheckpoint,
  id,
  recordIssue,
  resolveIssues,
  sensitiveSettings,
  upsertCheckpoint,
  type Store,
} from '../store.js';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';
import { Frontier, type RowSource, type TraversalOptions, type WalkRow } from '../walk/traversal.js';
import { developerTimeZone, primarySource, upsertCoverageItem } from '../store.js';
import type { HandlerContext, HandlerResult } from './context.js';
import { shasMissingStats, statsBatches } from './stats.js';

export const DEFAULT_BOUNDARY_K = 100;

interface RepoRow {
  id: string;
  full_name: string;
  external_repository_id: string;
  default_branch: string | null;
  source_json: string;
}

class DbRows implements RowSource {
  constructor(
    private readonly store: Store,
    private readonly repoId: string,
  ) {}
  get(sha: string): WalkRow | undefined {
    const r = this.store.get<{
      parents_json: string;
      committer_date: string | null;
      closed: number;
      old_run: number | null;
      is_boundary: number;
    }>(
      'SELECT parents_json, committer_date, closed, old_run, is_boundary FROM repo_seen_sha WHERE repository_id = ? AND sha = ?',
      this.repoId,
      sha,
    );
    if (r === undefined) return undefined;
    return {
      parents: JSON.parse(r.parents_json) as string[],
      committerDate: r.committer_date,
      closed: r.closed === 1,
      oldRun: r.old_run,
      isBoundary: r.is_boundary === 1,
    };
  }
}

/**
 * The stored rows with every walk state cleared, so a `Frontier` over them labels the rows a from-scratch walk of one
 * tip would label, whatever earlier walks closed or how deep they went.
 */
class OpenRows implements RowSource {
  constructor(private readonly rows: RowSource) {}
  get(sha: string): WalkRow | undefined {
    const r = this.rows.get(sha);
    return r === undefined ? undefined : { ...r, closed: false, oldRun: null, isBoundary: false };
  }
}

/**
 * The default branch's own window (§12.4 step 5): the SHAs a from-scratch walk of the default tip alone labels, its
 * boundary rows included, over the stored rows. Stored rows below that window (kept by an earlier, deeper walk of
 * another branch, or fetched on a page that straddles the boundary) are not followed, so the result does not depend
 * on the order or schedule of earlier runs (§17.1 K12).
 */
function defaultWindow(store: Store, repoId: string, defaultTip: string, opts: TraversalOptions): Set<string> {
  return new Set(new Frontier(new OpenRows(new DbRows(store, repoId)), defaultTip, opts).traversed());
}

function avail<T>(a: Availability<T> | undefined): T | null {
  return a !== undefined && a.status === 'available' ? a.value : null;
}

function statusOf(a: Availability<unknown> | undefined): [string, string | null] {
  if (a === undefined) return ['not_collected', null];
  if (a.status === 'unavailable') return ['unavailable', a.reason];
  if (a.status === 'not_collected') return ['not_collected', a.reason ?? null];
  return ['available', null];
}

function authorEmail(c: CommitDTO): string | null {
  return c.author.email === undefined ? null : normalizeEmail(c.author.email) || null;
}

/** Commits stored as rows; the per-page transaction never touches closed/old_run/is_boundary. */
function storePage(ctx: HandlerContext, repoId: string, page: CommitDTO[]): void {
  for (const c of page) {
    ctx.store.run(
      `INSERT INTO repo_seen_sha (repository_id, sha, parents_json, author_user_id, author_email_norm, author_date, committer_date, seen_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository_id, sha) DO UPDATE SET seen_run_id = excluded.seen_run_id`,
      repoId,
      c.sha,
      JSON.stringify(c.parentShas),
      c.author.externalUserId ?? null,
      authorEmail(c),
      avail(c.authorDate),
      avail(c.committerDate),
      ctx.runId,
    );
  }
}

interface WalkResult {
  complete: boolean;
}

async function walkBranch(
  ctx: HandlerContext,
  repo: RepoRow,
  ref: RepoRef,
  branch: BranchDTO,
  oldBefore: string,
): Promise<WalkResult> {
  const { store, conn } = ctx;
  const stream = `commits@${branch.name}`;
  const queryHash = `graph:${branch.tipSha}`;
  const cp = getCheckpoint(store, conn.id, repo.id, stream);
  const frontier = new Frontier(new DbRows(store, repo.id), branch.tipSha, {
    oldBefore,
    boundaryK: ctx.boundaryK,
  });
  // The stored cursor is the provider's opaque cursor, valid only for the same tip (query hash).
  let cursor = cp !== undefined && cp.queryHash === queryHash && cp.cursor !== null ? (cp.cursor as Cursor) : undefined;
  const key = { connectionId: conn.id, repositoryId: repo.id, stream };
  const now = ctx.now();
  if (!frontier.done) {
    for (let restart = 0; restart < 2 && !frontier.done; restart++) {
      try {
        for await (const page of ctx.adapter.listCommits(
          ref,
          {
            // CommitQuery.ref is a branch name; the walk tip SHA stays in queryHash.
            ref: branch.name,
            fields: 'graph',
            ...(cursor !== undefined ? { cursor } : {}),
          },
          ctx.signal,
        )) {
          store.tx(() => {
            storePage(ctx, repo.id, page.items);
            upsertCheckpoint(
              store,
              key,
              {
                queryHash,
                cursor: page.next ?? null,
                status: 'in_progress',
                rangeStart: oldBefore,
              },
              ctx.now(),
            );
          });
          frontier.arrive(page.items.map((c) => c.sha));
          if (frontier.done) break;
        }
        break;
      } catch (e) {
        // A stale resume cursor: restart the walk from the tip once.
        if (cursor !== undefined && isProviderFailure(e) && e.error.kind === 'InvalidResponse') {
          cursor = undefined;
          continue;
        }
        throw e;
      }
    }
  }
  if (!frontier.done) {
    for (const [sha, children] of frontier.abandonPending()) {
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream,
          code: 'missing_parent',
          detail: { sha, children: children.length },
        },
        now,
      );
    }
  }
  store.tx(() => {
    for (const c of frontier.completion()) {
      store.run(
        'UPDATE repo_seen_sha SET closed = 1, old_run = ?, is_boundary = ? WHERE repository_id = ? AND sha = ?',
        c.oldRun,
        c.isBoundary ? 1 : 0,
        repo.id,
        c.sha,
      );
    }
    upsertCheckpoint(
      store,
      key,
      {
        queryHash,
        cursor: null,
        status: 'idle',
        lastTipSha: branch.tipSha,
        lastCompletedAt: ctx.now(),
        rangeStart: oldBefore,
      },
      ctx.now(),
    );
  });
  return { complete: true };
}

function closure(store: Store, repoId: string, tips: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...tips];
  while (stack.length > 0) {
    const sha = stack.pop() as string;
    if (seen.has(sha)) continue;
    const r = store.get<{ parents_json: string }>(
      'SELECT parents_json FROM repo_seen_sha WHERE repository_id = ? AND sha = ?',
      repoId,
      sha,
    );
    if (r === undefined) continue;
    seen.add(sha);
    for (const p of JSON.parse(r.parents_json) as string[]) stack.push(p);
  }
  return seen;
}

/**
 * Sets `reachable` and `on_default_branch` from the recorded tips (§12.4 step 5). `reachable` follows every stored
 * row; `on_default_branch` is the default branch's own window. Only a complete run (the branch listing paged to its
 * end) may clear them; an incomplete one only sets flags on rows it reaches.
 */
function recomputeReachability(
  store: Store,
  repoId: string,
  tips: string[],
  defaultTip: string | undefined,
  complete: boolean,
  opts: TraversalOptions,
): void {
  const reach = closure(store, repoId, tips);
  const onDefault = defaultTip === undefined ? new Set<string>() : defaultWindow(store, repoId, defaultTip, opts);
  store.tx(() => {
    for (const r of store.all<{ sha: string }>('SELECT sha FROM repo_seen_sha WHERE repository_id = ?', repoId)) {
      const reachable = reach.has(r.sha);
      const def = onDefault.has(r.sha);
      if (complete) {
        store.run(
          'UPDATE repo_seen_sha SET reachable = ?, on_default_branch = ? WHERE repository_id = ? AND sha = ?',
          reachable ? 1 : 0,
          def ? 1 : 0,
          repoId,
          r.sha,
        );
      } else if (reachable || def) {
        store.run(
          `UPDATE repo_seen_sha SET reachable = CASE WHEN ? THEN 1 ELSE reachable END,
             on_default_branch = CASE WHEN ? THEN 1 ELSE on_default_branch END WHERE repository_id = ? AND sha = ?`,
          reachable ? 1 : 0,
          def ? 1 : 0,
          repoId,
          r.sha,
        );
      }
    }
  });
}

/** SHAs of reachable rows authored by a non-rejected alias of the developer that have no observation yet. */
function wantedShas(ctx: HandlerContext, repoId: string): Set<string> {
  const rows = ctx.store.all<{ sha: string }>(
    `SELECT s.sha FROM repo_seen_sha s
     WHERE s.repository_id = ? AND s.reachable = 1
       AND NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.connection_id = ? AND o.repository_id = s.repository_id AND o.sha = s.sha)
       AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = ? AND a.status <> 'rejected' AND (
             (a.kind = 'provider_account' AND a.provider = ? AND a.instance_base_url = ? AND a.external_user_id = s.author_user_id)
          OR (a.kind = 'email' AND a.email_norm = s.author_email_norm)))`,
    repoId,
    ctx.conn.id,
    ctx.conn.developerId,
    ctx.conn.provider,
    ctx.conn.instanceBaseUrl,
  );
  return new Set(rows.map((r) => r.sha));
}

function insertObservation(ctx: HandlerContext, repoId: string, c: CommitDTO): void {
  const { store } = ctx;
  const keepMessage = sensitiveSettings(store).commitMessage === 'store' && c.message !== null;
  const parsed = c.message === null ? null : parseCommitMessage(c.message);
  const [adS, adR] = statusOf(c.authorDate);
  const [cdS, cdR] = statusOf(c.committerDate);
  const [lS, lR] = statusOf(c.stats?.additions);
  const [fS, fR] = statusOf(c.stats?.changedFiles);
  const [vS, vR] = statusOf(c.verification);
  const additions = avail(c.stats?.additions);
  const deletions = avail(c.stats?.deletions);
  const files = avail(c.stats?.changedFiles);
  const linesOk = lS === 'available' && additions !== null && deletions !== null;
  const verification = avail(c.verification);
  store.run(
    `INSERT INTO commit_observation (id, connection_id, repository_id, sha, author_name, author_email_norm, author_user_id, author_login,
       author_display_name, committer_user_id, committer_email_norm, author_date_status, author_date_reason, author_date, author_date_raw,
       author_tz_offset_status, committer_date_status, committer_date_reason, committer_date, provider_date, provider_date_kind,
       parent_shas_json, message_mode, message_text, message_len, conventional_type, co_authors_status, co_authors_json,
       lines_status, lines_reason, additions, deletions, files_status, files_reason, changed_files,
       verification_status, verification_reason, verified, verified_reason, source_json, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_collected', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    id(ctx.nowMs()),
    ctx.conn.id,
    repoId,
    c.sha,
    c.author.displayName ?? null,
    authorEmail(c),
    c.author.externalUserId ?? null,
    c.author.username ?? null,
    c.author.displayName ?? null,
    c.committer?.externalUserId ?? null,
    c.committer?.email === undefined ? null : normalizeEmail(c.committer.email) || null,
    adS,
    adR,
    avail(c.authorDate),
    c.authorDateRaw ?? null,
    cdS,
    cdR,
    avail(c.committerDate),
    c.providerDate,
    c.providerDateKind,
    JSON.stringify(c.parentShas),
    keepMessage ? 'stored' : 'not_collected',
    keepMessage ? c.message : null,
    parsed?.length ?? 0,
    parsed?.conventionalType ?? null,
    parsed === null ? 'not_collected' : 'available',
    parsed === null ? null : JSON.stringify(parsed.coAuthors),
    linesOk ? 'available' : lS === 'available' ? 'unavailable' : lS,
    linesOk ? null : lS === 'available' ? 'incomplete' : lR,
    linesOk ? additions : null,
    linesOk ? deletions : null,
    fS,
    fR,
    files,
    vS,
    vR,
    verification === null ? null : verification.verified ? 1 : 0,
    verification?.reason ?? null,
    JSON.stringify({ fields: 'full' }),
    ctx.now(),
  );
  const authorDate = avail(c.authorDate);
  const committerDate = avail(c.committerDate);
  store.run(
    `INSERT INTO canonical_commit (sha, is_merge, activity_at, activity_at_kind, stats_lines_status, stats_additions, stats_deletions,
       stats_files_status, stats_changed_files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    c.sha,
    c.parentShas.length > 1 ? 1 : 0,
    authorDate ?? committerDate ?? c.providerDate,
    authorDate !== null ? 'author' : committerDate !== null ? 'committer' : c.providerDateKind,
    linesOk ? 'available' : 'not_collected',
    linesOk ? additions : null,
    linesOk ? deletions : null,
    files !== null ? 'available' : 'not_collected',
    files,
  );
}

function recomputeAttribution(ctx: HandlerContext, repoId: string): void {
  const { store, conn } = ctx;
  const obs = store.all<{ sha: string; path: string | null }>(
    `SELECT o.sha, (SELECT CASE WHEN a.kind = 'provider_account' THEN 'provider_account' ELSE 'email' END FROM identity_alias a
        WHERE a.developer_id = ? AND a.status = 'confirmed' AND (
          (a.kind = 'provider_account' AND a.provider = ? AND a.instance_base_url = ? AND a.external_user_id = o.author_user_id)
          OR (a.kind = 'email' AND a.email_norm = o.author_email_norm))
        ORDER BY a.kind DESC LIMIT 1) AS path
     FROM commit_observation o WHERE o.connection_id = ? AND o.repository_id = ?`,
    conn.developerId,
    conn.provider,
    conn.instanceBaseUrl,
    conn.id,
    repoId,
  );
  store.tx(() => {
    for (const o of obs) {
      if (o.path === null) {
        store.run(
          "DELETE FROM commit_attribution WHERE developer_id = ? AND sha = ? AND attribution_path <> 'manual'",
          conn.developerId,
          o.sha,
        );
      } else {
        store.run(
          `INSERT INTO commit_attribution (developer_id, sha, attribution_path, computed_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (developer_id, sha) DO UPDATE SET attribution_path = excluded.attribution_path, computed_at = excluded.computed_at
           WHERE commit_attribution.attribution_path <> 'manual'`,
          conn.developerId,
          o.sha,
          o.path,
          ctx.now(),
        );
      }
    }
  });
}

function markLost(ctx: HandlerContext, repo: RepoRow): void {
  const { store, conn } = ctx;
  const now = ctx.now();
  store.tx(() => {
    store.run("UPDATE repository SET access_state = 'lost' WHERE id = ?", repo.id);
    recordIssue(
      store,
      {
        connectionId: conn.id,
        repositoryId: repo.id,
        runId: ctx.runId,
        stream: 'repository',
        code: 'access_lost',
      },
      now,
    );
    upsertCoverageItem(
      store,
      {
        connectionId: conn.id,
        fullName: repo.full_name,
        externalRepositoryId: repo.external_repository_id,
        source: primarySource(repo.source_json),
        status: 'unreachable',
        reason: 'not_found_or_no_access',
      },
      now,
    );
  });
}

export async function repoCommits(ctx: HandlerContext, payload: { repositoryId: string }): Promise<HandlerResult> {
  const { store, conn } = ctx;
  const repo = store.get<RepoRow>(
    "SELECT id, full_name, external_repository_id, default_branch, source_json FROM repository WHERE id = ? AND connection_id = ? AND access_state = 'accessible'",
    payload.repositoryId,
    conn.id,
  );
  if (repo === undefined) return 'succeeded';
  const ref: RepoRef = {
    externalRepositoryId: repo.external_repository_id,
    fullName: repo.full_name,
    ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
  };
  const rangeStart =
    getCheckpoint(store, conn.id, repo.id, 'commits')?.rangeStart ??
    initialRangeStart(ctx.clockNow(), developerTimeZone(store, conn.developerId));
  const oldBefore = addMs(rangeStart, -30 * MS_PER_DAY);
  let result: HandlerResult = 'succeeded';
  try {
    if (ctx.adapter.listBranches === undefined) {
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream: 'commits',
          code: 'branches_unavailable',
        },
        ctx.now(),
      );
      return 'partial';
    }
    const branches: BranchDTO[] = [];
    let listingComplete = true;
    for await (const page of ctx.adapter.listBranches(ref, {}, ctx.signal)) {
      branches.push(...page.items);
      if (page.partial !== undefined) {
        listingComplete = false;
        recordIssue(
          store,
          {
            connectionId: conn.id,
            repositoryId: repo.id,
            runId: ctx.runId,
            stream: 'branches',
            code: 'partial_listing',
            detail: { reason: page.partial.reason },
          },
          ctx.now(),
        );
      }
    }
    if (!listingComplete) result = 'partial';
    branches.sort((a, b) =>
      a.name === repo.default_branch ? -1 : b.name === repo.default_branch ? 1 : a.name.localeCompare(b.name),
    );
    for (const b of branches) await walkBranch(ctx, repo, ref, b, oldBefore);
    const defaultTip = branches.find((b) => b.name === repo.default_branch)?.tipSha;
    recomputeReachability(
      store,
      repo.id,
      branches.map((b) => b.tipSha),
      defaultTip,
      listingComplete,
      { oldBefore, boundaryK: ctx.boundaryK },
    );
    if (listingComplete) {
      resolveIssues(
        store,
        { connectionId: conn.id, repositoryId: repo.id, stream: 'branches', codes: ['partial_listing'] },
        ctx.now(),
      );
    }
    const wanted = wantedShas(ctx, repo.id);
    for (const b of branches) {
      if (wanted.size === 0) break;
      for await (const page of ctx.adapter.listCommits(ref, { ref: b.name, fields: 'full' }, ctx.signal)) {
        store.tx(() => {
          for (const c of page.items) {
            if (!wanted.has(c.sha)) continue;
            insertObservation(ctx, repo.id, c);
            wanted.delete(c.sha);
          }
        });
        if (wanted.size === 0) break;
      }
    }
    if (wanted.size > 0) {
      result = 'partial';
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream: 'observations',
          code: 'observation_unavailable',
          detail: { count: wanted.size },
        },
        ctx.now(),
      );
    }
    recomputeAttribution(ctx, repo.id);
    if (ctx.adapter.getCommitStats !== undefined && conn.developerId !== null) {
      for (const b of statsBatches(shasMissingStats(store, conn.id, conn.developerId, repo.id))) {
        ctx.enqueue({ type: 'commit.stats', payload: { repositoryId: repo.id, batch: b.batch, shas: b.shas } });
      }
    }
    upsertCheckpoint(
      store,
      { connectionId: conn.id, repositoryId: repo.id, stream: 'commits' },
      {
        queryHash: 'commits',
        status: 'idle',
        lastCompletedAt: ctx.now(),
        highWatermark: ctx.now(),
        rangeStart,
      },
      ctx.now(),
    );
    resolveIssues(
      store,
      {
        connectionId: conn.id,
        repositoryId: repo.id,
        stream: 'repository',
        codes: ['access_lost'],
      },
      ctx.now(),
    );
  } catch (e) {
    if (isProviderFailure(e) && e.error.kind === 'NotFound' && e.error.resource === 'repository') {
      markLost(ctx, repo);
      return 'partial';
    }
    throw e;
  }
  return result;
}
