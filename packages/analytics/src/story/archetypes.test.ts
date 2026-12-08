// §10.8 calibration: every persona's chosen archetype and the status of all 11 rules, plus order independence.
// The personas were built so that the §10.8 thresholds are unchanged by calibration (see thresholds.ts).
import { describe, expect, it } from 'vitest';
import { PERSONA_IDS, permuteInput, persona, type PersonaId } from '../test-support/index.js';
import { computeAnalytics } from '../compute.js';
import { ARCHETYPE_ORDER, ARCHETYPE_THRESHOLDS, computeStory, selectArchetype, type ArchetypeChoice, type RuleStatus } from './index.js';

const M: RuleStatus = 'matched';
const N: RuleStatus = 'not_met';
const I: RuleStatus = 'insufficient_data';
const U: RuleStatus = 'capability_unavailable';

/**
 * Golden: chosen archetype, fallback reason, and the statuses in ARCHETYPE_ORDER
 * (reviewer, streak_keeper, night_owl, early_bird, weekend_warrior, shipper, polyglot, deep_diver, explorer, sprinter, steady_builder).
 */
const GOLDEN: Record<PersonaId, { chosen: ArchetypeChoice; fallback: string | null; statuses: RuleStatus[] }> = {
  reviewer: { chosen: 'reviewer', fallback: null, statuses: [M, I, I, I, N, I, N, I, I, I, M] },
  streak_keeper: { chosen: 'streak_keeper', fallback: null, statuses: [N, M, I, I, N, I, N, I, I, I, N] },
  night_owl: { chosen: 'night_owl', fallback: null, statuses: [N, N, M, N, N, I, N, M, N, N, M] },
  early_bird: { chosen: 'early_bird', fallback: null, statuses: [N, N, N, M, N, I, N, M, N, N, M] },
  weekend_warrior: { chosen: 'weekend_warrior', fallback: null, statuses: [N, I, I, I, M, I, N, I, I, I, N] },
  shipper: { chosen: 'shipper', fallback: null, statuses: [N, I, I, I, I, M, N, I, I, I, N] },
  polyglot: { chosen: 'polyglot', fallback: null, statuses: [N, N, I, I, N, I, M, I, I, I, N] },
  deep_diver: { chosen: 'deep_diver', fallback: null, statuses: [N, N, N, N, N, I, N, M, N, N, N] },
  explorer: { chosen: 'explorer', fallback: null, statuses: [N, N, N, N, N, I, N, N, M, N, N] },
  sprinter: { chosen: 'sprinter', fallback: null, statuses: [N, N, N, N, N, I, N, N, N, M, M] },
  steady_builder: { chosen: 'steady_builder', fallback: null, statuses: [N, I, I, I, N, I, N, I, I, I, M] },
  builder: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, I, I, I, I, I, N, I, I, I, N] },
  quiet: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, I, I, I, I, I, N, I, I, I, N] },
  partial_coverage: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, N, I, I, N, I, N, I, I, I, N] },
  blocking_coverage: { chosen: 'builder', fallback: 'coverage_blocking', statuses: [N, I, I, I, I, I, N, I, I, I, I] },
  multi_provider: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, I, I, I, N, I, N, I, I, I, N] },
  unknown_date_kind: { chosen: 'deep_diver', fallback: null, statuses: [N, N, U, U, N, I, N, M, N, N, M] },
  label_only_languages: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, N, I, I, N, I, U, I, I, I, N] },
  monthly: { chosen: 'builder', fallback: 'insufficient_data', statuses: [N, I, I, I, I, I, N, I, I, I, I] },
  no_data: { chosen: 'builder', fallback: 'insufficient_data', statuses: [I, I, I, I, I, I, I, I, I, I, I] },
};

