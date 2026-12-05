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
  /** Commit-walk tuning; the boundary threshold K defaults to 100 (§12.4 step 3). Tests lower it. */
  commitWalk?: { boundaryK?: number };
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
   * that lack them. Synchronous, one DB transaction, zero provider calls.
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
