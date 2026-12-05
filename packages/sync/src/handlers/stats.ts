// commit.stats: line and file sums for the developer's attributed commits, fetched after the observation pass in
// batches (§12.2, §12.4 step "stats are fetched afterwards only for SHAs attributed to the user").
import type { Availability, Sha } from '@odw/domain';
import type { CommitDetailDTO, CommitStatsDTO, RepoRef } from '@odw/provider-sdk';
import { messageColumns, verificationColumns } from '../commit-detail.js';
import { recordIssue, type Store } from '../store.js';
import type { HandlerContext, HandlerResult } from './context.js';

export const STATS_BATCH_SIZE = 100;

/** Attributed observations of a repository whose line stats are still missing, in SHA order. */
export function shasMissingStats(store: Store, connectionId: string, developerId: string, repositoryId: string): string[] {
  return store
    .all<{ sha: string }>(
      `SELECT o.sha FROM commit_observation o JOIN commit_attribution a ON a.sha = o.sha AND a.developer_id = ?
       WHERE o.connection_id = ? AND o.repository_id = ? AND o.lines_status <> 'available'
         AND (o.lines_reason IS NULL OR o.lines_reason <> 'provider_does_not_support')
       ORDER BY o.sha`,
      developerId,
      connectionId,
      repositoryId,
    )
    .map((r) => r.sha);
}

/** Splits SHAs into stats jobs; the batch id is its first SHA, so re-enqueueing the same batch dedupes. */
export function statsBatches(shas: readonly string[]): { batch: string; shas: string[] }[] {
  const out: { batch: string; shas: string[] }[] = [];
  for (let i = 0; i < shas.length; i += STATS_BATCH_SIZE) {
    const slice = shas.slice(i, i + STATS_BATCH_SIZE);
    out.push({ batch: slice[0] as string, shas: slice });
  }
  return out;
}

function cols(a: Availability<number>): [string, string | null, number | null] {
  if (a.status === 'available') return ['available', null, a.value];
  if (a.status === 'unavailable') return ['unavailable', a.reason, null];
  return ['not_collected', a.reason ?? null, null];
}

/**
 * Fills the message, verification and raw author date columns a promoted observation was written without (§12.4 step 4: a promoted row
 * ends equal to the row a full listing writes). A column the observation already holds is never overwritten, so a row
 * fetched in full keeps the values of its own listing.
 */
function applyDetail(ctx: HandlerContext, repositoryId: string, sha: string, d: CommitDetailDTO): void {
  const { store, conn } = ctx;
  if (d.message !== null) {
    const { message, coAuthors } = messageColumns(store, d.message);
    store.run(
      `UPDATE commit_observation SET message_mode = ?, message_text = ?, message_len = ?, conventional_type = ?,
         co_authors_status = ?, co_authors_reason = ?, co_authors_json = ?
       WHERE connection_id = ? AND repository_id = ? AND sha = ? AND co_authors_status <> 'available'`,
      message.mode,
      message.text,
      message.len,
      message.conventionalType,
      coAuthors.status,
      coAuthors.reason,
      coAuthors.json,
      conn.id,
      repositoryId,
      sha,
    );
  }
  if (d.verification !== undefined) {
    const v = verificationColumns(d.verification);
    store.run(
      `UPDATE commit_observation SET verification_status = ?, verification_reason = ?, verified = ?, verified_reason = ?
       WHERE connection_id = ? AND repository_id = ? AND sha = ? AND verification_status <> 'available'`,
      v.status,
      v.reason,
      v.verified,
      v.verifiedReason,
      conn.id,
      repositoryId,
      sha,
    );
  }
  if (d.authorDateRaw !== undefined) {
    store.run(
      `UPDATE commit_observation SET author_date_raw = ?
       WHERE connection_id = ? AND repository_id = ? AND sha = ? AND author_date_raw IS NULL`,
      d.authorDateRaw,
      conn.id,
      repositoryId,
      sha,
    );
  }
}

function applyStats(ctx: HandlerContext, repositoryId: string, s: CommitStatsDTO): void {
  const { store, conn } = ctx;
  const [linesS, linesR, additions] = cols(s.stats.additions);
  const deletions = s.stats.deletions.status === 'available' ? s.stats.deletions.value : null;
  const [filesS, filesR, files] = cols(s.stats.changedFiles);
  store.run(
    `UPDATE commit_observation SET lines_status = ?, lines_reason = ?, additions = ?, deletions = ?, files_status = ?,
       files_reason = ?, changed_files = ? WHERE connection_id = ? AND repository_id = ? AND sha = ?`,
    linesS,
    linesR,
    linesS === 'available' ? additions : null,
    linesS === 'available' ? deletions : null,
    filesS,
    filesR,
    files,
    conn.id,
    repositoryId,
    s.sha,
  );
  if (s.detail !== undefined) applyDetail(ctx, repositoryId, s.sha, s.detail);
  const prev = store.get<{ ls: string; a: number | null; d: number | null }>(
    'SELECT stats_lines_status AS ls, stats_additions AS a, stats_deletions AS d FROM canonical_commit WHERE sha = ?',
    s.sha,
  );
  if (prev === undefined) return;
  // Two observations of one commit disagreeing on its sums is flagged, not silently overwritten (§8 stats_conflict).
  const conflict =
    prev.ls === 'available' && linesS === 'available' && (prev.a !== additions || prev.d !== deletions) ? 1 : 0;
  store.run(
    `UPDATE canonical_commit SET stats_lines_status = ?, stats_lines_reason = ?, stats_additions = ?, stats_deletions = ?,
       stats_files_status = ?, stats_files_reason = ?, stats_changed_files = ?, stats_conflict = MAX(COALESCE(stats_conflict, 0), ?)
     WHERE sha = ?`,
    linesS,
    linesR,
    linesS === 'available' ? additions : null,
    linesS === 'available' ? deletions : null,
    filesS,
    filesR,
    files,
    conflict,
    s.sha,
  );
}

export async function commitStats(
  ctx: HandlerContext,
  payload: { repositoryId: string; batch: string; shas: string[] },
): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.getCommitStats === undefined) return 'succeeded';
  const repo = store.get<{ id: string; external_repository_id: string; full_name: string; default_branch: string | null }>(
    `SELECT id, external_repository_id, full_name, default_branch FROM repository
     WHERE id = ? AND connection_id = ? AND access_state = 'accessible' AND excluded_by_user = 0`,
    payload.repositoryId,
    conn.id,
  );
  if (repo === undefined) return 'succeeded';
  const ref: RepoRef = {
    externalRepositoryId: repo.external_repository_id,
    fullName: repo.full_name,
    ...(repo.default_branch ? { defaultBranch: repo.default_branch } : {}),
  };
  let result: HandlerResult = 'succeeded';
  for await (const page of adapter.getCommitStats(ref, payload.shas as Sha[], ctx.signal)) {
    store.tx(() => {
      for (const s of page.items) applyStats(ctx, repo.id, s);
    });
    if (page.partial !== undefined) {
      result = 'partial';
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: repo.id,
          runId: ctx.runId,
          stream: 'commit_stats',
          code: page.partial.reason,
          detail: { count: page.partial.affected?.length ?? 0 },
        },
        ctx.now(),
      );
    }
  }
  return result;
}
