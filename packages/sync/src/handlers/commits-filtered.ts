// repo.commits filtered mode (§12.4 "filtered mode"; OQ-GH5 fallback): for a repository whose yearly commit volume
// exceeds the threshold, the graph walk is replaced by per-branch walks filtered by the developer's provider account
// id, bounded by `since`. Behaviour is driven by stored capability semantics (`authorFilteredWalk`) only.
//
// - Eligibility: the connection's semantics declare `authorFilteredWalk`, the account has an external user id, and
//   every confirmed alias relevant to this connection is provider-linked: no confirmed email alias outside the
//   account's provider-reported emails (source provider_email_api on this connection) and no confirmed account alias of
//   another account on the same provider instance. Email passes are never run; only the account id filter is.
// - State: the 'commits' checkpoint's authorFilterHash (sha256 of {"id": externalUserId}) marks the repository as
//   filtered; it is sticky until the repository becomes ineligible (e.g. an unlinked email alias is confirmed).
// - Routine run: per branch, main first, `since` = the branch's last high watermark - 30 d; a branch whose tip is
//   unchanged is skipped. A branch without a walk under the current filter (new branch, or changed filter hash) is
//   walked from rangeStart - 30 d: the targeted re-walk.
// - Weekly re-walk (the 'commits' lastReconciledAt is null or older than 7 d, complete branch listing required):
//   every branch from rangeStart - 30 d, never skipped; on completion the rows inside that window the walks did not
//   return lose `reachable` (and `on_default_branch` for the default pass). Routine runs and targeted re-walks only
//   ever set those flags. There is no monthly sweep.
import { createHash } from 'node:crypto';
import type { InstantUtc } from '@odw/domain';
import { isProviderFailure, type BranchDTO, type CommitDTO, type Cursor, type RepoRef } from '@odw/provider-sdk';
import { chunks, getCheckpoint, recordIssue, resolveIssues, upsertCheckpoint, WRITE_CHUNK, type Store } from '../store.js';
import { addMs, iso, MS_PER_DAY } from '../time.js';
import { insertObservation, storePage, storedSemantics } from './commit-rows.js';
import type { ConnectionRow, HandlerContext } from './context.js';

/** Lower-bound slack of filtered walks: `since` is a high watermark or rangeStart minus this. */
export const FILTER_SLACK_MS = 30 * MS_PER_DAY;
/** A filtered repository re-walks every branch from rangeStart - 30 d when its last re-walk is older than this. */
export const RECONCILE_INTERVAL_MS = 7 * MS_PER_DAY;
/** The window the switch threshold counts stored commits in (by committer date, else provider date). */
export const THRESHOLD_WINDOW_MS = 365 * MS_PER_DAY;

const COMMITS_STREAM = 'commits';
const BRANCH_STREAM_PREFIX = 'commits@';
const WALK_ISSUES = ['walk_not_converging', 'missing_parent'];

/** The author filter's checkpoint hash: sha256 (hex) of `{"id": externalUserId}`. */
export function authorFilterHash(externalUserId: string): string {
  return createHash('sha256').update(JSON.stringify({ id: externalUserId })).digest('hex');
}

export type FilterConnection = Pick<ConnectionRow, 'id' | 'developerId' | 'provider' | 'instanceBaseUrl' | 'externalAccountId'>;

export interface AuthorFilter {
  externalUserId: string;
  hash: string;
}

/**
 * The account filter an eligible connection walks with, or undefined when the connection is not eligible for the
 * filtered walk (see the module header).
 */
