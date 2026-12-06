import { SHARE_SIZES, type ShareSize } from "@odw/reports/share";
import type { CardNode } from "./card-layout";

// Serializes the card nodes to a standalone SVG document (report §11.5). Presentation attributes only: no style
// attribute or element, no href, no <image>, no <foreignObject>, no external URL. The only URL in the output is the
// SVG namespace. Text goes through escapeXml, so a name can never open markup.

export const SVG_NS = "http://www.w3.org/2000/svg";
export const CARD_FONT_FAMILY = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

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

function nodeToSvg(node: CardNode): string {
  switch (node.type) {
    case "rect":
      return `<rect x="${num(node.x)}" y="${num(node.y)}" width="${num(node.w)}" height="${num(node.h)}"${node.rx === undefined ? "" : ` rx="${num(node.rx)}"`} fill="${colour(node.fill)}"/>`;
    case "circle":
      return `<circle cx="${num(node.cx)}" cy="${num(node.cy)}" r="${num(node.r)}" fill="${colour(node.fill)}"/>`;
    case "text":
      return `<text x="${num(node.x)}" y="${num(node.y)}" font-size="${num(node.size)}" font-weight="${node.weight}" text-anchor="${TEXT_ANCHOR[node.anchor]}" fill="${colour(node.fill)}">${escapeXml(node.text)}</text>`;
  }
}

/** The accessible label of a card: its texts in drawing order, uncut (a clipped node's whole string). */
export function cardLabel(nodes: readonly CardNode[]): string {
  return nodes.flatMap((n) => (n.type === "text" ? [n.label ?? n.text] : [])).join(", ");
}

export function cardToSvg(nodes: readonly CardNode[], size: ShareSize): string {
  const { width, height } = SHARE_SIZES[size];
  const open = `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(cardLabel(nodes))}" font-family="${escapeXml(CARD_FONT_FAMILY)}">`;
  return `${open}${nodes.map(nodeToSvg).join("")}</svg>`;
}
