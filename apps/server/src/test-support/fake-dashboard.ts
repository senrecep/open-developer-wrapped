// A recording stand-in for `buildDashboard` (@odw/reports): the route and read-model tests check what the server
// passes to the builder (input, params, context) and how it treats the result, independent of the report layer.
import type { AnalyticsInput, AnalyticsParams } from '@odw/analytics';
import type { DashboardBuilder, DashboardContext, DashboardViewModel } from '../read-model/dashboard.js';

export interface FakeDashboard {
  build: DashboardBuilder;
  calls: Array<{ input: AnalyticsInput; params: AnalyticsParams; ctx: DashboardContext }>;
  /** State the fake reports; default 'ready' when the input has a connection, else 'empty'. */
  state?: 'empty' | 'ready';
}

const KPI_IDS = ['commits', 'active_days', 'current_streak', 'longest_streak', 'active_repos', 'prs_opened', 'prs_merged', 'reviews_given', 'lines_changed'] as const;
const HEADLINE = ['commits', 'active_days', 'longest_streak', 'prs_opened', 'prs_merged', 'reviews_given'] as const;

const EMPTY_SECTION = { state: 'empty', message: 'No data' } as const;

export function createFakeDashboard(): FakeDashboard {
  const fake: FakeDashboard = {
    calls: [],
    build(input, params, ctx) {
      fake.calls.push({ input, params, ctx });
      const heatmap = { source: 'activity' as const, calendarLabel: 'Activity', caveat: null, weeks: [] };
      const view: DashboardViewModel = {
        schemaVersion: 1,
        configHash: 'fake',
        state: fake.state ?? (input.connections.length > 0 ? 'ready' : 'empty'),
        header: {
          period: { ...params.period, label: `${params.period.start}..${params.period.endExclusive}` },
          availableYears: ctx.availableYears,
          scope: Object.keys(params.repoScopeOverrides).length > 0 ? 'mixed' : params.scope,
          providers: input.connections.map((c) => ({
            connectionId: c.connectionId,
            providerId: c.providerId,
            selected: params.connectionIds === undefined || params.connectionIds.includes(c.connectionId),
          })),
          lastSyncAt: null,
          stale: false,
        },
        kpis: KPI_IDS.map((id) => ({ id, label: id, state: { kind: 'zero' as const }, detail: null, aboutHref: `/about#${id}` })),
        headline: [...HEADLINE],
        heatmap: { activity: heatmap, contributions: null },
        monthly: EMPTY_SECTION,
        punchCard: EMPTY_SECTION,
        topRepos: EMPTY_SECTION,
        languages: EMPTY_SECTION,
        records: EMPTY_SECTION,
        prFunnel: EMPTY_SECTION,
        prLifetime: EMPTY_SECTION,
        reviewDonut: EMPTY_SECTION,
        providerBand: null,
        providerSplit: [],
        coverage: { ratio: null, blocking: false, failingRepos: [] },
        syncIssues: ctx.syncIssues,
        dateKindCaveat: null,
      };
      return view;
    },
  };
  return fake;
}
