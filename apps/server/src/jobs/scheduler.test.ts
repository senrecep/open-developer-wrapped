import { asConnectionId, type ConnectionId } from '@odw/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, createRedactingLogger } from '../logger.js';
import { assertValidCron, createScheduler, DEFAULT_SYNC_CRON, type Scheduler } from './scheduler.js';

const id = (n: number) => asConnectionId(`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);

const schedulers: Scheduler[] = [];
afterEach(() => {
  while (schedulers.length > 0) schedulers.pop()?.stop();
});

function make(connections: Array<{ id: ConnectionId; status: string }>, requestSync: (id: ConnectionId) => { runId: string; deduped: boolean }, cron = DEFAULT_SYNC_CRON, timezone?: string) {
  const lines: string[] = [];
  const logger = createRedactingLogger(createLogger({ level: 'debug', destination: { write: (s: string) => void lines.push(s) } }));
  const calls: Array<{ id: ConnectionId; trigger: string }> = [];
  const s = createScheduler({
    cron,
    ...(timezone !== undefined ? { timezone } : {}),
    listConnections: () => connections,
    requestSync: (cid, trigger) => {
      calls.push({ id: cid, trigger });
      return requestSync(cid);
    },
    logger,
  });
  schedulers.push(s);
  const events = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { s, calls, events };
}

describe('scheduled sync', () => {
  it('requests a scheduled sync for active connections only and counts the outcomes', () => {
    const { s, calls, events } = make(
      [
        { id: id(1), status: 'active' },
        { id: id(2), status: 'needs_reauth' },
        { id: id(3), status: 'active' },
        { id: id(4), status: 'disconnected' },
        { id: id(5), status: 'active' },
      ],
      (cid) => {
        if (cid === id(3)) return { runId: 'run-open', deduped: true };
        if (cid === id(5)) throw new Error('queue unavailable');
        return { runId: 'run-new', deduped: false };
      },
    );
    expect(s.tick()).toEqual({ requested: 1, deduped: 1, failed: 1 });
    expect(calls).toEqual([
      { id: id(1), trigger: 'scheduled' },
      { id: id(3), trigger: 'scheduled' },
      { id: id(5), trigger: 'scheduled' },
    ]);
    const ev = events();
    expect(ev.find((e) => e['event'] === 'scheduler.request_failed')).toMatchObject({ connectionId: id(5), err: { message: 'queue unavailable' } });
    expect(ev.find((e) => e['event'] === 'scheduler.tick')).toMatchObject({ requested: 1, deduped: 1, failed: 1 });
  });

  it('does nothing without connections', () => {
    const { s, calls } = make([], () => ({ runId: 'x', deduped: false }));
    expect(s.tick()).toEqual({ requested: 0, deduped: 0, failed: 0 });
    expect(calls).toEqual([]);
  });

  it('plans the next run from the cron expression and stops', () => {
    const { s } = make([], () => ({ runId: 'x', deduped: false }), '30 2 * * *', 'UTC');
    const next = s.nextRun();
    expect(next).toBeInstanceOf(Date);
    expect(next?.getUTCHours()).toBe(2);
    expect(next?.getUTCMinutes()).toBe(30);
    expect((next?.getTime() ?? 0) - Date.now()).toBeGreaterThan(0);
    expect((next?.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    s.stop();
    expect(s.nextRun()).toBeNull();
  });
});

describe('assertValidCron', () => {
  it('accepts valid expressions and the default', () => {
    for (const ok of [DEFAULT_SYNC_CRON, '*/15 * * * *', '0 3 * * 1-5', '0 0 1 * *']) expect(() => assertValidCron(ok)).not.toThrow();
    expect(() => assertValidCron('0 3 * * *', 'UTC')).not.toThrow();
  });

  it('rejects invalid expressions', () => {
    for (const bad of ['', 'every day', '60 * * * *', '* 24 * * *', '* * * *']) expect(() => assertValidCron(bad)).toThrow();
  });
});
