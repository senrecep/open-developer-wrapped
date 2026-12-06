// Row writers shared by the graph walk and the filtered walk of repo.commits (§12.4): repo_seen_sha page upserts,
// full observations and the connection's stored capability semantics.
import { normalizeEmail, type Availability } from '@odw/domain';
import type { CommitDTO } from '@odw/provider-sdk';
import { messageColumns, verificationColumns } from '../commit-detail.js';
import { writeObservation, type Facet } from '../observation.js';
import { id, type Store } from '../store.js';
import type { HandlerContext } from './context.js';

export function avail<T>(a: Availability<T> | undefined): T | null {
  return a !== undefined && a.status === 'available' ? a.value : null;
}

function statusOf(a: Availability<unknown> | undefined): [string, string | null] {
  if (a === undefined) return ['not_collected', null];
  if (a.status === 'unavailable') return ['unavailable', a.reason];
  if (a.status === 'not_collected') return ['not_collected', a.reason ?? null];
  return ['available', null];
}

export function authorEmail(c: CommitDTO): string | null {
  return c.author.email === undefined ? null : normalizeEmail(c.author.email) || null;
}

/** At most this many co-authors are stored per commit (`repo_seen_sha.co_authors_json` contract). */
export const MAX_STORED_CO_AUTHORS = 20;

/**
 * `repo_seen_sha.co_authors_json` for a commit: NULL when the provider did not parse co-authors (no information),
 * '[]' when it parsed none, else at most {@link MAX_STORED_CO_AUTHORS} `{e, u}` entries (normalised email, provider
 * account id). Entries without either are dropped; duplicates are kept once. Messages are never stored.
 */
export function coAuthorsJson(c: CommitDTO): string | null {
  if (c.coAuthors === undefined) return null;
  const out: { e: string | null; u: string | null }[] = [];
  const seen = new Set<string>();
  for (const a of c.coAuthors) {
    const e = a.email === null ? null : normalizeEmail(a.email) || null;
    const u = a.externalUserId === null || a.externalUserId === '' ? null : a.externalUserId;
    if (e === null && u === null) continue;
    const key = JSON.stringify([e, u]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ e, u });
    if (out.length === MAX_STORED_CO_AUTHORS) break;
  }
  return JSON.stringify(out);
}

/** The author's bot flag as stored (1, 0, or NULL when the provider gave no information). */
function authorIsBot(c: CommitDTO): number | null {
  return c.author.isBot === undefined ? null : c.author.isBot ? 1 : 0;
}

/**
 * Commits stored as rows; the per-page transaction never touches closed/old_run/is_boundary. A page without co-author
 * information never erases co-authors (or the author's bot flag) an earlier page parsed. A listed row's bot flag is
 * collected, so the page clears `author_is_bot_pending` (set on rows stored before migration 0006).
 */
export function storePage(ctx: Pick<HandlerContext, 'store' | 'runId'>, repoId: string, page: readonly CommitDTO[]): void {
  for (const c of page) {
    ctx.store.run(
      `INSERT INTO repo_seen_sha (repository_id, sha, parents_json, author_user_id, author_email_norm, author_date, committer_date,
                                  provider_date, provider_date_kind, seen_run_id, co_authors_json, author_is_bot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository_id, sha) DO UPDATE SET
         seen_run_id = excluded.seen_run_id,
         co_authors_json = COALESCE(excluded.co_authors_json, repo_seen_sha.co_authors_json),
         author_is_bot = COALESCE(excluded.author_is_bot, repo_seen_sha.author_is_bot),
         author_is_bot_pending = 0`,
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
      coAuthorsJson(c),
      authorIsBot(c),
    );
  }
}

/** The connection's stored capability semantics (`provider_connection.capabilities_json`), or {} when none. */
export function storedSemantics(store: Store, connectionId: string): Record<string, unknown> {
  const row = store.get<{ capabilities_json: string | null }>(
    'SELECT capabilities_json FROM provider_connection WHERE id = ?',
    connectionId,
  );
  if (row?.capabilities_json == null) return {};
  const caps = JSON.parse(row.capabilities_json) as { semantics?: unknown };
  return typeof caps.semantics === 'object' && caps.semantics !== null ? (caps.semantics as Record<string, unknown>) : {};
}

function facet<T>(a: Availability<T> | undefined): Facet & { value: T | null } {
  const [status, reason] = statusOf(a);
  return { status: status as Facet['status'], reason, value: avail(a) };
}

export function insertObservation(ctx: HandlerContext, repoId: string, c: CommitDTO): void {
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
    authorIsBot: authorIsBot(c),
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
