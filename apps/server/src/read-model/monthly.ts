// The monthly report (P5, §13.1 `/reports/monthly/:yyyy-mm`): the Wrapped story over one calendar month in the
// developer's time zone, computed live from the database and never stored. Reads only: no row is written, no engine
// call, no outbound I/O.
import { addDays, toInstantUtc, toLocalDate, type CivilDate } from '@odw/domain';
import { buildWrapped, type WrappedViewModel } from '@odw/reports';
import type { DbExecutor } from '@odw/db';
import { developerTimezone } from './dashboard.js';
import { parseDashboardQuery } from './query.js';
import { reportInputs, type WrappedBuilder } from './wrapped.js';

export interface MonthlyReadOptions {
  now: Date;
  /** Defaults to `buildWrapped` from @odw/reports; tests inject a recording fake. */
  build?: WrappedBuilder;
}

export type MonthlyReadResult =
  | { ok: true; view: WrappedViewModel }
  | { ok: false; error: 'invalid_period' | 'invalid_query' | 'future_period' };

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** Latest year whose December still has a valid exclusive end (1 January of the next year). */
const MAX_YEAR = 9998;
/** Query keys that would change the period: the month comes from the path only. */
const PERIOD_KEYS = ['year', 'from', 'to'] as const;

/** First and exclusive last day of a 'YYYY-MM' month; undefined for anything else. */
export function monthPeriod(month: string): { start: CivilDate; endExclusive: CivilDate } | undefined {
  const m = MONTH_RE.exec(month);
  if (m === null) return undefined;
  const year = Number(m[1]);
  const mon = Number(m[2]);
  if (year < 1 || year > MAX_YEAR) return undefined;
  const ny = mon === 12 ? year + 1 : year;
  const nm = mon === 12 ? 1 : mon + 1;
  return {
    start: `${m[1]}-${m[2]}-01` as CivilDate,
    endExclusive: `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-01` as CivilDate,
  };
}

/**
 * The monthly report for `month` ('YYYY-MM'). A month after the current month (developer time zone) is refused as
 * `future_period`; the current month is reported through today. The other GET /api/dashboard query keys (scope,
 * connections, basis, activity) apply with the same semantics; a period key in the query is invalid.
 */
export function readMonthly(db: DbExecutor, month: string, query: URLSearchParams, opts: MonthlyReadOptions): MonthlyReadResult {
  const period = monthPeriod(month);
  if (period === undefined) return { ok: false, error: 'invalid_period' };
  if (PERIOD_KEYS.some((k) => query.has(k))) return { ok: false, error: 'invalid_query' };
  const now = toInstantUtc(opts.now);
  const read = db.transaction((tx) => {
    const timezone = developerTimezone(tx);
    if (month > toLocalDate(now, timezone).slice(0, 7)) return 'future_period' as const;
    const params = new URLSearchParams(query);
    params.set('from', period.start);
    params.set('to', addDays(period.endExclusive, -1));
    const parsed = parseDashboardQuery(params, { timezone, now });
    if (!parsed.ok) return 'invalid_query' as const;
    return reportInputs(tx, parsed.query, 'monthly', opts.now);
  });
  if (typeof read === 'string') return { ok: false, error: read };
  const build = opts.build ?? buildWrapped;
  return { ok: true, view: build(read.input, read.params, read.ctx) };
}
