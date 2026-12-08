import { SHARE_SIZES, type ShareDate, type ShareProviderKey, type ShareSize, type ShareViewModel } from '../types.js';
import { cardTexts, type CardTexts } from './texts.js';
import { cardPalette, type CardPalette, type CardTheme } from './themes.js';

// Pure layout of the share card (report §11.5, §13.4). One list of CardNodes feeds the SVG serializer (svg.ts), the
// web preview (an <img> of that SVG), the static page and the server raster, so every surface shows the same card.
// The card is a sheet of graph paper: a faint grid, a wordmark row, the commits hero, the readings on a ruled grid,
// a red record stamp, the activity strip, the languages band, the top repositories and the provider split.
//
// Every text node's text is a string of shareTextInventory(vm), a card chrome string (texts.ts) or a provider label
// from the caller; nothing is formatted or concatenated here. Every figure is set in the mono face, labels in the
// sans face, the wordmark and the period title in the display face. Long strings shrink first. A user-controlled
// string (display name, repository name, language or provider label) that still does not fit at MIN_FONT is cut with
// an ellipsis, so it can never overlap a neighbour or run off the card (WP-4). A cut node keeps the whole string in
// `label`, which the accessible label uses. Fixed strings are never cut.

export type CardFont = "sans" | "mono" | "display";
export type CardWeight = 400 | 500 | 600;

export type CardNode =
  | { type: "rect"; x: number; y: number; w: number; h: number; rx?: number; fill: string }
  | { type: "circle"; cx: number; cy: number; r: number; fill: string }
  | { type: "line"; x1: number; y1: number; x2: number; y2: number; stroke: string; width: number }
  /** Absolute M/L/H/V/Z path data only. `fill` "none" draws the outline alone. */
  | { type: "path"; d: string; fill: string; stroke?: string; strokeWidth?: number }
  | {
      type: "text";
      x: number;
      y: number;
      size: number;
      weight: CardWeight;
      anchor: "start" | "middle" | "end";
      fill: string;
      text: string;
      /** Face of the text; sans when absent (the root font of the SVG). */
      font?: CardFont;
      label?: string;
    };

type TextNode = Extract<CardNode, { type: "text" }>;

/** Smallest font size the layout shrinks text to (px at the card's own resolution). */
export const MIN_FONT = 12;

const r1 = (n: number) => Math.round(n * 10) / 10;

const WEIGHT_FACTOR: Record<CardWeight, number> = { 400: 1, 500: 1.035, 600: 1.07 };

/**
 * Rough advance width of `text` at `size`; generous so shrunk text never overflows. The mono face advances 0.6em per
 * glyph (wide CJK glyphs 1em); the display face runs about 10% wider than the sans estimate.
 */
