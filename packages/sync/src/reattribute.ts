// Retroactive attribution after alias changes (§10.4, §12.4 step 4): no provider call. The only re-walks are of
// filtered repositories (§12.4 filtered mode): one that is no longer eligible leaves the mode (its next run walks
// unfiltered), and one whose author filter changed gets a targeted repo.commits.
import { recomputeAttributionAll } from './handlers/attribution.js';
import { eligibleFilter, exitFilteredMode, updateFilterHash } from './handlers/commits-filtered.js';
import { detailBatches, shasMissingDetail } from './handlers/detail.js';
import { shasMissingStats, statsBatches, statsGate } from './handlers/stats.js';
import type { JobSpec } from './jobs.js';
import { promoteSeenRow, type PromotableSeenRow } from './observation.js';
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

/**
 * Reachable stored rows of the developer's connections authored by a non-rejected alias that have no observation
 * in their repository yet. A row with no date at all (author, committer or provider) cannot satisfy provider_date and
 * stays unpromoted.
 */
const PROMOTABLE = `
  SELECT r.connection_id, s.repository_id, s.sha, s.parents_json, s.author_user_id, s.author_email_norm,
         s.author_date, s.committer_date, s.provider_date, s.provider_date_kind
    FROM repo_seen_sha s
    JOIN repository r ON r.id = s.repository_id
    JOIN provider_connection c ON c.id = r.connection_id
   WHERE c.developer_id = ? AND s.reachable = 1
     AND (s.author_date IS NOT NULL OR s.committer_date IS NOT NULL OR s.provider_date IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.repository_id = s.repository_id AND o.sha = s.sha)
     AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = c.developer_id AND a.status <> 'rejected' AND (
           (a.kind = 'provider_account' AND a.provider = c.provider AND a.instance_base_url = c.instance_base_url
              AND a.external_user_id = s.author_user_id)
        OR (a.kind = 'email' AND s.author_email_norm IS NOT NULL AND a.email_norm = s.author_email_norm)))
   ORDER BY s.repository_id, s.sha`;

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
    if (filter === undefined) {
      exitFilteredMode(store, r.id, r.repository_id, now);
    } else if (filter.hash !== r.author_filter_hash) {
      updateFilterHash(store, r.id, r.repository_id, filter.hash, now);
      // Only a repository a run would walk gets the targeted walk now; any other one re-walks when it is walked again.
      if (r.walkable === 1) enqueue(r.id, { type: 'repo.commits', payload: { repositoryId: r.repository_id } });
    }
  }
}

/**
 * One transaction: (i) promote, (ii) recompute attribution store-wide, (iii) enqueue `commit.stats` batches (run_id
 * NULL) for attributed SHAs whose stats are missing, when the stats gate is enabled, and (iv) enqueue `commit.detail`
 * batches for promoted observations lacking their detail, when the connection's adapter is known to implement
 * `getCommitDetails` (otherwise the next `repo.commits` of the repository enqueues them). Before that, filtered
 * repositories are revisited (exit or targeted re-walk). Every developer is processed.
 */
export function reattribute(
  store: Store,
  nowMs: number,
  enqueue: EnqueueDetached,
  adapterMethods: AdapterMethodsLookup = () => undefined,
): ReattributeResult {
  const now = iso(nowMs);
  return store.tx(() => {
    const result: ReattributeResult = { attributed: 0, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 };
    for (const dev of store.all<{ id: string }>('SELECT id FROM developer ORDER BY id')) {
      revisitFilteredRepositories(store, dev.id, now, enqueue);
      for (const row of store.all<PromotableSeenRow>(PROMOTABLE, dev.id)) {
        promoteSeenRow(store, row, nowMs, now);
        result.promoted++;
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
  });
}
