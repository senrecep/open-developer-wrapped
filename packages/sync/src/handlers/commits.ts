// repo.commits: per-branch frontier walks, reachability, observation pass and attribution (§12.4).
import { normalizeEmail, type Availability } from '@odw/domain';
import { isProviderFailure, type BranchDTO, type CommitDTO, type Cursor, type RepoRef } from '@odw/provider-sdk';
import { messageColumns, verificationColumns } from '../commit-detail.js';
import { writeObservation, type Facet } from '../observation.js';
import {
  getCheckpoint,
  id,
  recordIssue,
  resolveIssues,
  upsertCheckpoint,
  type Store,
} from '../store.js';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';
import { Frontier, type RowSource, type TraversalOptions, type WalkRow } from '../walk/traversal.js';
import { developerTimeZone, primarySource, upsertCoverageItem } from '../store.js';
import { recomputeAttributionAll } from './attribution.js';
import type { HandlerContext, HandlerResult } from './context.js';
import { detailBatches, shasMissingDetail } from './detail.js';
import { shasMissingStats, statsBatches, statsGate } from './stats.js';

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
      provider_date: string | null;
      closed: number;
      old_run: number | null;
      is_boundary: number;
    }>(
      'SELECT parents_json, committer_date, provider_date, closed, old_run, is_boundary FROM repo_seen_sha WHERE repository_id = ? AND sha = ?',
      this.repoId,
      sha,
    );
    if (r === undefined) return undefined;
    return {
      parents: JSON.parse(r.parents_json) as string[],
      // The walk date: the committer date, else the provider's own date (Bitbucket has no committer date).
      committerDate: r.committer_date ?? r.provider_date,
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
      `INSERT INTO repo_seen_sha (repository_id, sha, parents_json, author_user_id, author_email_norm, author_date, committer_date,
                                  provider_date, provider_date_kind, seen_run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository_id, sha) DO UPDATE SET seen_run_id = excluded.seen_run_id`,
      repoId,
      c.sha,
      JSON.stringify(c.parentShas),
      c.author.externalUserId ?? null,
      authorEmail(c),
      avail(c.authorDate),
      avail(c.committerDate),
      c.providerDate,
      c.providerDateKind,
      ctx.runId,
    );
  }
}

interface WalkResult {
  complete: boolean;
}

type WalkMode = 'default' | 'excluded' | 'include_only';

/** The default branch as listed in this run, and whether its walk completed in this run (§12.4 step 3, rev4). */
interface WalkOptions {
  /** Set when the provider honours `CommitQuery.exclude` and this is a non-default branch. */
  exclude?: { name: string; tipSha: string };
  mainComplete: boolean;
}

/** `walk_not_converging` limits (§12.4 "Why this terminates", §17.1 K12). */
export const RESTART_LIMIT = 3;
export const INCOMPLETE_RUN_LIMIT = 5;
/** A commit date later than now + this raises `future_dated_commit` (§12.4 checkpoint rules). */
const FUTURE_SLACK_MS = MS_PER_DAY;

/**
 * Provider errors after which the job is retried within the same run (the engine backs off and resumes); any other
 * error, or a walk that ends deferred, leaves the run with this branch incomplete.
 */
function retriedWithinRun(e: unknown): boolean {
  if (!isProviderFailure(e)) return true;
  const err = e.error;
  return err.kind === 'Transient' || err.kind === 'RateLimited' || (err.kind === 'AuthExpired' && err.refreshable);
}

function dateValues(c: CommitDTO): string[] {
  const out: string[] = [];
  const a = avail(c.authorDate);
  const d = avail(c.committerDate);
  if (a !== null) out.push(a);
  if (d !== null) out.push(d);
  return out;
}

/**
 * Tracks the largest commit date seen on the branch (diagnostics only) and raises `future_dated_commit` for a date
 * later than now + 1 day. The commit itself is stored like any other.
 */
