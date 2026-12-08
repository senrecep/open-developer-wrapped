// Pure helpers for the Wrapped story player: navigation over shown screens, figure text, count-up frames, chart
// layout, record stamps and month arithmetic. No DOM and no React, so they run under Vitest in a node environment.
import type { InsightText, WrappedFigure, WrappedScreen, WrappedViewModel } from "@odw/reports";
import { resolveProviderToken } from "../capability-presentation";
import type { BandSegment, BandTone } from "../ui/primitives/band";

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

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0, useGrouping: true });

/** The number a count-up runs to, with the "≥ " prefix for lower bounds. */
export interface CountUpTarget {
  value: number;
  prefix: "" | "≥ ";
  /** The server's display string without the prefix; what the animation ends on. */
  final: string;
}

/**
 * The count-up target of a figure, or null when the number must render as static text. A figure counts up only when
 * it is a whole, finite number whose en-US grouped form is exactly the server's display string (after "≥"), so the
 * animated digits always end on the text the server chose. Unavailable and not-collected figures never count up.
 */
export function countUpTarget(figure: WrappedFigure): CountUpTarget | null {
  if (figure.kind !== "value" && figure.kind !== "lower_bound") return null;
  if (!Number.isFinite(figure.value) || !Number.isInteger(figure.value) || figure.value < 0) return null;
  const final = figure.display.trim().replace(/^≥\s*/, "");
  if (integer.format(figure.value) !== final) return null;
  return { value: figure.value, prefix: figure.kind === "lower_bound" ? `${LOWER_BOUND_PREFIX} ` : "", final };
}

/** A plain whole-number count-up target (for numbers the view model gives as numbers, such as streak days). */
export function numberTarget(value: number, lowerBound: boolean): CountUpTarget | null {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return null;
  return { value, prefix: lowerBound ? `${LOWER_BOUND_PREFIX} ` : "", final: integer.format(value) };
}

// ---------------------------------------------------------------------------------------------------------------
// Record stamps: personal records only, on three screens. No ranking against other people, no percentiles.
// ---------------------------------------------------------------------------------------------------------------

function countWord(n: number, one: string, many = `${one}s`): string {
  return n === 1 ? one : many;
}

/** The number part of a stamp: the server's text with "≥ " for lower bounds; null when there is no number to stamp. */
function stampNumber(figure: WrappedFigure): { text: string; value: number; lowerBound: boolean } | null {
  if (figure.kind !== "value" && figure.kind !== "lower_bound") return null;
  if (!Number.isFinite(figure.value) || figure.value <= 0) return null;
  return { text: figureText(figure), value: figure.value, lowerBound: figure.kind === "lower_bound" };
}

/** busiest_day: "<date> · 31 commits in one day" (the text after the stamp's own "RECORD · "). */
export function busiestDayStampText(dateLabel: string, count: WrappedFigure): string | null {
  const n = stampNumber(count);
  const date = dateLabel.trim();
  if (!n || date === "") return null;
  return `${date} · ${n.text} ${n.lowerBound ? "commits" : countWord(n.value, "commit")} in one day`;
}

/** longest_streak: "23-day streak, 2 March – 24 March"; "≥ 23-day" when the streak may run past the data. */
export function longestStreakStampText(days: number, startLabel: string, endLabel: string, mayBeLonger: boolean): string | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  const range = startLabel.trim() !== "" && endLabel.trim() !== "" ? `, ${startLabel.trim()} – ${endLabel.trim()}` : "";
  return `${mayBeLonger ? `${LOWER_BOUND_PREFIX} ` : ""}${integer.format(days)}-day streak${range}`;
}

