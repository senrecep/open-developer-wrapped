// connection.calendar: one contribution calendar per local calendar year (§12.4 "GitHub calendar", §12.6).
import { toLocalDate, type InstantUtc } from '@odw/domain';
import { chunks, developerTimeZone, recordIssue, resolveIssues, WRITE_CHUNK, type Store } from '../store.js';
import { iso, localYear, localYearWindow } from '../time.js';
import type { HandlerContext, HandlerResult } from './context.js';

/** The previous year is refreshed until this local day of the new year, to catch late data (issue 62). */
export const PREVIOUS_YEAR_REFRESH_UNTIL = '01-15';

/**
 * Years discovery should enqueue a calendar job for: the current local year always; the previous one when it has
 * no stored day yet or while the new year is younger than January 15.
 */
export function calendarYearsDue(store: Store, connectionId: string, now: Date, timeZone: string): number[] {
  const year = localYear(now, timeZone);
  const today = toLocalDate(now, timeZone);
  const prev = year - 1;
  const prevPrefix = `${String(prev).padStart(4, '0')}-`;
  const prevStored = store.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM contribution_day WHERE connection_id = ? AND date >= ? AND date < ?',
    connectionId,
    `${prevPrefix}01-01`,
    `${String(year).padStart(4, '0')}-01-01`,
  );
  const years = [year];
  if ((prevStored?.n ?? 0) === 0 || today.slice(5) < PREVIOUS_YEAR_REFRESH_UNTIL) years.push(prev);
  return years;
}

export async function connectionCalendar(ctx: HandlerContext, payload: { year: number }): Promise<HandlerResult> {
  const { store, conn, adapter } = ctx;
  if (adapter.getContributionCalendar === undefined) return 'succeeded';
  const tz = developerTimeZone(store, conn.developerId);
  const window = localYearWindow(payload.year, tz);
  const nowMs = ctx.nowMs();
  if (Date.parse(window.from) > nowMs) return 'succeeded';
  // The provider window is inclusive and at most one year long: stop 1 ms before the next year, or now.
  const to: InstantUtc = iso(Math.min(Date.parse(window.to) - 1, nowMs));
  const result = await adapter.getContributionCalendar({ from: window.from, to }, ctx.signal);
  const issueKey = { connectionId: conn.id, repositoryId: null, stream: 'calendar' };
  if (result.status === 'not_collected') return 'succeeded';
  if (result.status === 'unavailable') {
    // Expected for some auth methods (an App user token has no calendar): an issue the UI explains, not a failure.
    recordIssue(
      store,
      {
        ...issueKey,
        runId: ctx.runId,
        code: 'calendar_unavailable',
        detail: { reason: result.reason, year: payload.year },
      },
      ctx.now(),
    );
    return 'succeeded';
  }
  const first = `${String(payload.year).padStart(4, '0')}-01-01`;
  const last = `${String(payload.year).padStart(4, '0')}-12-31`;
  const source = JSON.stringify({ provider: conn.provider, year: payload.year });
  const fetchedAt = ctx.now();
  // At most WRITE_CHUNK days per transaction (S7: worker transactions stay near one page). Each day is an
  // independent idempotent upsert, so a reader between chunks sees some days already refreshed, never a wrong one.
  const days = result.value.days.filter((d) => d.date >= first && d.date <= last);
  for (const chunk of chunks(days, WRITE_CHUNK)) {
    store.tx(() => {
      for (const d of chunk) {
        store.run(
          `INSERT INTO contribution_day (connection_id, date, count, fetched_at, source_json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (connection_id, date) DO UPDATE SET count = excluded.count, fetched_at = excluded.fetched_at,
             source_json = excluded.source_json`,
          conn.id,
          d.date,
          d.count,
          fetchedAt,
          source,
        );
      }
    });
  }
  store.tx(() => {
    store.run(
      `INSERT INTO coverage_restricted (connection_id, year, count) VALUES (?, ?, ?)
       ON CONFLICT (connection_id, year) DO UPDATE SET count = excluded.count`,
      conn.id,
      payload.year,
      result.value.restrictedContributionsCount,
    );
    resolveIssues(store, { ...issueKey, codes: ['calendar_unavailable'] }, ctx.now());
  });
  return 'succeeded';
}
