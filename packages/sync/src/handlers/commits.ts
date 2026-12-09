// repo.commits: per-branch frontier walks, reachability, observation pass and attribution (§12.4).
import { isProviderFailure, type BranchDTO, type CommitDTO, type Cursor, type RepoRef } from '@odw/provider-sdk';
import {
  getCheckpoint,
  recordIssue,
  resolveIssues,
  upsertCheckpoint,
  type Store,
} from '../store.js';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';
import { Frontier, type RowSource, type TraversalOptions, type WalkRow } from '../walk/traversal.js';
import { chunks, developerTimeZone, primarySource, upsertCoverageItem, WRITE_CHUNK } from '../store.js';
import { recomputeAttributionAll } from './attribution.js';
import { PROMOTE_CHUNK, promoteSeenRow, type PromotableSeenRow } from '../observation.js';
import { avail, insertObservation, storePage, storedSemantics } from './commit-rows.js';
import {
  eligibleFilter,
  enterFilteredMode,
  exitFilteredMode,
  filteredWalk,
  overFilteredThreshold,
  recordFilteredMode,
  updateFilterHash,
  type AuthorFilter,
} from './commits-filtered.js';
import type { HandlerContext, HandlerResult } from './context.js';
import { detailBatches, shasMissingDetail } from './detail.js';
import { shasMissingStats, statsBatches, statsGate } from './stats.js';

export const DEFAULT_BOUNDARY_K = 100;
/**
 * Commit-list pages per repository per run for a provider that declares no `walkCostCap` (GitHub, GitLab). Generous:
 * at 50 to 100 commits per page it reads a quarter to half a million commits in one run, and a capped walk resumes from
 * its checkpoint on the next run. It bounds what a misbehaving instance can make one run fetch and store.
 */
export const DEFAULT_WALK_MAX_PAGES = 5000;
/**
 * Branch-list pages per repository per run. A provider that pages branches without end (or a repository with more
 * branches than this at 100 per page) leaves the listing incomplete (`partial_listing`, reason `page_cap`) instead of
 * growing the branch set, and every per-branch walk, without bound.
 */
export const BRANCH_LIST_MAX_PAGES = 200;
/** Default `commitWalk.filteredThresholdPerYear`: commits per year above which an eligible repository walks filtered. */
export const DEFAULT_FILTERED_THRESHOLD_PER_YEAR = 20_000;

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

interface WalkResult {
  complete: boolean;
  /** The walk stopped because the run's page budget ran out (§9.5); its cursor is checkpointed for the next run. */
  capped?: boolean;
  /** The walk stopped because `afterPage` asked for the switch to filtered mode; not an incomplete run. */
  switched?: boolean;
  /**
   * A continuation (`WalkOptions.continuation`) gave up on its carried stream (stale cursor, or the stream ended with
   * M ≠ ∅); its cursor was dropped and the branch is walked from its current tip next. Not an incomplete run.
   */
  abandoned?: boolean;
}

/**
 * The client-side cost cap of one repo.commits run (§9.5): commit-list pages fetched across all branch walks (and the
 * observation pass) of the repository. The provider's `walkCostCap` sets it; a provider without one gets the engine
 * default ({@link DEFAULT_WALK_MAX_PAGES}), so no provider-driven stream is unbounded within a run.
 */
export interface PageBudget {
  readonly max: number;
  used: number;
  /**
   * The engine default applies (the provider declares no `walkCostCap`): consecutive capped runs of the repository are
   * limited ({@link INCOMPLETE_RUN_LIMIT}), after which scheduled runs stop resuming the walk until a manual sync.
   */
  readonly engineDefault?: boolean;
  /** The repository's walk is halted for this run: no commit-list page is requested at all. */
  readonly halted?: boolean;
}

const exhausted = (b: PageBudget | undefined): boolean => b !== undefined && (b.halted === true || b.used >= b.max);

type WalkMode = 'default' | 'excluded' | 'include_only';

/** The default branch as listed in this run, and whether its walk completed in this run (§12.4 step 3, rev4). */
interface WalkOptions {
  /** Set when the provider honours `CommitQuery.exclude` and this is a non-default branch. */
  exclude?: { name: string; tipSha: string };
  mainComplete: boolean;
  budget?: PageBudget;
  /** Checked after every stored page; true stops the walk for the switch to filtered mode. */
  afterPage?: () => boolean;
  /**
   * The walk finishes a checkpointed stream that started at an earlier tip (`branch.tipSha` is that tip, see
   * {@link carriedWalk}): it never restarts; where it would, it is abandoned instead.
   */
  continuation?: boolean;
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

