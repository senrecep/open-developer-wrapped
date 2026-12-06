// Display names of the archetypes. A leaf module (type-only import of the id union) so the share text table can use
// it in the web bundle without pulling in the Wrapped builder or @odw/analytics.
import type { ArchetypeId } from './wrapped-types.js';

export const ARCHETYPE_NAMES: Readonly<Record<ArchetypeId, string>> = {
  reviewer: 'Reviewer',
  streak_keeper: 'Streak Keeper',
  night_owl: 'Night Owl',
  early_bird: 'Early Bird',
  weekend_warrior: 'Weekend Warrior',
  shipper: 'Shipper',
  polyglot: 'Polyglot',
  deep_diver: 'Deep Diver',
  explorer: 'Explorer',
  sprinter: 'Sprinter',
  steady_builder: 'Steady Builder',
  builder: 'Builder',
};
