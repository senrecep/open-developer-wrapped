// The Wrapped story (§10.7, §10.8, §13.3): the dashboard result plus the signals, insights and archetype derived from
// the same computation. Numbers only; @odw/reports owns every sentence.
import { computeWithFacts } from '../compute.js';
import type { AnalyticsInput, AnalyticsParams, AnalyticsResult } from '../types.js';
import { selectArchetype, type ArchetypeResult } from './archetypes.js';
import { selectInsights, type Insight } from './insights.js';
import { computeSignals, type StorySignals } from './signals.js';

export interface StoryResult {
  result: AnalyticsResult;
  signals: StorySignals;
  insights: Insight[];
  archetype: ArchetypeResult;
}

/** One analytics pass (computeWithFacts); signals read its facts, window, gate and counted commits. */
export function computeStory(input: AnalyticsInput, params: AnalyticsParams): StoryResult {
  const state = computeWithFacts(input, params);
  const signals = computeSignals(state, input, params);
  return { result: state.result, signals, insights: selectInsights(state.result, signals), archetype: selectArchetype(state.result, signals) };
}

export { selectArchetype, ARCHETYPE_ORDER } from './archetypes.js';
export type { ArchetypeChoice, ArchetypeResult, ArchetypeRuleId, RuleEvaluation, RuleMetric, RuleStatus } from './archetypes.js';
export { selectInsights, INSIGHT_ORDER } from './insights.js';
export type { Insight, InsightKind } from './insights.js';
export type { BiggestPr, ProviderActivity, StorySignals } from './signals.js';
export { ARCHETYPE_THRESHOLDS, EARLY_WINDOW, INSIGHT_THRESHOLDS, NIGHT_WINDOW } from './thresholds.js';