function observeDates(ctx: HandlerContext, repoId: string, page: CommitDTO[], maxSeen: string | null): string | null {
  let max = maxSeen;
  const limit = ctx.nowMs() + FUTURE_SLACK_MS;
  for (const c of page) {
    for (const date of dateValues(c)) {
      const ms = Date.parse(date);
      if (Number.isNaN(ms)) continue;
      if (max === null || ms > Date.parse(max)) max = date;
      if (ms > limit) {
        recordIssue(
          ctx.store,
          {
            connectionId: ctx.conn.id,
            repositoryId: repoId,
            runId: ctx.runId,
            stream: 'commits',
            code: 'future_dated_commit',
            detail: { sha: c.sha.slice(0, 12), date },
          },
          ctx.now(),
        );
      }
    }
  }
  return max;
}

/**
 * One branch walk (§12.4 steps 1-3). A stream that ends with M ≠ ∅ is handled in the order of step 3: a resumed
 * stream restarts from the tip (a restart); a cursor-less excluded stream is re-walked once with the branch only
 * (`include_only`, recorded on the checkpoint so an interrupted re-walk resumes as the re-walk), and only after the
 * default branch's walk completed in this run; a cursor-less stream without `exclude` raises `missing_parent`.
 */
async function walkBranch(
  ctx: HandlerContext,
  repo: RepoRow,
  ref: RepoRef,
  branch: BranchDTO,
  oldBefore: string,
  opts: WalkOptions,
): Promise<WalkResult> {
  const { store, conn } = ctx;
  const stream = `commits@${branch.name}`;
  const key = { connectionId: conn.id, repositoryId: repo.id, stream };
  const exclude = opts.exclude;
  const hashOf = (m: WalkMode): string =>
    m === 'excluded' && exclude !== undefined
      ? `graph:${branch.tipSha}:exclude:${exclude.tipSha}`
      : m === 'include_only'
        ? `graph:${branch.tipSha}:include_only`
        : `graph:${branch.tipSha}`;
  const cp = getCheckpoint(store, conn.id, repo.id, stream);
  let mode: WalkMode = exclude === undefined ? 'default' : 'excluded';
  if (exclude !== undefined && cp?.walkMode === 'include_only' && cp.queryHash === hashOf('include_only')) {
    mode = 'include_only';
  }
  const frontier = new Frontier(new DbRows(store, repo.id), branch.tipSha, {
    oldBefore,
    boundaryK: ctx.boundaryK,
  });
  // The stored cursor is the provider's opaque cursor, valid only for the same query (tip, mode, excluded tip).
  let cursor = cp !== undefined && cp.queryHash === hashOf(mode) && cp.cursor !== null ? (cp.cursor as Cursor) : undefined;
  let restarts = cp?.restartCount ?? 0;
  let maxSeen = cp?.maxObservedDate ?? null;
  const now = ctx.now();

  const notConverging = (incompleteRuns: number): void => {
    if (restarts < RESTART_LIMIT && incompleteRuns < INCOMPLETE_RUN_LIMIT) return;
    recordIssue(
      store,
      {
        connectionId: conn.id,
        repositoryId: repo.id,
        runId: ctx.runId,
        stream,
        code: 'walk_not_converging',
        detail: { restarts, incompleteRuns },
      },
      ctx.now(),
    );
  };
  const restart = (): void => {
    cursor = undefined;
    restarts++;
    store.tx(() => {
      const after = upsertCheckpoint(
        store,
        key,
        { queryHash: hashOf(mode), cursor: null, status: 'in_progress', walkMode: mode, restartCount: restarts, rangeStart: oldBefore },
        ctx.now(),
      );
      notConverging(after.incompleteRuns);
    });
  };

  let complete = false;
  let failure: unknown = null;
  try {
    while (!frontier.done) {
      const resumed = cursor !== undefined;
      try {
        for await (const page of ctx.adapter.listCommits(
          ref,
          {
            // CommitQuery.ref is a branch name; the walk tip SHA stays in queryHash.
            ref: branch.name,
            fields: 'graph',
            ...(mode === 'excluded' && exclude !== undefined ? { exclude: [exclude.name] } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
          },
          ctx.signal,
        )) {
          store.tx(() => {
            storePage(ctx, repo.id, page.items);
            maxSeen = observeDates(ctx, repo.id, page.items, maxSeen);
            upsertCheckpoint(
              store,
              key,
              {
                queryHash: hashOf(mode),
                cursor: page.next ?? null,
                status: 'in_progress',
                walkMode: mode,
                rangeStart: oldBefore,
                ...(maxSeen !== null ? { maxObservedDate: maxSeen } : {}),
              },
              ctx.now(),
            );
          });
          frontier.arrive(page.items.map((c) => c.sha));
          if (frontier.done) break;
        }
      } catch (e) {
        // A stale resume cursor: the walk restarts from the tip.
        if (resumed && isProviderFailure(e) && e.error.kind === 'InvalidResponse') {
          restart();
          continue;
        }
        throw e;
      }
      if (frontier.done) break;
      // The stream ended with M ≠ ∅.
      if (resumed) {
        restart();
        continue;
      }
      if (mode === 'excluded') {
        // Main's unstored history is not re-streamed per branch: wait for a run in which main's walk completed.
        if (!opts.mainComplete) return { complete: false };
        mode = 'include_only';
        upsertCheckpoint(
          store,
          key,
          { queryHash: hashOf(mode), cursor: null, status: 'in_progress', walkMode: mode, rangeStart: oldBefore },
          ctx.now(),
        );
        continue;
      }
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
          queryHash: hashOf(mode),
          cursor: null,
          status: 'idle',
          walkMode: mode,
          lastTipSha: branch.tipSha,
          lastCompletedAt: ctx.now(),
          rangeStart: oldBefore,
          restartCount: 0,
          incompleteRuns: 0,
          ...(maxSeen !== null ? { maxObservedDate: maxSeen } : {}),
        },
        ctx.now(),
      );
      resolveIssues(store, { connectionId: conn.id, repositoryId: repo.id, stream, codes: ['walk_not_converging'] }, ctx.now());
    });
    complete = true;
    return { complete: true };
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    // A run that leaves this walk incomplete (deferred, or failed for good) counts towards `walk_not_converging`.
    // An abort (stop or cancel) and an error the engine retries within the same run do not end the run.
    if (!complete && !ctx.signal.aborted && (failure === null || !retriedWithinRun(failure))) {
      store.tx(() => {
        const before = getCheckpoint(store, conn.id, repo.id, stream);
        const after = upsertCheckpoint(
          store,
          key,
          {
            queryHash: before?.queryHash ?? hashOf(mode),
            incompleteRuns: (before?.incompleteRuns ?? 0) + 1,
            rangeStart: oldBefore,
          },
          ctx.now(),
        );
        notConverging(after.incompleteRuns);
      });
    }
  }
}

