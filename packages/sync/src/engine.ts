// Job queue, state machine and run lifecycle (§12.1-§12.3). Single process; event-driven pump.
import { enqueueJob, type EnqueueJobResult } from '@odw/db';
import { isProviderFailure, MAX_RATE_BACKOFF_MS, type ProviderAdapter, type ProviderError, type ProviderRegistry } from '@odw/provider-sdk';
import { DEFAULT_BOUNDARY_K, DEFAULT_FILTERED_THRESHOLD_PER_YEAR, repoCommits } from './handlers/commits.js';
import { coverageCheck } from './handlers/coverage.js';
import type { ConnectionRow, HandlerContext, HandlerResult } from './handlers/context.js';
import { discover } from './handlers/discover.js';
import { connectionCalendar } from './handlers/calendar.js';
import { repoLanguages } from './handlers/languages.js';
import { pullRequestDetails, pullRequests } from './handlers/prs.js';
import { commitDetail } from './handlers/detail.js';
import { commitStats } from './handlers/stats.js';
import { repairCanonicalCommits } from './observation.js';
import { JOB_PRIORITY, dedupeKey, isJobType, parsePayload, type JobSpec, type JobType } from './jobs.js';
import { reattribute, type AdapterMethods } from './reattribute.js';
import { id, recordIssue, Store } from './store.js';
import { addMs, iso } from './time.js';
import {
  SyncRequestError,
  type CoverageReport,
  type ReattributeResult,
  type RunOutcome,
  type SyncEngineDeps,
  type SyncTrigger,
  type SyncView,
  type TestableSyncEngine,
} from './types.js';
import { buildCoverage, buildView } from './view.js';

const CLAIMABLE = "('queued','waiting','retry_scheduled')";
const NON_TERMINAL = "('queued','running','waiting','retry_scheduled','blocked_auth')";
export const MAX_ATTEMPTS = 6;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 15 * 60_000;
const MIN_RATE_WAIT_MS = 60_000;
/**
 * Longest a rate-limited job is parked; provider windows are at most an hour, so a longer hint is hostile or broken.
 * The same bound the rate governor applies to adopted resets (`MAX_RATE_BACKOFF_MS`).
 */
const MAX_RATE_WAIT_MS = MAX_RATE_BACKOFF_MS;
/** Largest delay a Node timer honours; a longer one overflows and fires after 1 ms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
/** Lease defaults (plan §14.4): a 60 s lease renewed every 15 s; the queue is polled every second. */
export const DEFAULT_LEASE_TTL_MS = 60_000;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_POLL_MS = 1_000;
export const DEFAULT_CANCEL_WAIT_MS = 30_000;
/** A job is not claimed while "Delete everything" holds the database maintenance lock. */
const NO_WIPE_LOCK = "NOT EXISTS (SELECT 1 FROM maintenance_lock WHERE name = 'db' AND holder = 'wipe' AND expires_at > ?)";

interface Lease {
  owner: string;
  ttlMs: number;
  heartbeatMs: number;
  pollMs: number;
  cancelWaitMs: number;
}

/** Deterministic backoff after the n-th failed attempt (n >= 1): 2s * 2^(n-1), capped at 15 min. */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

type Handler = (ctx: HandlerContext, payload: unknown) => Promise<HandlerResult>;

const HANDLERS: Partial<Record<JobType, Handler>> = {
  'connection.discover': (ctx) => discover(ctx),
  'coverage.check': (ctx) => coverageCheck(ctx),
  'repo.commits': (ctx, payload) => repoCommits(ctx, payload as { repositoryId: string }),
  'commit.stats': (ctx, payload) => commitStats(ctx, payload as { repositoryId: string; batch: string; shas: string[] }),
  'commit.detail': (ctx, payload) => commitDetail(ctx, payload as { repositoryId: string; batch: string; shas: string[] }),
  prs: (ctx) => pullRequests(ctx),
  'pr.details': (ctx, payload) => pullRequestDetails(ctx, payload as { pullRequestId: string }),
  'repo.languages': (ctx, payload) => repoLanguages(ctx, payload as { repositoryId: string }),
  'connection.calendar': (ctx, payload) => connectionCalendar(ctx, payload as { year: number }),
};

interface JobRow {
  id: string;
  run_id: string | null;
  connection_id: string | null;
  type: string;
  attempt: number;
  payload_json: string;
}

interface Running {
  controller: AbortController;
  connectionId: string | null;
  runId: string | null;
  done: Promise<void>;
  stopping: boolean;
  /** Lease mode: when the lease was last renewed (engine clock, ms). */
  renewedAt: number;
  /** Lease mode: the lease was lost (taken over or the row is gone); the job must not write its outcome. */
  lost: boolean;
}

