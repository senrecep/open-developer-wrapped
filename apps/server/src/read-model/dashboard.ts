// The dashboard read (§10, P3): DB → AnalyticsInput + AnalyticsParams → DashboardViewModel.
// Reads only the database: no engine call, no provider dependency, no outbound I/O.
import { asConnectionId, toInstantUtc, toLocalDate, type InstantUtc } from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams, RepoScope } from '@odw/analytics';
import { buildDashboard, type DashboardViewModel } from '@odw/reports';
import { analyticsSettings, readModel, setupState, type AnalyticsSettings, type DbExecutor } from '@odw/db';
import { loadAnalyticsInput } from './load-input.js';
import { parseDashboardQuery, type DashboardQuery } from './query.js';
import { toDeveloper } from './to-domain.js';

export type { DashboardViewModel };
export type DashboardContext = { syncIssues: DashboardViewModel['syncIssues']; availableYears: number[] };
export type DashboardBuilder = (input: AnalyticsInput, params: AnalyticsParams, ctx: DashboardContext) => DashboardViewModel;

export interface DashboardReadOptions {
  now: Date;
  /** Defaults to `buildDashboard` from @odw/reports; tests inject a recording fake. */
  build?: DashboardBuilder;
}

export type DashboardReadResult = { ok: true; view: DashboardViewModel } | { ok: false; error: 'invalid_query' };

/** Analytics parameters for a parsed query; developer settings come from the input, scope settings from the DB. */
export function buildParams(query: DashboardQuery, input: AnalyticsInput, settings: AnalyticsSettings, now: InstantUtc): AnalyticsParams {
  const explicit = query.scope === 'all_branches' || query.scope === 'default_branch';
  const scope: RepoScope = explicit ? (query.scope as RepoScope) : settings.defaultScope;
  return {
    period: query.period,
    timezone: input.developer.timezone,
    weekStartsOn: input.developer.weekStartsOn,
    weekendDays: [...input.developer.weekendDays],
    dateBasis: query.dateBasis,
    scope,
    // An explicit all_branches/default_branch applies to every repository; per_repo (and the default) honours the
    // per-repository overrides.
    repoScopeOverrides: explicit ? {} : { ...settings.repoScopeOverrides },
    ...(query.connectionIds !== undefined ? { connectionIds: query.connectionIds.map(asConnectionId) } : {}),
    exclusionMode: settings.exclusionMode,
    forkCredit: settings.forkCredit,
    includeOrphaned: false,
    activeDayBasis: query.activity === 'commits' ? 'commits_only' : 'all_events',
    now,
  };
}

/** Years (in the developer's time zone) with any commit observation or contribution day, ascending. */
export function availableYears(db: DbExecutor, timezone: string): number[] {
  const { observationInstants, calendarYears } = readModel.dataYears(db);
  const years = new Set<number>(calendarYears);
  for (const at of observationInstants) {
    try {
      years.add(Number(toLocalDate(at as InstantUtc, timezone).slice(0, 4)));
    } catch {
      // A stored instant that does not parse has no year to offer.
    }
  }
  return [...years].filter((y) => Number.isInteger(y) && y > 0).sort((a, b) => a - b);
}

export function syncIssues(db: DbExecutor): DashboardViewModel['syncIssues'] {
  return readModel.syncIssueGroups(db).map((g) => ({ code: g.code, fullName: g.fullName, count: g.count }));
}

/** The developer's time zone as the read model resolves it (needed before the query can default the period). */
export function developerTimezone(db: DbExecutor): string {
  return toDeveloper(readModel.primaryDeveloper(db), setupState.get(db).timezone).timezone;
}

/**
 * Parses the query and builds the dashboard. With no connection at all the view model's state is 'empty' whatever
 * the builder decided (the UI then shows the connect call to action).
 */
export function readDashboard(db: DbExecutor, params: URLSearchParams, opts: DashboardReadOptions): DashboardReadResult {
  const now = toInstantUtc(opts.now);
  // One read transaction: the input, the settings, the issues and the year list come from the same snapshot.
  const read = db.transaction((tx) => {
    const parsed = parseDashboardQuery(params, { timezone: developerTimezone(tx), now });
    if (!parsed.ok) return undefined;
    const input = loadAnalyticsInput(tx, { now: opts.now });
    return {
      input,
      params: buildParams(parsed.query, input, analyticsSettings.get(tx), now),
      ctx: { syncIssues: syncIssues(tx), availableYears: availableYears(tx, input.developer.timezone) },
    };
  });
  if (read === undefined) return { ok: false, error: 'invalid_query' };
  const build = opts.build ?? buildDashboard;
  const view = build(read.input, read.params, read.ctx);
  return { ok: true, view: read.input.connections.length === 0 && view.state !== 'empty' ? { ...view, state: 'empty' } : view };
}