export function textWidth(text: string, size: number, weight: CardWeight = 400, font: CardFont = "sans"): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2e80) units += 1;
    else if (font === "mono") units += 0.6;
    else if (/[A-Z0-9#%@&MW]/.test(ch)) units += 0.66;
    else if (/[ilj.,:;'|!\s]/.test(ch)) units += 0.3;
    else units += 0.55;
  }
  return units * size * WEIGHT_FACTOR[weight] * (font === "display" ? 1.1 : 1);
}

/** `size`, or the largest smaller size (not below MIN_FONT) at which `text` fits `maxWidth`. */
export function fitSize(text: string, size: number, maxWidth: number, weight: CardWeight = 400, font: CardFont = "sans"): number {
  const w = textWidth(text, size, weight, font);
  if (w <= maxWidth || w === 0) return r1(Math.max(MIN_FONT, size));
  return r1(Math.max(MIN_FONT, Math.floor((size * maxWidth) / w)));
}

export const ELLIPSIS = "…";

/**
 * `text` as drawn within `maxWidth`: unchanged when it fits at `size` (MIN_FONT at least), otherwise the longest
 * code-point prefix that fits with a trailing ellipsis (WP-4). Never splits a surrogate pair.
 */
export function clipText(text: string, size: number, maxWidth: number, weight: CardWeight = 400, font: CardFont = "sans"): string {
  if (textWidth(text, size, weight, font) <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(chars.slice(0, mid).join("").trimEnd() + ELLIPSIS, size, weight, font) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo === 0 ? "" : chars.slice(0, lo).join("").trimEnd() + ELLIPSIS;
}

/** Drawing context of one layout pass: `s` scales every vertical measure and font size. */
interface Ctx {
  out: CardNode[];
  s: number;
  t: CardTexts;
  vm: ShareViewModel;
  providerLabel: (k: ShareProviderKey) => string;
  /** Fixed palette of the card theme (no page-theme dependency: the exported image looks the same everywhere). */
  p: CardPalette;
  /** Room added to every gap between sections, so a short card spreads down the sheet instead of leaving it empty. */
  extra: number;
  /** Gaps drawn so far in this pass (the extra room is shared out over them). */
  gaps: number;
}

interface TextOpts {
  weight?: CardWeight;
  anchor?: TextNode["anchor"];
  fill?: string;
  font?: CardFont;
  maxWidth?: number;
  clip?: boolean;
}

/** Draws a text node and returns its fitted size. */
function text(ctx: Ctx, x: number, y: number, value: string, size: number, opts: TextOpts = {}): number {
  const weight = opts.weight ?? 400;
  const font = opts.font ?? "sans";
  const scaled = Math.max(MIN_FONT, size * ctx.s);
  // A user string shrinks to at most 70% of its size (MIN_FONT at least) and is then cut; fixed strings shrink fully.
  const floor = opts.clip === true ? Math.max(MIN_FONT, r1(scaled * 0.7)) : MIN_FONT;
  const fitted = opts.maxWidth === undefined ? r1(scaled) : Math.max(floor, fitSize(value, scaled, opts.maxWidth, weight, font));
  const shown = opts.maxWidth === undefined || opts.clip !== true ? value : clipText(value, fitted, opts.maxWidth, weight, font);
  if (shown === "") return fitted;
  const node: TextNode = { type: "text", x: r1(x), y: r1(y), size: fitted, weight, anchor: opts.anchor ?? "start", fill: opts.fill ?? ctx.p.text, text: shown };
  if (font !== "sans") node.font = font;
  if (shown !== value) node.label = value;
  ctx.out.push(node);
  return fitted;
}

function rect(ctx: Ctx, x: number, y: number, w: number, h: number, fill: string, rx?: number): void {
  const node: CardNode = { type: "rect", x: r1(x), y: r1(y), w: r1(Math.max(0, w)), h: r1(Math.max(0, h)), fill };
  if (rx !== undefined && rx > 0) node.rx = r1(rx);
  ctx.out.push(node);
}

function line(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, stroke: string, width = 1): void {
  ctx.out.push({ type: "line", x1: r1(x1), y1: r1(y1), x2: r1(x2), y2: r1(y2), stroke, width: r1(width) });
}

/** Outline of a rectangle as an absolute path. */
function frame(ctx: Ctx, x: number, y: number, w: number, h: number, stroke: string, strokeWidth: number): void {
  const [a, b, c, d] = [r1(x), r1(y), r1(x + w), r1(y + h)];
  ctx.out.push({ type: "path", d: `M${a} ${b}H${c}V${d}H${a}Z`, fill: "none", stroke, strokeWidth: r1(strokeWidth) });
}

/** A section draws at (x, y) within width w and returns the height it used (0 when it has nothing to show). */
type Section = (ctx: Ctx, x: number, y: number, w: number) => number;

const SECTION_GAP = 36;
/** Most room the layout adds to one gap between sections when the card has height to spare. */
const MAX_EXTRA_GAP = 72;

/** Room kept for the wordmark beyond its estimate: fallback serif faces draw it up to about 40% wider. */
const WORDMARK_SLACK = 1.4;

/**
 * A figure, with the ochre partial mark (a square, then the "≥" already in the text) in front of a lower bound. The
 * mark is the same one the dashboard and the public page draw; ochre is never a series colour on the card.
 */
function figure(ctx: Ctx, x: number, baseline: number, value: string, size: number, partial: boolean, opts: TextOpts): number {
  if (!partial) return text(ctx, x, baseline, value, size, opts);
  const scaled = Math.max(MIN_FONT, size * ctx.s);
  const mark = Math.max(6, r1(scaled * 0.22));
  const gap = Math.max(4, r1(scaled * 0.16));
  const maxWidth = opts.maxWidth === undefined ? undefined : Math.max(20, opts.maxWidth - mark - gap);
  const fitted = text(ctx, x + mark + gap, baseline, value, size, { ...opts, ...(maxWidth === undefined ? {} : { maxWidth }) });
  rect(ctx, x, baseline - fitted * 0.36 - mark / 2, mark, mark, ctx.p.partial, 1);
  return fitted;
}

function heading(ctx: Ctx, x: number, y: number, w: number, value: string): number {
  const { s } = ctx;
  text(ctx, x, y + 22 * s, value, 24, { weight: 500, fill: ctx.p.label, maxWidth: w });
  return 38 * s;
}

/** A section heading with the ochre partial mark in front of it (the same mark as figure() draws). */
function markedHeading(ctx: Ctx, x: number, y: number, w: number, value: string): number {
  const { s } = ctx;
  figure(ctx, x, y + 22 * s, value, 24, true, { weight: 500, fill: ctx.p.label, maxWidth: w });
  return 38 * s;
}

/** Wordmark row ('ODW' + product name), the period title and the identity line. */
function header(withArchetype: boolean): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    const markSize = text(ctx, x, y + 40 * s, t.wordmark, 44, { weight: 600, font: "display", fill: ctx.p.display });
    // The product name is set flush right on the rule, so the gap never depends on how wide the viewer's display face
    // draws the wordmark (an <img> of the SVG falls back to a local serif that runs wider than the estimate).
    const markRoom = textWidth(t.wordmark, markSize, 600, "display") * WORDMARK_SLACK + 24;
    text(ctx, x + w, y + 38 * s, t.productName, 24, { weight: 500, fill: ctx.p.label, anchor: "end", maxWidth: Math.max(40, w - markRoom) });
    line(ctx, x, y + 60 * s, x + w, y + 60 * s, ctx.p.rule, 2);
    let h = 60 * s;
    text(ctx, x, y + h + 84 * s, t.period, 80, { weight: 600, font: "display", fill: ctx.p.display, maxWidth: w });
    h += 108 * s;
    text(ctx, x, y + h + 34 * s, t.identity, 36, { weight: 500, maxWidth: w, clip: true });
    h += 48 * s;
    if (withArchetype && t.archetype !== null) {
      text(ctx, x, y + h + 30 * s, t.archetype, 30, { weight: 600, font: "display", fill: ctx.p.label, maxWidth: w });
      h += 42 * s;
    }
    return h;
  };
}

function hero(valueSize: number): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    if (t.hero === null) return 0;
    text(ctx, x, y + 26 * s, t.hero.label, 28, { weight: 500, fill: ctx.p.label, maxWidth: w });
    const size = figure(ctx, x, y + 36 * s + valueSize * 0.78 * s, t.hero.value, valueSize, t.hero.partial, { weight: 600, font: "mono", fill: ctx.p.figure, maxWidth: w });
    return 36 * s + Math.max(size, valueSize * s) * 0.78 + 12 * s;
  };
}

