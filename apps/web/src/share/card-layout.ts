import { SHARE_SIZES, type ShareDate, type ShareProviderKey, type ShareSize, type ShareViewModel } from "@odw/reports/share";
import { cardTexts, type CardTexts } from "./texts";

// Pure layout of the share card (report §11.5, §13.4). One list of CardNodes feeds both the React preview
// (ShareCard.tsx) and the SVG string serializer (svg.ts), so the screen, the PNG and the static page show the same
// card. Every text node's text is a string from the share text table (texts.ts) or a provider label from
// capability-presentation; nothing is formatted or concatenated here. Long strings shrink first. A user-controlled
// string (display name, repository name, language or provider label in a legend) that still does not fit at MIN_FONT
// is cut with an ellipsis, so it can never overlap a neighbour or run off the card (WP-4). A cut node keeps the whole
// string in `label`, which the accessible label uses. Fixed strings from the text table are never cut.

export type CardNode =
  | { type: "rect"; x: number; y: number; w: number; h: number; rx?: number; fill: string }
  | { type: "circle"; cx: number; cy: number; r: number; fill: string }
  | { type: "text"; x: number; y: number; size: number; weight: 400 | 600 | 700; anchor: "start" | "middle" | "end"; fill: string; text: string; label?: string };

type TextNode = Extract<CardNode, { type: "text" }>;

/** Fixed card palette (no theme dependency: the exported image must look the same everywhere). */
export const CARD_PALETTE = {
  bg: "#12162b",
  panel: "#1d2340",
  track: "#2c3459",
  text: "#f4f6ff",
  muted: "#b8c0e0",
  accent: "#8aa4ff",
  accent2: "#ffb870",
  heat: ["#262d4d", "#3f5bb5", "#5f80ec", "#94aeff", "#d0dbff"],
  series: ["#8aa4ff", "#ffb870", "#7ddfb0", "#f28fad", "#c7a6ff", "#8fd3ea"],
} as const;