  // A branch the run's page budget no longer reaches is skipped, untouched; it is walked on a later run.
  if (!frontier.done && exhausted(opts.budget)) return { complete: false, capped: true };

  let complete = false;
  let switched = false;
  let abandoned = false;
  let failure: unknown = null;
  // A continuation that cannot finish its carried stream drops the cursor; the current tip is walked next.
  const abandon = (): WalkResult => {
    abandoned = true;
    upsertCheckpoint(store, key, { queryHash: hashOf(mode), cursor: null, status: 'in_progress', walkMode: mode, rangeStart: oldBefore }, ctx.now());
    return { complete: false, abandoned: true };
  };
  try {
    while (!frontier.done) {
      // The budget ran out before a new stream (after a restart or an include_only switch): resume next run.
      if (exhausted(opts.budget)) return { complete: false, capped: true };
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
          if (opts.budget !== undefined) opts.budget.used++;
          if (opts.afterPage?.() === true) {
            switched = true;
            return { complete: false, switched: true };
          }
          if (frontier.done) break;
          // Out of budget with more pages to come: the stream has not ended (no restart, no missing_parent). The
          // cursor checkpointed above resumes the walk on the next run.
          if (exhausted(opts.budget) && page.next !== undefined) return { complete: false, capped: true };
        }
      } catch (e) {
        // A stale resume cursor: the walk restarts from the tip.
        if (resumed && isProviderFailure(e) && e.error.kind === 'InvalidResponse') {
          if (opts.continuation === true) return abandon();
          restart();
          continue;
        }
        throw e;
      }
      if (frontier.done) break;
      // The stream ended with M ≠ ∅.
      if (resumed) {
        if (opts.continuation === true) return abandon();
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
    // The completed walk's rows are closed at most WRITE_CHUNK per transaction (S7), the checkpoint goes idle after
    // the last chunk. A run stopped in between resumes the walk with the checkpoint still in progress.
    for (const chunk of chunks(frontier.completion(), WRITE_CHUNK)) {
      store.tx(() => {
        for (const c of chunk) {
          store.run(
            'UPDATE repo_seen_sha SET closed = 1, old_run = ?, is_boundary = ? WHERE repository_id = ? AND sha = ?',
            c.oldRun,
            c.isBoundary ? 1 : 0,
            repo.id,
            c.sha,
          );
        }
      });
    }
    store.tx(() => {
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
    // A switch to filtered mode replaces the walk: it is not counted either.
    // An abandoned continuation is followed by the walk of the current tip in the same run, which counts instead.
    if (!complete && !switched && !abandoned && !ctx.signal.aborted && (failure === null || !retriedWithinRun(failure))) {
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

/**
 * The checkpointed stream a branch walk should finish before walking its current tip (F1, P8 hardening): the branch
 * checkpoint holds a cursor of a graph walk that started at an earlier tip (or with an earlier excluded tip), in the
 * mode the walk would use now, and that earlier tip is stored. Adapters scope a commit cursor to the repository, the
 * branch name and the excluded branch names, never to a tip SHA, so the cursor still resumes that stream after a
 * push. Without this, a walk stopped by the cost cap would restart from every new tip and never get past the first
 * capped pages of a branch that moves between runs. Undefined when there is nothing to carry over.
 */
function carriedWalk(
  ctx: HandlerContext,
  repoId: string,
  branch: BranchDTO,
  exclude: { name: string; tipSha: string } | undefined,
): { branch: BranchDTO; exclude?: { name: string; tipSha: string } } | undefined {
  const cp = getCheckpoint(ctx.store, ctx.conn.id, repoId, `commits@${branch.name}`);
  if (cp === undefined || cp.cursor === null || cp.walkMode === null) return undefined;
  // `graph:<tip>`, `graph:<tip>:include_only` or `graph:<tip>:exclude:<excluded tip>` (walkBranch's hashOf).
  const parts = cp.queryHash.split(':');
  if (parts[0] !== 'graph' || parts[1] === undefined || parts[1] === '') return undefined;
  const tip = parts[1];
  let current: string;
  let carriedExclude: { name: string; tipSha: string } | undefined;
  if (parts.length === 2 && cp.walkMode === 'default' && exclude === undefined) {
    current = `graph:${branch.tipSha}`;
  } else if (parts.length === 3 && parts[2] === 'include_only' && cp.walkMode === 'include_only' && exclude !== undefined) {
    current = `graph:${branch.tipSha}:include_only`;
    carriedExclude = exclude;
  } else if (parts.length === 4 && parts[2] === 'exclude' && parts[3] && cp.walkMode === 'excluded' && exclude !== undefined) {
    current = `graph:${branch.tipSha}:exclude:${exclude.tipSha}`;
    carriedExclude = { name: exclude.name, tipSha: parts[3] };
  } else {
    return undefined;
  }
  // Same tips: walkBranch resumes the cursor itself.
  if (cp.queryHash === current) return undefined;
  const stored = ctx.store.get<{ n: number }>('SELECT 1 AS n FROM repo_seen_sha WHERE repository_id = ? AND sha = ?', repoId, tip);
  if (stored === undefined) return undefined;
  return { branch: { ...branch, tipSha: tip as BranchDTO['tipSha'] }, ...(carriedExclude !== undefined ? { exclude: carriedExclude } : {}) };
}

/**
 * One branch walk under the run's budget: first the carried stream of an earlier tip, if any ({@link carriedWalk}),
 * resumed from its cursor until it completes, is capped or is abandoned; then the walk of the current tip, which
 * after a completed carried stream only has to read the pages above the earlier tip.
 */
async function walkBranchResuming(
  ctx: HandlerContext,
  repo: RepoRow,
  ref: RepoRef,
  branch: BranchDTO,
  oldBefore: string,
  opts: WalkOptions,
): Promise<WalkResult> {
  // Every repo.commits walk runs under a page budget (the provider's or the engine default), so a leftover cursor may be
  // a capped run's: its stream is finished first. Walks without a budget always finish in one run and drop it.
  const carried = opts.budget !== undefined ? carriedWalk(ctx, repo.id, branch, opts.exclude) : undefined;
  if (carried !== undefined) {
    const { exclude: _current, ...rest } = opts;
    const first = await walkBranch(ctx, repo, ref, carried.branch, oldBefore, {
      ...rest,
      ...(carried.exclude !== undefined ? { exclude: carried.exclude } : {}),
      continuation: true,
    });
    if (first.capped === true || first.switched === true) return first;
  }
  return walkBranch(ctx, repo, ref, branch, oldBefore, opts);
}

/**
 * Drops the per-branch checkpoints (and their open walk issues) of branches a complete listing no longer has. True when
 * a dropped checkpoint still held a cursor (an unfinished, e.g. capped, stream).
 */
function dropStaleBranchCheckpoints(ctx: HandlerContext, repoId: string, listed: ReadonlySet<string>): boolean {
  const { store, conn } = ctx;
  let droppedCursor = false;
  store.tx(() => {
    for (const r of store.all<{ id: string; stream: string; cursor: string | null }>(
      'SELECT id, stream, cursor FROM sync_checkpoint WHERE connection_id = ? AND repository_id = ?',
      conn.id,
      repoId,
    )) {
      if (!r.stream.startsWith('commits@')) continue;
      if (listed.has(r.stream.slice('commits@'.length))) continue;
      if (r.cursor !== null) droppedCursor = true;
      store.run('DELETE FROM sync_checkpoint WHERE id = ?', r.id);
      resolveIssues(
        store,
        { connectionId: conn.id, repositoryId: repoId, stream: r.stream, codes: ['walk_not_converging', 'missing_parent'] },
        ctx.now(),
      );
    }
  });
  return droppedCursor;
}

/** True when any per-branch checkpoint of the repository still holds a cursor (a stream not walked to its end). */
function leftoverCursors(ctx: HandlerContext, repoId: string): boolean {
  return (
    ctx.store.get<{ n: number }>(
      "SELECT 1 AS n FROM sync_checkpoint WHERE connection_id = ? AND repository_id = ? AND stream LIKE 'commits@%' AND cursor IS NOT NULL LIMIT 1",
      ctx.conn.id,
      repoId,
    ) !== undefined
  );
}

/** True when the connection's stored capabilities say the adapter honours `CommitQuery.exclude`. */
function branchExcludeSupported(ctx: HandlerContext): boolean {
  return storedSemantics(ctx.store, ctx.conn.id)['branchExclude'] === true;
}

const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;

/**
 * The run's page budget (§9.5): the provider's `walkCostCap.defaultMaxPages` when its stored semantics declare one,
 * the engine default ({@link DEFAULT_WALK_MAX_PAGES}) otherwise; the engine's `commitWalk.maxPagesOverride` replaces
 * either. Under the engine default, a repository with {@link INCOMPLETE_RUN_LIMIT} capped (or heavy) runs since its
 * walk last genuinely completed ({@link runOutcome}) is halted (no page is requested) unless this run is a manual
 * sync: consecutive capped or near-cap runs of a stream that never ends are bounded.
 */
function pageBudget(ctx: HandlerContext, cappedRuns: number, spent: number): PageBudget {
  const cap = storedSemantics(ctx.store, ctx.conn.id)['walkCostCap'];
  const declared = typeof cap === 'object' && cap !== null ? (cap as { defaultMaxPages?: unknown }).defaultMaxPages : undefined;
  const override = positiveInt(ctx.maxPagesOverride) ? ctx.maxPagesOverride : undefined;
  if (positiveInt(declared)) return { max: override ?? declared, used: spent };
  const halted = cappedRuns >= INCOMPLETE_RUN_LIMIT && runTrigger(ctx) !== 'manual';
  return { max: override ?? DEFAULT_WALK_MAX_PAGES, used: spent, engineDefault: true, ...(halted ? { halted: true } : {}) };
}

/**
 * Pages already spent by earlier attempts of a repo.commits job in the same run, by `<runId>:<repositoryId>`. A job
 * the engine retries within the run (transient error, rate limit) resumes its checkpointed cursor; without this, every
 * attempt would get a fresh budget and a provider failing every few pages would never be capped. Process memory only:
 * a restart forgets it, which costs at most one more budget. Bounded to the most recent entries.
 */
const spentInRun = new Map<string, number>();
const SPENT_IN_RUN_MAX = 1000;

function rememberSpent(key: string, used: number): void {
  spentInRun.delete(key);
  spentInRun.set(key, used);
  while (spentInRun.size > SPENT_IN_RUN_MAX) {
    const oldest = spentInRun.keys().next().value;
    if (oldest === undefined) break;
    spentInRun.delete(oldest);
  }
}

/** The trigger of the job's sync run ('manual', 'scheduled' or 'initial'); undefined for a job outside a run. */
function runTrigger(ctx: HandlerContext): string | undefined {
  if (ctx.runId === null) return undefined;
  return ctx.store.get<{ trigger: string }>('SELECT trigger FROM sync_run WHERE id = ?', ctx.runId)?.trigger;
}

/**
 * How one run moves the capped-run counter: `heavy` (capped, or at least {@link HEAVY_RUN_RATIO} of the page budget
 * spent) counts as a capped run; `completed` (the walks genuinely reached their end, see {@link runOutcome}) resets it;
 * `neutral` (nothing walked, an incomplete listing, a dropped unfinished stream) leaves it unchanged.
 */
type RunOutcome = 'heavy' | 'completed' | 'neutral';

/** A run that spends this share of its page budget counts as capped: a stream kept just under the cap still halts. */
export const HEAVY_RUN_RATIO = 0.9;

/**
 * Classifies a run for {@link recordCappedRuns}. A manual sync that is not capped resets the counter (the user asked
 * for the walk); otherwise a reset needs a genuine completion: the listing was complete, no unfinished stream was
 * dropped with a stale branch, the walks paged at least once and completed, and no branch cursor is left over. A run
 * that walked nothing (empty listing, every tip already stored, halted) or stopped short is neutral.
 */
function runOutcome(
  ctx: HandlerContext,
  repoId: string,
  budget: PageBudget,
  r: { capped: boolean; walkPages: number; walksComplete: boolean; listingComplete: boolean; droppedCursor: boolean },
): RunOutcome {
  if (r.capped) return 'heavy';
  if (runTrigger(ctx) === 'manual') return 'completed';
  if (budget.used >= budget.max * HEAVY_RUN_RATIO) return 'heavy';
  if (r.walkPages > 0 && r.walksComplete && r.listingComplete && !r.droppedCursor && !leftoverCursors(ctx, repoId)) {
    return 'completed';
  }
  return 'neutral';
}

/**
 * A repo.commits run that failed for good (not retried within the run) counts as heavy under the engine default
 * budget when it spent at least {@link HEAVY_RUN_RATIO} of the budget, or walked pages (in any attempt of the run) and
 * left a branch cursor behind. A failure before any page was walked is neutral.
 */
function failedRunHeavy(ctx: HandlerContext, repoId: string, budget: PageBudget): boolean {
  if (budget.engineDefault !== true || budget.halted === true) return false;
  if (budget.used >= budget.max * HEAVY_RUN_RATIO) return true;
  return budget.used > 0 && leftoverCursors(ctx, repoId);
}

/**
 * Capped (or heavy) runs of the repository under the engine default budget since its walk last genuinely completed:
 * kept in `incomplete_runs` of the repository-level 'commits' checkpoint (the per-branch counters live on the
 * `commits@<branch>` checkpoints). See {@link runOutcome} for what counts. Reaching {@link INCOMPLETE_RUN_LIMIT}
 * opens a repository-level `walk_not_converging` (detail `halted: true`), resolved once the counter is reset.
 */
function recordCappedRuns(ctx: HandlerContext, repoId: string, rangeStart: string, before: number, outcome: RunOutcome, budget: PageBudget): number {
  const { store, conn } = ctx;
  if (budget.engineDefault !== true) return 0;
  const after = outcome === 'heavy' ? before + 1 : outcome === 'completed' ? 0 : before;
  if (after === before && outcome === 'neutral') return after;
  store.tx(() => {
    upsertCheckpoint(store, { connectionId: conn.id, repositoryId: repoId, stream: 'commits' }, { queryHash: 'commits', incompleteRuns: after, rangeStart }, ctx.now());
    if (after >= INCOMPLETE_RUN_LIMIT) {
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repoId,
          runId: ctx.runId,
          stream: 'commits',
          code: 'walk_not_converging',
          detail: { cappedRuns: after, halted: true },
        },
        ctx.now(),
      );
    } else if (after === 0) {
      resolveIssues(store, { connectionId: conn.id, repositoryId: repoId, stream: 'commits', codes: ['walk_not_converging'] }, ctx.now());
    }
  });
  return after;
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
  // Only rows whose flags change are written, at most WRITE_CHUNK per transaction (S7: worker transactions stay near
  // one page). Every write is idempotent and recomputed on the next walk, so a run stopped between chunks loses nothing.
  const updates: Array<[sha: string, reachable: number, def: number]> = [];
  for (const r of store.all<{ sha: string; reachable: number; on_default_branch: number }>(
    'SELECT sha, reachable, on_default_branch FROM repo_seen_sha WHERE repository_id = ?',
    repoId,
  )) {
    let reachable = reach.has(r.sha) ? 1 : 0;
    let def = onDefault.has(r.sha) ? 1 : 0;
    // An incomplete run only sets flags on rows it reaches.
    if (!complete) {
      reachable = Math.max(reachable, r.reachable);
      def = Math.max(def, r.on_default_branch);
    }
    if (reachable !== r.reachable || def !== r.on_default_branch) updates.push([r.sha, reachable, def]);
  }
  for (const chunk of chunks(updates, WRITE_CHUNK)) {
    store.tx(() => {
      for (const [sha, reachable, def] of chunk) {
        store.run(
          'UPDATE repo_seen_sha SET reachable = ?, on_default_branch = ? WHERE repository_id = ? AND sha = ?',
          reachable,
          def,
          repoId,
          sha,
        );
      }
    });
  }
}

/**
 * SHAs of reachable rows authored by a non-rejected alias of the developer that have no observation yet; with
 * `pendingOnly`, only those whose bot flag was never collected (`author_is_bot_pending`, stored before migration 0006).
 */
function wantedShas(ctx: HandlerContext, repoId: string, pendingOnly = false): Set<string> {
  const rows = ctx.store.all<{ sha: string }>(
    `SELECT s.sha FROM repo_seen_sha s
     WHERE s.repository_id = ? AND s.reachable = 1 AND (? = 0 OR s.author_is_bot_pending = 1)
       AND NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.connection_id = ? AND o.repository_id = s.repository_id AND o.sha = s.sha)
       AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = ? AND a.status <> 'rejected' AND (
             (a.kind = 'provider_account' AND a.provider = ? AND a.instance_base_url = ? AND a.external_user_id = s.author_user_id)
          OR (a.kind = 'email' AND a.email_norm = s.author_email_norm)))`,
    repoId,
    pendingOnly ? 1 : 0,
    ctx.conn.id,
    ctx.conn.developerId,
    ctx.conn.provider,
    ctx.conn.instanceBaseUrl,
  );
  return new Set(rows.map((r) => r.sha));
}

/**
 * Promotes the stored graph rows of `shas` (own commits without an observation) in one transaction and returns the
 * promoted SHAs. Rows without any date are skipped (`promoteSeenRow` needs a provider date), and so are rows stored
 * before their bot flag was collected (`author_is_bot_pending`, §10.3): those stay observation_unavailable until the
 * observation pass reaches them. A filtered run has no observation pass: such rows outside its walk window stay
 * observation_unavailable. The issue is resolved by the first run of the repository that leaves none unavailable.
 */
function promoteWanted(ctx: HandlerContext, repoId: string, shas: ReadonlySet<string>): string[] {
  const { store } = ctx;
  const promoted: string[] = [];
  // One transaction per PROMOTE_CHUNK SHAs (a promotion writes several rows), so a large backlog never holds the
  // write lock for one long transaction. Each chunk is complete on its own; a SHA promoted by an earlier chunk has an
  // observation and is no longer wanted by a later run.
  for (const part of chunks([...shas].sort(), PROMOTE_CHUNK)) {
    promoted.push(
      ...store.tx(() => {
        const rows = store.all<PromotableSeenRow>(
          `SELECT ? AS connection_id, s.repository_id, s.sha, s.parents_json, s.author_user_id, s.author_email_norm,
                  s.author_date, s.committer_date, s.provider_date, s.provider_date_kind, s.author_is_bot
             FROM repo_seen_sha s
            WHERE s.repository_id = ? AND s.sha IN (SELECT value FROM json_each(?))
              AND (s.author_date IS NOT NULL OR s.committer_date IS NOT NULL OR s.provider_date IS NOT NULL)
              AND s.author_is_bot_pending = 0
            ORDER BY s.sha`,
          ctx.conn.id,
          repoId,
          JSON.stringify(part),
        );
        for (const row of rows) promoteSeenRow(store, row, ctx.nowMs(), ctx.now());
        return rows.map((r) => r.sha);
      }),
    );
  }
  return promoted;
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

/**
 * The unfiltered walks of one run (§12.4 steps 1-5) over the listed branches, default first, under the run's page
 * budget. With an eligible `filter`, every stored page checks the yearly threshold; crossing it stops the walks
 * (`switched`) and leaves reachability to the filtered walk.
 */
async function graphWalks(
  ctx: HandlerContext,
  repo: RepoRow,
  ref: RepoRef,
  branches: readonly BranchDTO[],
  main: BranchDTO | undefined,
  listingComplete: boolean,
  oldBefore: string,
  filter: AuthorFilter | undefined,
  budget: PageBudget,
): Promise<{ complete: boolean; switched: boolean; capped: boolean }> {
  const { store, conn } = ctx;
  const excludeMain = main !== undefined && branchExcludeSupported(ctx);
  let mainComplete = false;
  let walksComplete = true;
  let capped = false;
  const afterPage = filter !== undefined ? () => overFilteredThreshold(ctx, repo.id) : undefined;
  for (const b of branches) {
    const isMain = b === main;
    const walk = await walkBranchResuming(ctx, repo, ref, b, oldBefore, {
      ...(excludeMain && !isMain ? { exclude: { name: main.name, tipSha: main.tipSha } } : {}),
      mainComplete,
      budget,
      ...(afterPage !== undefined ? { afterPage } : {}),
    });
    if (walk.switched === true) return { complete: false, switched: true, capped: false };
    if (isMain) mainComplete = walk.complete;
    if (!walk.complete) walksComplete = false;
    if (walk.capped === true) capped = true;
  }
  if (capped) {
    recordIssue(
      store,
      {
        connectionId: conn.id,
        repositoryId: repo.id,
        runId: ctx.runId,
        stream: 'commits',
        code: 'heuristic_stop',
        detail: { pagesUsed: budget.used },
      },
      ctx.now(),
    );
  } else if (listingComplete && walksComplete) {
    resolveIssues(store, { connectionId: conn.id, repositoryId: repo.id, stream: 'commits', codes: ['heuristic_stop'] }, ctx.now());
  }
  // A repo run is complete only if the listing paged to its end and every listed branch's walk completed.
  recomputeReachability(
    store,
    repo.id,
    branches.map((b) => b.tipSha),
    main?.tipSha,
    listingComplete && walksComplete,
    { oldBefore, boundaryK: ctx.boundaryK },
  );
  return { complete: walksComplete, switched: false, capped };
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
  const spentKey = ctx.runId === null ? undefined : `${ctx.runId}:${repo.id}`;
  // The run's page budget, once built; kept for a retried attempt of this job when the handler throws.
  let spent: PageBudget | undefined;
  // Set once the run's outcome moved the capped-run counter (success path or a failure that ends the run).
  let counted = false;
  let cappedAtStart = 0;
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
    let branchPages = 0;
    for await (const page of ctx.adapter.listBranches(ref, {}, ctx.signal)) {
      if (branchPages >= BRANCH_LIST_MAX_PAGES) {
        listingComplete = false;
        recordIssue(
          store,
          {
            connectionId: conn.id,
            repositoryId: repo.id,
            runId: ctx.runId,
            stream: 'branches',
            code: 'partial_listing',
            detail: { reason: 'page_cap' },
          },
          ctx.now(),
        );
        break;
      }
      branchPages++;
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
    const droppedCursor = listingComplete && dropStaleBranchCheckpoints(ctx, repo.id, new Set(branches.map((b) => b.name)));
    branches.sort((a, b) =>
      a.name === repo.default_branch ? -1 : b.name === repo.default_branch ? 1 : a.name.localeCompare(b.name),
    );
    const main = branches.find((b) => b.name === repo.default_branch);
    // Filtered mode (§12.4): a filtered repository stays filtered while it is eligible and leaves the mode (walking
    // unfiltered from the tips) as soon as it is not; an eligible unfiltered repository switches when it crosses the
    // yearly threshold.
    const filter = eligibleFilter(store, conn);
    const filterHash = getCheckpoint(store, conn.id, repo.id, 'commits')?.authorFilterHash ?? null;
    let filtered = false;
    if (filterHash !== null) {
      if (filter !== undefined) {
        if (filterHash !== filter.hash) updateFilterHash(store, conn.id, repo.id, filter.hash, ctx.now());
        filtered = true;
      } else {
        exitFilteredMode(store, conn.id, repo.id, ctx.now());
      }
    }
    // The run's page budget (§9.5): graph walks (or the filtered walk) first, then the observation pass gets what is
    // left (F2). A switch to filtered mode within the run keeps the same budget.
    const cappedBefore = getCheckpoint(store, conn.id, repo.id, 'commits')?.incompleteRuns ?? 0;
    const budget = pageBudget(ctx, cappedBefore, spentKey === undefined ? 0 : (spentInRun.get(spentKey) ?? 0));
    spent = budget;
    cappedAtStart = cappedBefore;
    const usedAtStart = budget.used;
    let capped = false;
    let walksComplete = true;
    if (!filtered) {
      const walks = await graphWalks(ctx, repo, ref, branches, main, listingComplete, oldBefore, filter, budget);
      if (walks.switched && filter !== undefined) {
        enterFilteredMode(ctx, repo.id, rangeStart, filter);
        filtered = true;
      } else if (!walks.complete) {
        result = 'partial';
      }
      capped = walks.capped;
      walksComplete = walks.complete;
    }
    if (filtered && filter !== undefined) {
      const walk = await filteredWalk(ctx, {
        repoId: repo.id,
        ref,
        branches,
        defaultBranch: main?.name ?? null,
        listingComplete,
        rangeStart,
        filter,
        budget,
      });
      walksComplete = !walk.capped;
      if (walk.capped) {
        capped = true;
        result = 'partial';
        recordIssue(
          store,
          {
            connectionId: conn.id,
            repositoryId: repo.id,
            runId: ctx.runId,
            stream: 'commits',
            code: 'heuristic_stop',
            detail: { pagesUsed: budget.used },
          },
          ctx.now(),
        );
      } else {
        resolveIssues(store, { connectionId: conn.id, repositoryId: repo.id, stream: 'commits', codes: ['heuristic_stop'] }, ctx.now());
      }
      recordFilteredMode(ctx, repo.id);
    }
    const walkPages = budget.used - usedAtStart;
    if (listingComplete) {
      resolveIssues(
        store,
        { connectionId: conn.id, repositoryId: repo.id, stream: 'branches', codes: ['partial_listing'] },
        ctx.now(),
      );
    }
    // Filtered runs write their observations during the walk; the unfiltered observation pass follows the graph walk.
    // Under a page budget, its 'full' pages are charged to the same budget (F2, P8 hardening): the pass lists from the
    // branch tips every run, so uncharged it would read about k × cap pages in the k-th run of a capped backfill.
    const wanted = filtered ? new Set<string>() : wantedShas(ctx, repo.id);
    let starved = false;
    observe: for (const b of branches) {
      if (wanted.size === 0) break;
      if (exhausted(budget)) {
        starved = true;
        break;
      }
      for await (const page of ctx.adapter.listCommits(ref, { ref: b.name, fields: 'full' }, ctx.signal)) {
        store.tx(() => {
          for (const c of page.items) {
            if (!wanted.has(c.sha)) continue;
            insertObservation(ctx, repo.id, c);
            wanted.delete(c.sha);
          }
        });
        budget.used++;
        if (wanted.size === 0) break;
        if (exhausted(budget) && page.next !== undefined) {
          starved = true;
          break observe;
        }
      }
    }
    // Counted after the observation pass, whose pages are charged to the same budget.
    const outcome = runOutcome(ctx, repo.id, budget, { capped, walkPages, walksComplete, listingComplete, droppedCursor });
    recordCappedRuns(ctx, repo.id, rangeStart, cappedBefore, outcome, budget);
    counted = true;
    // Own commits the budget-bound pass did not reach are promoted from their graph rows; `commit.detail` (enqueued
    // below) fills their message. A row without any date cannot be promoted and stays observation_unavailable.
    if (starved && wanted.size > 0) {
      for (const sha of promoteWanted(ctx, repo.id, wanted)) wanted.delete(sha);
    }
    // A filtered walk lists only the account's commits since rangeStart - 30 d and never collects the bot flag of rows
    // stored before migration 0006 outside that window. Those rows are never promoted (§10.3) nor observed, so they are
    // reported here and coverage reads the repository as incomplete instead of silently under-counting.
    const unavailable = filtered ? wantedShas(ctx, repo.id, true).size : wanted.size;
    if (unavailable > 0) {
      result = 'partial';
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream: 'observations',
          code: 'observation_unavailable',
          detail: { count: unavailable },
        },
        ctx.now(),
      );
    } else {
      // Every own reachable row of the repository is observed now (or, filtered, no never-collected row is left), so
      // an observation_unavailable an earlier run raised is resolved; while the count stays above 0 the issue stays
      // open and recordIssue refreshes its count.
      resolveIssues(
        store,
        { connectionId: conn.id, repositoryId: repo.id, stream: 'observations', codes: ['observation_unavailable'] },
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
        // A walk that stopped short (an incomplete branch listing, an unfinished walk, observations left unavailable)
        // is recorded as 'partial', so coverage reads the repository as incomplete instead of synced (§10.9).
        status: result === 'partial' ? 'partial' : 'idle',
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
    if (spentKey !== undefined) spentInRun.delete(spentKey);
    if (isProviderFailure(e) && e.error.kind === 'NotFound' && e.error.resource === 'repository') {
      // §12.7: "Repo no longer accessible. Data kept." Losing access is repository state (lost + access_lost +
      // unreachable coverage), not a failed item, so the job and the run stay clean.
      markLost(ctx, repo);
      return 'succeeded';
    }
    // A failure that ends the job for this run (not retried within it) still moves the capped-run counter when the
    // run spent most of its budget or left a cursor behind: otherwise a stream that fails just before the cap (a
    // Forbidden page, a listing error) would grow storage on every scheduled run without ever halting.
    if (!counted && spent !== undefined && !ctx.signal.aborted && !retriedWithinRun(e)) {
      if (failedRunHeavy(ctx, repo.id, spent)) recordCappedRuns(ctx, repo.id, rangeStart, cappedAtStart, 'heavy', spent);
    }
    // A retried attempt of this job in the same run continues with what is left of this budget.
    if (spentKey !== undefined && spent !== undefined) rememberSpent(spentKey, spent.used);
    throw e;
  }
  if (spentKey !== undefined) spentInRun.delete(spentKey);
  return result;
}