/**
 * The share readings as one ruled row: a rule above and below, a hairline between cells, the label over the mono
 * figure. Labels shrink to their cell; figures shrink rather than wrap.
 */
function readingsRow(valueSize: number): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    const n = t.kpis.length;
    if (n === 0) return 0;
    const inset = 16;
    const cellW = w / n;
    const h = (46 + valueSize * 0.9) * s;
    const room = cellW - 2 * inset;
    // One label size and one figure size for the whole row: the longest label sets it, so no cell reads smaller.
    const labelSize = Math.min(...t.kpis.map((k) => fitSize(k.label, Math.max(MIN_FONT, 20 * s), room, 500))) / s;
    const valueFit = Math.min(...t.kpis.map((k) => fitSize(k.value, Math.max(MIN_FONT, valueSize * s), room - (k.partial ? valueSize * 0.4 * s : 0), 600, "mono"))) / s;
    line(ctx, x, y, x + w, y, ctx.p.rule, 1.5);
    t.kpis.forEach((k, i) => {
      const cx = x + i * cellW;
      if (i > 0) line(ctx, cx, y, cx, y + h, ctx.p.rule, 1);
      const lx = cx + (i > 0 ? inset : 0);
      text(ctx, lx, y + 28 * s, k.label, labelSize, { weight: 500, fill: ctx.p.label, maxWidth: room });
      figure(ctx, lx, y + h - 10 * s, k.value, valueFit, k.partial, { weight: 600, font: "mono", fill: ctx.p.figure, maxWidth: room });
    });
    line(ctx, x, y + h, x + w, y + h, ctx.p.rule, 1);
    return h;
  };
}