/** Smallest font size the layout shrinks text to (px at the card's own resolution). */
export const MIN_FONT = 12;

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Rough advance width of `text` at `size` for a system UI font; generous so shrunk text never overflows. */
export function textWidth(text: string, size: number, weight: 400 | 600 | 700 = 400): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2e80) units += 1;
    else if (/[A-Z0-9#%@&MW]/.test(ch)) units += 0.66;
    else if (/[ilj.,:;'|!\s]/.test(ch)) units += 0.3;
    else units += 0.55;
  }
  return units * size * (weight === 400 ? 1 : 1.07);
}

/** `size`, or the largest smaller size (not below MIN_FONT) at which `text` fits `maxWidth`. */
export function fitSize(text: string, size: number, maxWidth: number, weight: 400 | 600 | 700 = 400): number {
  const w = textWidth(text, size, weight);
  if (w <= maxWidth || w === 0) return r1(Math.max(MIN_FONT, size));
  return r1(Math.max(MIN_FONT, Math.floor((size * maxWidth) / w)));
}

export const ELLIPSIS = "\u2026";

/**
 * `text` as drawn within `maxWidth`: unchanged when it fits at `size` (MIN_FONT at least), otherwise the longest
 * code-point prefix that fits with a trailing ellipsis (WP-4). Never splits a surrogate pair.
 */
export function clipText(text: string, size: number, maxWidth: number, weight: 400 | 600 | 700 = 400): string {
  if (textWidth(text, size, weight) <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(chars.slice(0, mid).join("").trimEnd() + ELLIPSIS, size, weight) <= maxWidth) lo = mid;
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
}

function text(ctx: Ctx, x: number, y: number, value: string, size: number, opts: { weight?: 400 | 600 | 700; anchor?: TextNode["anchor"]; fill?: string; maxWidth?: number; clip?: boolean } = {}): void {
  const weight = opts.weight ?? 400;
  const scaled = Math.max(MIN_FONT, size * ctx.s);
  const fitted = opts.maxWidth === undefined ? r1(scaled) : fitSize(value, scaled, opts.maxWidth, weight);
  const shown = opts.maxWidth === undefined || opts.clip !== true ? value : clipText(value, fitted, opts.maxWidth, weight);
  const node: TextNode = { type: "text", x: r1(x), y: r1(y), size: fitted, weight, anchor: opts.anchor ?? "start", fill: opts.fill ?? CARD_PALETTE.text, text: shown };
  if (shown !== value) node.label = value;
  ctx.out.push(node);
}

function rect(ctx: Ctx, x: number, y: number, w: number, h: number, fill: string, rx?: number): void {
  const node: CardNode = { type: "rect", x: r1(x), y: r1(y), w: r1(Math.max(0, w)), h: r1(Math.max(0, h)), fill };
  if (rx !== undefined && rx > 0) node.rx = r1(rx);
  ctx.out.push(node);
}

function circle(ctx: Ctx, cx: number, cy: number, r: number, fill: string): void {
  ctx.out.push({ type: "circle", cx: r1(cx), cy: r1(cy), r: r1(r), fill });
}

/** A section draws at (x, y) within width w and returns the height it used. */
type Section = (ctx: Ctx, x: number, y: number, w: number) => number;

const SECTION_GAP = 32;

function heading(ctx: Ctx, x: number, y: number, w: number, value: string): number {
  const { s } = ctx;
  text(ctx, x, y + 28 * s, value, 28, { weight: 700, fill: CARD_PALETTE.muted, maxWidth: w });
  return 44 * s;
}

const header: Section = (ctx, x, y, w) => {
  const { s, t } = ctx;
  text(ctx, x, y + 38 * s, t.title, 38, { weight: 700, fill: CARD_PALETTE.accent, maxWidth: w });
  text(ctx, x, y + 132 * s, t.period, 84, { weight: 700, maxWidth: w });
  const r = 32 * s;
  const cy = y + 168 * s + r;
  // An initials monogram, never an avatar image (no remote or embedded pictures, report §11.5 and the P6 decision).
  circle(ctx, x + r, cy, r, CARD_PALETTE.accent);
  if (t.monogram !== null) text(ctx, x + r, cy + 10 * s, t.monogram, 28, { weight: 700, anchor: "middle", fill: CARD_PALETTE.bg, maxWidth: 1.6 * r });
  const ix = x + 2 * r + 20 * s;
  text(ctx, ix, cy + 13 * s, t.identity, 38, { weight: 600, maxWidth: x + w - ix, clip: true });
  return 168 * s + 2 * r + 4 * s;
};

function kpis(cols: number): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    if (t.kpis.length === 0) return 0;
    const gap = 16 * s;
    const tileH = 124 * s;
    const tileW = (w - gap * (cols - 1)) / cols;
    const pad = 20 * Math.min(1, s);
    t.kpis.forEach((k, i) => {
      const tx = x + (i % cols) * (tileW + gap);
      const ty = y + Math.floor(i / cols) * (tileH + gap);
      rect(ctx, tx, ty, tileW, tileH, CARD_PALETTE.panel, 16 * s);
      text(ctx, tx + pad, ty + 40 * s, k.label, 24, { fill: CARD_PALETTE.muted, maxWidth: tileW - 2 * pad });
      text(ctx, tx + pad, ty + 102 * s, k.value, 52, { weight: 700, maxWidth: tileW - 2 * pad });
    });
    const rows = Math.ceil(t.kpis.length / cols);
    return rows * tileH + (rows - 1) * gap;
  };
}

function repos(maxRows: number): Section {
  return (ctx, x, y, w) => {
    const { s, t } = ctx;
    const rows = t.repos.slice(0, maxRows);
    if (rows.length === 0) return 0;
    let h = heading(ctx, x, y, w, t.reposHeading);
    for (const repo of rows) {
      const ry = y + h;
      const commitsSize = Math.max(MIN_FONT, 28 * s);
      const commitsW = textWidth(repo.commits, commitsSize, 600);
      text(ctx, x + w, ry + 30 * s, repo.commits, 28, { weight: 600, anchor: "end" });
      text(ctx, x, ry + 30 * s, repo.name, 30, { maxWidth: Math.max(40, w - commitsW - 24 * s), clip: true });
      const shareSize = Math.max(MIN_FONT, 22 * s);
      const trackW = Math.max(20, w - textWidth(repo.share, shareSize) - 16 * s);
      rect(ctx, x, ry + 42 * s, trackW, 12 * s, CARD_PALETTE.track, 6 * s);
      rect(ctx, x, ry + 42 * s, Math.max(4 * s, (Math.min(1000, Math.max(0, repo.sharePermille)) / 1000) * trackW), 12 * s, CARD_PALETTE.accent, 6 * s);
      text(ctx, x + w, ry + 54 * s, repo.share, 22, { fill: CARD_PALETTE.muted, anchor: "end" });
      h += 72 * s;
    }
    return h;
  };
}

