// WCAG 2.x contrast math and a tiny reader for the custom properties in tokens.css. Pure, unit-tested.

/** Parses #rgb or #rrggbb into 0..255 channels; null for anything else. */
export function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m || !m[1]) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

export function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Contrast ratio (1..21) between two hex colours; throws on a colour it cannot parse. */
export function contrastRatio(a: string, b: string): number {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) throw new Error(`not a hex colour: ${ca ? b : a}`);
  const la = relativeLuminance(ca);
  const lb = relativeLuminance(cb);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Custom properties of the light (`:root`) and dark (`@media (prefers-color-scheme: dark) { :root }`) themes.
 * Dark inherits every light value it does not override, as in the browser.
 */
export function themeTokens(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const darkStart = noComments.search(/@media\s*\(prefers-color-scheme:\s*dark\)/);
  const lightPart = darkStart >= 0 ? noComments.slice(0, darkStart) : noComments;
  const darkPart = darkStart >= 0 ? noComments.slice(darkStart) : "";
  const light = declarations(firstRootBlock(lightPart));
  const dark = { ...light, ...declarations(firstRootBlock(darkPart)) };
  return { light, dark };
}

function firstRootBlock(css: string): string {
  const start = css.indexOf(":root");
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return open >= 0 && close > open ? css.slice(open + 1, close) : "";
}

function declarations(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (m[1] && m[2]) out[m[1]] = m[2].trim();
  }
  return out;
}