/** The share readings as a ruled label/value list: the label on the left, the mono figure flush right. */
function readingsList(valueSize: number): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    if (t.kpis.length === 0) return 0;
    const rowH = (24 + valueSize * 0.9) * s;
    line(ctx, x, y, x + w, y, ctx.p.rule, 1.5);
    t.kpis.forEach((k, i) => {
      const ry = y + i * rowH;
      const baseline = ry + rowH / 2 + valueSize * 0.33 * s;
      const valueW = textWidth(k.value, Math.max(MIN_FONT, valueSize * s), 600, "mono") + (k.partial ? valueSize * 0.4 * s : 0);
      text(ctx, x, baseline - valueSize * 0.06 * s, k.label, 26, { weight: 500, fill: ctx.p.label, maxWidth: Math.max(60, w - valueW - 24) });
      const fitted = text(ctx, x + w, baseline, k.value, valueSize, { weight: 600, font: "mono", fill: ctx.p.figure, anchor: "end", maxWidth: w / 2 });
      if (k.partial) {
        // The ochre partial mark, just left of the flush-right figure (the same mark as figure() draws).
        const mark = Math.max(6, r1(fitted * 0.22));
        const markX = x + w - textWidth(k.value, fitted, 600, "mono") - Math.max(4, r1(fitted * 0.16)) - mark;
        rect(ctx, markX, baseline - fitted * 0.36 - mark / 2, mark, mark, ctx.p.partial, 1);
      }
      line(ctx, x, ry + rowH, x + w, ry + rowH, ctx.p.rule, 1);
    });
    return t.kpis.length * rowH;
  };
}

/** The red record stamp: a double outline with the record line in mono. */
const record: Section = (ctx, x, y, w) => {
  const { s, t } = ctx;
  if (t.record === null) return 0;
  const size = fitSize(t.record, Math.max(MIN_FONT, 30 * s), w - 48, 600, "mono");
  const boxW = Math.min(w, textWidth(t.record, size, 600, "mono") + 48);
  const boxH = size + 36 * s;
  frame(ctx, x, y, boxW, boxH, ctx.p.record, 3);
  frame(ctx, x + 6, y + 6 * s, boxW - 12, boxH - 12 * s, ctx.p.record, 1.5);
  text(ctx, x + 24, y + boxH / 2 + size * 0.36, t.record, 30, { weight: 600, font: "mono", fill: ctx.p.recordInk, maxWidth: w - 48 });
  return boxH;
};

/** Day of the week (0 = Sunday) of a share date, in UTC; 0 for an invalid date. */
export function weekdayOf(date: ShareDate): number {
  const t = Date.UTC(date.year, date.month - 1, date.day);
  return Number.isNaN(t) ? 0 : new Date(t).getUTCDay();
}