/** busiest_month: the peak bar(s), "October · 187 commits in one month". Null without a peak bar or a number. */
export function busiestMonthStampText(bars: readonly { label: string; value: number; peak: boolean }[], count: WrappedFigure): string | null {
  const n = stampNumber(count);
  const peaks = bars.filter((b) => b.peak && Number.isFinite(b.value) && b.value > 0);
  if (!n || peaks.length === 0) return null;
  const months = peaks.map((b) => b.label.trim()).filter((l) => l !== "");
  if (months.length === 0) return null;
  return `${months.join(", ")} · ${n.text} ${n.lowerBound ? "commits" : countWord(n.value, "commit")} in one month`;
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

const LANGUAGE_TONES: readonly BandTone[] = ["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7"];

/** A languages-screen row as the view model carries it; `percent` and `kind` are absent from older frozen snapshots. */
export interface LanguageItem {
  name: string;
  share: number;
  percent?: number;
  kind?: "language" | "other" | "unknown";
}

// The reports package's labels (OTHER_LANGUAGES_LABEL, UNKNOWN_LANGUAGE_LABEL) and the raw analytics key older
// snapshots carry for activity in repositories without language data (OTHER_NONE).
const OTHER_LANGUAGES = "Other languages";
const UNKNOWN_LANGUAGE = "Unknown language";
const LEGACY_UNKNOWN = "other/none";
const LEGACY_OTHER = new Set(["other", "other languages"]);
const LEGACY_TOP_N = 6;
/** The reports package's unknown-language note (UNKNOWN_LANGUAGE_NOTE); older snapshots that fold "Other/none" lack it. */
export const UNKNOWN_LANGUAGE_NOTE = "Unknown language: activity in repositories with no language data (some providers only report a language the owner set, and none was set).";
/** A share below 0.5%, so languagePercentText prints "<1%" for an unknown row whose whole percent is 0. */
const UNDER_ONE_PERCENT = 0.004;

const languageKind = (i: LanguageItem): "language" | "other" | "unknown" => {
  if (i.kind) return i.kind;
  const name = i.name.trim().toLowerCase();
  if (name === LEGACY_UNKNOWN || name === UNKNOWN_LANGUAGE.toLowerCase()) return "unknown";
  return LEGACY_OTHER.has(name) ? "other" : "language";
};

/** Whole percents of `values` summing to `total` (largest remainder; ties go to the earlier value). */
function largestRemainder(values: readonly number[], total: number): number[] {
  const sum = values.reduce((a, v) => a + v, 0);
  if (sum <= 0) return values.map(() => 0);
  const exact = values.map((v) => (v / sum) * total);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, v) => a + v, 0);
  const order = exact.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    left -= 1;
  }
  return out;
}

/**
 * Older snapshots list every raw share (the analytics "Other/none" key and a long tail of tiny shares included). Shape
 * them like the reports package does today: the top named languages, the rest folded into "Other languages", "Other/none"
 * as "Unknown language" last, and whole percents over the listed shares plus whatever the list leaves unlisted.
 */
function legacyLanguageRows(items: readonly LanguageItem[]): Required<LanguageItem>[] {
  const valid = items.filter((i) => Number.isFinite(i.share) && i.share > 0);
  const unknown = valid.filter((i) => languageKind(i) === "unknown").reduce((a, i) => a + i.share, 0);
  const named = valid.filter((i) => languageKind(i) === "language").sort((a, b) => b.share - a.share);
  const folded = named.slice(LEGACY_TOP_N).reduce((a, i) => a + i.share, 0) + valid.filter((i) => languageKind(i) === "other").reduce((a, i) => a + i.share, 0);
  const rows: Omit<Required<LanguageItem>, "percent">[] = [
    ...named.slice(0, LEGACY_TOP_N).map((i) => ({ name: i.name, share: i.share, kind: "language" as const })),
    ...(folded > 0 ? [{ name: OTHER_LANGUAGES, share: folded, kind: "other" as const }] : []),
    ...(unknown > 0 ? [{ name: UNKNOWN_LANGUAGE, share: unknown, kind: "unknown" as const }] : []),
  ];
  const listed = rows.reduce((a, r) => a + r.share, 0);
  const unlisted = listed > 0 && listed < 0.995 ? 1 - listed : 0;
  const percents = largestRemainder([...rows.map((r) => r.share), unlisted], 100);
  return rows.map((r, i) => ({ ...r, percent: percents[i] ?? 0 })).filter((r) => r.percent > 0 || r.kind === "unknown");
}

