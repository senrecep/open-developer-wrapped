// One writer for commit_observation + canonical_commit rows, shared by the observation pass (§12.4 step 4) and the
// promotion of stored repo_seen_sha rows (§10.4), so both keep the same column/CHECK combinations.
import type { Store } from './store.js';

/** A facet stored as `<facet>_status` + `<facet>_reason` (+ value columns). */
export interface Facet {
  status: 'available' | 'unavailable' | 'not_collected';
  reason: string | null;
}

export interface ObservationRow {
  id: string;
  connectionId: string;
  repositoryId: string;
  sha: string;
  authorName: string | null;
  authorEmailNorm: string | null;
  authorUserId: string | null;
  authorLogin: string | null;
  authorDisplayName: string | null;
  /** 1 = bot, 0 = not a bot, null = unknown (treated as not a bot). */
  authorIsBot: number | null;
  committerUserId: string | null;
  committerEmailNorm: string | null;
  authorDate: Facet & { value: string | null };
  authorDateRaw: string | null;
  committerDate: Facet & { value: string | null };
  providerDate: string;
  providerDateKind: 'author' | 'committer' | 'unknown';
  parentShas: readonly string[];
  message: { mode: 'stored' | 'not_collected'; text: string | null; len: number; conventionalType: string | null };
  coAuthors: Facet & { json: string | null };
  lines: Facet & { additions: number | null; deletions: number | null };
  files: Facet & { changedFiles: number | null };
  verification: Facet & { verified: number | null; verifiedReason: string | null };
  source: Record<string, string>;
  fetchedAt: string;
}

/** Inserts the observation (no-op when one exists for the connection/repo/SHA) and the canonical commit. */
export function writeObservation(store: Store, o: ObservationRow): void {
  store.run(
    `INSERT INTO commit_observation (id, connection_id, repository_id, sha, author_name, author_email_norm, author_user_id, author_login,
       author_display_name, author_is_bot, committer_user_id, committer_email_norm, author_date_status, author_date_reason, author_date,
       author_date_raw, author_tz_offset_status, committer_date_status, committer_date_reason, committer_date, provider_date,
       provider_date_kind, parent_shas_json, message_mode, message_text, message_len, conventional_type, co_authors_status,
       co_authors_reason, co_authors_json, lines_status, lines_reason, additions, deletions, files_status, files_reason, changed_files,
       verification_status, verification_reason, verified, verified_reason, source_json, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_collected', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    o.id,
    o.connectionId,
    o.repositoryId,
    o.sha,
    o.authorName,
    o.authorEmailNorm,
    o.authorUserId,
    o.authorLogin,
    o.authorDisplayName,
    o.authorIsBot,
    o.committerUserId,
    o.committerEmailNorm,
    o.authorDate.status,
    o.authorDate.reason,
    o.authorDate.value,
    o.authorDateRaw,
    o.committerDate.status,
    o.committerDate.reason,
    o.committerDate.value,
    o.providerDate,
    o.providerDateKind,
    JSON.stringify(o.parentShas),
    o.message.mode,
    o.message.text,
    o.message.len,
    o.message.conventionalType,
    o.coAuthors.status,
    o.coAuthors.reason,
    o.coAuthors.json,
    o.lines.status,
    o.lines.reason,
    o.lines.additions,
    o.lines.deletions,
    o.files.status,
    o.files.reason,
    o.files.changedFiles,
    o.verification.status,
    o.verification.reason,
    o.verification.verified,
    o.verification.verifiedReason,
    JSON.stringify(o.source),
    o.fetchedAt,
  );
  const authorDate = o.authorDate.status === 'available' ? o.authorDate.value : null;
  const committerDate = o.committerDate.status === 'available' ? o.committerDate.value : null;
  const linesOk = o.lines.status === 'available';
  const filesOk = o.files.status === 'available';
  store.run(
    `INSERT INTO canonical_commit (sha, is_merge, activity_at, activity_at_kind, stats_lines_status, stats_additions, stats_deletions,
       stats_files_status, stats_changed_files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    o.sha,
    o.parentShas.length > 1 ? 1 : 0,
    authorDate ?? committerDate ?? o.providerDate,
    authorDate !== null ? 'author' : committerDate !== null ? 'committer' : o.providerDateKind,
    linesOk ? 'available' : 'not_collected',
    linesOk ? o.lines.additions : null,
    linesOk ? o.lines.deletions : null,
    filesOk ? 'available' : 'not_collected',
    filesOk ? o.files.changedFiles : null,
  );
}
