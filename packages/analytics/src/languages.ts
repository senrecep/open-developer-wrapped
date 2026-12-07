// Language methodology (§10.6): per-repository composition shares, weighted by the developer's activity in the period.
import { available, epochDay, type Availability, type CivilDate, type LanguageStat, type Measured } from '@odw/domain';
import type { Facts } from './facts.js';
import { supports } from './gates.js';
import type { AnalyticsInput, LanguageMetrics } from './types.js';
import { countedIn, inWindow, type Window } from './window.js';

export const OTHER_NONE = 'Other/none';
export const LANGUAGE_CAPTION =
  'Based on each repository’s language composition, weighted by your activity in this period. Not a measure of code you wrote in each language.';
export const APPROXIMATE_CAPTION = 'Approximate: some repos report only a primary language.';

/** Static alias table (lower-cased provider name → display name). Unknown names pass through unchanged. */
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  'c#': 'C#',
  csharp: 'C#',
  'c++': 'C++',
  cpp: 'C++',
  golang: 'Go',
  go: 'Go',
  javascript: 'JavaScript',
  js: 'JavaScript',
  typescript: 'TypeScript',
  ts: 'TypeScript',
  python: 'Python',
  python3: 'Python',
  shell: 'Shell',
  bash: 'Shell',
  sh: 'Shell',
  html: 'HTML',
  css: 'CSS',
  kotlin: 'Kotlin',
  rust: 'Rust',
  ruby: 'Ruby',
  java: 'Java',
  'objective-c': 'Objective-C',
  objc: 'Objective-C',
  vue: 'Vue',
  dockerfile: 'Dockerfile',
};

export function normalizeLanguage(name: string): string {
  const trimmed = name.trim();
  return LANGUAGE_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

type Basis = 'bytes' | 'percentage' | 'label' | 'none';

/** Snapshot closest to periodEnd (ties: the earlier capture), as shares summing to 1. */
export function repoShares(rows: readonly LanguageStat[], periodEnd: CivilDate): { basis: Basis; shares: Map<string, number> } {
  const target = epochDay(periodEnd);
  let best: CivilDate | null = null;
  for (const r of rows) {
    if (best === null) best = r.asOfDate;
    else {
      const d = Math.abs(epochDay(r.asOfDate) - target);
      const bd = Math.abs(epochDay(best) - target);
      if (d < bd || (d === bd && r.asOfDate < best)) best = r.asOfDate;
    }
  }
  const snap = rows.filter((r) => r.asOfDate === best && r.value > 0);
  const shares = new Map<string, number>();
  const first = [...snap].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))[0];
  if (first === undefined) return { basis: 'none', shares };
  const kind = first.kind;
  const ofKind = snap.filter((r) => r.kind === kind);
  if (kind === 'label') {
    for (const r of ofKind) shares.set(normalizeLanguage(r.language), (shares.get(normalizeLanguage(r.language)) ?? 0) + 1 / ofKind.length);
  } else {
    const total = ofKind.reduce((s, r) => s + r.value, 0);
    for (const r of ofKind) shares.set(normalizeLanguage(r.language), (shares.get(normalizeLanguage(r.language)) ?? 0) + r.value / total);
  }
  return { basis: kind, shares };
}

/**
 * Weight per repository = in-scope commits credited to it (split evenly across credited copies) + PRs authored in it.
 * A repository whose connection supports languages but has no stored rows is an available empty map ("Other/none");
 * one whose connection does not support languages is missing (coverage).
 */
export function computeLanguages(input: AnalyticsInput, facts: Facts, w: Window): Availability<Measured<LanguageMetrics>> {
  const weights = new Map<string, number>();
  const add = (repositoryId: string, n: number): void => {
    weights.set(repositoryId, (weights.get(repositoryId) ?? 0) + n);
  };
  for (const c of countedIn(facts, w)) for (const r of c.creditedRepos) add(r, 1 / c.creditedRepos.length);
  for (const p of facts.prs) if (inWindow(p.created, w)) add(p.pr.repositoryId, 1);

  const rowsByRepo = new Map<string, LanguageStat[]>();
  for (const row of input.languages) {
    const list = rowsByRepo.get(row.repositoryId);
    if (list === undefined) rowsByRepo.set(row.repositoryId, [row]);
    else list.push(row);
  }
  const totals = new Map<string, number>();
  const mix = { bytes: 0, percentage: 0, label: 0, none: 0 };
  let included = 0;
  const noneLineages = new Set<string>();
  let weightSum = 0;
  for (const repositoryId of [...weights.keys()].sort()) {
    const weight = weights.get(repositoryId) ?? 0;
    const conn = facts.selection.connectionOfRepo(repositoryId);
    if (conn === undefined || !supports(input, conn, 'languages')) continue;
    included += 1;
    weightSum += weight;
    const { basis, shares } = repoShares(rowsByRepo.get(repositoryId) ?? [], w.periodEnd);
    mix[basis] += weight;
    if (basis === 'none' && weight > 0) noneLineages.add(facts.selection.lineageOf(repositoryId).id);
    if (basis === 'none') totals.set(OTHER_NONE, (totals.get(OTHER_NONE) ?? 0) + weight);
    for (const [lang, share] of shares) totals.set(lang, (totals.get(lang) ?? 0) + weight * share);
  }
  const shares = weightSum === 0 ? [] : [...totals].map(([language, t]) => ({ language, share: t / weightSum }));
  shares.sort((a, b) => b.share - a.share || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));
  const basisMix =
    weightSum === 0
      ? { bytes: 0, percentage: 0, label: 0, none: 0 }
      : { bytes: mix.bytes / weightSum, percentage: mix.percentage / weightSum, label: mix.label / weightSum, none: mix.none / weightSum };
  const approximate = basisMix.label > 0.3;
  return available({
    value: { shares, basisMix, approximate, caption: approximate ? `${LANGUAGE_CAPTION} ${APPROXIMATE_CAPTION}` : LANGUAGE_CAPTION, noneRepoCount: noneLineages.size },
    coverage: { available: included, total: weights.size },
  });
}

/**
 * Primary language of a set of repositories: each repository's composition (snapshot closest to periodEnd) weighted
 * equally; the largest language wins (ties: alphabetical). Null when none of them carries language data.
 */
export function primaryLanguageOf(input: AnalyticsInput, repositoryIds: readonly string[], periodEnd: CivilDate): string | null {
  const totals = new Map<string, number>();
  for (const repositoryId of repositoryIds) {
    const rows = input.languages.filter((r) => r.repositoryId === repositoryId);
    for (const [lang, share] of repoShares(rows, periodEnd).shares) totals.set(lang, (totals.get(lang) ?? 0) + share);
  }
  let best: string | null = null;
  let bestShare = 0;
  for (const [lang, t] of [...totals].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (t > bestShare) {
      best = lang;
      bestShare = t;
    }
  }
  return best;
}