export function eligibleFilter(store: Store, conn: FilterConnection): AuthorFilter | undefined {
  if (storedSemantics(store, conn.id)['authorFilteredWalk'] !== true) return undefined;
  const externalUserId = conn.externalAccountId;
  if (typeof externalUserId !== 'string' || externalUserId === '') return undefined;
  const blocking = store.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM identity_alias a
      WHERE a.developer_id = ? AND a.status = 'confirmed' AND (
            (a.kind = 'email' AND NOT (a.source = 'provider_email_api' AND COALESCE(a.connection_id, '') = ?))
         OR (a.kind = 'provider_account' AND a.provider = ? AND a.instance_base_url = ?
               AND COALESCE(a.external_user_id, '') <> ?))`,
    conn.developerId,
    conn.id,
    conn.provider,
    conn.instanceBaseUrl,
    externalUserId,
  );
  if ((blocking?.n ?? 0) > 0) return undefined;
  return { externalUserId, hash: authorFilterHash(externalUserId) };
}

/** True when the repository has more stored commits in the last 365 days than the configured threshold. */
export function overFilteredThreshold(ctx: HandlerContext, repoId: string): boolean {
  const since = iso(ctx.nowMs() - THRESHOLD_WINDOW_MS);
  const r = ctx.store.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM repo_seen_sha WHERE repository_id = ? AND COALESCE(committer_date, provider_date) >= ?',
    repoId,
    since,
  );
  return (r?.n ?? 0) > ctx.filteredThresholdPerYear;
}

/** Drops every per-branch commits checkpoint of the repository and resolves the walk issues on those streams. */
function dropBranchCheckpoints(store: Store, connectionId: string, repoId: string, now: string): void {
  for (const r of store.all<{ id: string; stream: string }>(
    'SELECT id, stream FROM sync_checkpoint WHERE connection_id = ? AND repository_id = ?',
    connectionId,
    repoId,
  )) {
    if (!r.stream.startsWith(BRANCH_STREAM_PREFIX)) continue;
    store.run('DELETE FROM sync_checkpoint WHERE id = ?', r.id);
    resolveIssues(store, { connectionId, repositoryId: repoId, stream: r.stream, codes: WALK_ISSUES }, now);
  }
}

/**
 * Switches the repository to filtered mode: the 'commits' checkpoint records the filter hash (and no re-walk yet, so
 * the first filtered run is a re-walk), the graph walks' branch checkpoints are dropped, and `filtered_mode` opens.
 */
export function enterFilteredMode(ctx: HandlerContext, repoId: string, rangeStart: string, filter: AuthorFilter): void {
  const { store, conn } = ctx;
  const now = ctx.now();
  store.tx(() => {
    upsertCheckpoint(
      store,
      { connectionId: conn.id, repositoryId: repoId, stream: COMMITS_STREAM },
      { queryHash: COMMITS_STREAM, authorFilterHash: filter.hash, lastReconciledAt: null, rangeStart },
      now,
    );
    dropBranchCheckpoints(store, conn.id, repoId, now);
    recordFilteredMode(ctx, repoId);
  });
}

/** Opens (or refreshes) the repository-scoped `filtered_mode` issue. */
export function recordFilteredMode(ctx: HandlerContext, repoId: string): void {
  recordIssue(
    ctx.store,
    {
      connectionId: ctx.conn.id,
      repositoryId: repoId,
      runId: ctx.runId,
      stream: COMMITS_STREAM,
      code: 'filtered_mode',
      detail: { thresholdPerYear: ctx.filteredThresholdPerYear },
    },
    ctx.now(),
  );
}

/**
 * Leaves filtered mode: the filter hash and re-walk time are cleared, the branch checkpoints are dropped so the next
 * run walks every branch unfiltered from its tip, and `filtered_mode` is resolved. Stored rows are kept.
 */
export function exitFilteredMode(store: Store, connectionId: string, repoId: string, now: string): void {
  store.tx(() => {
    store.run(
      `UPDATE sync_checkpoint SET author_filter_hash = NULL, last_reconciled_at = NULL, updated_at = ?
        WHERE connection_id = ? AND repository_id = ? AND stream = ?`,
      now,
      connectionId,
      repoId,
      COMMITS_STREAM,
    );
    dropBranchCheckpoints(store, connectionId, repoId, now);
    resolveIssues(store, { connectionId, repositoryId: repoId, stream: COMMITS_STREAM, codes: ['filtered_mode'] }, now);
  });
}

/** Records a new filter hash on a filtered repository; branches walked under the old hash get a targeted re-walk. */
export function updateFilterHash(store: Store, connectionId: string, repoId: string, hash: string, now: string): void {
  store.run(
    'UPDATE sync_checkpoint SET author_filter_hash = ?, updated_at = ? WHERE connection_id = ? AND repository_id = ? AND stream = ?',
    hash,
    now,
    connectionId,
    repoId,
    COMMITS_STREAM,
  );
}

/** Rows of one page that are authored by a non-rejected alias of the developer and have no observation yet. */
function wantedOnPage(ctx: HandlerContext, repoId: string, page: readonly CommitDTO[]): CommitDTO[] {
  return page.filter(
    (c) =>
      ctx.store.get<{ x: number }>(
        `SELECT 1 AS x FROM repo_seen_sha s
          WHERE s.repository_id = ? AND s.sha = ?
            AND NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.connection_id = ? AND o.repository_id = s.repository_id AND o.sha = s.sha)
            AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = ? AND a.status <> 'rejected' AND (
                  (a.kind = 'provider_account' AND a.provider = ? AND a.instance_base_url = ? AND a.external_user_id = s.author_user_id)
               OR (a.kind = 'email' AND a.email_norm = s.author_email_norm)))`,
        repoId,
        c.sha,
        ctx.conn.id,
        ctx.conn.developerId,
        ctx.conn.provider,
        ctx.conn.instanceBaseUrl,
      ) !== undefined,
  );
}

const later = (a: InstantUtc, b: InstantUtc): InstantUtc => (Date.parse(a) >= Date.parse(b) ? a : b);

export interface FilteredWalkInput {
  repoId: string;
  ref: RepoRef;
  /** Listed branches, default branch first. */
  branches: readonly BranchDTO[];
  defaultBranch: string | null;
  listingComplete: boolean;
  rangeStart: string;
  filter: AuthorFilter;
  /**
   * The run's page budget (shared with the graph walks and the observation pass): every listed page is charged. When it
   * runs out with more pages to come, the walk stops with its cursor checkpointed and the run is capped.
   */
  budget?: { readonly max: number; used: number; readonly halted?: boolean };
}

/**
 * One filtered run of a repository (see the module header). Rows are stored with seen_run_id = runId, returned rows
 * become reachable (and on the default branch for the default pass), and full observations are written directly for
 * the developer's rows. Returns whether this run was a weekly re-walk, and whether the page budget stopped it (`capped`:
 * the stopped branch keeps its cursor and stays in progress, later branches are not walked and no re-walk completes).
 */
export async function filteredWalk(ctx: HandlerContext, input: FilteredWalkInput): Promise<{ reconciled: boolean; capped: boolean }> {
  const { store, conn } = ctx;
  const { repoId, filter } = input;
  const now = ctx.now();
  const lowerBound = addMs(input.rangeStart, -FILTER_SLACK_MS);
  const commitsCp = getCheckpoint(store, conn.id, repoId, COMMITS_STREAM);
  const lastReconciled = commitsCp?.lastReconciledAt ?? null;
  const reconcile =
    input.listingComplete && (lastReconciled === null || ctx.nowMs() - Date.parse(lastReconciled) >= RECONCILE_INTERVAL_MS);
  const returned = new Set<string>();
  const returnedDefault = new Set<string>();
  const budget = input.budget;
  const exhausted = (): boolean => budget !== undefined && (budget.halted === true || budget.used >= budget.max);
  // The page budget stopped the walk. A capped re-walk cannot clear reachability (its returned set is incomplete), so
  // this week's re-walk is given up: lastReconciledAt advances without the clearing step, and the following routine
  // runs resume the stopped branch's cursor (its query, from rangeStart - 30 d, is the re-walk's own) and walk the
  // branches it did not reach, instead of restarting the whole re-walk from its first page on every run.
  const stopCapped = (): { reconciled: boolean; capped: boolean } => {
    if (reconcile) {
      upsertCheckpoint(
        store,
        { connectionId: conn.id, repositoryId: repoId, stream: COMMITS_STREAM },
        { queryHash: COMMITS_STREAM, lastReconciledAt: ctx.now(), rangeStart: input.rangeStart },
        ctx.now(),
      );
    }
    return { reconciled: false, capped: true };
  };

  for (const b of input.branches) {
    const isDefault = b.name === input.defaultBranch;
    const stream = `${BRANCH_STREAM_PREFIX}${b.name}`;
    const key = { connectionId: conn.id, repositoryId: repoId, stream };
    const cp = getCheckpoint(store, conn.id, repoId, stream);
    const current = cp !== undefined && cp.authorFilterHash === filter.hash && cp.lastTipSha !== null && cp.highWatermark !== null;
    if (!reconcile && current && cp.lastTipSha === b.tipSha) continue;
    const since = reconcile || !current ? lowerBound : later(addMs(cp.highWatermark as string, -FILTER_SLACK_MS), lowerBound);
    const queryHash = `filtered:${b.tipSha}:${since}`;
    // A branch the run's budget no longer reaches is left untouched for a later run.
    if (exhausted()) return stopCapped();
    let capped = false;
    // A routine walk resumes its own query's cursor; a re-walk always starts over (its returned set lives in memory).
    let cursor =
      !reconcile && cp?.authorFilterHash === filter.hash && cp.queryHash === queryHash && cp.cursor !== null
        ? (cp.cursor as Cursor)
        : undefined;
    for (;;) {
      const resumed = cursor !== undefined;
      try {
        for await (const page of ctx.adapter.listCommits(
          input.ref,
          {
            ref: b.name,
            fields: 'full',
            authorFilter: { externalUserId: filter.externalUserId },
            since,
            ...(cursor !== undefined ? { cursor } : {}),
          },
          ctx.signal,
        )) {
          store.tx(() => {
            storePage(ctx, repoId, page.items);
            for (const c of page.items) {
              store.run(
                `UPDATE repo_seen_sha SET reachable = 1${isDefault ? ', on_default_branch = 1' : ''} WHERE repository_id = ? AND sha = ?`,
                repoId,
                c.sha,
              );
              if (reconcile) {
                returned.add(c.sha);
                if (isDefault) returnedDefault.add(c.sha);
              }
            }
            for (const c of wantedOnPage(ctx, repoId, page.items)) insertObservation(ctx, repoId, c);
            upsertCheckpoint(
              store,
              key,
              { authorFilterHash: filter.hash, queryHash, cursor: page.next ?? null, status: 'in_progress', rangeStart: lowerBound },
              ctx.now(),
            );
          });
          if (budget !== undefined) budget.used++;
          // Out of budget with more pages to come: the cursor checkpointed above resumes this walk on the next run.
          if (exhausted() && page.next !== undefined) {
            capped = true;
            break;
          }
        }
        break;
      } catch (e) {
        // A stale resume cursor: the branch's walk starts over.
        if (resumed && isProviderFailure(e) && e.error.kind === 'InvalidResponse') {
          cursor = undefined;
          continue;
        }
        throw e;
      }
    }
    if (capped) return stopCapped();
    upsertCheckpoint(
      store,
      key,
      {
        authorFilterHash: filter.hash,
        queryHash,
        cursor: null,
        status: 'idle',
        lastTipSha: b.tipSha,
        highWatermark: now,
        lastCompletedAt: ctx.now(),
        rangeStart: lowerBound,
        restartCount: 0,
        incompleteRuns: 0,
      },
      ctx.now(),
    );
  }

  if (reconcile) {
    // Only rows whose flags change are written, at most WRITE_CHUNK per transaction (S7); the checkpoint records the
    // reconciliation after the last chunk, so a run stopped in between reconciles again.
    // Inside the window both dates are at or after rangeStart - 30 d, so every walk above would have returned the row.
    const updates: Array<[sha: string, reachable: number, onDefault: number]> = [];
    for (const r of store.all<{ sha: string; reachable: number; on_default_branch: number }>(
      `SELECT sha, reachable, on_default_branch FROM repo_seen_sha
        WHERE repository_id = ? AND author_date IS NOT NULL AND author_date >= ?
          AND COALESCE(committer_date, provider_date) >= ?`,
      repoId,
      lowerBound,
      lowerBound,
    )) {
      const reachable = returned.has(r.sha) ? 1 : 0;
      const onDefault = returnedDefault.has(r.sha) ? 1 : 0;
      if (reachable !== r.reachable || onDefault !== r.on_default_branch) updates.push([r.sha, reachable, onDefault]);
    }
    for (const chunk of chunks(updates, WRITE_CHUNK)) {
      store.tx(() => {
        for (const [sha, reachable, onDefault] of chunk) {
          store.run(
            'UPDATE repo_seen_sha SET reachable = ?, on_default_branch = ? WHERE repository_id = ? AND sha = ?',
            reachable,
            onDefault,
            repoId,
            sha,
          );
        }
      });
    }
    store.tx(() =>
      upsertCheckpoint(
        store,
        { connectionId: conn.id, repositoryId: repoId, stream: COMMITS_STREAM },
        { queryHash: COMMITS_STREAM, lastReconciledAt: ctx.now(), rangeStart: input.rangeStart },
        ctx.now(),
      ),
    );
  }
  return { reconciled: reconcile, capped: false };
}
