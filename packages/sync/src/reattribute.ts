// Retroactive attribution after alias changes (§10.4, §12.4 step 4): no provider call. The only re-walks are of
// filtered repositories (§12.4 filtered mode): one that is no longer eligible leaves the mode (its next run walks
// unfiltered), and one whose author filter changed gets a targeted repo.commits. A repository holding own rows stored
// before their bot flag was collected (migration 0006) also gets a repo.commits: those rows are never promoted, and
// its observation pass fetches them in full instead (§10.3).
import { recomputeAttributionAll } from './handlers/attribution.js';
import { eligibleFilter, exitFilteredMode, updateFilterHash } from './handlers/commits-filtered.js';
import { detailBatches, shasMissingDetail } from './handlers/detail.js';
import { shasMissingStats, statsBatches, statsGate } from './handlers/stats.js';
import type { JobSpec } from './jobs.js';
import { PROMOTE_CHUNK, promoteSeenRow, type PromotableSeenRow } from './observation.js';
import type { Store } from './store.js';
import { iso } from './time.js';
import type { ReattributeResult } from './types.js';

/** Enqueues a job outside any run (run_id NULL); true when a new job row was created. */
export type EnqueueDetached = (connectionId: string, spec: JobSpec) => boolean;

/** Which optional adapter methods a connection's adapter implements. */
export interface AdapterMethods {
  commitStats: boolean;
  commitDetails: boolean;
}

/** The known optional methods of a connection's adapter; `undefined` when no adapter of it was built yet. */
export type AdapterMethodsLookup = (connectionId: string) => AdapterMethods | undefined;

/** Own (non-rejected alias) rows `s` of connection `c` without an observation in their repository. */
const OWN_UNOBSERVED = `
     NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.repository_id = s.repository_id AND o.sha = s.sha)
     AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = c.developer_id AND a.status <> 'rejected' AND (
           (a.kind = 'provider_account' AND a.provider = c.provider AND a.instance_base_url = c.instance_base_url
              AND a.external_user_id = s.author_user_id)
        OR (a.kind = 'email' AND s.author_email_norm IS NOT NULL AND a.email_norm = s.author_email_norm)))`;

/**
 * Reachable stored rows of the developer's connections authored by a non-rejected alias that have no observation
 * in their repository yet, one keyset page (after `(repository_id, sha)`, at most `LIMIT` rows) at a time. A row with no date at all (author, committer or provider) cannot satisfy provider_date and
 * stays unpromoted, and so does a row whose bot flag was never collected (`author_is_bot_pending`).
 */
const PROMOTABLE = `
  SELECT r.connection_id, s.repository_id, s.sha, s.parents_json, s.author_user_id, s.author_email_norm,
         s.author_date, s.committer_date, s.provider_date, s.provider_date_kind, s.author_is_bot
    FROM repo_seen_sha s
    JOIN repository r ON r.id = s.repository_id
    JOIN provider_connection c ON c.id = r.connection_id
   WHERE c.developer_id = ? AND s.reachable = 1
     AND (s.author_date IS NOT NULL OR s.committer_date IS NOT NULL OR s.provider_date IS NOT NULL)
     AND s.author_is_bot_pending = 0
     AND ${OWN_UNOBSERVED}
     AND (s.repository_id, s.sha) > (?, ?)
   ORDER BY s.repository_id, s.sha
   LIMIT ?`;

/**
 * Repositories a run would walk (enabled connection, accessible, not excluded) that hold reachable own rows without an
 * observation whose bot flag was never collected: each gets a repo.commits, whose observation pass fetches them. A
 * filtered repository's run has no observation pass and only lists the account's commits since rangeStart - 30 d, so
 * rows outside that window are not fetched; that run records them as observation_unavailable instead.
 */
const PENDING_BOT_FLAG = `
  SELECT DISTINCT r.connection_id, r.id AS repository_id
    FROM repo_seen_sha s
    JOIN repository r ON r.id = s.repository_id
    JOIN provider_connection c ON c.id = r.connection_id
   WHERE c.developer_id = ? AND s.reachable = 1 AND s.author_is_bot_pending = 1
     AND c.status <> 'disabled' AND r.access_state = 'accessible' AND r.excluded_by_user = 0
     AND ${OWN_UNOBSERVED}
   ORDER BY r.id`;

/**
 * Filtered repositories of the developer's connections: an ineligible one leaves filtered mode; an eligible one whose
 * filter hash changed records the new hash and, when a run would walk it (enabled connection, accessible and not
 * excluded), gets a targeted `repo.commits` (branches walked under the old hash are re-walked from rangeStart - 30 d).
 */