/** A stacked share bar with a two-column legend (colour dot, label, percentage). */
function shareBlock(ctx: Ctx, x: number, y: number, w: number, title: string, items: { label: string; share: string; permille: number }[]): number {
  const { s } = ctx;
  let h = heading(ctx, x, y, w, title);
  const barH = 20 * s;
  rect(ctx, x, y + h, w, barH, CARD_PALETTE.track);
  let cursor = 0;
  items.forEach((item, i) => {
    const segW = (Math.min(1000, Math.max(0, item.permille)) / 1000) * w;
    const segX = Math.min(x + cursor, x + w);
    rect(ctx, segX, y + h, Math.min(segW, x + w - segX), barH, CARD_PALETTE.series[i % CARD_PALETTE.series.length] ?? CARD_PALETTE.accent);
    cursor += segW;
  });
  h += barH + 14 * s;
  const colGap = 24 * s;
  const colW = (w - colGap) / 2;
  const rowH = 40 * s;
  items.forEach((item, i) => {
    const cx = x + (i % 2) * (colW + colGap);
    const cy = y + h + Math.floor(i / 2) * rowH;
    const dot = 9 * s;
    circle(ctx, cx + dot, cy + 20 * s, dot, CARD_PALETTE.series[i % CARD_PALETTE.series.length] ?? CARD_PALETTE.accent);
    const pctSize = Math.max(MIN_FONT, 24 * s);
    const pctW = textWidth(item.share, pctSize);
    text(ctx, cx + colW, cy + 28 * s, item.share, 24, { fill: CARD_PALETTE.muted, anchor: "end" });
    text(ctx, cx + 2 * dot + 12 * s, cy + 28 * s, item.label, 26, { maxWidth: Math.max(30, colW - 2 * dot - 12 * s - pctW - 12 * s), clip: true });
  });
  h += Math.ceil(items.length / 2) * rowH;
  return h;
}

const languages: Section = (ctx, x, y, w) => {
  const { t } = ctx;
  if (t.languages.length === 0) return 0;
  return shareBlock(ctx, x, y, w, t.languagesHeading, t.languages.map((l) => ({ label: l.name, share: l.share, permille: l.sharePermille })));
};

const providers: Section = (ctx, x, y, w) => {
  const { t } = ctx;
  if (t.providers.length === 0) return 0;
  return shareBlock(ctx, x, y, w, t.providersHeading, t.providers.map((p) => ({ label: ctx.providerLabel(p.provider), share: p.share, permille: p.sharePermille })));
};

const archetype: Section = (ctx, x, y, w) => {
  const { s, t } = ctx;
  if (t.archetype === null) return 0;
  const h = heading(ctx, x, y, w, t.archetypeHeading);
  text(ctx, x, y + h + 40 * s, t.archetype, 44, { weight: 700, fill: CARD_PALETTE.accent2, maxWidth: w });
  return h + 56 * s;
};

/** Day of the week (0 = Sunday) of a share date, in UTC; 0 for an invalid date. */
export function weekdayOf(date: ShareDate): number {
  const t = Date.UTC(date.year, date.month - 1, date.day);
  return Number.isNaN(t) ? 0 : new Date(t).getUTCDay();
}

const activity: Section = (ctx, x, y, w) => {
  const { s, t, vm } = ctx;
  const a = vm.activity;
  if (a === null) return 0;
  let h = 0;
  if (a.heatmap.length > 0) {
    h += heading(ctx, x, y, w, t.activityHeading);
    const offset = weekdayOf(a.heatmapStart);
    const cols = Math.ceil((offset + a.heatmap.length) / 7);
    const pitch = Math.min(30 * s, w / cols);
    const gap = Math.max(1, pitch * 0.18);
    const cell = pitch - gap;
    a.heatmap.forEach((level, i) => {
      const k = offset + i;
      rect(ctx, x + Math.floor(k / 7) * pitch, y + h + (k % 7) * pitch, cell, cell, CARD_PALETTE.heat[level] ?? CARD_PALETTE.heat[0], cell * 0.2);
    });
    h += 7 * pitch + 12 * s;
  }
  if (a.byHourPermille.length > 0) {
    if (h > 0) h += 12 * s;
    h += heading(ctx, x, y + h, w, t.hoursHeading);
    const n = a.byHourPermille.length;
    const gap = Math.max(1, (w / n) * 0.2);
    const barW = (w - gap * (n - 1)) / n;
    const maxH = 72 * s;
    const peak = Math.max(1, ...a.byHourPermille);
    a.byHourPermille.forEach((v, i) => {
      const bh = v > 0 ? Math.max(2, (v / peak) * maxH) : 0;
      rect(ctx, x + i * (barW + gap), y + h + maxH - bh, barW, bh, CARD_PALETTE.accent, Math.min(3, barW / 3));
    });
    rect(ctx, x, y + h + maxH, w, Math.max(1, s), CARD_PALETTE.track);
    for (const label of t.hourLabels) {
      if (label.hour < 0 || label.hour >= n) continue;
      const lx = label.hour === 0 ? x : x + label.hour * (barW + gap) + barW / 2;
      text(ctx, lx, y + h + maxH + 24 * s, label.text, 20, { fill: CARD_PALETTE.muted, anchor: label.hour === 0 ? "start" : "middle" });
    }
    h += maxH + 30 * s;
  }
  return h;
};

