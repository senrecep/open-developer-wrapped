// @odw/analytics: pure metrics over stored rows (§10.1-10.6). Imports only @odw/domain; time comes from params.now.
export type * from './types.js';
export { buildCanonical } from './canonical.js';
export { computeAnalytics } from './compute.js';
export { configHash } from './config-hash.js';
export { APPROXIMATE_CAPTION, LANGUAGE_CAPTION, OTHER_NONE, normalizeLanguage } from './languages.js';
export { weekdayOf, monthsIn, weekStart } from './calendar.js';
export { selectedConnections } from './selection.js';
export {
  ARCHETYPE_ORDER,
  ARCHETYPE_THRESHOLDS,
  EARLY_WINDOW,
  INSIGHT_ORDER,
  INSIGHT_THRESHOLDS,
  NIGHT_WINDOW,
  computeStory,
  selectArchetype,
  selectInsights,
} from './story/index.js';
export type {
  ArchetypeChoice,
  ArchetypeResult,
  ArchetypeRuleId,
  BiggestPr,
  Insight,
  InsightKind,
  ProviderActivity,
  RuleEvaluation,
  RuleMetric,
  RuleStatus,
  StoryResult,
  StorySignals,
} from './story/index.js';