/** Drops the per-branch checkpoints (and their open walk issues) of branches a complete listing no longer has. */
function dropStaleBranchCheckpoints(ctx: HandlerContext, repoId: string, listed: ReadonlySet<string>): void {
  const { store, conn } = ctx;
  store.tx(() => {
    for (const r of store.all<{ id: string; stream: string }>(
      'SELECT id, stream FROM sync_checkpoint WHERE connection_id = ? AND repository_id = ?',
      conn.id,
      repoId,
    )) {
      if (!r.stream.startsWith('commits@')) continue;
      if (listed.has(r.stream.slice('commits@'.length))) continue;
      store.run('DELETE FROM sync_checkpoint WHERE id = ?', r.id);
      resolveIssues(
        store,
        { connectionId: conn.id, repositoryId: repoId, stream: r.stream, codes: ['walk_not_converging', 'missing_parent'] },
        ctx.now(),
      );
    }
  });
}

/** True when the connection's stored capabilities say the adapter honours `CommitQuery.exclude`. */
function branchExcludeSupported(ctx: HandlerContext): boolean {
  const row = ctx.store.get<{ capabilities_json: string | null }>(
    'SELECT capabilities_json FROM provider_connection WHERE id = ?',
    ctx.conn.id,
  );
  if (row?.capabilities_json == null) return false;
  const caps = JSON.parse(row.capabilities_json) as { semantics?: { branchExclude?: unknown } };
  return caps.semantics?.branchExclude === true;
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

function facet<T>(a: Availability<T> | undefined): Facet & { value: T | null } {
  const [status, reason] = statusOf(a);
  return { status: status as Facet['status'], reason, value: avail(a) };
}

function insertObservation(ctx: HandlerContext, repoId: string, c: CommitDTO): void {
  const { store } = ctx;
  const { message, coAuthors } = messageColumns(store, c.message);
  const lines = facet(c.stats?.additions);
  const files = facet(c.stats?.changedFiles);
  const additions = avail(c.stats?.additions);
  const deletions = avail(c.stats?.deletions);
  const linesOk = lines.status === 'available' && additions !== null && deletions !== null;
  writeObservation(store, {
    id: id(ctx.nowMs()),
    connectionId: ctx.conn.id,
    repositoryId: repoId,
    sha: c.sha,
    authorName: c.author.displayName ?? null,
    authorEmailNorm: authorEmail(c),
    authorUserId: c.author.externalUserId ?? null,
    authorLogin: c.author.username ?? null,
    authorDisplayName: c.author.displayName ?? null,
    authorIsBot: c.author.isBot === undefined ? null : c.author.isBot ? 1 : 0,
    committerUserId: c.committer?.externalUserId ?? null,
    committerEmailNorm: c.committer?.email === undefined ? null : normalizeEmail(c.committer.email) || null,
    authorDate: facet(c.authorDate),
    authorDateRaw: c.authorDateRaw ?? null,
    committerDate: facet(c.committerDate),
    providerDate: c.providerDate,
    providerDateKind: c.providerDateKind,
    parentShas: c.parentShas,
    message,
    coAuthors,
    lines: {
      status: linesOk ? 'available' : lines.status === 'available' ? 'unavailable' : lines.status,
      reason: linesOk ? null : lines.status === 'available' ? 'incomplete' : lines.reason,
      additions: linesOk ? additions : null,
      deletions: linesOk ? deletions : null,
    },
    files: { status: files.status, reason: files.reason, changedFiles: files.value },
    verification: verificationColumns(c.verification),
    source: { fields: 'full' },
    fetchedAt: ctx.now(),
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
    // A complete listing drops the checkpoints of branches it no longer contains; an incomplete one drops nothing.
    if (listingComplete) dropStaleBranchCheckpoints(ctx, repo.id, new Set(branches.map((b) => b.name)));
    branches.sort((a, b) =>
      a.name === repo.default_branch ? -1 : b.name === repo.default_branch ? 1 : a.name.localeCompare(b.name),
    );
    const main = branches.find((b) => b.name === repo.default_branch);
    const excludeMain = main !== undefined && branchExcludeSupported(ctx);
    let mainComplete = false;
    let walksComplete = true;
    for (const b of branches) {
      const isMain = b === main;
      const walk = await walkBranch(ctx, repo, ref, b, oldBefore, {
        ...(excludeMain && !isMain ? { exclude: { name: main.name, tipSha: main.tipSha } } : {}),
        mainComplete,
      });
      if (isMain) mainComplete = walk.complete;
      if (!walk.complete) walksComplete = false;
    }
    if (!walksComplete) result = 'partial';
    // A repo run is complete only if the listing paged to its end and every listed branch's walk completed.
    recomputeReachability(
      store,
      repo.id,
      branches.map((b) => b.tipSha),
      main?.tipSha,
      listingComplete && walksComplete,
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
    recomputeAttributionAll(store, conn.developerId, ctx.now());
    const gate = statsGate(store, conn, ctx.adapter);
    if (gate.enabled && conn.developerId !== null) {
      for (const b of statsBatches(shasMissingStats(store, conn.id, conn.developerId, repo.id, gate.optIn))) {
        ctx.enqueue({ type: 'commit.stats', payload: { repositoryId: repo.id, batch: b.batch, shas: b.shas } });
      }
    }
    // Promoted observations of this repository still lacking their detail (independent of the stats gate).
    if (ctx.adapter.getCommitDetails !== undefined) {
      for (const b of detailBatches(shasMissingDetail(store, conn.id, repo.id))) {
        ctx.enqueue({ type: 'commit.detail', payload: { repositoryId: repo.id, batch: b.batch, shas: b.shas } });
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
      // §12.7: "Repo no longer accessible. Data kept." Losing access is repository state (lost + access_lost +
      // unreachable coverage), not a failed item, so the job and the run stay clean.
      markLost(ctx, repo);
      return 'succeeded';
    }
    throw e;
  }
  return result;
}
