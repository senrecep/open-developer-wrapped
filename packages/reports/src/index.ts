// @odw/reports: the dashboard view model (§10.9, §13.5). Imports only @odw/analytics and @odw/domain.
export type * from './types.js';
// Re-exported so the web app takes every view-model type from @odw/reports alone (§6: presentation imports reports
// and domain only).
export type { RepoScope } from '@odw/analytics';
export { GENERIC_DATE_KIND_CAVEAT, KPI_ORDER, buildDashboard, formatNumber, linesCoverageDetail, notCollectedCta, periodLabel, staleDetail } from './dashboard.js';
