export * from './types.js';
export { createSyncEngine, backoffMs, MAX_ATTEMPTS } from './engine.js';
export { parseCommitMessage } from './message.js';
export { Frontier } from './walk/traversal.js';
export { optInPendingCount, statsGate, type StatsGate } from './handlers/stats.js';
export { Store } from './store.js';
export {
  recomputeCanonical,
  recomputeCanonicalActivity,
  recomputeCanonicalStats,
  repairCanonicalCommits,
  writeObservation,
  type Facet,
  type ObservationRow,
} from './observation.js';
