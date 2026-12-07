import { SHARE_SIZES, type ShareSize } from '../types.js';
import type { CardNode } from './layout.js';
import { CARD_FONT_FAMILIES, isCardTheme, type CardTheme } from './themes.js';

// Serializes the card nodes to a standalone SVG document (report §11.5). Presentation attributes only: no style
// attribute or element, no href, no <image>, no <foreignObject>, no external URL. The only URL in the output is the
// SVG namespace. Text goes through escapeXml, so a name can never open markup.

export const SVG_NS = "http://www.w3.org/2000/svg";
/**
 * Root font stack: the card's sans family first (vendored for the server raster, self-hosted in the web app), then
 * system fallbacks for an exported SVG opened where the family is not installed.
 */
export const CARD_FONT_FAMILY = `'${CARD_FONT_FAMILIES.sans}', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`;

/** Stacks of the mono (every figure, tabular) and display (wordmark, title) faces, each with generic fallbacks. */
const FONT_STACKS = {
  mono: `'${CARD_FONT_FAMILIES.mono}', ui-monospace, Menlo, Consolas, monospace`,
  display: `'${CARD_FONT_FAMILIES.display}', Georgia, 'Times New Roman', serif`,
} as const;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * Characters XML 1.0 forbids even as character references: C0 controls other than tab, LF and CR, lone UTF-16
 * surrogates, and U+FFFE/U+FFFF. One of them in a repository or account name would make the exported SVG
 * unparseable (WP-3), so they are dropped.
 */
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Escapes text for XML content and double-quoted attribute values, dropping characters XML 1.0 cannot carry. */
export function escapeXml(value: string): string {
  return value.replace(XML_INVALID, "").replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** Colours are fixed palette hex values; anything else is replaced so no attribute can carry other content. */
function colour(value: string): string {
  return /^#[0-9a-fA-F]{3,8}$/.test(value) ? value : "#000000";
}

function num(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "0";
}

const TEXT_ANCHOR = { start: "start", middle: "middle", end: "end" } as const;
const WEIGHTS = new Set([400, 500, 600]);

/** Path data the layout emits: absolute M/L/H/V/Z commands and numbers. Anything else is dropped. */
const PATH_DATA = /^[MLHVZ0-9 .-]+$/;

function fill(value: string): string {
  return value === "none" ? "none" : colour(value);
}

function nodeToSvg(node: CardNode): string {
  switch (node.type) {
    case "rect":
      return `<rect x="${num(node.x)}" y="${num(node.y)}" width="${num(node.w)}" height="${num(node.h)}"${node.rx === undefined ? "" : ` rx="${num(node.rx)}"`} fill="${colour(node.fill)}"/>`;
    case "circle":
      return `<circle cx="${num(node.cx)}" cy="${num(node.cy)}" r="${num(node.r)}" fill="${colour(node.fill)}"/>`;
    case "line":
      return `<line x1="${num(node.x1)}" y1="${num(node.y1)}" x2="${num(node.x2)}" y2="${num(node.y2)}" stroke="${colour(node.stroke)}" stroke-width="${num(node.width)}"/>`;
    case "path": {
      if (!PATH_DATA.test(node.d)) return "";
      const stroke = node.stroke === undefined ? "" : ` stroke="${colour(node.stroke)}" stroke-width="${num(node.strokeWidth ?? 1)}"`;
      return `<path d="${node.d}" fill="${fill(node.fill)}"${stroke}/>`;
    }
    case "text": {
      const family = node.font === "mono" || node.font === "display" ? ` font-family="${escapeXml(FONT_STACKS[node.font])}"` : "";
      const weight = WEIGHTS.has(node.weight) ? node.weight : 400;
      return `<text x="${num(node.x)}" y="${num(node.y)}" font-size="${num(node.size)}" font-weight="${weight}" text-anchor="${TEXT_ANCHOR[node.anchor] ?? "start"}"${family} fill="${colour(node.fill)}">${escapeXml(node.text)}</text>`;
    }
  }
}

/** The accessible label of a card: its texts in drawing order, uncut (a clipped node's whole string). */
export function cardLabel(nodes: readonly CardNode[]): string {
  return nodes.flatMap((n) => (n.type === "text" ? [n.label ?? n.text] : [])).join(", ");
}

/**
 * Serializes card nodes for `size`. The colours are already resolved by the layout for its theme; `theme` is checked
 * here so a caller cannot pair nodes with an id the card does not know.
 */
export function cardToSvg(nodes: readonly CardNode[], size: ShareSize, theme: CardTheme): string {
  if (!isCardTheme(theme)) throw new RangeError("Unknown card theme.");
  const { width, height } = SHARE_SIZES[size];
  const open = `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(cardLabel(nodes))}" font-family="${escapeXml(CARD_FONT_FAMILY)}">`;
  return `${open}${nodes.map(nodeToSvg).join("")}</svg>`;
}
