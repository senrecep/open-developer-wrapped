// @odw/reports: the dashboard view model (§10.9, §13.5). Imports only @odw/analytics and @odw/domain.
export type * from './types.js';
// Re-exported so the web app takes every view-model type from @odw/reports alone (§6: presentation imports reports
// and domain only).
export type { RepoScope } from '@odw/analytics';
export {
  CO_AUTHORED_LABEL,
  CO_AUTHORED_NOTE,
  DASHBOARD_KPI_ORDER,
  GENERIC_DATE_KIND_CAVEAT,
  HEADLINE_KPIS,
  KPI_ORDER,
  NOT_DETECTED_REASON,
  buildDashboard,
  coAuthoredCoverageDetail,
  formatNumber,
  kpiIsLowerBound,
  largestRemainder,
  linesCoverageDetail,
  linesCoverageFootnote,
  notCollectedCta,
  periodLabel,
  staleDetail,
} from './dashboard.js';
export { buildRecords } from './dashboard-records.js';
// Wrapped (§13.3, P5 contract K2).
export type * from './wrapped-types.js';
export type { WrappedBuildContext } from './wrapped.js';
export { ARCHETYPE_NAMES } from './archetype-names.js';
export { WRAPPED_SCREEN_ORDER, WRAPPED_THRESHOLDS, buildWrapped, wrappedDigest } from './wrapped.js';
export { OTHER_LANGUAGES_LABEL, UNKNOWN_LANGUAGE_LABEL, wrappedLanguageRows, type WrappedLanguageRow } from './language-rows.js';
// Share (§11.5): the contract and text table (also at @odw/reports/share, which stays free of @odw/analytics) and the
// builder, which needs analytics and is exported here only.
export * from './share/index.js';
export { SHARE_BUCKET_FLOORS, SHARE_MAX_LANGUAGES, SHARE_MAX_TOP_REPOS, buildShareViewModel, type ShareBuildContext } from './share/build.js';
// Public lookup fast lane (P1): the allow-listed view model and its builder.
export type * from './lookup-types.js';
export { LOOKUP_EVENTS_UNAVAILABLE_METRICS, LOOKUP_REPOS_UNAVAILABLE_METRICS, LOOKUP_UNAVAILABLE_METRICS, LOOKUP_VIEW_VERSION } from './lookup-types.js';
export { buildLookupViewModel, type LookupSource } from './lookup.js';
export { layoutLookupCard, lookupCardData, renderLookupCardSvg, type LookupCardData } from './lookup-card.js';
