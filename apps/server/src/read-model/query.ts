// GET /api/dashboard query parsing. Strict: a malformed or repeated parameter makes the whole query invalid, so the
// dashboard never silently shows a period or scope other than the one asked for. Unknown parameters are ignored.
import { addDays, daysBetween, isCivilDate, toLocalDate, type CivilDate, type InstantUtc } from '@odw/domain';
import type { RepoScope } from '@odw/analytics';

export type DashboardScopeChoice = RepoScope | 'per_repo';
export type PeriodKind = 'year' | 'month' | 'custom';

export interface DashboardQuery {
  period: { kind: PeriodKind; start: CivilDate; endExclusive: CivilDate };
  /** Absent: the stored default scope plus per-repository overrides (same as 'per_repo'). */
  scope?: DashboardScopeChoice;
  /** Absent: every connection. */
  connectionIds?: string[];
  dateBasis: 'author' | 'committer';
  activity: 'all' | 'commits';
}

/** Longest custom range: ten years (3660 days covers any ten calendar years), keeping one request bounded. */
export const MAX_RANGE_DAYS = 3660;
export const MAX_CONNECTION_FILTER = 50;
const CONNECTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const YEAR_RE = /^\d{4}$/;
/** Latest year whose period end (1 January of the next year) is still a valid civil date. */
const MAX_YEAR = 9998;

const KNOWN = ['year', 'from', 'to', 'scope', 'connections', 'basis', 'activity'] as const;
type Known = (typeof KNOWN)[number];

export type ParseResult = { ok: true; query: DashboardQuery } | { ok: false };

const INVALID: ParseResult = { ok: false };

function yearPeriod(year: number): DashboardQuery['period'] {
  const y = String(year).padStart(4, '0');
  const next = String(year + 1).padStart(4, '0');
  return { kind: 'year', start: `${y}-01-01` as CivilDate, endExclusive: `${next}-01-01` as CivilDate };
}

/** 'year' for a whole calendar year, 'month' for a whole calendar month, otherwise 'custom'. */
export function periodKind(start: CivilDate, endExclusive: CivilDate): PeriodKind {
  if (!start.endsWith('-01') || !endExclusive.endsWith('-01')) return 'custom';
  const sy = Number(start.slice(0, 4));
  const sm = Number(start.slice(5, 7));
  const ey = Number(endExclusive.slice(0, 4));
  const em = Number(endExclusive.slice(5, 7));
  if (sm === 1 && em === 1 && ey === sy + 1) return 'year';
  if ((ey === sy && em === sm + 1) || (sm === 12 && em === 1 && ey === sy + 1)) return 'month';
  return 'custom';
}

/**
 * Parses the dashboard query. `year=YYYY`, or `from` + `to` (both civil dates, `to` inclusive), or neither (the
 * current calendar year in the developer's time zone); `year` together with `from`/`to` is invalid.
 */
export function parseDashboardQuery(params: URLSearchParams, ctx: { timezone: string; now: InstantUtc }): ParseResult {
  const values = new Map<Known, string>();
  for (const key of KNOWN) {
    const all = params.getAll(key);
    if (all.length > 1) return INVALID;
    if (all.length === 1) values.set(key, all[0] as string);
  }

  let period: DashboardQuery['period'];
  const year = values.get('year');
  const from = values.get('from');
  const to = values.get('to');
  if (year !== undefined) {
    if (from !== undefined || to !== undefined) return INVALID;
    if (!YEAR_RE.test(year)) return INVALID;
    const y = Number(year);
    if (y < 1 || y > MAX_YEAR) return INVALID;
    period = yearPeriod(y);
  } else if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined || !isCivilDate(from) || !isCivilDate(to)) return INVALID;
    const span = daysBetween(from, to);
    if (span < 0 || span + 1 > MAX_RANGE_DAYS) return INVALID;
    let endExclusive: CivilDate;
    try {
      endExclusive = addDays(to, 1);
    } catch {
      return INVALID;
    }
    period = { kind: periodKind(from, endExclusive), start: from, endExclusive };
  } else {
    period = yearPeriod(Number(toLocalDate(ctx.now, ctx.timezone).slice(0, 4)));
  }

  const scope = values.get('scope');
  if (scope !== undefined && scope !== 'all_branches' && scope !== 'default_branch' && scope !== 'per_repo') return INVALID;

  let connectionIds: string[] | undefined;
  const connections = values.get('connections');
  if (connections !== undefined) {
    const ids = connections.split(',');
    if (ids.length > MAX_CONNECTION_FILTER || !ids.every((id) => CONNECTION_ID_RE.test(id))) return INVALID;
    connectionIds = [...new Set(ids)];
  }

  const basis = values.get('basis') ?? 'author';
  if (basis !== 'author' && basis !== 'committer') return INVALID;
  const activity = values.get('activity') ?? 'all';
  if (activity !== 'all' && activity !== 'commits') return INVALID;

  return {
    ok: true,
    query: {
      period,
      ...(scope !== undefined ? { scope } : {}),
      ...(connectionIds !== undefined ? { connectionIds } : {}),
      dateBasis: basis,
      activity,
    },
  };
}
