import type { ProviderAdapter } from '@odw/provider-sdk';
import type { JobSpec } from '../jobs.js';
import type { Store } from '../store.js';

export interface ConnectionRow {
  id: string;
  developerId: string;
  provider: string;
  instanceBaseUrl: string;
  externalAccountId: string;
  credentialScopeKey: string;
  authMethodId: string;
  status: string;
}

export interface HandlerContext {
  store: Store;
  conn: ConnectionRow;
  runId: string | null;
  adapter: ProviderAdapter;
  signal: AbortSignal;
  now(): string;
  nowMs(): number;
  clockNow(): Date;
  /** Commit-walk boundary threshold K (§12.4 step 3). */
  boundaryK: number;
  /** Replaces the provider's `walkCostCap.defaultMaxPages` (only for providers that declare a cost cap, §9.5). */
  maxPagesOverride?: number;
  /** Commits per year (within now - 365 d) above which an eligible repository switches to the filtered walk. */
  filteredThresholdPerYear: number;
  enqueue(spec: JobSpec): void;
}

/** `partial`: the job finished but some data could not be read (an issue was recorded). */
export type HandlerResult = 'succeeded' | 'partial';
