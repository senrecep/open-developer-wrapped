// Read models for the HTTP layer (§12.5, §12.6).
import type { ProviderRegistry } from '@odw/provider-sdk';
import type { Store } from './store.js';
import {
  JOB_STATES,
  type CoverageReason,
  type CoverageReport,
  type CoverageSource,
  type IssueView,
  type JobState,
  type JobView,
  type RunView,
  type SyncView,
  type SyncTrigger,
  type RunOutcome,
} from './types.js';

function zeroCounts(): Record<JobState, number> {
  return Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
}

function repoName(store: Store, payloadJson: string): string | null {
  const p = JSON.parse(payloadJson) as { repositoryId?: unknown };
  if (typeof p.repositoryId !== 'string') return null;
  return (
    store.get<{ full_name: string }>('SELECT full_name FROM repository WHERE id = ?', p.repositoryId)?.full_name ?? null
  );
}

export function buildView(store: Store, q: { connectionId?: string; limitRuns?: number }): SyncView {
  const limit = Math.max(1, Math.min(q.limitRuns ?? 20, 500));
  const where = q.connectionId === undefined ? '' : 'WHERE connection_id = ?';
  const args = q.connectionId === undefined ? [] : [q.connectionId];
  const runRows = store.all<{
    id: string;
    connection_id: string;
    trigger: string;
    started_at: string;
    finished_at: string | null;
    outcome: string | null;
  }>(
    `SELECT id, connection_id, trigger, started_at, finished_at, outcome FROM sync_run ${where} ORDER BY started_at DESC, id DESC LIMIT ?`,
    ...args,
    limit,
  );
  const runs: RunView[] = [];
  const jobs: JobView[] = [];
  for (const r of runRows) {
    const counts = zeroCounts();
    for (const c of store.all<{ state: JobState; n: number }>(
      'SELECT state, COUNT(*) AS n FROM sync_job WHERE run_id = ? GROUP BY state',
      r.id,
    )) {
      counts[c.state] = c.n;
    }
    const waiting = store.get<{ t: string | null }>(
      "SELECT MIN(run_after) AS t FROM sync_job WHERE run_id = ? AND state IN ('waiting','retry_scheduled')",
      r.id,
    );
    runs.push({
      runId: r.id,
      connectionId: r.connection_id,
      trigger: r.trigger as SyncTrigger,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      outcome: r.outcome as RunOutcome | null,
      jobCounts: counts,
      waitingUntil: waiting?.t ?? null,
    });
    for (const j of store.all<{
      id: string;
      type: string;
      state: JobState;
      attempt: number;
      run_after: string;
      payload_json: string;
      last_error_json: string | null;
    }>(
      'SELECT id, type, state, attempt, run_after, payload_json, last_error_json FROM sync_job WHERE run_id = ? ORDER BY created_at, id',
      r.id,
    )) {
      const err = j.last_error_json === null ? null : (JSON.parse(j.last_error_json) as { code?: unknown });
      jobs.push({
        id: j.id,
        runId: r.id,
        type: j.type,
        state: j.state,
        attempt: j.attempt,
        runAfter: j.run_after,
        repoFullName: repoName(store, j.payload_json),
        lastErrorCode: err !== null && typeof err.code === 'string' ? err.code : null,
      });
    }
  }
  const issues: IssueView[] = store
    .all<{
      code: string;
      connection_id: string;
      full_name: string | null;
      stream: string;
      first_seen_at: string;
      last_seen_at: string;
      detail_json: string | null;
    }>(
      `SELECT i.code, i.connection_id, r.full_name, i.stream, i.first_seen_at, i.last_seen_at, i.detail_json
       FROM sync_issue i LEFT JOIN repository r ON r.id = i.repository_id
       WHERE i.resolved_at IS NULL ${q.connectionId === undefined ? '' : 'AND i.connection_id = ?'}
       ORDER BY i.last_seen_at DESC`,
      ...args,
    )
    .map((i) => ({
      code: i.code,
      connectionId: i.connection_id,
      repoFullName: i.full_name,
      stream: i.stream,
      firstSeenAt: i.first_seen_at,
      lastSeenAt: i.last_seen_at,
      detail: i.detail_json === null ? {} : (JSON.parse(i.detail_json) as IssueView['detail']),
    }));
  const rateLimits = store
    .all<{
      connection_id: string;
      bucket: string;
      remaining: number;
      reset_at: string;
    }>(
      `SELECT c.id AS connection_id, b.bucket, b.remaining, b.reset_at FROM rate_bucket_state b
       JOIN provider_connection c ON c.external_account_id = b.provider_user_id
         AND (c.instance_base_url = b.host OR instr(c.instance_base_url, '://' || b.host) > 0)
       ${q.connectionId === undefined ? '' : 'WHERE c.id = ?'} ORDER BY c.id, b.bucket`,
      ...args,
    )
    .map((b) => ({
      connectionId: b.connection_id,
      bucket: b.bucket,
      remaining: b.remaining,
      resetAt: b.reset_at,
    }));
  return { runs, jobs, issues, rateLimits };
}