/** Draws `sections` top to bottom from y, with a gap between non-empty ones; returns the bottom edge. */
function column(ctx: Ctx, sections: Section[], x: number, y: number, w: number): number {
  let cursor = y;
  let first = true;
  for (const section of sections) {
    const top = first ? cursor : cursor + SECTION_GAP * ctx.s;
    const used = section(ctx, x, top, w);
    if (used > 0) {
      cursor = top + used;
      first = false;
    }
  }
  return cursor;
}

interface Plan {
  pad: number;
  /** Draws the flowing content at scale `ctx.s` from `top` and returns its bottom edge. */
  body: (ctx: Ctx, top: number) => number;
}

function plan(size: ShareSize, width: number): Plan {
  switch (size) {
    case "story": {
      const pad = 80;
      const w = width - 2 * pad;
      return { pad, body: (ctx, top) => column(ctx, [header, kpis(3), repos(5), languages, archetype, providers, activity], pad, top, w) };
    }
    case "square": {
      const pad = 64;
      const gap = 40;
      const half = (width - 2 * pad - gap) / 2;
      const right = pad + half + gap;
      return {
        pad,
        body: (ctx, top) => {
          const a = column(ctx, [header], pad, top, half);
          const b = column(ctx, [kpis(2)], right, top, half);
          const below = Math.max(a, b) + SECTION_GAP * ctx.s;
          return Math.max(column(ctx, [repos(5), languages], pad, below, half), column(ctx, [archetype, providers, activity], right, below, half), a, b);
        },
      };
    }
    case "landscape": {
      const pad = 44;
      const gap = 32;
      const c1 = 340;
      const c2 = 360;
      const c3 = width - 2 * pad - c1 - c2 - 2 * gap;
      return {
        pad,
        body: (ctx, top) =>
          Math.max(
            column(ctx, [header, archetype, providers], pad, top, c1),
            column(ctx, [kpis(2), activity], pad + c1 + gap, top, c2),
            column(ctx, [repos(3), languages], pad + c1 + c2 + 2 * gap, top, c3),
          ),
      };
    }
  }
}

/**
 * Lays out the share card for `size`. The flowing content is drawn at the largest scale (at most 1) that keeps it
 * above the footer; the footer and the quiet note sit at the bottom edge.
 */
export function layoutShareCard(vm: ShareViewModel, size: ShareSize, providerLabel: (k: ShareProviderKey) => string): CardNode[] {
  const { width, height } = SHARE_SIZES[size];
  const t = cardTexts(vm);
  const { pad, body } = plan(size, width);
  const footS = size === "landscape" ? 0.7 : 1;
  const footerH = (t.quietNote === null ? 40 : 84) * footS;
  const limit = height - pad - footerH - 16 * footS;
  const top = pad;

  let s = 1;
  let drawn: CardNode[] = [];
  for (let pass = 0; pass < 6; pass++) {
    const ctx: Ctx = { out: [], s, t, vm, providerLabel };
    const bottom = body(ctx, top);
    drawn = ctx.out;
    if (bottom <= limit + 0.5) break;
    s = Math.max(0.3, s * ((limit - top) / (bottom - top)) * 0.995);
  }

  const out: CardNode[] = [];
  const base: Ctx = { out, s: footS, t, vm, providerLabel };
  rect(base, 0, 0, width, height, CARD_PALETTE.bg);
  rect(base, 0, 0, width, 10, CARD_PALETTE.accent);
  out.push(...drawn);
  if (t.quietNote !== null) text(base, pad, height - pad - 44 * footS, t.quietNote, 28, { fill: CARD_PALETTE.accent2, maxWidth: width - 2 * pad });
  text(base, pad, height - pad + 4 * footS, t.footer, 24, { fill: CARD_PALETTE.muted, maxWidth: width - 2 * pad });
  return out;
}