describe('selectArchetype personas (§10.8)', () => {
  it.each(PERSONA_IDS)('%s', (id) => {
    const p = persona(id);
    const { archetype } = computeStory(p.input, p.params);
    expect(archetype.evaluations.map((e) => e.id)).toEqual(ARCHETYPE_ORDER);
    expect({ chosen: archetype.chosen, fallback: archetype.fallbackReason, statuses: archetype.evaluations.map((e) => e.status) }).toEqual(GOLDEN[id]);
  });

  it('every archetype has a persona that chooses it', () => {
    const chosen = new Set(PERSONA_IDS.map((id) => GOLDEN[id].chosen));
    for (const id of [...ARCHETYPE_ORDER, 'builder' as const]) expect(chosen.has(id)).toBe(true);
  });

  it('the first matched rule in priority order wins', () => {
    for (const id of PERSONA_IDS) {
      const { archetype } = computeStory(persona(id).input, persona(id).params);
      const first = archetype.evaluations.find((e) => e.status === 'matched');
      expect(archetype.chosen).toBe(first?.id ?? 'builder');
    }
  });

  it('runners-up: at most 2, matched rules first, never insufficient or unavailable', () => {
    for (const id of PERSONA_IDS) {
      const { archetype } = computeStory(persona(id).input, persona(id).params);
      expect(archetype.runnersUp.length).toBeLessThanOrEqual(2);
      const status = new Map(archetype.evaluations.map((e) => [e.id, e.status]));
      const ranks = archetype.runnersUp.map((r) => status.get(r));
      for (const s of ranks) expect(s === 'matched' || s === 'not_met').toBe(true);
      expect(archetype.runnersUp).not.toContain(archetype.chosen);
      for (const r of archetype.runnersUp) {
        const e = archetype.evaluations.find((x) => x.id === r);
        if (e?.status === 'not_met') expect(e.gap).toBeLessThanOrEqual(ARCHETYPE_THRESHOLDS.runnerUp.maxGap);
      }
      if (ranks.length === 2) expect(!(ranks[0] === 'not_met' && ranks[1] === 'matched')).toBe(true);
    }
    // The night owl's other matches (deep_diver, steady_builder) are its runners-up, in priority order.
    const owl = computeStory(persona('night_owl').input, persona('night_owl').params).archetype;
    expect(owl.runnersUp).toEqual(['deep_diver', 'steady_builder']);
  });

  it('a far-off reviewer (4 reviews vs 1089 authored PRs) is not a runner-up', () => {
    const p = persona('builder');
    const base = computeStory(p.input, p.params);
    const result = {
      ...base.result,
      reviews: { ...base.result.reviews, prsReviewed: { status: 'available', value: 4 } },
      pullRequests: { ...base.result.pullRequests, authored: { status: 'available', value: 1089 } },
    } as typeof base.result;
    const archetype = selectArchetype(result, base.signals);
    const reviewer = archetype.evaluations.find((e) => e.id === 'reviewer');
    expect(reviewer?.status).toBe('not_met');
    expect(reviewer?.gap).toBeGreaterThan(ARCHETYPE_THRESHOLDS.runnerUp.maxGap);
    expect(archetype.runnersUp).not.toContain('reviewer');
  });

  it('not_met rules report a positive relative gap; matched rules a gap of 0', () => {
    for (const id of PERSONA_IDS) {
      const { archetype } = computeStory(persona(id).input, persona(id).params);
      for (const e of archetype.evaluations) {
        if (e.status === 'matched') expect(e.gap).toBe(0);
        if (e.status === 'not_met') expect(e.gap).toBeGreaterThan(0);
      }
    }
  });
});

describe('order independence', () => {
  it.each(PERSONA_IDS)('%s: permuting every input array never changes the story', (id) => {
    const p = persona(id);
    const ref = computeStory(p.input, p.params);
    for (const seed of [1, 7, 42, 1234]) {
      const s = computeStory(permuteInput(persona(id).input, seed), p.params);
      expect(s.archetype.chosen).toBe(ref.archetype.chosen);
      expect(s.archetype).toEqual(ref.archetype);
      expect(s.insights).toEqual(ref.insights);
      expect(s.signals).toEqual(ref.signals);
    }
  });
});

describe('StoryResult.result equals computeAnalytics', () => {
  it.each(PERSONA_IDS)('%s', (id) => {
    const p = persona(id);
    expect(computeStory(p.input, p.params).result).toEqual(computeAnalytics(persona(id).input, p.params));
  });
});