type Outcome =
  | {
      state: 'succeeded' | 'partial' | 'failed' | 'cancelled' | 'blocked_auth';
      code?: string;
    }
  | {
      state: 'waiting' | 'retry_scheduled';
      runAfter: string;
      code: string;
      refundAttempt: boolean;
    };

/** A job's write was refused because this engine no longer holds the job's lease (lease-checked writes). */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
  constructor() {
    super('the job lease is no longer held by this worker');
  }
}

class Engine implements TestableSyncEngine {
  private readonly store: Store;
  private readonly maxParallel: number;
  private readonly maxPerConnection: number;
  private readonly running = new Map<string, Running>();
  private started = false;
  private stopped = false;
  private timer: AbortController | null = null;
  private waiters: Array<() => void> = [];
  /** Optional adapter methods per connection, learnt whenever a handler builds the connection's adapter. */
  private readonly adapterMethods = new Map<string, AdapterMethods>();
  private readonly lease: Lease | null;

  constructor(private readonly deps: SyncEngineDeps) {
    this.store = new Store(deps.db.$client);
    this.maxParallel = Math.max(1, deps.limits?.maxParallel ?? 4);
    this.maxPerConnection = Math.max(1, deps.limits?.maxPerConnection ?? 2);
    const l = deps.lease;
    this.lease =
      l === undefined
        ? null
        : {
            owner: l.owner,
            ttlMs: Math.max(1, l.ttlMs ?? DEFAULT_LEASE_TTL_MS),
            heartbeatMs: Math.max(1, l.heartbeatMs ?? DEFAULT_HEARTBEAT_MS),
            pollMs: Math.max(1, l.pollMs ?? DEFAULT_POLL_MS),
            cancelWaitMs: Math.max(0, l.cancelWaitMs ?? DEFAULT_CANCEL_WAIT_MS),
          };
  }

  private nowMs(): number {
    return this.deps.clock.now().getTime();
  }

  private now(): string {
    return iso(this.nowMs());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    // A crash leaves jobs `running`; nothing is running in this fresh process, so they go back to the queue. With
    // leases another process may be running them: they are taken over only once their lease has expired (claimNext).
    // A lease a split deployment left behind (switched back to one process, or a restored backup) is cleared with it.
    if (this.lease === null)
      this.store.run(
        `UPDATE sync_job SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE state = 'running'`,
        this.now(),
      );
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.timer?.abort();
    this.timer = null;
    for (const r of this.running.values()) {
      r.stopping = true;
      r.controller.abort();
    }
    await Promise.all([...this.running.values()].map((r) => r.done));
    this.notifyIfSettled();
  }