/** A language row's percent as printed: whole percents, and "<1%" for a share too small to round to 1%. */
export function languagePercentText(value: number): string {
  const s = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  if (s > 0 && s < 0.005) return "<1%";
  return `${Math.round(s * 100)}%`;
}

/**
 * Band segments for the languages screen, in the view model's order, valued as whole percents (shown with
 * languagePercentText). Rows with a `percent` are used as they are; older snapshots without one are shaped first (see
 * legacyLanguageRows). Named languages take the categorical tones in turn; "Other languages" and "Unknown language" take
 * the neutral tone. An unknown row whose whole percent is 0 stays listed, valued under 0.5% so it reads "<1%" (never a
 * rounded-up "1%" that would push the legend past 100%). Whatever an older list leaves
 * unlisted is a neutral "Not listed" segment.
 */
export function languageSegments(items: readonly LanguageItem[]): BandSegment[] {
  const modern = items.length > 0 && items.every((i) => typeof i.percent === "number" && Number.isFinite(i.percent));
  const rows = modern ? items.map((i) => ({ ...i, percent: i.percent ?? 0, kind: languageKind(i) })) : legacyLanguageRows(items);
  let tone = 0;
  const segments: BandSegment[] = rows
    .map((r) => ({ ...r, value: r.percent > 0 ? r.percent / 100 : r.kind === "unknown" && Number.isFinite(r.share) && r.share > 0 ? Math.min(r.share, UNDER_ONE_PERCENT) : 0 }))
    .filter((r) => r.value > 0)
    .map((r, index) => {
      const t: BandTone = r.kind === "language" ? (LANGUAGE_TONES[tone++ % LANGUAGE_TONES.length] ?? "other") : "other";
      return { key: `${index}-${r.name}`, label: r.kind === "unknown" ? UNKNOWN_LANGUAGE : r.name, value: r.value, tone: t };
    });
  const listed = rows.reduce((a, r) => a + r.percent, 0);
  if (!modern && segments.length > 0 && listed < 100) segments.push({ key: "unlisted", label: "Not listed", value: (100 - listed) / 100, tone: "other" });
  return segments;
}

/**
 * The languages screen's notes. A snapshot made before the unknown-language note existed folds "Other/none" into an
 * "Unknown language" row with no note; then the web adds the reports package's wording, so the row is never unexplained.
 */
export function languageNotes(items: readonly LanguageItem[], notes: readonly string[]): string[] {
  const hasUnknownRow = items.some((i) => Number.isFinite(i.share) && i.share > 0 && languageKind(i) === "unknown");
  const hasUnknownNote = notes.some((n) => n.startsWith(`${UNKNOWN_LANGUAGE}:`));
  return hasUnknownRow && !hasUnknownNote ? [...notes, UNKNOWN_LANGUAGE_NOTE] : [...notes];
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

/** The create request of the Wrapped list: the year, plus a scope only when one other than the stored settings ("") was chosen. */
export function createWrappedRequest(year: number, scope: string): { year: number; scope?: string } {
  return scope === "" ? { year } : { year, scope };
}

/** Readable month name for links: "March 2026". */
export function yearMonthLabel(ym: YearMonth): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(Date.UTC(ym.year, ym.month - 1, 1));
}

/**
 * The notice after deleting a Wrapped: null for a finished delete, a short note when the server answered
 * `walCheckpoint: "pending"` (the snapshot is gone, but its old pages stay on disk until a later checkpoint).
 */
export function deleteWrappedNotice(res: { walCheckpoint?: string } | null | undefined): string | null {
  return res?.walCheckpoint === "pending" ? "Deleted; erasing it fully from disk finishes within a day." : null;
}
