// Card themes (report §11.5, DESIGN.md "Card themes"). A theme is a fixed palette of hex colours chosen by id; the
// card never reads the page theme, so an exported image looks the same in every viewer. The three palettes come from
// the Climate Record tokens (apps/web/src/styles/tokens.css): paper is the cream survey sheet with a faint blue grid
// and ink-navy text, night is the dark sheet with a cyan grid, survey is a navy sheet ruled in paper colour. Record
// red appears only on record marks. Colours must stay plain #rrggbb values: the SVG serializer replaces anything
// else, and the grid lines are pre-blended onto the ground (no opacity attributes).

export type CardTheme = "paper" | "night" | "survey";

export const CARD_THEMES: readonly CardTheme[] = Object.freeze(["paper", "night", "survey"] as const);

export const DEFAULT_CARD_THEME: CardTheme = "paper";

export function isCardTheme(v: unknown): v is CardTheme {
  return typeof v === "string" && (CARD_THEMES as readonly string[]).includes(v);
}

/** Font families the card names. The server raster vendors exactly these (apps/server/assets/fonts). */
export const CARD_FONT_FAMILIES = Object.freeze({ sans: "IBM Plex Sans", mono: "IBM Plex Mono", display: "Fraunces" } as const);

export interface CardPalette {
  /** Ground of the whole card. Every text node sits directly on it. */
  bg: string;
  /** Graph-paper grid lines (decorative, pre-blended onto bg). */
  grid: string;
  /** Hairline rules: section and reading separators, the footer rule. */
  rule: string;
  /** Primary text: identity, names. */
  text: string;
  /** Every figure (IBM Plex Mono). */
  figure: string;
  /** Labels and headings. */
  label: string;
  /** Secondary text: footer, percentages. */
  muted: string;
  /** Wordmark and title (Fraunces). */
  display: string;
  /** Record mark: the stamp outline. Graphic use only. */
  record: string;
  /** Record text inside the stamp. */
  recordInk: string;
  /** Activity strip levels 0-4. Level 0 is the empty-day cell (decorative); 1-4 are data marks. */
  heat: readonly [string, string, string, string, string];
  /** Partial-coverage mark: the ochre square beside a lower-bound figure. Graphic use only, never a series colour. */
  partial: string;
  /** Categorical series for bands, used in order and repeated. Never red (records) and never ochre (partial marks). */
  series: readonly [string, ...string[]];
  /** Neutral grey of the aggregate band parts ('Other languages', 'Unknown language'): never one of the series tones. */
  remainder: string;
}

const PAPER: CardPalette = Object.freeze({
  bg: "#f4f1e8",
  grid: "#e0e2df",
  rule: "#1d3557",
  text: "#0f1a2b",
  figure: "#1d3557",
  label: "#2f5486",
  muted: "#3f4c5e",
  display: "#0f1a2b",
  record: "#d1495b",
  recordInk: "#a8323f",
  heat: Object.freeze(["#dfe3e6", "#5b7fa6", "#2f5486", "#1d3557", "#0f1a2b"] as const),
  partial: "#a87512",
  series: Object.freeze(["#2f5486", "#3c7684", "#6a6890", "#52704a", "#7a6650", "#5b7fa6"] as const),
  remainder: "#7d8189",
});

const NIGHT: CardPalette = Object.freeze({
  bg: "#0d1726",
  grid: "#172c3d",
  rule: "#5e7a99",
  text: "#e7edf5",
  figure: "#e7edf5",
  label: "#7fb2e5",
  muted: "#a9b6c8",
  display: "#e7edf5",
  record: "#ff6b7d",
  recordInk: "#ff8592",
  heat: Object.freeze(["#1a2638", "#2a7896", "#4fb0d0", "#7fd3ea", "#a6ecf8"] as const),
  partial: "#d9a441",
  series: Object.freeze(["#7fb2e5", "#9ad0a0", "#c3a6e8", "#5ec8e5", "#8aa0b8", "#6fd0b8"] as const),
  remainder: "#7c838d",
});

const SURVEY: CardPalette = Object.freeze({
  bg: "#1d3557",
  grid: "#2a4263",
  rule: "#8fa9c6",
  text: "#f4f1e8",
  figure: "#f4f1e8",
  label: "#b6c6da",
  muted: "#c9d6e6",
  display: "#f4f1e8",
  record: "#ff8592",
  recordInk: "#ff9aa6",
  heat: Object.freeze(["#2a4568", "#6f93bd", "#9fbfdd", "#c9d6e6", "#f4f1e8"] as const),
  partial: "#e3b965",
  series: Object.freeze(["#a6ecf8", "#9ad0a0", "#c3b6e8", "#86a6cc", "#d6e2f0", "#6fd0b8"] as const),
  remainder: "#9aa1aa",
});

export const CARD_PALETTES: Readonly<Record<CardTheme, CardPalette>> = Object.freeze({
  paper: PAPER,
  night: NIGHT,
  survey: SURVEY,
});

/** Palette of `theme`; an unknown id (never expected past isCardTheme) gets the default theme's palette. */
export function cardPalette(theme: CardTheme): CardPalette {
  return Object.hasOwn(CARD_PALETTES, theme) ? CARD_PALETTES[theme] : CARD_PALETTES[DEFAULT_CARD_THEME];
}

/** Relative luminance of a #rrggbb colour (WCAG 2.2). */
export function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const channel = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio of two #rrggbb colours (1 to 21). */
export function contrastRatio(a: string, b: string): number {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
