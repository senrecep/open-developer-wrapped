// Daily scheduled sync (ODW_SYNC_CRON, default 03:00 server time). Scheduling policy lives in the app; the sync
// engine only exposes requestSync (which dedupes against a run that is still open).
import type { ConnectionId } from '@odw/domain';
import type { RedactingLogger } from '@odw/provider-sdk';
import { Cron } from 'croner';

export const DEFAULT_SYNC_CRON = '0 3 * * *';

/** Throws when `pattern` is not a valid cron expression (config validation). */
export function assertValidCron(pattern: string, timezone?: string): void {
  const probe = new Cron(pattern, { paused: true, ...(timezone !== undefined ? { timezone } : {}) });
  probe.stop();
}

export interface SchedulerOptions {
  cron: string;
  timezone?: string;
  listConnections(): ReadonlyArray<{ id: ConnectionId; status: string }>;
  requestSync(id: ConnectionId, trigger: 'scheduled'): { runId: string; deduped: boolean };
  logger: RedactingLogger;
}

export interface Scheduler {
  /** Requests a scheduled sync for every active connection (the cron callback; exposed for tests). */
  tick(): { requested: number; deduped: number; failed: number };
  /** Next planned tick, or null after stop(). */
  nextRun(): Date | null;
  stop(): void;
}

export function createScheduler(o: SchedulerOptions): Scheduler {
  function tick() {
    let requested = 0;
    let deduped = 0;
    let failed = 0;
    for (const c of o.listConnections()) {
      if (c.status !== 'active') continue;
      try {
        const r = o.requestSync(c.id, 'scheduled');
        if (r.deduped) deduped++;
        else requested++;
      } catch (err) {
        failed++;
        o.logger.warn({ event: 'scheduler.request_failed', connectionId: c.id, err }, 'scheduled sync could not be requested');
      }
    }
    o.logger.info({ event: 'scheduler.tick', requested, deduped, failed }, 'scheduled sync requested');
    return { requested, deduped, failed };
  }

  const job = new Cron(
    o.cron,
    {
      protect: true,
      unref: true,
      catch: (err: unknown) => o.logger.error({ event: 'scheduler.tick_failed', err }, 'scheduled sync tick failed'),
      ...(o.timezone !== undefined ? { timezone: o.timezone } : {}),
    },
    () => {
      tick();
    },
  );

  return {
    tick,
    nextRun: () => job.nextRun(),
    stop: () => job.stop(),
  };
}
