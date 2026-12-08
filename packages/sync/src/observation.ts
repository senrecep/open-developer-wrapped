// One writer for commit_observation + canonical_commit rows, shared by the observation pass (§12.4 step 4) and the
// promotion of stored repo_seen_sha rows (§10.4), so both keep the same column/CHECK combinations. The canonical row is
// recomputed from every observation of its SHA in provider priority order (connection created_at, connection id, then
// repository id; the order analytics `buildCanonical` uses), so it never depends on which connection wrote first.
import type { DateKind } from '@odw/domain';
import { id, WRITE_CHUNK, type Store } from './store.js';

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

/**
 * Inserts the observation (no-op when one exists for the connection/repo/SHA) and the canonical commit, then
 * recomputes the canonical activity date and stats from all observations of the SHA.
 */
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
  recomputeCanonical(store, o.sha);
}

/** Observations of a SHA in provider priority order; one without a connection row sorts last, like analytics. */
const PRIORITY_ORDER = 'ORDER BY c.created_at IS NULL, c.created_at, o.connection_id, o.repository_id, o.id';
const BY_PRIORITY = `FROM commit_observation o LEFT JOIN provider_connection c ON c.id = o.connection_id WHERE o.sha = ? ${PRIORITY_ORDER}`;

/**
 * The canonical activity date of a SHA, as analytics `buildCanonical` picks it (author date basis): the author date of
 * the first observation holding one; else the provider date of the first observation whose provider date is an author
 * date, else of the first observation. A committer date is never the activity date.
 */
export function recomputeCanonicalActivity(store: Store, sha: string): void {
  const obs = store.all<{ ads: string; ad: string | null; pd: string; pk: string }>(
    `SELECT o.author_date_status AS ads, o.author_date AS ad, o.provider_date AS pd, o.provider_date_kind AS pk ${BY_PRIORITY}`,
    sha,
  );
  const authored = obs.find((r) => r.ads === 'available' && r.ad !== null);
  const fallback = obs.find((r) => r.pk === 'author') ?? obs[0];
  if (fallback === undefined) return;
  const [at, kind] = authored !== undefined ? [authored.ad as string, 'author'] : [fallback.pd, fallback.pk];
  store.run(
    'UPDATE canonical_commit SET activity_at = ?, activity_at_kind = ? WHERE sha = ? AND (activity_at <> ? OR activity_at_kind <> ?)',
    at,
    kind,
    sha,
    at,
    kind,
  );
}

interface StatsObs {
  ls: string;
  lr: string | null;
  a: number | null;
  d: number | null;
  fs: string;
  fr: string | null;
  f: number | null;
}

/** A canonical facet: the first available observation (priority order) wins; unavailable only when every one is. */
function pickFacet<V>(
  obs: readonly StatsObs[],
  status: (o: StatsObs) => string,
  reason: (o: StatsObs) => string | null,
  val: (o: StatsObs) => V | null,
): { status: string; reason: string | null; value: V | null; conflict: boolean } {
  const avail = obs.filter((o) => status(o) === 'available' && val(o) !== null);
  const first = avail[0];
  if (first !== undefined) {
    const v = JSON.stringify(val(first));
    return { status: 'available', reason: null, value: val(first), conflict: avail.some((o) => JSON.stringify(val(o)) !== v) };
  }
  const unavailableAll = obs.length > 0 && obs.every((o) => status(o) === 'unavailable');
  if (unavailableAll) return { status: 'unavailable', reason: reason(obs[0] as StatsObs), value: null, conflict: false };
  // Not collected yet: stored without a reason, as the canonical insert (and the connection-delete rebuild) writes it.
  return { status: 'not_collected', reason: null, value: null, conflict: false };
}

/**
 * The canonical line and file stats of a SHA from all its observations in priority order: the first observation with
 * available stats wins; 'unavailable' only when every observation is unavailable (with the reason of the first), else
 * not_collected. Stored available stats are never downgraded, and the conflict flag (observations disagreeing on
 * available values) is only ever raised (§8 stats_conflict).
 */
export function recomputeCanonicalStats(store: Store, sha: string): void {
  const prev = store.get<{ ls: string; fs: string }>(
    'SELECT stats_lines_status AS ls, stats_files_status AS fs FROM canonical_commit WHERE sha = ?',
    sha,
  );
  if (prev === undefined) return;
  const obs = store.all<StatsObs>(
    `SELECT o.lines_status AS ls, o.lines_reason AS lr, o.additions AS a, o.deletions AS d, o.files_status AS fs,
       o.files_reason AS fr, o.changed_files AS f ${BY_PRIORITY}`,
    sha,
  );
  if (obs.length === 0) return;
  const lines = pickFacet(
    obs,
    (o) => o.ls,
    (o) => o.lr,
    (o) => (o.a !== null && o.d !== null ? [o.a, o.d] : null),
  );
  const files = pickFacet(
    obs,
    (o) => o.fs,
    (o) => o.fr,
    (o) => o.f,
  );
  const conflict = lines.conflict || files.conflict ? 1 : 0;
  const keepLines = lines.status !== 'available' && prev.ls === 'available';
  const keepFiles = files.status !== 'available' && prev.fs === 'available';
  const additions = lines.value?.[0] ?? null;
  const deletions = lines.value?.[1] ?? null;
  store.run(
    `UPDATE canonical_commit SET
       stats_lines_status = CASE WHEN ? THEN stats_lines_status ELSE ? END,
       stats_lines_reason = CASE WHEN ? THEN stats_lines_reason ELSE ? END,
       stats_additions = CASE WHEN ? THEN stats_additions ELSE ? END,
       stats_deletions = CASE WHEN ? THEN stats_deletions ELSE ? END,
       stats_files_status = CASE WHEN ? THEN stats_files_status ELSE ? END,
       stats_files_reason = CASE WHEN ? THEN stats_files_reason ELSE ? END,
       stats_changed_files = CASE WHEN ? THEN stats_changed_files ELSE ? END,
       stats_conflict = MAX(COALESCE(stats_conflict, 0), ?)
     WHERE sha = ?`,
    keepLines ? 1 : 0,
    lines.status,
    keepLines ? 1 : 0,
    lines.reason,
    keepLines ? 1 : 0,
    additions,
    keepLines ? 1 : 0,
    deletions,
    keepFiles ? 1 : 0,
    files.status,
    keepFiles ? 1 : 0,
    files.reason,
    keepFiles ? 1 : 0,
    files.value,
    conflict,
    sha,
  );
}

