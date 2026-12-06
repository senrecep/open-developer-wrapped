// Pure helpers for the Wrapped story player: navigation over shown screens, figure text, count-up frames, chart
// layout and month arithmetic. No DOM and no React, so they run under Vitest in a node environment.
import type { InsightText, WrappedFigure, WrappedScreen, WrappedViewModel } from "@odw/reports";
import { resolveProviderToken } from "../capability-presentation";

// ---------------------------------------------------------------------------------------------------------------
// Screens and navigation
// ---------------------------------------------------------------------------------------------------------------

/** The screens the player can reach: slots with state 'shown', in slot order. Skipped slots are never reachable. */
export function shownScreens(view: Pick<WrappedViewModel, "status" | "screens">): WrappedScreen[] {
  if (view.status !== "ready") return [];
  return view.screens
    .filter((s): s is Extract<typeof s, { state: "shown" }> => s.state === "shown")
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((s) => s.screen);
}

export function clampIndex(pos: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(0, Math.trunc(pos)), count - 1);
}

/** Next position; stays on the last screen (no wrap-around, no autoplay). */
export function nextIndex(pos: number, count: number): number {
  return clampIndex(pos + 1, count);
}

/** Previous position; stays on the first screen. */
export function prevIndex(pos: number, count: number): number {
  return clampIndex(pos - 1, count);
}

export type KeyAction = "next" | "prev" | "first" | "last" | "exit";

export interface KeyInput {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** Lower-case tag name of the event target. */
  targetTag: string;
  targetEditable: boolean;
}

/** Elements that act on Space themselves; Space there keeps its native meaning (activating the control). */
const SPACE_NATIVE = new Set(["button", "a", "summary", "input", "select", "textarea", "option"]);
const TEXT_ENTRY = new Set(["input", "select", "textarea"]);

/**
 * Maps a key press to a player action: ArrowRight/Space next, ArrowLeft previous, Home/End first and last, Escape back
 * to the list. Presses with a modifier and presses inside text entry are left alone.
 */
export function keyAction(e: KeyInput): KeyAction | null {
  if (e.altKey || e.ctrlKey || e.metaKey) return null;
  if (e.targetEditable || TEXT_ENTRY.has(e.targetTag)) return e.key === "Escape" ? "exit" : null;
  switch (e.key) {
    case "ArrowRight":
      return "next";
    case "ArrowLeft":
      return "prev";
    case " ":
    case "Spacebar":
      return SPACE_NATIVE.has(e.targetTag) ? null : "next";
    case "Home":
      return "first";
    case "End":
      return "last";
    case "Escape":
      return "exit";
    default:
      return null;
  }
}

/** The position an action leads to (exit is handled by the caller). */
export function applyAction(action: Exclude<KeyAction, "exit">, pos: number, count: number): number {
  switch (action) {
    case "next":
      return nextIndex(pos, count);
    case "prev":
      return prevIndex(pos, count);
    case "first":
      return clampIndex(0, count);
    case "last":
      return clampIndex(count - 1, count);
  }
}