export function buildCoverage(store: Store, registry: ProviderRegistry, connectionId: string): CoverageReport {
  const conn = store.get<{ provider: string; auth_method_id: string }>(
    'SELECT provider, auth_method_id FROM provider_connection WHERE id = ?',
    connectionId,
  );
  let writeCapable = false;
  if (conn !== undefined) {
    try {
      const manifest = registry.get(conn.provider as Parameters<ProviderRegistry['get']>[0]).manifest;
      writeCapable = manifest.authMethods.some((m) => m.id === conn.auth_method_id && m.access === 'read_write');
    } catch {
      writeCapable = false;
    }
  }
  const agg = store.get<{
    g: string | null;
    reach: number | null;
    excl: number | null;
  }>(
    `SELECT MAX(last_checked_at) AS g, SUM(status = 'reachable') AS reach, SUM(status = 'excluded') AS excl
     FROM coverage_item WHERE connection_id = ?`,
    connectionId,
  );
  return {
    connectionId,
    authMethodId: conn?.auth_method_id ?? '',
    writeCapable,
    generatedAt: agg?.g ?? null,
    reachableCount: agg?.reach ?? 0,
    excludedCount: agg?.excl ?? 0,
    unreachable: store
      .all<{
        full_name: string;
        reason: CoverageReason;
        source: CoverageSource;
      }>(
        // A repository this connection cannot reach is not a gap when another connection of the same account (for
        // example a second fine-grained token for another resource owner) reaches it and still syncs: a sibling that
        // was disconnected with its data kept, needs re-authorization or awaits approval keeps stale `reachable` rows and fills no gap.
        `SELECT ci.full_name, ci.reason, ci.source FROM coverage_item ci
         WHERE ci.connection_id = ? AND ci.status = 'unreachable'
           AND NOT EXISTS (
             SELECT 1 FROM coverage_item other
             JOIN provider_connection sib ON sib.id = other.connection_id
             JOIN provider_connection me ON me.id = ci.connection_id
             WHERE other.full_name = ci.full_name AND other.status = 'reachable' AND sib.id <> me.id
               AND sib.status NOT IN ('disabled', 'needs_reauth', 'pending_approval')
               AND sib.provider = me.provider AND sib.instance_base_url = me.instance_base_url
               AND sib.external_account_id = me.external_account_id)
         ORDER BY ci.full_name`,
        connectionId,
      )
      .map((u) => ({
        fullName: u.full_name,
        reason: u.reason,
        source: u.source,
      })),
    restricted: store.all<{ year: number; count: number }>(
      'SELECT year, count FROM coverage_restricted WHERE connection_id = ? ORDER BY year',
      connectionId,
    ),
  };
}