function revisitFilteredRepositories(store: Store, developerId: string, now: string, enqueue: EnqueueDetached): void {
  for (const r of store.all<{
    repository_id: string;
    author_filter_hash: string;
    id: string;
    developer_id: string;
    provider: string;
    instance_base_url: string;
    external_account_id: string;
    walkable: number;
  }>(
    `SELECT k.repository_id, k.author_filter_hash, c.id, c.developer_id, c.provider, c.instance_base_url, c.external_account_id,
            (c.status <> 'disabled' AND r.access_state = 'accessible' AND r.excluded_by_user = 0) AS walkable
       FROM sync_checkpoint k
       JOIN provider_connection c ON c.id = k.connection_id
       JOIN repository r ON r.id = k.repository_id
      WHERE c.developer_id = ? AND k.stream = 'commits' AND k.author_filter_hash IS NOT NULL
      ORDER BY k.repository_id`,
    developerId,
  )) {
    const filter = eligibleFilter(store, {
      id: r.id,
      developerId: r.developer_id,
      provider: r.provider,
      instanceBaseUrl: r.instance_base_url,
      externalAccountId: r.external_account_id,
    });
    // One transaction per repository: the new hash and the targeted walk it calls for are stored together, so a crash
    // never leaves an updated hash without its walk (the next pass would see no change and enqueue nothing).
    store.tx(() => {
      if (filter === undefined) {
        exitFilteredMode(store, r.id, r.repository_id, now);
      } else if (filter.hash !== r.author_filter_hash) {
        updateFilterHash(store, r.id, r.repository_id, filter.hash, now);
        // Only a repository a run would walk gets the targeted walk now; any other one re-walks when it is walked again.
        if (r.walkable === 1) enqueue(r.id, { type: 'repo.commits', payload: { repositoryId: r.repository_id } });
      }
    });
  }
}

/**
 * (i) Promote (and enqueue `repo.commits` for repositories with own rows that cannot be promoted because their bot
 * flag was never collected), (ii) recompute attribution store-wide, (iii) enqueue `commit.stats` batches (run_id NULL)
 * for attributed SHAs whose stats are missing, when the stats gate is enabled, and (iv) enqueue `commit.detail` batches
 * for promoted observations lacking their detail, when the connection's adapter is known to implement
 * `getCommitDetails` (otherwise the next `repo.commits` of the repository enqueues them). Before that, filtered
 * repositories are revisited (exit or targeted re-walk). Every developer is processed.
 *
 * Not one transaction (S7: no write transaction much above WRITE_CHUNK rows, so the web process's short busy timeout
 * holds while this runs): promotions go PROMOTE_CHUNK rows per transaction with keyset pagination, the attribution
 * recompute WRITE_CHUNK SHAs per transaction, each filtered repository and each enqueue in its own. Every step is
 * derived from stored state and idempotent (a promoted row leaves PROMOTABLE, the recompute writes only the
 * difference, enqueues are deduplicated), so a run stopped part-way is completed by the next one.
 *
 * It is therefore no longer atomic: a call that stops part-way (crash, busy database) leaves a partial state readers can
 * see, some rows promoted and the attribution recomputed for only part of the SHAs, until the next reattribute or
 * attribution recompute (an alias change, a sync run) heals it.
 */
export function reattribute(
  store: Store,
  nowMs: number,
  enqueue: EnqueueDetached,
  adapterMethods: AdapterMethodsLookup = () => undefined,
): ReattributeResult {
  const now = iso(nowMs);
  const result: ReattributeResult = { attributed: 0, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 };
  for (const dev of store.all<{ id: string }>('SELECT id FROM developer ORDER BY id')) {
    revisitFilteredRepositories(store, dev.id, now, enqueue);
    let after: [string, string] = ['', ''];
    for (;;) {
      const page = store.tx(() => {
        const rows = store.all<PromotableSeenRow>(PROMOTABLE, dev.id, after[0], after[1], PROMOTE_CHUNK);
        for (const row of rows) promoteSeenRow(store, row, nowMs, now);
        return rows;
      });
      result.promoted += page.length;
      const last = page[page.length - 1];
      if (last === undefined || page.length < PROMOTE_CHUNK) break;
      after = [last.repository_id, last.sha];
    }
    for (const r of store.all<{ connection_id: string; repository_id: string }>(PENDING_BOT_FLAG, dev.id)) {
      enqueue(r.connection_id, { type: 'repo.commits', payload: { repositoryId: r.repository_id } });
    }
    const delta = recomputeAttributionAll(store, dev.id, now);
    result.attributed += delta.attributed;
    result.unattributed += delta.unattributed;
    for (const repo of store.all<{ id: string; connection_id: string }>(
      `SELECT r.id, r.connection_id FROM repository r
         JOIN provider_connection c ON c.id = r.connection_id
        WHERE c.developer_id = ? AND c.status <> 'disabled' AND r.access_state = 'accessible' AND r.excluded_by_user = 0
        ORDER BY r.id`,
      dev.id,
    )) {
      const methods = adapterMethods(repo.connection_id);
      if (methods?.commitDetails === true) {
        for (const b of detailBatches(shasMissingDetail(store, repo.connection_id, repo.id))) {
          enqueue(repo.connection_id, {
            type: 'commit.detail',
            payload: { repositoryId: repo.id, batch: b.batch, shas: b.shas },
          });
        }
      }
      const gate = statsGate(
        store,
        { id: repo.connection_id },
        methods === undefined ? undefined : methods.commitStats ? { getCommitStats: true } : {},
      );
      if (!gate.enabled) continue;
      for (const b of statsBatches(shasMissingStats(store, repo.connection_id, dev.id, repo.id, gate.optIn))) {
        const created = enqueue(repo.connection_id, {
          type: 'commit.stats',
          payload: { repositoryId: repo.id, batch: b.batch, shas: b.shas },
        });
        if (created) result.statsJobsEnqueued++;
      }
    }
  }
  return result;
}