/** The activity strip: one cell per day, a column per week, seven rows; pitch capped at `maxPitch`. */
function strip(maxPitch: number): Section {
  return (ctx, x, y, w) => {
    const { s, t, vm } = ctx;
    const a = vm.activity;
    if (a === null || a.heatmap.length === 0) return 0;
    const h = heading(ctx, x, y, w, t.activityHeading);
    const offset = weekdayOf(a.heatmapStart);
    const cols = Math.ceil((offset + a.heatmap.length) / 7);
    const pitch = Math.min(maxPitch * s, w / Math.max(cols, 53));
    const gap = Math.max(1, pitch * 0.16);
    const cell = pitch - gap;
    a.heatmap.forEach((level, i) => {
      const k = offset + i;
      rect(ctx, x + Math.floor(k / 7) * pitch, y + h + (k % 7) * pitch, cell, cell, ctx.p.heat[level] ?? ctx.p.heat[0]);
    });
    return h + 7 * pitch - gap;
  };
}

/**
 * A banded share (stacked segments with ground gaps) over a ruled legend table of `cols` columns: swatch, name and the
 * mono percent set right after the longest name of its column, a rule under each row. `partial`: the shares come from
 * partial counts, so the heading carries the ochre partial mark (a share is no lower bound, so no "≥" is printed).
 */
/** One band entry; `neutral` entries (the aggregate language rows) take the remainder grey, the rest the series in turn. */
interface BandItem {
  label: string;
  share: string;
  permille: number;
  neutral?: boolean;
}

function band(ctx: Ctx, x: number, y: number, w: number, title: string, entries: BandItem[], cols: number, partial = false): number {
  const { s } = ctx;
  let series = 0;
  const items = entries.map((item) => ({ ...item, fill: item.neutral === true ? ctx.p.remainder : (ctx.p.series[series++ % ctx.p.series.length] ?? ctx.p.label) }));
  let h = partial ? markedHeading(ctx, x, y, w, title) : heading(ctx, x, y, w, title);
  const barH = 26 * s;
  const seg = 4;
  let cursor = x;
  // A row at 0 (an unknown-language row under 1%) has no segment, so the last drawn segment needs no gap after it.
  const marked = items.filter((item) => item.permille > 0);
  marked.forEach((item, i) => {
    const segW = (Math.min(1000, Math.max(0, item.permille)) / 1000) * w;
    const drawW = Math.min(segW, x + w - cursor) - (i < marked.length - 1 ? seg : 0);
    if (drawW > 0) rect(ctx, cursor, y + h, drawW, barH, item.fill);
    cursor += segW;
  });
  frame(ctx, x, y + h, w, barH, ctx.p.rule, 1);
  h += barH + 12 * s;
  const colGap = 48;
  const colW = (w - colGap * (cols - 1)) / cols;
  const rowH = 40 * s;
  const sw = 16 * s;
  const nameSize = Math.max(MIN_FONT, 24 * s);
  const pctSize = Math.max(MIN_FONT, 22 * s);
  const rows = Math.ceil(items.length / cols);
  for (let c = 0; c < cols; c++) {
    const inCol = items.map((item, i) => ({ item, i })).filter(({ i }) => i % cols === c);
    if (inCol.length === 0) continue;
    const cx = x + c * (colW + colGap);
    const pctW = Math.max(...inCol.map(({ item }) => textWidth(item.share, pctSize, 500, "mono")));
    const nameRoom = Math.max(30, colW - sw - 12 - pctW - 24);
    const nameW = Math.min(nameRoom, Math.max(...inCol.map(({ item }) => textWidth(item.label, nameSize))));
    const tableW = Math.min(colW, sw + 12 + nameW + 24 + pctW);
    inCol.forEach(({ item }, r) => {
      const cy = y + h + r * rowH;
      rect(ctx, cx, cy + 11 * s, sw, sw, item.fill);
      text(ctx, cx + sw + 12, cy + 27 * s, item.label, 24, { maxWidth: nameRoom, clip: true });
      text(ctx, cx + tableW, cy + 27 * s, item.share, 22, { weight: 500, font: "mono", fill: ctx.p.figure, anchor: "end" });
      line(ctx, cx, cy + rowH, cx + tableW, cy + rowH, ctx.p.rule, 1);
    });
  }
  h += rows * rowH;
  return h;
}

