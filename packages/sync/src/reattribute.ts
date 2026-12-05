// Retroactive attribution after alias changes (§10.4, §12.4 step 4): no re-walk and no provider call.
import { recomputeAttributionAll } from './handlers/attribution.js';
import { shasMissingStats, statsBatches } from './handlers/stats.js';
import type { JobSpec } from './jobs.js';
import { writeObservation } from './observation.js';
import { id, type Store } from './store.js';
import { iso } from './time.js';
import type { ReattributeResult } from './types.js';

/** Enqueues a job outside any run (run_id NULL); true when a new job row was created. */
export type EnqueueDetached = (connectionId: string, spec: JobSpec) => boolean;

interface SeenRow {
  connection_id: string;
  repository_id: string;
  sha: string;
  parents_json: string;
  author_user_id: string | null;
  author_email_norm: string | null;
  author_date: string | null;
  committer_date: string | null;
}

/**
 * Reachable stored rows of the developer's connections authored by a non-rejected alias that have no observation
 * in their repository yet. A row with neither date cannot satisfy provider_date and stays unpromoted.
 */
const PROMOTABLE = `
  SELECT r.connection_id, s.repository_id, s.sha, s.parents_json, s.author_user_id, s.author_email_norm,
         s.author_date, s.committer_date
    FROM repo_seen_sha s
    JOIN repository r ON r.id = s.repository_id
    JOIN provider_connection c ON c.id = r.connection_id
   WHERE c.developer_id = ? AND s.reachable = 1
     AND (s.author_date IS NOT NULL OR s.committer_date IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM commit_observation o WHERE o.repository_id = s.repository_id AND o.sha = s.sha)
     AND EXISTS (SELECT 1 FROM identity_alias a WHERE a.developer_id = c.developer_id AND a.status <> 'rejected' AND (
           (a.kind = 'provider_account' AND a.provider = c.provider AND a.instance_base_url = c.instance_base_url
              AND a.external_user_id = s.author_user_id)
        OR (a.kind = 'email' AND s.author_email_norm IS NOT NULL AND a.email_norm = s.author_email_norm)))
   ORDER BY s.repository_id, s.sha`;

function promote(store: Store, row: SeenRow, nowMs: number, now: string): void {
  const date = (value: string | null) =>
    value === null
      ? { status: 'unavailable' as const, reason: 'not_provided', value: null }
      : { status: 'available' as const, reason: null, value };
  const providerDate = (row.committer_date ?? row.author_date) as string;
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
    authorIsBot: null,
    committerUserId: null,
    committerEmailNorm: null,
    authorDate: date(row.author_date),
    // The graph row keeps no raw author date; the stats batch the promotion enqueues fills it (§12.4 step 4).
    authorDateRaw: null,
    committerDate: date(row.committer_date),
    providerDate,
    providerDateKind: row.committer_date !== null ? 'committer' : 'author',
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

/** False only when the connection's stored capabilities say commit stats are unavailable. */
function statsSupported(capabilitiesJson: string | null): boolean {
  if (capabilitiesJson === null) return true;
  const caps = JSON.parse(capabilitiesJson) as { states?: Record<string, { support?: string } | undefined> };
  return caps.states?.['commitStats']?.support !== 'unavailable';
}

/**
 * One transaction: (i) promote, (ii) recompute attribution store-wide, (iii) enqueue `commit.stats` batches (run_id
 * NULL) for attributed SHAs whose stats are missing. Every developer is processed.
 */
export function reattribute(store: Store, nowMs: number, enqueue: EnqueueDetached): ReattributeResult {
  const now = iso(nowMs);
  return store.tx(() => {
    const result: ReattributeResult = { attributed: 0, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 };
    for (const dev of store.all<{ id: string }>('SELECT id FROM developer ORDER BY id')) {
      for (const row of store.all<SeenRow>(PROMOTABLE, dev.id)) {
        promote(store, row, nowMs, now);
        result.promoted++;
      }
      const delta = recomputeAttributionAll(store, dev.id, now);
      result.attributed += delta.attributed;
      result.unattributed += delta.unattributed;
      for (const repo of store.all<{ id: string; connection_id: string; capabilities_json: string | null }>(
        `SELECT r.id, r.connection_id, c.capabilities_json FROM repository r
           JOIN provider_connection c ON c.id = r.connection_id
          WHERE c.developer_id = ? AND c.status <> 'disabled' AND r.access_state = 'accessible' AND r.excluded_by_user = 0
          ORDER BY r.id`,
        dev.id,
      )) {
        if (!statsSupported(repo.capabilities_json)) continue;
        for (const b of statsBatches(shasMissingStats(store, repo.connection_id, dev.id, repo.id))) {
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
