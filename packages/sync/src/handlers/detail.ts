// commit.detail: the message, verification and raw author date a promoted observation was written without, fetched
// in batches through the optional `getCommitDetails` (contract 1.1.0), independent of the stats gate.
import type { Sha } from '@odw/domain';
import type { RepoRef } from '@odw/provider-sdk';
import { recordIssue, type Store } from '../store.js';
import type { HandlerContext, HandlerResult } from './context.js';
import { applyDetail, statsBatches } from './stats.js';

/** The `source_json.detail` stamp of an observation a `commit.detail` job already requested. */
const DETAIL_ATTEMPTED = 'attempted';

/**
 * Promoted observations of a repository still lacking their detail, in SHA order: no raw author date, no collected
 * co-authors, and not yet requested by a finished `commit.detail` job (a SHA the provider omitted is not asked again).
 */
export function shasMissingDetail(store: Store, connectionId: string, repositoryId: string): string[] {
  return store
    .all<{ sha: string }>(
      `SELECT sha FROM commit_observation
        WHERE connection_id = ? AND repository_id = ?
          AND json_extract(source_json, '$.origin') = 'promoted_from_seen'
          AND json_extract(source_json, '$.detail') IS NULL
          AND author_date_raw IS NULL AND co_authors_status <> 'available'
        ORDER BY sha`,
      connectionId,
      repositoryId,
    )
    .map((r) => r.sha);
}

/** Batches of at most 100 SHAs; the batch id is the first SHA, so the same batch dedupes (as `statsBatches`). */
export const detailBatches = statsBatches;

function stampAttempted(store: Store, connectionId: string, repositoryId: string, shas: readonly string[]): void {
  store.run(
    `UPDATE commit_observation SET source_json = json_set(source_json, '$.detail', ?)
      WHERE connection_id = ? AND repository_id = ? AND sha IN (SELECT value FROM json_each(?))`,
    DETAIL_ATTEMPTED,
    connectionId,
    repositoryId,
    JSON.stringify(shas),
  );
}

export async function commitDetail(
  ctx: HandlerContext,
  payload: { repositoryId: string; batch: string; shas: string[] },
): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.getCommitDetails === undefined) return 'succeeded';
  const repo = store.get<{ id: string; external_repository_id: string; full_name: string; default_branch: string | null }>(
    `SELECT id, external_repository_id, full_name, default_branch FROM repository
     WHERE id = ? AND connection_id = ? AND access_state = 'accessible' AND excluded_by_user = 0`,
    payload.repositoryId,
    conn.id,
  );
  if (repo === undefined) return 'succeeded';
  const missing = new Set(shasMissingDetail(store, conn.id, repo.id));
  const shas = [...new Set(payload.shas)].filter((sha) => missing.has(sha));
  if (shas.length === 0) return 'succeeded';
  const ref: RepoRef = {
    externalRepositoryId: repo.external_repository_id,
    fullName: repo.full_name,
    ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
  };
  const requested = new Set(shas);
  const retryable = new Set<string>();
  let result: HandlerResult = 'succeeded';
  for await (const page of adapter.getCommitDetails(ref, shas as Sha[], ctx.signal)) {
    store.tx(() => {
      for (const entry of page.items) {
        if (requested.has(entry.sha)) applyDetail(ctx, repo.id, entry.sha, entry.detail);
      }
    });
    if (page.partial !== undefined) {
      result = 'partial';
      for (const sha of page.partial.affected ?? []) retryable.add(sha);
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream: 'commit_detail',
          code: page.partial.reason,
          detail: { count: page.partial.affected?.length ?? 0 },
        },
        ctx.now(),
      );
    }
  }
  // SHAs a partial page names stay selectable for a later batch; every other requested SHA is not asked again.
  stampAttempted(store, conn.id, repo.id, shas.filter((sha) => !retryable.has(sha)));
  return result;
}