function languages(cols: number): Section {
  return (ctx, x, y, w) => {
    const { t } = ctx;
    if (t.languages.length === 0) return 0;
    return band(ctx, x, y, w, t.languagesHeading, t.languages.map((l) => ({ label: l.name, share: l.share, permille: l.sharePermille, neutral: l.kind !== 'language' })), cols);
  };
}

function providersIn(cols: number): Section {
  return (ctx, x, y, w) => {
    const { t } = ctx;
    if (t.providers.length === 0) return 0;
    return band(ctx, x, y, w, t.providersHeading, t.providers.map((p) => ({ label: ctx.providerLabel(p.provider), share: p.share, permille: p.sharePermille })), cols, t.providersPartial);
  };
}

/** Up to three top repositories on ruled rows: position, name, mono commit count. */
const repos: Section = (ctx, x, y, w) => {
  const { s, t } = ctx;
  if (t.repos.length === 0) return 0;
  let h = heading(ctx, x, y, w, t.reposHeading);
  const rowH = 50 * s;
  for (const repo of t.repos) {
    const ry = y + h;
    line(ctx, x, ry, x + w, ry, ctx.p.rule, 1);
    const size = Math.max(MIN_FONT, 26 * s);
    const commitsW = textWidth(repo.commits, size, 600, "mono");
    const posW = textWidth("00", size, 500, "mono") + 16;
    text(ctx, x, ry + 35 * s, repo.position, 26, { weight: 500, font: "mono", fill: ctx.p.label });
    text(ctx, x + w, ry + 35 * s, repo.commits, 26, { weight: 600, font: "mono", fill: ctx.p.figure, anchor: "end" });
    text(ctx, x + posW, ry + 35 * s, repo.name, 26, { maxWidth: Math.max(40, w - posW - commitsW - 24), clip: true });
    h += rowH;
  }
  line(ctx, x, y + h, x + w, y + h, ctx.p.rule, 1);
  return h;
};

/** Draws `sections` top to bottom from y, with a gap between non-empty ones; returns the bottom edge. */
function column(ctx: Ctx, sections: Section[], x: number, y: number, w: number): number {
  let cursor = y;
  let first = true;
  for (const section of sections) {
    const top = first ? cursor : cursor + SECTION_GAP * ctx.s + ctx.extra;
    const used = section(ctx, x, top, w);
    if (used > 0) {
      if (!first) ctx.gaps += 1;
      cursor = top + used;
      first = false;
    }
  }
  return cursor;
}

interface Plan {
  pad: number;
  /** Graph-paper pitch. */
  pitch: number;
  /** Draws the flowing content at scale `ctx.s` from `top` and returns its bottom edge. */
  body: (ctx: Ctx, top: number) => number;
}

