// GET /api/dashboard query parsing. Strict: a malformed or repeated parameter makes the whole query invalid, so the
// dashboard never silently shows a period or scope other than the one asked for. Unknown parameters are ignored.
import { addDays, daysBetween, isCivilDate, toLocalDate, type CivilDate, type InstantUtc } from '@odw/domain';
import type { RepoScope } from '@odw/analytics';
import { z } from 'zod';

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

// ---------------------------------------------------------------------------------------------------------------
// Report requests (P5): POST /api/wrapped bodies and stored `report_snapshot.config_json`
// ---------------------------------------------------------------------------------------------------------------

/**
 * A report request in normalized form, as stored in `report_snapshot.config_json`. The period is always explicit
 * (`year`, or `from` + inclusive `to`), so a stored config means the same period whenever it is read again.
 */
export interface ReportConfig {
  year?: number;
  from?: string;
  to?: string;
  scope?: DashboardScopeChoice;
  connections?: string[];
  basis: 'author' | 'committer';
  activity: 'all' | 'commits';
}

export type ReportConfigResult = { ok: true; config: ReportConfig; query: DashboardQuery } | { ok: false };
const INVALID_CONFIG: ReportConfigResult = { ok: false };

// The JSON form of the GET /api/dashboard query keys. Strict: an unknown key is a malformed request (a typo in a
// stored report's config would otherwise silently fall back to a default).
const reportBodySchema = z
  .object({
    year: z.number().int(),
    from: z.string(),
    to: z.string(),
    scope: z.enum(['all_branches', 'default_branch', 'per_repo']),
    // Each id is checked on its own: joined into the comma-separated query form, ["a,b"] would become two ids.
    connections: z.array(z.string().regex(CONNECTION_ID_RE)).min(1).max(MAX_CONNECTION_FILTER),
    basis: z.enum(['author', 'committer']),
    activity: z.enum(['all', 'commits']),
  })
  .partial()
  .strict();

/** The inclusive last day of a parsed period. */
function lastDay(period: DashboardQuery['period']): CivilDate {
  return addDays(period.endExclusive, -1);
}

/** The normalized, storable form of a parsed query. */
export function reportConfigOf(query: DashboardQuery): ReportConfig {
  const period: Pick<ReportConfig, 'year' | 'from' | 'to'> =
    query.period.kind === 'year' ? { year: Number(query.period.start.slice(0, 4)) } : { from: query.period.start, to: lastDay(query.period) };
  return {
    ...period,
    ...(query.scope !== undefined ? { scope: query.scope } : {}),
    ...(query.connectionIds !== undefined ? { connections: [...query.connectionIds] } : {}),
    basis: query.dateBasis,
    activity: query.activity,
  };
}

/**
 * Parses a report request body with the GET /api/dashboard semantics (year | from+to, scope, connections, basis,
 * activity, MAX_RANGE_DAYS); without a period it is the current calendar year in the developer's time zone. The body
 * must be a JSON object (an absent body is the empty request). Returns the parsed query and its normalized config.
 */
export function parseReportConfig(body: unknown, ctx: { timezone: string; now: InstantUtc }): ReportConfigResult {
  const parsed = reportBodySchema.safeParse(body ?? {});
  if (!parsed.success) return INVALID_CONFIG;
  const b = parsed.data;
  const params = new URLSearchParams();
  if (b.year !== undefined) params.set('year', String(b.year));
  if (b.from !== undefined) params.set('from', b.from);
  if (b.to !== undefined) params.set('to', b.to);
  if (b.scope !== undefined) params.set('scope', b.scope);
  if (b.connections !== undefined) params.set('connections', b.connections.join(','));
  if (b.basis !== undefined) params.set('basis', b.basis);
  if (b.activity !== undefined) params.set('activity', b.activity);
  const result = parseDashboardQuery(params, ctx);
  if (!result.ok) return INVALID_CONFIG;
  return { ok: true, config: reportConfigOf(result.query), query: result.query };
}

/**
 * Parses a stored `config_json`. Unlike a request body it must name its period explicitly: a config without one
 * (such as the '{}' default that migration 0004 gave rows written before P5) cannot be recomputed, because the
 * request parser would read it as "the current year".
 */
export function parseStoredReportConfig(json: string, ctx: { timezone: string; now: InstantUtc }): ReportConfigResult {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    return INVALID_CONFIG;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return INVALID_CONFIG;
  const v = value as Record<string, unknown>;
  if (v.year === undefined && (v.from === undefined || v.to === undefined)) return INVALID_CONFIG;
  return parseReportConfig(value, ctx);
}