/** Recomputes the canonical activity date and stats of a SHA from its observations. */
export function recomputeCanonical(store: Store, sha: string): void {
  recomputeCanonicalActivity(store, sha);
  recomputeCanonicalStats(store, sha);
}

/**
 * Idempotent repair: recomputes every canonical commit that has observations, so rows written in write order (by an
 * older build, or by a path that rebuilds canonical rows another way) end in priority order. Runs at the start of
 * each sync run, inside the transaction that opens it.
 */
export function repairCanonicalCommits(store: Store): number {
  const shas = store.all<{ sha: string }>(
    'SELECT k.sha FROM canonical_commit k WHERE EXISTS (SELECT 1 FROM commit_observation o WHERE o.sha = k.sha) ORDER BY k.sha',
  );
  for (const r of shas) recomputeCanonical(store, r.sha);
  return shas.length;
}

/** A stored `repo_seen_sha` row with its repository's connection, as promotion reads it. */
export interface PromotableSeenRow {
  connection_id: string;
  repository_id: string;
  sha: string;
  parents_json: string;
  author_user_id: string | null;
  author_email_norm: string | null;
  author_date: string | null;
  committer_date: string | null;
  provider_date: string | null;
  provider_date_kind: string | null;
  /** The graph walk's bot flag for the author (1, 0, or NULL = unknown); copied to the observation. */
  author_is_bot: number | null;
}

/** A stored provider date kind; anything unrecognised is 'unknown', never upgraded to a committer date. */
function storedDateKind(kind: string | null): DateKind {
  return kind === 'author' || kind === 'committer' ? kind : 'unknown';
}

/**
 * SHAs promoted per transaction. A promotion writes an observation row, its canonical commit and the canonical
 * recompute (up to about four rows), so this keeps a promotion transaction within WRITE_CHUNK rows (S7).
 */
export const PROMOTE_CHUNK = Math.floor(WRITE_CHUNK / 4);

/**
 * Writes the observation of a stored graph row (§10.4, §12.4 step 4): identity, bot flag and dates from the row, every
 * other facet `not_collected`, `source.origin = 'promoted_from_seen'`. The row must carry at least one date. The
 * message, verification and raw author date come later from `commit.detail` (or a stats batch).
 */
export function promoteSeenRow(store: Store, row: PromotableSeenRow, nowMs: number, now: string): void {
  const date = (value: string | null) =>
    value === null
      ? { status: 'unavailable' as const, reason: 'not_provided', value: null }
      : { status: 'available' as const, reason: null, value };
  const providerDate = (row.committer_date ?? row.author_date ?? row.provider_date) as string;
  const providerDateKind: DateKind =
    row.committer_date !== null ? 'committer' : row.author_date !== null ? 'author' : storedDateKind(row.provider_date_kind);
  writeObservation(store, {
    id: id(nowMs),
    connectionId: row.connection_id,
    repositoryId: row.repository_id,
    sha: row.sha,
    authorName: null,
    authorEmailNorm: row.author_email_norm,
    authorUserId: row.author_user_id,
    authorLogin: null,
    authorDisplayName: null,
    // The bot flag the graph walk saw, so a promoted bot commit is excluded from attribution exactly like one the
    // observation pass fetched in full (§10.3), whatever the walk cost cap left unfetched.
    authorIsBot: row.author_is_bot,
    committerUserId: null,
    committerEmailNorm: null,
    authorDate: date(row.author_date),
    // The graph row keeps no raw author date; the stats batch the promotion enqueues fills it (§12.4 step 4).
    authorDateRaw: null,
    committerDate: date(row.committer_date),
    providerDate,
    providerDateKind,
    parentShas: JSON.parse(row.parents_json) as string[],
    message: { mode: 'not_collected', text: null, len: 0, conventionalType: null },
    coAuthors: { status: 'not_collected', reason: null, json: null },
    lines: { status: 'not_collected', reason: null, additions: null, deletions: null },
    files: { status: 'not_collected', reason: null, changedFiles: null },
    verification: { status: 'not_collected', reason: null, verified: null, verifiedReason: null },
    source: { origin: 'promoted_from_seen', fields: 'graph' },
    fetchedAt: now,
  });
}
