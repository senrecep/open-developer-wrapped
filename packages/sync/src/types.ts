// Public seam of the sync engine (§12).
import type { OdwDatabase } from '@odw/db';
import type { Clock, ProviderDeps, ProviderRegistry, RedactingLogger } from '@odw/provider-sdk';

export type SyncTrigger = 'manual' | 'scheduled' | 'initial';
export type RunOutcome = 'ok' | 'partial' | 'failed' | 'cancelled';
export type JobState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'retry_scheduled'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'blocked_auth'
  | 'cancelled';

export const JOB_STATES: readonly JobState[] = [
  'queued',
  'running',
  'waiting',
  'retry_scheduled',
  'succeeded',
  'partial',
  'failed',
  'blocked_auth',
  'cancelled',
];

export interface SyncEngineDeps {
  db: OdwDatabase;
  registry: ProviderRegistry;
  providerDeps(connectionId: string, signal: AbortSignal): Promise<ProviderDeps>;
  clock: Clock;
  logger: RedactingLogger;
  limits?: { maxParallel?: number; maxPerConnection?: number };
  /**
   * Commit-walk tuning (§12.4). `boundaryK`: the boundary threshold K, default 100 (step 3); tests lower it.
   * `maxPagesOverride`: graph-walk pages per repository per run, replacing the provider's `walkCostCap.defaultMaxPages`;
   * it has no effect for providers that declare no cost cap (§9.5). `filteredThresholdPerYear`: an eligible repository
   * with more stored commits than this in the last 365 days switches to the author-filtered walk, default 20,000.
   */
  commitWalk?: { boundaryK?: number; maxPagesOverride?: number; filteredThresholdPerYear?: number };
  /**
   * Job leases (P1.5, process roles `web` and `worker`). Absent (role `all`, the default): one process owns the queue,
   * `start()` puts every `running` job back in the queue and nothing else changes. Present: every claim records this
   * engine as the job's lease owner, the lease is renewed while the job runs, a `running` job of another owner is
   * taken over only after its lease expired, the queue is polled for jobs other processes enqueued, and
   * `cancelRun`/`cancelConnection` also stop (and wait for) jobs another process runs.
   */
  lease?: SyncLeaseOptions;
}

export interface SyncLeaseOptions {
  /** Opaque, unique id of this engine (never a hostname). */
  owner: string;
  /** Lease length; a job whose lease is not renewed for this long may be taken over. Default 60 s. */
  ttlMs?: number;
  /** Lease renewal interval while a job runs. Default 15 s. */
  heartbeatMs?: number;
  /** Queue poll interval: new jobs from other processes, cancellations, expired leases. Default 1 s. */
  pollMs?: number;
  /** Longest `cancelRun`/`cancelConnection` wait for another process to let go of a cancelled job. Default 30 s. */
  cancelWaitMs?: number;
}

export interface RunView {
  runId: string;
  connectionId: string;
  trigger: SyncTrigger;
  startedAt: string;
  finishedAt: string | null;
  outcome: RunOutcome | null;
  jobCounts: Record<JobState, number>;
  waitingUntil: string | null;
}

export interface JobView {
  id: string;
  runId: string | null;
  type: string;
  state: JobState;
  attempt: number;
  runAfter: string | null;
  repoFullName: string | null;
  lastErrorCode: string | null;
}

export interface IssueView {
  code: string;
  connectionId: string;
  repoFullName: string | null;
  stream: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  detail: Record<string, string | number | boolean>;
}

export interface RateLimitView {
  connectionId: string;
  bucket: string;
  remaining: number;
  resetAt: string;
}

export interface SyncView {
  runs: RunView[];
  jobs: JobView[];
  issues: IssueView[];
  rateLimits: RateLimitView[];
}

export type CoverageReason =
  | 'not_found_or_no_access'
  | 'pending_approval'
  | 'sso_required'
  | 'org_policy'
  | 'ip_allowlist'
  | 'outside_token_owner';
export type CoverageSource = 'membership' | 'installation' | 'contributions' | 'pr_search';

export interface CoverageReport {
  connectionId: string;
  authMethodId: string;
  writeCapable: boolean;
  generatedAt: string | null;
  reachableCount: number;
  excludedCount: number;
  unreachable: Array<{
    fullName: string;
    reason: CoverageReason;
    source: CoverageSource;
  }>;
  restricted: Array<{ year: number; count: number }>;
}

export interface SyncEngine {
  start(): void;
  stop(): Promise<void>;
  requestSync(connectionId: string, trigger: SyncTrigger): { runId: string; deduped: boolean };
  cancelRun(runId: string): Promise<boolean>;
  cancelConnection(connectionId: string): Promise<void>;
  view(q: { connectionId?: string; limitRuns?: number }): SyncView;
  coverage(connectionId: string): CoverageReport;
  /**
   * Retroactive attribution after alias changes (§10.4), without a re-walk: promotes stored repo_seen_sha rows of
   * non-rejected aliases to observations, recomputes attribution store-wide and enqueues stats for attributed SHAs
   * that lack them. Synchronous, one DB transaction, zero provider calls. Rows stored before migration 0006 (bot flag
   * never collected) are not promoted; their repository gets a queued `repo.commits` instead (P8-A29).
   */
  reattribute(): ReattributeResult;
}

export interface ReattributeResult {
  attributed: number; // SHAs with a commit_attribution row after the call
  unattributed: number; // rows deleted by the call
  promoted: number; // repo_seen_sha rows promoted to commit_observation
  statsJobsEnqueued: number; // commit.stats jobs enqueued (run_id NULL)
}

/** Returned by `createSyncEngine`; `settled()` lets tests wait until no job is running or claimable. */
export interface TestableSyncEngine extends SyncEngine {
  settled(): Promise<void>;
}

export class SyncRequestError extends Error {
  override readonly name = 'SyncRequestError';
  constructor(
    readonly code: 'connection_not_found' | 'connection_disabled',
    message: string,
  ) {
    super(message);
  }
}