  settled(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.notifyIfSettled();
    });
  }

  requestSync(connectionId: string, trigger: SyncTrigger): { runId: string; deduped: boolean } {
    const conn = this.connection(connectionId);
    if (conn === undefined) throw new SyncRequestError('connection_not_found', 'connection not found');
    if (conn.status === 'disabled') throw new SyncRequestError('connection_disabled', 'connection is disabled');
    const result = this.store.tx(() => {
      // Detached jobs (no run: reattribution's stats, detail and walk jobs) parked in blocked_auth are requeued on
      // every request too (§12.3 "blocked_auth --> queued"). Left parked, a run's enqueue of the same dedupe key would
      // reuse the blocked job and finish 'ok' without its work ever running.
      const detached = this.store.all<{ dedupe_key: string; type: string }>(
        "SELECT dedupe_key, type FROM sync_job WHERE connection_id = ? AND run_id IS NULL AND state = 'blocked_auth'",
        connectionId,
      );
      for (const d of detached) {
        enqueueJob(this.deps.db, {
          type: d.type,
          dedupeKey: d.dedupe_key,
          connectionId,
          runId: null,
          runAfter: this.now(),
          requeueBlocked: true,
          now: this.now(),
        });
      }
      const open = this.store.get<{ id: string }>(
        'SELECT id FROM sync_run WHERE connection_id = ? AND finished_at IS NULL ORDER BY started_at LIMIT 1',
        connectionId,
      );
      if (open !== undefined) {
        const blocked = this.store.all<{
          dedupe_key: string;
          type: string;
          payload_json: string;
        }>("SELECT dedupe_key, type, payload_json FROM sync_job WHERE run_id = ? AND state = 'blocked_auth'", open.id);
        for (const b of blocked) {
          enqueueJob(this.deps.db, {
            type: b.type,
            dedupeKey: b.dedupe_key,
            connectionId,
            runId: open.id,
            runAfter: this.now(),
            requeueBlocked: true,
            now: this.now(),
          });
        }
        return { runId: open.id, deduped: true };
      }
      const runId = id(this.nowMs());
      // Canonical commits written in write order (an older build, or a path that rebuilds them another way) are put
      // back into priority order before the run adds anything; idempotent, inside the transaction that opens the run.
      repairCanonicalCommits(this.store);
      this.store.run(
        'INSERT INTO sync_run (id, connection_id, trigger, started_at) VALUES (?, ?, ?, ?)',
        runId,
        connectionId,
        trigger,
        this.now(),
      );
      this.enqueue(connectionId, runId, {
        type: 'connection.discover',
        payload: {},
      });
      return { runId, deduped: false };
    });
    this.pump();
    return result;
  }

  async cancelRun(runId: string): Promise<boolean> {
    const run = this.store.get<{ finished_at: string | null }>('SELECT finished_at FROM sync_run WHERE id = ?', runId);
    if (run === undefined || run.finished_at !== null) return false;
    this.store.tx(() => {
      this.store.run(
        `UPDATE sync_job SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE run_id = ? AND state IN ${NON_TERMINAL} AND state <> 'running'`,
        this.now(),
        this.now(),
        runId,
      );
      // Lease mode: a job another process runs is marked cancelled too; that process sees it on its next poll,
      // stops, and only lets go of the lease (its outcome is not written over the cancellation).
      if (this.lease !== null) this.cancelRemoteRunning('run_id = ?', runId);
      this.store.run(
        "UPDATE sync_run SET finished_at = ?, outcome = 'cancelled' WHERE id = ? AND finished_at IS NULL",
        this.now(),
        runId,
      );
    });
    const waits: Array<Promise<void>> = [];
    for (const r of this.running.values()) {
      if (r.runId === runId) {
        r.controller.abort();
        waits.push(r.done);
      }
    }
    await Promise.all(waits);
    await this.awaitRemoteRelease('run_id = ?', runId);
    return true;
  }

  async cancelConnection(connectionId: string): Promise<void> {
    const runs = this.store.all<{ id: string }>(
      'SELECT id FROM sync_run WHERE connection_id = ? AND finished_at IS NULL',
      connectionId,
    );
    for (const r of runs) await this.cancelRun(r.id);
    this.store.run(
      `UPDATE sync_job SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE connection_id = ? AND state IN ${NON_TERMINAL} AND state <> 'running'`,
      this.now(),
      this.now(),
      connectionId,
    );
    if (this.lease !== null) this.cancelRemoteRunning('connection_id = ?', connectionId);
    const waits: Array<Promise<void>> = [];
    for (const r of this.running.values()) {
      if (r.connectionId === connectionId) {
        r.controller.abort();
        waits.push(r.done);
      }
    }
    await Promise.all(waits);
    await this.awaitRemoteRelease('connection_id = ?', connectionId);
  }

  // ---------- leases (P1.5) ----------

  /** Marks `running` jobs matching `where` that another engine runs as cancelled (lease mode only). */
  private cancelRemoteRunning(where: string, param: string): void {
    if (this.lease === null) return;
    const local = [...this.running.keys()];
    const notLocal = local.length > 0 ? `AND id NOT IN (${local.map(() => '?').join(',')})` : '';
    this.store.run(
      `UPDATE sync_job SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE ${where} AND state = 'running' ${notLocal}`,
      this.now(),
      this.now(),
      param,
      ...local,
    );
  }

  /**
   * Waits (bounded) until no other engine holds a live lease on a job matching `where`: after a cancellation the
   * caller may delete the connection's data, which must not happen while another process still writes it.
   */
  private async awaitRemoteRelease(where: string, param: string): Promise<void> {
    const lease = this.lease;
    if (lease === null) return;
    const deadline = this.nowMs() + lease.cancelWaitMs;
    const held = () =>
      this.store.get(
        `SELECT 1 FROM sync_job WHERE ${where} AND lease_owner IS NOT NULL AND lease_owner <> ? AND lease_expires_at > ? LIMIT 1`,
        param,
        lease.owner,
        this.now(),
      ) !== undefined;
    while (held()) {
      if (this.nowMs() >= deadline) {
        this.deps.logger.warn({ event: 'sync.cancel_wait_timeout' }, 'another process still holds a cancelled sync job');
        return;
      }
      await this.deps.clock.sleep(Math.min(100, lease.pollMs), new AbortController().signal);
    }
  }

  /**
   * Lease mode, on every pump: renews due leases and stops local jobs whose lease was lost, whose job row was
   * cancelled by another process, whose run finished, or whose connection is gone or disabled.
   */
  private watchRunning(): void {
    const lease = this.lease;
    if (lease === null || this.running.size === 0) return;
    const nowMs = this.nowMs();
    for (const [jobId, r] of this.running) {
      if (r.controller.signal.aborted) continue;
      const row = this.store.get<{ state: string; lease_owner: string | null; run_finished: string | null; conn_status: string | null }>(
        `SELECT j.state, j.lease_owner, r.finished_at AS run_finished, c.status AS conn_status
           FROM sync_job j LEFT JOIN sync_run r ON r.id = j.run_id LEFT JOIN provider_connection c ON c.id = j.connection_id
          WHERE j.id = ?`,
        jobId,
      );
      if (row === undefined || row.lease_owner !== lease.owner) {
        r.lost = true;
        r.controller.abort();
        continue;
      }
      if (row.state !== 'running' || row.run_finished !== null || (r.connectionId !== null && (row.conn_status === null || row.conn_status === 'disabled'))) {
        r.controller.abort();
        continue;
      }
      if (nowMs - r.renewedAt >= lease.heartbeatMs) {
        const renewed = this.store.run(
          "UPDATE sync_job SET lease_expires_at = ?, heartbeat_at = ? WHERE id = ? AND state = 'running' AND lease_owner = ?",
          iso(nowMs + lease.ttlMs),
          iso(nowMs),
          jobId,
          lease.owner,
        );
        if (renewed === 1) r.renewedAt = nowMs;
        else {
          r.lost = true;
          r.controller.abort();
        }
      }
    }
  }

  /** Clears this engine's lease on a job it no longer writes (lost, or cancelled by another process). */
  private releaseLease(jobId: string): void {
    if (this.lease === null) return;
    this.store.run('UPDATE sync_job SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?', jobId, this.lease.owner);
  }

  view(q: { connectionId?: string; limitRuns?: number }): SyncView {
    return buildView(this.store, q);
  }

  coverage(connectionId: string): CoverageReport {
    return buildCoverage(this.store, this.deps.registry, connectionId);
  }

  reattribute(): ReattributeResult {
    const result = reattribute(
      this.store,
      this.nowMs(),
      (connectionId, spec) => !this.enqueue(connectionId, null, spec).reused,
      (connectionId) => this.adapterMethods.get(connectionId),
    );
    this.pump();
    return result;
  }

  // ---------- queue ----------

  private enqueue(connectionId: string, runId: string | null, spec: JobSpec): EnqueueJobResult {
    return enqueueJob(this.deps.db, {
      type: spec.type,
      dedupeKey: dedupeKey(connectionId, spec),
      connectionId,
      runId,
      runAfter: this.now(),
      priority: JOB_PRIORITY[spec.type],
      payload: spec.payload,
      now: this.now(),
    });
  }

  private connection(connectionId: string): ConnectionRow | undefined {
    return this.store.get<ConnectionRow>(
      `SELECT id, developer_id AS developerId, provider, instance_base_url AS instanceBaseUrl,
         external_account_id AS externalAccountId, credential_scope_key AS credentialScopeKey,
         auth_method_id AS authMethodId, status FROM provider_connection WHERE id = ?`,
      connectionId,
    );
  }

  private pump(): void {
    if (!this.started || this.stopped) return;
    if (this.lease === null) {
      this.pumpOnce();
      return;
    }
    // Lease mode polls a database another process writes: a poll that finds it locked (SQLITE_BUSY past the busy
    // timeout, e.g. while the web process runs "Delete everything") is skipped, never left to kill the worker.
    try {
      this.pumpOnce();
    } catch (e) {
      this.deps.logger.warn({ event: 'sync.poll_failed', err: errName(e) }, 'sync poll failed; retrying on the next poll');
      this.armPollTimer(this.lease.pollMs);
    }
  }

  private pumpOnce(): void {
    this.watchRunning();
    for (;;) {
      if (this.running.size >= this.maxParallel) break;
      const job = this.claimNext();
      if (job === undefined) break;
      this.launch(job);
    }
    this.armTimer();
    this.notifyIfSettled();
  }

  private claimNext(): JobRow | undefined {
    if (this.lease !== null) return this.claimLeased(this.lease);
    const now = this.now();
    const perConn = new Map<string, number>();
    for (const r of this.running.values()) {
      if (r.connectionId !== null) perConn.set(r.connectionId, (perConn.get(r.connectionId) ?? 0) + 1);
    }
    const busy = [...perConn].filter(([, n]) => n >= this.maxPerConnection).map(([c]) => c);
    const exclude =
      busy.length > 0 ? `AND (connection_id IS NULL OR connection_id NOT IN (${busy.map(() => '?').join(',')}))` : '';
    const candidate = this.store.get<JobRow>(
      `SELECT id, run_id, connection_id, type, attempt, payload_json FROM sync_job
       WHERE state IN ${CLAIMABLE} AND run_after <= ? ${exclude} ORDER BY priority, run_after, id LIMIT 1`,
      now,
      ...busy,
    );
    if (candidate === undefined) return undefined;
    const changed = this.store.run(
      `UPDATE sync_job SET state = 'running', attempt = attempt + 1, updated_at = ? WHERE id = ? AND state IN ${CLAIMABLE}`,
      now,
      candidate.id,
    );
    return changed === 1 ? { ...candidate, attempt: candidate.attempt + 1 } : undefined;
  }

  /** Busy connections: at their per-connection limit in this engine. */
  private busyConnections(): string[] {
    const perConn = new Map<string, number>();
    for (const r of this.running.values()) {
      if (r.connectionId !== null) perConn.set(r.connectionId, (perConn.get(r.connectionId) ?? 0) + 1);
    }
    return [...perConn].filter(([, n]) => n >= this.maxPerConnection).map(([c]) => c);
  }

  /**
   * Lease-mode claim: one UPDATE takes the next due job and records this engine as its lease owner, so two engines on
   * one database can never both claim it. A `running` job of another owner whose lease has expired (its process was
   * killed) is taken over; its attempt is not counted again (the interrupted attempt continues from its cursor). No
   * job is claimed while "Delete everything" holds the maintenance lock.
   */
  private claimLeased(lease: Lease): JobRow | undefined {
    const nowMs = this.nowMs();
    const now = iso(nowMs);
    const busy = this.busyConnections();
    const exclude =
      busy.length > 0 ? `AND (connection_id IS NULL OR connection_id NOT IN (${busy.map(() => '?').join(',')}))` : '';
    // Own expired leases count too unless the job runs here: one this engine could not settle (the database was
    // locked) would otherwise stay `running` until the process restarts.
    const local = JSON.stringify([...this.running.keys()]);
    return this.store.get<JobRow>(
      `UPDATE sync_job
          SET attempt = CASE WHEN state = 'running' THEN attempt ELSE attempt + 1 END,
              state = 'running', lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
        WHERE id = (
          SELECT id FROM sync_job
           WHERE (state IN ${CLAIMABLE}
                  OR (state = 'running' AND id NOT IN (SELECT value FROM json_each(?))
                      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))
             AND run_after <= ? ${exclude} AND ${NO_WIPE_LOCK}
           ORDER BY priority, run_after, id LIMIT 1)
        RETURNING id, run_id, connection_id, type, attempt, payload_json`,
      lease.owner,
      iso(nowMs + lease.ttlMs),
      now,
      now,
      local,
      now,
      now,
      ...busy,
      now,
    );
  }

  private armTimer(): void {
    this.timer?.abort();
    this.timer = null;
    const next = this.store.get<{ run_after: string }>(
      `SELECT MIN(run_after) AS run_after FROM sync_job WHERE state IN ${CLAIMABLE}`,
    );
    let delay: number;
    if (this.lease !== null) {
      // Lease mode polls: other processes enqueue jobs and cancel runs, leases need renewing and expire.
      const due = next?.run_after == null ? Infinity : Date.parse(next.run_after) - this.nowMs();
      delay = Math.max(1, Math.min(this.lease.pollMs, due > 0 ? due : this.lease.pollMs));
    } else {
      if (next?.run_after == null || this.running.size >= this.maxParallel) return;
      const due = Date.parse(next.run_after) - this.nowMs();
      if (!(due > 0)) return;
      // pump() re-arms on wake, so a clamped delay just wakes early and sleeps again.
      delay = Math.min(due, MAX_TIMER_DELAY_MS);
    }
    this.armPollTimer(delay);
  }

  private armPollTimer(delay: number): void {
    this.timer?.abort();
    const ac = new AbortController();
    this.timer = ac;
    this.deps.clock.sleep(delay, ac.signal).then(
      () => {
        if (this.timer === ac) {
          this.timer = null;
          this.pump();
        }
      },
      () => undefined,
    );
  }

  private notifyIfSettled(): void {
    if (this.waiters.length === 0 || this.running.size > 0) return;
    if (this.started && !this.stopped) {
      const claimable = this.store.get(
        `SELECT 1 FROM sync_job WHERE state IN ${CLAIMABLE} AND run_after <= ? LIMIT 1`,
        this.now(),
      );
      if (claimable !== undefined) return;
    }
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  private launch(job: JobRow): void {
    const controller = new AbortController();
    const entry: Running = {
      controller,
      connectionId: job.connection_id,
      runId: job.run_id,
      done: Promise.resolve(),
      stopping: false,
      renewedAt: this.nowMs(),
      lost: false,
    };
    this.running.set(job.id, entry);
    entry.done = this.execute(job, entry)
      .catch((e: unknown) => {
        this.deps.logger.error(
          {
            jobId: job.id,
            type: job.type,
            err: e instanceof Error ? e.name : 'unknown',
          },
          'sync job settle failed',
        );
        if (entry.lost) return;
        try {
          const changed =
            this.lease === null
              ? this.store.run(
                  "UPDATE sync_job SET state = 'failed', finished_at = ?, updated_at = ? WHERE id = ? AND state = 'running'",
                  this.now(),
                  this.now(),
                  job.id,
                )
              : this.store.run(
                  "UPDATE sync_job SET state = 'failed', finished_at = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND state = 'running' AND lease_owner = ?",
                  this.now(),
                  this.now(),
                  job.id,
                  this.lease.owner,
                );
          if (changed === 0) this.releaseLease(job.id);
          if (job.run_id !== null) this.finalizeRun(job.run_id);
        } catch (e2) {
          if (this.lease === null) throw e2;
          // Lease mode: the job keeps its lease, which expires and is taken over (claimLeased).
          this.deps.logger.error({ jobId: job.id, type: job.type, err: errName(e2) }, 'sync job could not be marked failed');
        }
      })
      .finally(() => {
        this.running.delete(job.id);
        this.pump();
      });
  }

  private async execute(job: JobRow, entry: Running): Promise<void> {
    let outcome: Outcome;
    try {
      outcome = await this.runHandler(job, entry);
    } catch (e) {
      outcome = this.classify(job, e, entry);
    }
    if (entry.controller.signal.aborted && outcome.state !== 'cancelled' && entry.stopping) {
      outcome = this.classify(job, entry.controller.signal.reason, entry);
    }
    // A lost lease means another engine owns the job now: nothing of this attempt's outcome is written.
    if (entry.lost) return;
    this.settle(job, outcome);
  }

  /**
   * Lease mode: the first statement of every write transaction of a job's handler. It confirms this engine still owns
   * the job's lease (ownership only; renewal stays with watchRunning) and takes the write lock, so a worker whose
   * lease was taken over can never commit a page after the new owner started. On 0 rows the job is stopped (marked
   * lost when another engine owns it, so nothing of this attempt is settled) and the transaction is rolled back.
   */
  private leaseGuard(jobId: string, entry: Running): (() => void) | undefined {
    const lease = this.lease;
    if (lease === null) return undefined;
    return () => {
      const owned = this.store.run(
        "UPDATE sync_job SET lease_owner = lease_owner WHERE id = ? AND state = 'running' AND lease_owner = ?",
        jobId,
        lease.owner,
      );
      if (owned === 1) return;
      const row = this.store.get<{ lease_owner: string | null }>('SELECT lease_owner FROM sync_job WHERE id = ?', jobId);
      const err = new LeaseLostError();
      if (row === undefined || row.lease_owner !== lease.owner) entry.lost = true;
      if (!entry.controller.signal.aborted) entry.controller.abort(err);
      throw err;
    };
  }

  private async runHandler(job: JobRow, entry: Running): Promise<Outcome> {
    const signal = entry.controller.signal;
    const conn = job.connection_id === null ? undefined : this.connection(job.connection_id);
    if (conn === undefined || conn.status === 'disabled' || !isJobType(job.type))
      return { state: 'cancelled', code: 'gone' };
    const handler = HANDLERS[job.type];
    if (handler === undefined) return { state: 'failed', code: 'unsupported_job_type' };
    const payload = parsePayload(job.type, JSON.parse(job.payload_json));
    const providerDeps = await this.deps.providerDeps(conn.id, signal);
    const factory = this.deps.registry.get(conn.provider as Parameters<ProviderRegistry['get']>[0]);
    const adapter: ProviderAdapter = factory.create(providerDeps, {
      connectionId: conn.id as never,
      instanceBaseUrl: conn.instanceBaseUrl,
      authMethodId: conn.authMethodId,
      externalAccountId: conn.externalAccountId,
      credentialScopeKey: conn.credentialScopeKey,
    });
    this.adapterMethods.set(conn.id, {
      commitStats: adapter.getCommitStats !== undefined,
      commitDetails: adapter.getCommitDetails !== undefined,
    });
    const guard = this.leaseGuard(job.id, entry);
    const store = guard === undefined ? this.store : this.store.withWriteGuard(guard);
    const ctx: HandlerContext = {
      store,
      conn,
      runId: job.run_id,
      adapter,
      signal,
      now: () => this.now(),
      nowMs: () => this.nowMs(),
      clockNow: () => this.deps.clock.now(),
      boundaryK: this.deps.commitWalk?.boundaryK ?? DEFAULT_BOUNDARY_K,
      ...(this.deps.commitWalk?.maxPagesOverride !== undefined ? { maxPagesOverride: this.deps.commitWalk.maxPagesOverride } : {}),
      filteredThresholdPerYear: this.deps.commitWalk?.filteredThresholdPerYear ?? DEFAULT_FILTERED_THRESHOLD_PER_YEAR,
      enqueue: (spec) => {
        if (signal.aborted) throw signal.reason;
        if (guard === undefined) this.enqueue(conn.id, job.run_id, spec);
        else store.tx(() => this.enqueue(conn.id, job.run_id, spec));
      },
    };
    const result = await handler(ctx, payload);
    if (signal.aborted) throw signal.reason;
    return { state: result };
  }

  private classify(job: JobRow, e: unknown, entry: Running): Outcome {
    if (entry.controller.signal.aborted) {
      if (entry.stopping)
        return {
          state: 'waiting',
          runAfter: this.now(),
          code: 'stopped',
          refundAttempt: true,
        };
      return { state: 'cancelled', code: 'cancelled' };
    }
    if (!isProviderFailure(e)) {
      this.deps.logger.error(
        {
          jobId: job.id,
          type: job.type,
          err: e instanceof Error ? e.name : 'unknown',
        },
        'sync job crashed',
      );
      return this.retry(job, 'internal_error');
    }
    return this.fromProviderError(job, e.error);
  }

  private retry(job: JobRow, code: string): Outcome {
    if (job.attempt >= MAX_ATTEMPTS) return { state: 'failed', code };
    return {
      state: 'retry_scheduled',
      runAfter: addMs(this.now(), backoffMs(job.attempt)),
      code,
      refundAttempt: false,
    };
  }

  /** The stored repository a job's payload names, or null (connection-level jobs, or the repository is gone). */
  private repositoryOf(job: JobRow): string | null {
    const payload: unknown = JSON.parse(job.payload_json);
    if (typeof payload !== 'object' || payload === null || !('repositoryId' in payload)) return null;
    const repositoryId = payload.repositoryId;
    if (typeof repositoryId !== 'string') return null;
    return this.store.get('SELECT 1 FROM repository WHERE id = ?', repositoryId) === undefined ? null : repositoryId;
  }

  private issue(
    job: JobRow,
    code: string,
    stream: string,
    detail?: Record<string, string | number | boolean>,
    repositoryId: string | null = null,
  ): void {
    if (job.connection_id === null) return;
    recordIssue(
      this.store,
      {
        connectionId: job.connection_id,
        repositoryId,
        runId: job.run_id,
        stream,
        code,
        ...(detail ? { detail } : {}),
      },
      this.now(),
    );
  }

  private setStatus(connectionId: string | null, status: string): void {
    if (connectionId === null) return;
    this.store.run(
      "UPDATE provider_connection SET status = ?, updated_at = ? WHERE id = ? AND status <> 'disabled'",
      status,
      this.now(),
      connectionId,
    );
  }

  private fromProviderError(job: JobRow, err: ProviderError): Outcome {
    switch (err.kind) {
      case 'RateLimited': {
        const fromReset = err.resetAt !== undefined ? Date.parse(err.resetAt) - this.nowMs() : 0;
        const finite = (ms: number | undefined): number => (ms !== undefined && Number.isFinite(ms) ? ms : 0);
        const wait = Math.min(MAX_RATE_WAIT_MS, Math.max(MIN_RATE_WAIT_MS, finite(err.retryAfterMs), finite(fromReset)));
        this.setStatus(job.connection_id, 'rate_limited');
        return {
          state: 'waiting',
          runAfter: addMs(this.now(), wait),
          code: 'rate_limited',
          refundAttempt: true,
        };
      }
      case 'Transient': {
        // §12.7: a 5xx or timeout is user-visible only after the final attempt fails; a retried attempt is not.
        const o = this.retry(job, 'transient');
        if (o.state === 'failed')
          this.issue(job, 'transient_error', job.type, err.status !== undefined ? { status: err.status } : {}, this.repositoryOf(job));
        return o;
      }
      case 'AuthExpired':
        // A refreshable credential is refreshed by the credential handle on the next attempt.
        if (err.refreshable) return this.retry(job, 'auth_refresh');
        this.setStatus(job.connection_id, 'needs_reauth');
        return { state: 'blocked_auth', code: 'auth_expired' };
      case 'Forbidden':
        this.issue(job, err.cause, job.type);
        return { state: 'failed', code: `forbidden_${err.cause}` };
      case 'NotFound':
        this.issue(job, 'not_found', job.type, { resource: err.resource });
        return { state: 'failed', code: 'not_found' };
      case 'PartialFailure':
        this.issue(job, 'partial_failure', job.type, {
          succeeded: err.succeeded,
          failed: err.failed.length,
        });
        return { state: 'partial', code: 'partial_failure' };
      case 'InvalidResponse':
      case 'Unsupported':
        this.issue(job, 'adapter_bug', job.type, { kind: err.kind });
        return { state: 'failed', code: 'adapter_bug' };
    }
  }

  private settle(job: JobRow, o: Outcome): void {
    const now = this.now();
    this.store.tx(() => {
      const row = this.store.get<{ state: string; lease_owner: string | null }>('SELECT state, lease_owner FROM sync_job WHERE id = ?', job.id);
      if (row === undefined) return;
      // Lease mode: the job is settled only by its lease owner; a job cancelled by another process is only let go.
      if (row.state !== 'running' || (this.lease !== null && row.lease_owner !== this.lease.owner)) {
        this.releaseLease(job.id);
        return;
      }
      if (o.state === 'waiting' || o.state === 'retry_scheduled') {
        this.store.run(
          'UPDATE sync_job SET state = ?, run_after = ?, attempt = attempt - ?, last_error_json = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?',
          o.state,
          o.runAfter,
          o.refundAttempt ? 1 : 0,
          JSON.stringify({ code: o.code }),
          now,
          job.id,
        );
        return;
      }
      if (o.state === 'succeeded' || o.state === 'partial') {
        // The stream got through: a transient failure that a final attempt of an earlier run recorded no longer
        // applies. One recorded in this run stays open: it is a sibling job (another stats batch) that failed.
        if (job.connection_id !== null) {
          const repositoryId = this.repositoryOf(job);
          this.store.run(
            `UPDATE sync_issue SET resolved_at = ? WHERE connection_id = ? AND repository_id IS ? AND stream = ?
               AND code = 'transient_error' AND resolved_at IS NULL AND (? IS NULL OR run_id IS NULL OR run_id <> ?)`,
            now,
            job.connection_id,
            repositoryId,
            job.type,
            job.run_id,
            job.run_id,
          );
        }
      }
      const terminal = o.state !== 'blocked_auth';
      this.store.run(
        'UPDATE sync_job SET state = ?, last_error_json = ?, finished_at = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?',
        o.state,
        o.code === undefined ? null : JSON.stringify({ code: o.code }),
        terminal ? now : null,
        now,
        job.id,
      );
      if (job.run_id !== null) this.finalizeRun(job.run_id);
    });
  }

  private finalizeRun(runId: string): void {
    const run = this.store.get<{
      connection_id: string;
      finished_at: string | null;
    }>('SELECT connection_id, finished_at FROM sync_run WHERE id = ?', runId);
    if (run === undefined || run.finished_at !== null) return;
    const open = this.store.get(`SELECT 1 FROM sync_job WHERE run_id = ? AND state IN ${NON_TERMINAL} LIMIT 1`, runId);
    if (open !== undefined) return;
    const counts = new Map(
      this.store
        .all<{ state: string; n: number }>(
          'SELECT state, COUNT(*) AS n FROM sync_job WHERE run_id = ? GROUP BY state',
          runId,
        )
        .map((r) => [r.state, r.n]),
    );
    const ok = counts.get('succeeded') ?? 0;
    const bad = (counts.get('failed') ?? 0) + (counts.get('partial') ?? 0) + (counts.get('cancelled') ?? 0);
    const outcome: RunOutcome = bad === 0 ? 'ok' : ok > 0 || (counts.get('partial') ?? 0) > 0 ? 'partial' : 'failed';
    this.store.run('UPDATE sync_run SET finished_at = ?, outcome = ? WHERE id = ?', this.now(), outcome, runId);
    const codes = new Set(
      this.store
        .all<{ code: string }>('SELECT code FROM sync_issue WHERE run_id = ? AND resolved_at IS NULL', runId)
        .map((r) => r.code),
    );
    const status =
      codes.has('pending_approval') || codes.has('sso_required')
        ? 'pending_approval'
        : codes.has('missing_scope')
          ? 'needs_reauth'
          : outcome === 'failed'
            ? 'error'
            : 'active';
    this.setStatus(run.connection_id, status);
  }
}

function errName(e: unknown): string {
  if (!(e instanceof Error)) return 'unknown';
  const code: unknown = (e as Error & { code?: unknown }).code;
  return typeof code === 'string' ? code : e.name;
}

export function createSyncEngine(deps: SyncEngineDeps): TestableSyncEngine {
  return new Engine(deps);
}
