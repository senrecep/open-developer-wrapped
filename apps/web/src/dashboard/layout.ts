// Pure geometry for the hand-written SVG charts. No DOM, no React: everything here is unit-tested.

/** Smallest "nice" number (1, 2 or 5 times a power of ten) that is >= n; 1 for n <= 0 so a scale never divides by 0. */
export function niceMax(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 1;
  const exp = Math.floor(Math.log10(n));
  const base = 10 ** exp;
  for (const step of [1, 2, 5, 10]) {
    const candidate = step * base;
    // Tolerate float noise (e.g. 0.1 * 3) so an exact nice value is not pushed to the next step.
    if (candidate >= n - base * 1e-9) return Number(candidate.toPrecision(12));
  }
  return 10 * base;
}

/** Evenly spaced ticks from 0 to `max` inclusive (`count` intervals). */
export function ticks(max: number, count = 4): number[] {
  const n = Math.max(1, Math.floor(count));
  return Array.from({ length: n + 1 }, (_, i) => Number(((max * i) / n).toPrecision(12)));
}

export interface BarGeometry { x: number; y: number; width: number; height: number }

/**
 * Vertical bars in a plot area of `width` x `height`; each slot is width/len wide with `gap` (0..1) of it left empty.
 * Values below 0 count as 0; a non-zero value gets at least 1 unit of height so it never looks like zero.
 */
export function barLayout(values: readonly number[], width: number, height: number, max: number, gap = 0.25): BarGeometry[] {
  if (values.length === 0) return [];
  const slot = width / values.length;
  const barWidth = slot * (1 - Math.min(Math.max(gap, 0), 0.9));
  const scale = max > 0 ? height / max : 0;
  return values.map((raw, i) => {
    const v = Math.max(0, raw);
    const h = v === 0 ? 0 : Math.min(height, Math.max(1, v * scale));
    return { x: i * slot + (slot - barWidth) / 2, y: height - h, width: barWidth, height: h };
  });
}

export interface HeatmapDay { date: string; count: number; level: 0 | 1 | 2 | 3 | 4 }
export interface HeatmapCell extends HeatmapDay { x: number; y: number; week: number; weekday: number }
export interface MonthLabel { month: number; x: number }

/**
 * Lays out a week-major calendar (each week holds 7 slots, null for days outside the period) on a grid of
 * `cell` + `gap` pixels. Month labels sit above the first week whose first real day starts a new month.
 */
export function heatmapLayout(
  weeks: ReadonlyArray<ReadonlyArray<HeatmapDay | null>>,
  cell: number,
  gap: number,
): { cells: HeatmapCell[]; months: MonthLabel[]; width: number; height: number } {
  const pitch = cell + gap;
  const cells: HeatmapCell[] = [];
  const months: MonthLabel[] = [];
  let lastMonth = -1;
  weeks.forEach((week, w) => {
    week.forEach((day, d) => {
      if (!day) return;
      cells.push({ ...day, x: w * pitch, y: d * pitch, week: w, weekday: d });
    });
    const first = week.find((d): d is HeatmapDay => d !== null);
    const month = first ? monthOf(first.date) : -1;
    if (month >= 0 && month !== lastMonth) {
      // A label needs about three columns of room; drop one that would collide with the previous label.
      const prev = months[months.length - 1];
      if (!prev || w * pitch - prev.x >= pitch * 3) months.push({ month, x: w * pitch });
      lastMonth = month;
    }
  });
  const rows = Math.max(0, ...weeks.map((w) => w.length));
  return { cells, months, width: Math.max(0, weeks.length * pitch - gap), height: Math.max(0, rows * pitch - gap) };
}

/** 0-based month of a YYYY-MM-DD civil date; -1 when malformed. */
export function monthOf(date: string): number {
  const m = /^\d{4}-(\d{2})-\d{2}$/.exec(date);
  if (!m) return -1;
  const month = Number(m[1]) - 1;
  return month >= 0 && month < 12 ? month : -1;
}

/** Day of month (1..31) of a YYYY-MM-DD civil date; -1 when malformed. */
export function dayOf(date: string): number {
  const m = /^\d{4}-\d{2}-(\d{2})$/.exec(date);
  return m ? Number(m[1]) : -1;
}

/** counts[month][day-1] for the text-table fallback of the heatmap (12 x 31, null where a day has no slot). */
export function monthByDay(weeks: ReadonlyArray<ReadonlyArray<HeatmapDay | null>>): Array<Array<number | null>> {
  const grid: Array<Array<number | null>> = Array.from({ length: 12 }, () => Array.from({ length: 31 }, () => null));
  for (const week of weeks) {
    for (const day of week) {
      if (!day) continue;
      const m = monthOf(day.date);
      const d = dayOf(day.date);
      const row = grid[m];
      if (row && d >= 1 && d <= 31) row[d - 1] = day.count;
    }
  }
  return grid;
}

export interface DonutSegment { value: number; fraction: number; length: number; offset: number }

/**
 * stroke-dasharray segments for a donut of radius `r`: each has its arc `length` and the dash `offset` at which it
 * starts. Negative values count as 0; with a zero total every segment is empty.
 */
export function donutSegments(values: readonly number[], r: number): DonutSegment[] {
  const circumference = 2 * Math.PI * r;
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  let acc = 0;
  return clean.map((value) => {
    const fraction = total > 0 ? value / total : 0;
    const seg = { value, fraction, length: fraction * circumference, offset: acc };
    acc += seg.length;
    return seg;
  });
}

/** Punch-card dot radius: area proportional to the value, at least `minR` for any non-zero value, 0 for zero. */
export function punchRadius(value: number, max: number, maxR: number, minR = 1.5): number {
  if (!(value > 0) || !(max > 0)) return 0;
  return Math.max(minR, Math.sqrt(Math.min(value, max) / max) * maxR);
}

/** Fractions (0..1) for shares that may arrive as fractions or as percentages: percentages when any exceeds 1. */
export function shareFractions(shares: readonly number[]): number[] {
  const clean = shares.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const percent = clean.some((s) => s > 1 + 1e-9);
  return clean.map((s) => Math.min(1, percent ? s / 100 : s));
}

/** A single ratio that may be 0..1 or 0..100, as a fraction; null stays null. */
export function ratioFraction(ratio: number | null): number | null {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  const r = Math.max(0, ratio);
  return Math.min(1, r > 1 + 1e-9 ? r / 100 : r);
}

/** Widths (0..1 of the widest) for the pull-request funnel rows; all zero when every value is zero. */
export function funnelWidths(values: readonly number[]): number[] {
  const max = Math.max(0, ...values.map((v) => (Number.isFinite(v) ? v : 0)));
  return values.map((v) => (max > 0 && v > 0 ? v / max : 0));
}

/** Day of week (0 = Sunday) shown in each row of a week-major calendar, from the first real date in that row; -1 if none. */
export function rowWeekdays(weeks: ReadonlyArray<ReadonlyArray<HeatmapDay | null>>): number[] {
  const rows = Math.max(0, ...weeks.map((w) => w.length));
  return Array.from({ length: rows }, (_, r) => {
    for (const week of weeks) {
      const d = week[r];
      if (d) {
        const t = Date.parse(`${d.date}T00:00:00Z`);
        if (!Number.isNaN(t)) return new Date(t).getUTCDay();
      }
    }
    return -1;
  });
}
