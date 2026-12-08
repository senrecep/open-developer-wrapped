// Language rows shared by the dashboard band and the Wrapped languages screen: one basis, one rounding. A leaf module
// (imports neither dashboard.ts nor wrapped.ts) so both can use it without an import cycle.
import { OTHER_NONE } from '@odw/analytics';

/**
 * Largest-remainder rounding of non-negative weights to integer parts summing to exactly `units` (ties: the earlier
 * index). Returns all zeros when the weights sum to 0.
 */
export function largestRemainder(weights: readonly number[], units: number): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!(sum > 0)) return weights.map(() => 0);
  const exact = weights.map((w) => (w / sum) * units);
  const out = exact.map((x) => Math.floor(x));
  let left = units - out.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ i, rem: x - Math.floor(x) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    left -= 1;
  }
  return out;
}

export const LANGUAGE_TOP_N = 6;
export const OTHER_LANGUAGES_LABEL = 'Other languages';
export const UNKNOWN_LANGUAGE_LABEL = 'Unknown language';

export interface WrappedLanguageRow {
  name: string;
  share: number;
  percent: number;
  kind: 'language' | 'other' | 'unknown';
}

/**
 * The language rows, on the raw analytics basis (shares of activity weighted by each repository's language mix, with
 * activity in repositories without language data in the total, as the share card uses): the top LANGUAGE_TOP_N named
 * languages, then the rest folded into 'Other languages', then OTHER_NONE as 'Unknown language', last. Percents are
 * whole numbers summing to exactly 100 (largest remainder over every row); a row that rounds to 0% is dropped, except
 * the unknown row, which stays while its share is above 0 (its percent can be 0).
 */
export function wrappedLanguageRows(shares: ReadonlyArray<{ language: string; share: number }>): WrappedLanguageRow[] {
  const unknown = shares.filter((x) => x.language === OTHER_NONE).reduce((a, x) => a + Math.max(0, x.share), 0);
  const named = shares
    .filter((x) => x.language !== OTHER_NONE && x.share > 0)
    .sort((a, b) => b.share - a.share || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));
  const rest = named.slice(LANGUAGE_TOP_N).reduce((a, x) => a + x.share, 0);
  const rows: Omit<WrappedLanguageRow, 'percent'>[] = [
    ...named.slice(0, LANGUAGE_TOP_N).map((x) => ({ name: x.language, share: x.share, kind: 'language' as const })),
    ...(rest > 0 ? [{ name: OTHER_LANGUAGES_LABEL, share: rest, kind: 'other' as const }] : []),
    ...(unknown > 0 ? [{ name: UNKNOWN_LANGUAGE_LABEL, share: unknown, kind: 'unknown' as const }] : []),
  ];
  const percents = largestRemainder(rows.map((x) => x.share), 100);
  return rows.map((x, i) => ({ ...x, percent: percents[i] ?? 0 })).filter((x) => x.percent > 0 || x.kind === 'unknown');
}
