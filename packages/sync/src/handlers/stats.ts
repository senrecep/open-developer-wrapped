// commit.stats: line and file sums for the developer's attributed commits, fetched after the observation pass in
// batches (§12.2, §12.4 step "stats are fetched afterwards only for SHAs attributed to the user").
import type { Availability, CapabilityOptIn, Sha } from '@odw/domain';
import type { CommitDetailDTO, CommitStatsDTO, RepoRef } from '@odw/provider-sdk';
import { messageColumns, verificationColumns } from '../commit-detail.js';
import { recomputeCanonicalStats } from '../observation.js';
import type { OdwDatabase } from '@odw/db';
import { recordIssue, Store } from '../store.js';
import type { HandlerContext, HandlerResult } from './context.js';

export const STATS_BATCH_SIZE = 100;

/** The opt-in key and capability key of commit stats (`opt_ins_json`, `capabilities_json.states`). */
export const COMMIT_STATS = 'commitStats';

/**
 * Line-stats reasons that settle an observation for good: the provider has no stats, or no longer has the commit
 * (a diffstat 404). An observation unavailable for another reason (such as 'access_lost') stays selectable, so it
 * heals once the repository is readable again.
 */
const SETTLED_REASONS = `('provider_does_not_support', 'commit_not_found')`;

/**
 * Attributed observations of a repository whose line stats are still missing, in SHA order. Observations settled as
 * unavailable for good are never selected; with an opt-in that skips merge commits, neither are observations with
 * more than one parent.
 */
export function shasMissingStats(
  store: Store,
  connectionId: string,
  developerId: string,
  repositoryId: string,
  optIn?: CapabilityOptIn,
): string[] {
  const skipMerges = optIn?.skipMergeCommits === true ? 'AND json_array_length(o.parent_shas_json) <= 1' : '';
  return store
    .all<{ sha: string }>(
      `SELECT o.sha FROM commit_observation o JOIN commit_attribution a ON a.sha = o.sha AND a.developer_id = ?
       WHERE o.connection_id = ? AND o.repository_id = ? AND o.lines_status <> 'available'
         AND (o.lines_reason IS NULL OR o.lines_reason NOT IN ${SETTLED_REASONS}) ${skipMerges}
       ORDER BY o.sha`,
      developerId,
      connectionId,
      repositoryId,
    )
    .map((r) => r.sha);
}

/** Whether commit stats may be fetched for a connection, and the stats opt-in its stored capabilities declare. */
export interface StatsGate {
  enabled: boolean;
  optIn?: CapabilityOptIn;
}

interface StoredStatsCapability {
  support: string | undefined;
  optIn: CapabilityOptIn | undefined;
}

function storedStatsCapability(capabilitiesJson: string | null): StoredStatsCapability {
  if (capabilitiesJson === null) return { support: undefined, optIn: undefined };
  const caps = JSON.parse(capabilitiesJson) as {
    states?: Record<string, { support?: string; optIn?: CapabilityOptIn } | undefined>;
  } | null;
  const state = caps?.states?.[COMMIT_STATS];
  return { support: state?.support, optIn: state?.optIn ?? undefined };
}

