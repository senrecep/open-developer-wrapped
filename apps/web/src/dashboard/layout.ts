// Pure geometry for the hand-written SVG charts. No DOM, no React: everything here is unit-tested.

/** Smallest "nice" number (1, 2, 2.5 or 5 times a power of ten; 2.5 from 25 up) that is >= n; 1 for n <= 0 so a scale never divides by 0. */
export function niceMax(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 1;
  const exp = Math.floor(Math.log10(n));
  const base = 10 ** exp;
  // 2.5 only from 25 up, so a count axis never gets fractional ticks (25 = 5 × 5, 250 = 5 × 50).
  for (const step of exp >= 1 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10]) {
    const candidate = step * base;
    // Tolerate float noise (e.g. 0.1 * 3) so an exact nice value is not pushed to the next step.
    if (candidate >= n - base * 1e-9) return Number(candidate.toPrecision(12));
  }
  return 10 * base;
}

/** How many tick intervals suit a niceMax ceiling: five for 25, 250, ... (whole steps), four otherwise. */
export function niceTickCount(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 4;
  const mantissa = max / 10 ** Math.floor(Math.log10(max));
  return Math.abs(mantissa - 2.5) < 1e-9 ? 5 : 4;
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

/** y (in plot units, 0 = top) of the "normal" reference line for a plot of `height` scaled to `max`; clamped. */
export function normalLineY(normal: number, height: number, max: number): number {
  if (!(max > 0) || !Number.isFinite(normal)) return height;
  const v = Math.min(Math.max(0, normal), max);
  return height - (v / max) * height;
}

/** Index of the record (largest) value among `eligible` entries; ties go to the earliest; -1 when none is > 0. */
export function recordIndex(values: readonly number[], eligible?: readonly boolean[]): number {
  let best = -1;
  values.forEach((v, i) => {
    if (eligible && !eligible[i]) return;
    if (!(Number.isFinite(v) && v > 0)) return;
    if (best < 0 || v > (values[best] as number)) best = i;
  });
  return best;
}

/**
 * Pixel widths for the segments of a 100% band of `width`. Rounded with the largest-remainder method so the widths
 * are whole pixels and always sum exactly to `width` (or to 0 when every value is 0).
 */
export function bandWidths(values: readonly number[], width: number): number[] {
  const clean = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  const w = Math.max(0, Math.round(width));
  if (total <= 0 || w === 0) return clean.map(() => 0);
  const exact = clean.map((v) => (v / total) * w);
  const floors = exact.map(Math.floor);
  let rest = w - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    floors[i] = (floors[i] as number) + 1;
    rest -= 1;
  }
  return floors;
}

/**
 * Cell pitch (cell + gap) that makes `weeks` columns fill `width` after a `labelWidth` gutter, clamped to
 * [minPitch, maxPitch]. Below the minimum the grid keeps the minimum and scrolls inside its region.
 */
export function heatmapPitch(weeks: number, width: number, labelWidth: number, minPitch = 12, maxPitch = 22): number {
  if (weeks <= 0 || !(width > 0)) return minPitch;
  const fit = (width - labelWidth) / weeks;
  return Math.min(maxPitch, Math.max(minPitch, Math.floor(fit * 100) / 100));
}

export interface StreakBracket { x1: number; x2: number; weekStart: number; weekEnd: number }

/** Horizontal bracket (in px) under the weeks that hold a streak from `start` to `end`; null when not on the grid. */
export function streakBracket(
  weeks: ReadonlyArray<ReadonlyArray<HeatmapDay | null>>,
  start: string,
  end: string,
  pitch: number,
  gap: number,
): StreakBracket | null {
  let ws = -1;
  let we = -1;
  weeks.forEach((week, w) => {
    for (const d of week) {
      if (!d) continue;
      if (d.date >= start && d.date <= end) {
        if (ws < 0) ws = w;
        we = w;
      }
    }
  });
  if (ws < 0) return null;
  return { x1: ws * pitch, x2: we * pitch + pitch - gap, weekStart: ws, weekEnd: we };
}

/** Month labels stagger onto two rows when a slot is narrower than `minSlot`; row index per label. */
export function labelRows(count: number, slot: number, minSlot = 30): number[] {
  const stagger = slot < minSlot;
  return Array.from({ length: count }, (_, i) => (stagger ? i % 2 : 0));
}