/** The polite live-region sentence for a screen change. */
export function announcement(pos: number, count: number, title: string): string {
  return `Screen ${pos + 1} of ${count}: ${title}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------------------------------------------

export const LOWER_BOUND_PREFIX = "≥";

/** The text a figure shows as its number. A lower bound always carries "≥"; an unavailable figure never shows 0. */
export function figureText(figure: WrappedFigure): string {
  switch (figure.kind) {
    case "value":
      return figure.display;
    case "lower_bound": {
      const d = figure.display.trim();
      return d.startsWith(LOWER_BOUND_PREFIX) ? d : `${LOWER_BOUND_PREFIX} ${d}`;
    }
    case "unavailable":
      return "Not available";
    case "not_collected":
      return figure.display.trim() === "" ? "Not collected" : figure.display;
  }
}

/** The sentence a figure states, used as the accessible name of its cell. */
export function figureSentence(label: string, figure: WrappedFigure): string {
  switch (figure.kind) {
    case "value":
      return `${label}: ${figure.display}`;
    case "lower_bound":
      return `${label}: at least ${figure.display.replace(/^≥\s*/, "")}. ${figure.note}`.trim();
    case "unavailable":
      return `${label}: Not available. ${figure.caveat}`.trim();
    case "not_collected":
      return `${label}: ${figureText(figure)}`;
  }
}

/** True for figures whose number counts up (only real numbers do). */
export function countsUp(figure: WrappedFigure): figure is Extract<WrappedFigure, { kind: "value" | "lower_bound" }> {
  return figure.kind === "value" || figure.kind === "lower_bound";
}

export const COUNT_UP_MS = 900;

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export function easeOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - (1 - c) ** 3;
}

/**
 * One frame of a count-up. Before the end it shows a rounded intermediate number (with "≥" for lower bounds); at
 * progress 1 it returns `finalText` verbatim, so the last frame always equals the server's display string.
 */
export function countUpText(value: number, finalText: string, progress: number, lowerBound: boolean): string {
  if (!(progress < 1) || !Number.isFinite(value)) return finalText;
  const n = Math.round(value * easeOutCubic(progress));
  const text = integer.format(n);
  return lowerBound ? `${LOWER_BOUND_PREFIX} ${text}` : text;
}

/** Insight text with the `{provider}` token resolved through capability-presentation (the only place names live). */
export function insightDisplay(insight: InsightText): string {
  return resolveProviderToken(insight.text, insight.providerId ?? null);
}

/** "26%" style share; shares below 1% keep one decimal so they never read as 0%. */
export function shareText(share: number): string {
  const s = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0;
  if (s > 0 && s < 0.01) return `${(Math.round(s * 1000) / 10).toFixed(1)}%`;
  return `${Math.round(s * 100)}%`;
}

// ---------------------------------------------------------------------------------------------------------------
// Chart layout (SVG attributes only: the CSP allows no inline styles)
// ---------------------------------------------------------------------------------------------------------------

export interface BarRect { x: number; y: number; width: number; height: number }

/** Vertical bars filling `width` x `height`; a positive value always gets at least 2px so it stays visible. */
export function verticalBars(values: readonly number[], width: number, height: number, gap = 4): BarRect[] {
  const n = values.length;
  if (n === 0) return [];
  const max = Math.max(0, ...values.map((v) => (Number.isFinite(v) ? v : 0)));
  const barW = Math.max(1, (width - gap * (n - 1)) / n);
  return values.map((raw, i) => {
    const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const h = max > 0 ? (v / max) * height : 0;
    const shown = v > 0 ? Math.max(2, h) : 0;
    return { x: i * (barW + gap), y: height - shown, width: barW, height: shown };
  });
}

export interface HeatCell { date: string; level: 0 | 1 | 2 | 3 | 4; x: number; y: number }

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function utcDay(date: string): number | null {
  const m = ISO_DATE.exec(date);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : t / 86_400_000;
}

/**
 * Calendar layout of a mini heatmap: one column per week (Sunday first), one row per weekday. Days are placed by
 * their date, so gaps in the list stay gaps. Invalid dates are dropped.
 */
export function heatmapCells(days: readonly { date: string; level: 0 | 1 | 2 | 3 | 4 }[], cell: number, gap: number): { cells: HeatCell[]; width: number; height: number } {
  const parsed = days.map((d) => ({ ...d, day: utcDay(d.date) })).filter((d): d is typeof d & { day: number } => d.day !== null);
  if (parsed.length === 0) return { cells: [], width: 0, height: 0 };
  const first = Math.min(...parsed.map((d) => d.day));
  // 1970-01-01 was a Thursday (weekday 4).
  const weekday = (day: number) => (((day + 4) % 7) + 7) % 7;
  const startOfWeek = first - weekday(first);
  let maxCol = 0;
  const cells = parsed
    .sort((a, b) => a.day - b.day)
    .map((d) => {
      const col = Math.floor((d.day - startOfWeek) / 7);
      maxCol = Math.max(maxCol, col);
      return { date: d.date, level: d.level, x: col * (cell + gap), y: weekday(d.day) * (cell + gap) };
    });
  return { cells, width: (maxCol + 1) * (cell + gap) - gap, height: 7 * (cell + gap) - gap };
}

export interface DonutArc { length: number; dashOffset: number }

/**
 * Ring segments for shares, starting at 12 o'clock and running clockwise, expressed as stroke-dasharray lengths and
 * offsets (no rotate transform, so the computed transform of every element stays 'none').
 */
export function donutArcs(shares: readonly number[], r: number): DonutArc[] {
  const c = 2 * Math.PI * r;
  const clean = shares.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  const scale = total > 1 ? 1 / total : 1;
  let start = 0;
  return clean.map((s) => {
    const length = s * scale * c;
    const arc = { length, dashOffset: c / 4 - start };
    start += length;
    return arc;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Months (/reports/monthly/:yyyy-mm)
// ---------------------------------------------------------------------------------------------------------------

export interface YearMonth { year: number; month: number }

const YEAR_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function parseYearMonth(raw: string | undefined): YearMonth | null {
  const m = raw ? YEAR_MONTH.exec(raw) : null;
  if (!m) return null;
  const year = Number(m[1]);
  if (year < 1970) return null;
  return { year, month: Number(m[2]) };
}

export function formatYearMonth(ym: YearMonth): string {
  return `${String(ym.year).padStart(4, "0")}-${String(ym.month).padStart(2, "0")}`;
}

export function shiftMonth(ym: YearMonth, delta: number): YearMonth {
  const index = ym.year * 12 + (ym.month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/** The month of `now` in the browser's local time. */
export function currentYearMonth(now: Date = new Date()): YearMonth {
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

export function compareYearMonth(a: YearMonth, b: YearMonth): number {
  return a.year * 12 + a.month - (b.year * 12 + b.month);
}

/** Readable month name for links: "March 2026". */
export function yearMonthLabel(ym: YearMonth): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(Date.UTC(ym.year, ym.month - 1, 1));
}
