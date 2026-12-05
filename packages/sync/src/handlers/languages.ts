// repo.languages: one dated language snapshot per repository and local day (§12.4 "All: languages").
import { toLocalDate } from '@odw/domain';
import type { RepoRef } from '@odw/provider-sdk';
import { developerTimeZone, id, recordIssue, resolveIssues, type Store } from '../store.js';
import type { HandlerContext, HandlerResult } from './context.js';

/** A snapshot older than this is refreshed even when the repository was not pushed to (monthly snapshot). */
export const LANGUAGE_SNAPSHOT_MAX_AGE_DAYS = 30;

interface RepoRow {
  id: string;
  external_repository_id: string;
  full_name: string;
  default_branch: string | null;
}

/**
 * Whether discovery should enqueue `repo.languages` for a repository: on first sight, when it was pushed to on or
 * after the latest snapshot's local day, or when the latest snapshot is older than the monthly refresh.
 */
export function languagesDue(store: Store, repositoryId: string, today: string, timeZone: string): boolean {
  const r = store.get<{ asOf: string | null; pushedAt: string | null }>(
    `SELECT (SELECT MAX(as_of_date) FROM language_stat WHERE repository_id = r.id) AS asOf, c.pushed_at AS pushedAt
     FROM repository r LEFT JOIN canonical_repository c ON c.id = r.canonical_repository_id WHERE r.id = ?`,
    repositoryId,
  );
  if (r === undefined) return false;
  if (r.asOf === null) return true;
  if (r.pushedAt !== null && toLocalDate(Date.parse(r.pushedAt), timeZone) >= r.asOf) return r.asOf < today;
  const ageDays = (Date.parse(`${today}T00:00:00.000Z`) - Date.parse(`${r.asOf}T00:00:00.000Z`)) / 86_400_000;
  return ageDays >= LANGUAGE_SNAPSHOT_MAX_AGE_DAYS;
}

export async function repoLanguages(ctx: HandlerContext, payload: { repositoryId: string }): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.getLanguages === undefined) return 'succeeded';
  const repo = store.get<RepoRow>(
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
  const result = await adapter.getLanguages(ref, ctx.signal);
  const issueKey = { connectionId: conn.id, repositoryId: repo.id, stream: 'languages' };
  if (result.status === 'not_collected') return 'succeeded';
  if (result.status === 'unavailable') {
    recordIssue(
      store,
      { ...issueKey, runId: ctx.runId, code: 'languages_unavailable', detail: { reason: result.reason } },
      ctx.now(),
    );
    return 'partial';
  }
  const asOf = toLocalDate(ctx.clockNow(), developerTimeZone(store, conn.developerId));
  const source = JSON.stringify({ provider: conn.provider, connectionId: conn.id });
  store.tx(() => {
    // Re-running on the same day replaces that day's snapshot, so a language that disappeared does not linger.
    store.run('DELETE FROM language_stat WHERE repository_id = ? AND as_of_date = ?', repo.id, asOf);
    for (const l of result.value) {
      store.run(
        `INSERT INTO language_stat (id, repository_id, language, kind, as_of_date, value, source_json) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, language, kind, as_of_date) DO UPDATE SET value = excluded.value, source_json = excluded.source_json`,
        id(ctx.nowMs()),
        repo.id,
        l.language,
        l.kind,
        asOf,
        l.value,
        source,
      );
    }
    resolveIssues(store, { ...issueKey, codes: ['languages_unavailable'] }, ctx.now());
  });
  return 'succeeded';
}
