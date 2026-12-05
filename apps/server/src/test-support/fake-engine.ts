// In-memory SyncEngine for the server tests: records every call and keeps a small run list for the views.
import type { ConnectionId } from '@odw/domain';
import type { CoverageReport, ReattributeResult, RunView, SyncView } from '@odw/sync';
import type { SyncEnginePort } from '../connections/ports.js';

export interface FakeEngine extends SyncEnginePort {
  readonly calls: {
    requestSync: Array<{ connectionId: string; trigger: string }>;
    cancelConnection: string[];
    cancelRun: string[];
    /** One entry per reattribute() call. */
    reattribute: ReattributeResult[];
  };
  readonly runs: RunView[];
  started: boolean;
  stopped: boolean;
  /** requestSync throws this when set (failure paths). */
  failRequestSync: Error | undefined;
  /** What the next reattribute() calls return. Default: all zeros. */
  reattributeResult: ReattributeResult;
}

export const ZERO_REATTRIBUTION: Readonly<ReattributeResult> = Object.freeze({ attributed: 0, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 });

const EMPTY_COUNTS: RunView['jobCounts'] = {
  queued: 0,
  running: 0,
  waiting: 0,
  retry_scheduled: 0,
  succeeded: 0,
  partial: 0,
  failed: 0,
  blocked_auth: 0,
  cancelled: 0,
};

export function createFakeEngine(now: () => Date = () => new Date()): FakeEngine {
  let seq = 0;
  const engine: FakeEngine = {
    calls: { requestSync: [], cancelConnection: [], cancelRun: [], reattribute: [] },
    runs: [],
    started: false,
    stopped: false,
    failRequestSync: undefined,
    reattributeResult: { ...ZERO_REATTRIBUTION },

    start() {
      engine.started = true;
    },

    async stop() {
      engine.stopped = true;
    },

    requestSync(connectionId, trigger) {
      if (engine.failRequestSync !== undefined) throw engine.failRequestSync;
      engine.calls.requestSync.push({ connectionId, trigger });
      // Like the real engine: a run that is still open absorbs the request.
      const open = engine.runs.find((r) => r.connectionId === connectionId && r.finishedAt === null);
      if (open !== undefined) return { runId: open.runId, deduped: true };
      seq += 1;
      const runId = `run-${seq}`;
      engine.runs.push({
        runId,
        connectionId,
        trigger,
        startedAt: now().toISOString(),
        finishedAt: null,
        outcome: null,
        jobCounts: { ...EMPTY_COUNTS, queued: 1 },
        waitingUntil: null,
      });
      return { runId, deduped: false };
    },

    async cancelRun(runId) {
      engine.calls.cancelRun.push(runId);
      const run = engine.runs.find((r) => r.runId === runId && r.finishedAt === null);
      if (run === undefined) return false;
      run.finishedAt = now().toISOString();
      run.outcome = 'cancelled';
      return true;
    },

    async cancelConnection(connectionId) {
      engine.calls.cancelConnection.push(connectionId);
      for (const r of engine.runs) {
        if (r.connectionId === connectionId && r.finishedAt === null) {
          r.finishedAt = now().toISOString();
          r.outcome = 'cancelled';
        }
      }
    },

    reattribute(): ReattributeResult {
      const result = { ...engine.reattributeResult };
      engine.calls.reattribute.push(result);
      return { ...result };
    },

    view(q): SyncView {
      const runs = engine.runs.filter((r) => q.connectionId === undefined || r.connectionId === q.connectionId).slice(-(q.limitRuns ?? 50));
      return { runs: runs.map((r) => ({ ...r, jobCounts: { ...r.jobCounts } })), jobs: [], issues: [], rateLimits: [] };
    },

    coverage(connectionId: ConnectionId): CoverageReport {
      return {
        connectionId,
        authMethodId: 'unknown',
        writeCapable: false,
        generatedAt: null,
        reachableCount: 0,
        excludedCount: 0,
        unreachable: [],
        restricted: [],
      };
    },
  };
  return engine;
}

/** Marks a run finished (as the engine would when its jobs settle). */
export function finishRun(engine: FakeEngine, runId: string, outcome: NonNullable<RunView['outcome']>, at: Date): void {
  const run = engine.runs.find((r) => r.runId === runId);
  if (run === undefined) throw new Error(`no run ${runId}`);
  run.finishedAt = at.toISOString();
  run.outcome = outcome;
}