function storedOptIns(optInsJson: string | null): Record<string, unknown> {
  if (optInsJson === null) return {};
  try {
    const parsed: unknown = JSON.parse(optInsJson);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The stats gate (contract 1.1.0): enabled only when the adapter implements `getCommitStats`, the stored capabilities
 * do not mark commit stats unavailable, and, when the capability declares an opt-in, the user has turned it on
 * (`opt_ins_json.commitStats === true`). An `undefined` adapter means "methods not known here": the method check is
 * then left to the `commit.stats` handler, which gates again before any provider call.
 */
export function statsGate(
  store: Store,
  conn: { id: string },
  adapter: { getCommitStats?: unknown } | undefined,
): StatsGate {
  const row = store.get<{ capabilities_json: string | null; opt_ins_json: string | null }>(
    'SELECT capabilities_json, opt_ins_json FROM provider_connection WHERE id = ?',
    conn.id,
  );
  if (row === undefined) return { enabled: false };
  const cap = storedStatsCapability(row.capabilities_json);
  const optIn = cap.optIn;
  const hasMethod = adapter === undefined || adapter.getCommitStats !== undefined;
  const supported = cap.support !== 'unavailable';
  const optedIn = optIn === undefined || storedOptIns(row.opt_ins_json)[COMMIT_STATS] === true;
  const enabled = hasMethod && supported && optedIn;
  return optIn === undefined ? { enabled } : { enabled, optIn };
}

/**
 * How many items an opt-in capability would fetch once enabled: for commit stats, the SHAs the stats selector (with the
 * stored opt-in) picks across the connection's accessible, non-excluded repositories, whether or not the gate is
 * enabled. Any other capability has no pending work and yields 0. Accepts the sync store or the application database.
 */
export function optInPendingCount(db: Store | OdwDatabase, connectionId: string, capability: string): number {
  if (capability !== COMMIT_STATS) return 0;
  const store = db instanceof Store ? db : new Store(db.$client);
  const conn = store.get<{ developer_id: string | null; capabilities_json: string | null }>(
    'SELECT developer_id, capabilities_json FROM provider_connection WHERE id = ?',
    connectionId,
  );
  if (conn === undefined || conn.developer_id === null) return 0;
  const developerId = conn.developer_id;
  const { optIn } = storedStatsCapability(conn.capabilities_json);
  let count = 0;
  for (const repo of store.all<{ id: string }>(
    `SELECT id FROM repository WHERE connection_id = ? AND access_state = 'accessible' AND excluded_by_user = 0 ORDER BY id`,
    connectionId,
  )) {
    count += shasMissingStats(store, connectionId, developerId, repo.id, optIn).length;
  }
  return count;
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
export function applyDetail(ctx: HandlerContext, repositoryId: string, sha: string, d: CommitDetailDTO): void {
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
  // The canonical stats follow every observation of the SHA in priority order: a connection whose diffstat answered
  // 404 never downgrades stats another connection holds; disagreeing sums are flagged (§8 stats_conflict).
  recomputeCanonicalStats(store, s.sha);
}

/**
 * The payload SHAs, in payload order, minus those already holding line stats or settled as unavailable for good (and
 * merge commits when skipped).
 */
function pendingShas(
  store: Store,
  connectionId: string,
  repositoryId: string,
  shas: readonly string[],
  optIn: CapabilityOptIn | undefined,
): string[] {
  const skipMerges = optIn?.skipMergeCommits === true;
  const done = new Set(
    store
      .all<{ sha: string }>(
        `SELECT o.sha FROM commit_observation o, json_each(?) j
          WHERE o.connection_id = ? AND o.repository_id = ? AND o.sha = j.value
            AND (o.lines_status = 'available' OR (o.lines_status = 'unavailable' AND o.lines_reason IN ${SETTLED_REASONS})
              ${skipMerges ? 'OR json_array_length(o.parent_shas_json) > 1' : ''})`,
        JSON.stringify(shas),
        connectionId,
        repositoryId,
      )
      .map((r) => r.sha),
  );
  return [...new Set(shas)].filter((sha) => !done.has(sha));
}

export async function commitStats(
  ctx: HandlerContext,
  payload: { repositoryId: string; batch: string; shas: string[] },
): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.getCommitStats === undefined) return 'succeeded';
  const gate = statsGate(store, conn, adapter);
  // A disabled gate (opt-in turned off while jobs were queued, or stats now unavailable) finishes without a call.
  if (!gate.enabled) return 'succeeded';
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
  // Resume: SHAs whose stats a previous attempt already stored are not requested again; merge commits are not
  // requested when the opt-in skips them.
  const shas = pendingShas(store, conn.id, repo.id, payload.shas, gate.optIn);
  if (shas.length === 0) return 'succeeded';
  let result: HandlerResult = 'succeeded';
  for await (const page of adapter.getCommitStats(ref, shas as Sha[], ctx.signal)) {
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
    // The gate is read again (fresh from provider_connection) before the next page is pulled: once the opt-in is
    // turned off (or stats become unavailable), the loop ends here, so the adapter makes no further request and
    // nothing more is stored. Like a gate found off at the start, this finishes the job without marking anything.
    if (!statsGate(store, conn, adapter).enabled) break;
  }
  return result;
}
