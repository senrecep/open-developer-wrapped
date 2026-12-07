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

/** Custom properties of one theme, with `var(--x)` references resolved against that theme. */
export type ThemeTokens = Record<string, string>;

/**
 * Custom properties of the three theme blocks in tokens.css:
 * - `light`: the first plain `:root { ... }` block (the default);
 * - `dark`: `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ... } }` over light;
 * - `darkForced`: `:root[data-theme="dark"] { ... }` over light.
 * A theme inherits every light value it does not override, as in the browser, and aliases such as
 * `--bg: var(--paper)` resolve against the theme they are read in.
 */
export function themeTokens(css: string): { light: ThemeTokens; dark: ThemeTokens; darkForced: ThemeTokens } {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const raw = { light: {} as ThemeTokens, dark: {} as ThemeTokens, darkForced: {} as ThemeTokens };
  for (const { selector, body } of ruleBlocks(noComments)) {
    const sel = selector.replace(/\s+/g, "").replace(/'/g, '"');
    const key =
      sel === ":root" ? "light"
      : sel === ':root:not([data-theme="light"])' || sel === ":root:not([data-theme=light])" ? "dark"
      : sel === ':root[data-theme="dark"]' || sel === ":root[data-theme=dark]" ? "darkForced"
      : null;
    if (key === "light" && Object.keys(raw.light).length > 0) continue; // only the first plain :root is the theme
    if (key) Object.assign(raw[key], declarations(body));
  }
  return {
    light: resolveVars(raw.light),
    dark: resolveVars({ ...raw.light, ...raw.dark }),
    darkForced: resolveVars({ ...raw.light, ...raw.darkForced }),
  };
}

/** Innermost `selector { declarations }` blocks, ignoring the at-rules that wrap them. */
function ruleBlocks(css: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  for (const m of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    if (m[1] !== undefined && m[2] !== undefined) out.push({ selector: m[1].trim(), body: m[2] });
  }
  return out;
}

function resolveVars(tokens: ThemeTokens): ThemeTokens {
  const out: ThemeTokens = {};
  const resolve = (name: string, seen: Set<string>): string | undefined => {
    const value = tokens[name];
    if (value === undefined || seen.has(name)) return undefined;
    const ref = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value);
    if (!ref || !ref[1]) return value;
    return resolve(ref[1], new Set([...seen, name]));
  };
  for (const name of Object.keys(tokens)) {
    const v = resolve(name, new Set());
    if (v !== undefined) out[name] = v;
  }
  return out;
}

function declarations(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (m[1] && m[2]) out[m[1]] = m[2].trim();
  }
  return out;
}
