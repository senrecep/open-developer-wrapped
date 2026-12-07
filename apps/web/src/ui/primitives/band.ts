// Pure geometry and wording for <Band>: a single stacked bar whose parts must add up to the stated total.

export type BandTone = "cat-1" | "cat-2" | "cat-3" | "cat-4" | "cat-5" | "cat-6" | "cat-7" | "other" | "partial" | "record";

export interface BandSegment {
  key: string;
  label: string;
  value: number;
  tone: BandTone;
}

export interface BandRect {
  key: string;
  x: number;
  width: number;
  tone: BandTone;
}

const EPSILON = 1e-9;

/** True when the segment values add up to `total` (within float noise). */
export function bandSumMatches(segments: readonly BandSegment[], total: number): boolean {
  const sum = segments.reduce((a, s) => a + s.value, 0);
  return Math.abs(sum - total) <= EPSILON * Math.max(1, Math.abs(total));
}

/** Throws when the parts do not add up to the whole, or a part is negative. Called in development builds only. */
export function assertBandSum(segments: readonly BandSegment[], total: number): void {
  for (const s of segments) {
    if (!Number.isFinite(s.value) || s.value < 0) throw new RangeError(`Band segment "${s.key}" has an invalid value.`);
  }
  if (!bandSumMatches(segments, total)) {
    const sum = segments.reduce((a, s) => a + s.value, 0);
    throw new RangeError(`Band segments add up to ${sum}, not the stated total ${total}.`);
  }
}

/** Lays segments left to right across `width`; zero-value segments take no room. A zero total draws nothing. */
export function bandRects(segments: readonly BandSegment[], total: number, width: number): BandRect[] {
  if (total <= 0) return [];
  const out: BandRect[] = [];
  let x = 0;
  for (const s of segments) {
    if (s.value <= 0) continue;
    const w = (s.value / total) * width;
    out.push({ key: s.key, x, width: w, tone: s.tone });
    x += w;
  }
  return out;
}

/** "a + b + c = total", using the caller's number formatting. */
export function bandSumLine(segments: readonly BandSegment[], total: number, formatValue: (n: number) => string): string {
  if (segments.length === 0) return `= ${formatValue(total)}`;
  return `${segments.map((s) => formatValue(s.value)).join(" + ")} = ${formatValue(total)}`;
}