function plan(size: ShareSize, width: number): Plan {
  switch (size) {
    case "story": {
      const pad = 80;
      const w = width - 2 * pad;
      return {
        pad,
        pitch: 40,
        body: (ctx, top) => column(ctx, [header(true), hero(200), readingsList(52), record, strip(17), languages(1), repos, providersIn(1)], pad, top, w),
      };
    }
    case "square": {
      const pad = 64;
      const w = width - 2 * pad;
      return { pad, pitch: 40, body: (ctx, top) => column(ctx, [header(false), hero(150), readingsRow(48), languages(3), strip(14)], pad, top, w) };
    }
    case "landscape": {
      const pad = 48;
      const gap = 48;
      const left = 468;
      const right = width - 2 * pad - left - gap;
      return {
        pad,
        pitch: 30,
        body: (ctx, top) => {
          // Left: the sheet's head and the commits hero. Right: the activity strip (when shown) and the languages.
          // Below, across the card: the readings as one ruled row.
          const a = column(ctx, [header(false), hero(110)], pad, top, left);
          const activity = ctx.vm.activity !== null && ctx.vm.activity.heatmap.length > 0;
          const b = column(ctx, activity ? [strip(9), languages(1)] : [languages(1)], pad + left + gap, top + 8 * ctx.s, right);
          const below = Math.max(a, b) + SECTION_GAP * 0.75 * ctx.s + ctx.extra;
          if (ctx.vm.kpis.length > 0) ctx.gaps += 1;
          return Math.max(column(ctx, [readingsRow(40)], pad, below, width - 2 * pad), a, b);
        },
      };
    }
  }
}

/** Options of one card render. `generatedAt` is the ISO time of the render, printed in the footer (date only). */
export interface CardRenderOptions {
  size: ShareSize;
  theme: CardTheme;
  providerLabel: (k: ShareProviderKey) => string;
  generatedAt: string;
}

/**
 * Lays out the share card for `opts.size` in `opts.theme`. The ground and the grid come first; the flowing content is
 * drawn at the largest scale (at most 1) that keeps it above the footer; the quiet note and the footer sit at the
 * bottom edge.
 */
export function layoutShareCard(vm: ShareViewModel, opts: CardRenderOptions): CardNode[] {
  const { size, providerLabel } = opts;
  const p = cardPalette(opts.theme);
  const { width, height } = SHARE_SIZES[size];
  const t = cardTexts(vm, opts.generatedAt);
  const { pad, pitch, body } = plan(size, width);
  const footS = size === "landscape" ? 0.75 : 1;
  const footerH = (t.quietNote === null ? 44 : 92) * footS;
  const limit = height - pad - footerH - 12 * footS;
  const top = pad;

  let s = 1;
  let drawn: CardNode[] = [];
  let bottom = top;
  let gaps = 0;
  for (let pass = 0; pass < 8; pass++) {
    const ctx: Ctx = { out: [], s, t, vm, providerLabel, p, extra: 0, gaps: 0 };
    bottom = body(ctx, top);
    drawn = ctx.out;
    gaps = ctx.gaps;
    if (bottom <= limit + 0.5) break;
    s = Math.max(0.3, s * ((limit - top) / (bottom - top)) * 0.99);
  }
  // A card that fits with room to spare shares the room out between its sections (up to MAX_EXTRA_GAP each), so the
  // readings sit down the sheet rather than above an empty band. Kept only when it still fits.
  if (bottom < limit - 1 && gaps > 0) {
    const extra = Math.min(MAX_EXTRA_GAP, (limit - bottom) / gaps);
    const ctx: Ctx = { out: [], s, t, vm, providerLabel, p, extra, gaps: 0 };
    if (body(ctx, top) <= limit + 0.5) drawn = ctx.out;
  }

  const out: CardNode[] = [];
  const base: Ctx = { out, s: footS, t, vm, providerLabel, p, extra: 0, gaps: 0 };
  rect(base, 0, 0, width, height, p.bg);
  for (let gx = pitch; gx < width; gx += pitch) line(base, gx, 0, gx, height, p.grid, 1);
  for (let gy = pitch; gy < height; gy += pitch) line(base, 0, gy, width, gy, p.grid, 1);
  out.push(...drawn);
  const footY = height - pad + 4 * footS;
  if (t.quietNote !== null) text(base, pad, footY - 54 * footS, t.quietNote, 30, { weight: 600, font: "display", fill: p.label, maxWidth: width - 2 * pad });
  line(base, pad, footY - 34 * footS, width - pad, footY - 34 * footS, p.rule, 1);
  text(base, pad, footY, t.footer, 22, { fill: p.muted, maxWidth: width - 2 * pad, clip: true });
  return out;
}
