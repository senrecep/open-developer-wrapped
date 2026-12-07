// FROZEN entry point of the share card (owned by the foundation; slices change layout.ts, svg.ts, texts.ts and
// themes.ts behind it, never these names or signatures). Pure and DOM-free: the web preview, the browser export and
// the server raster/embed all build the card through here. api.test.ts pins the exported names.
import type { ShareSize, ShareViewModel } from '../types.js';
import { layoutShareCard as layout, type CardNode, type CardRenderOptions } from './layout.js';
import { cardToSvg as serialize } from './svg.js';
import type { CardTheme } from './themes.js';

export type { CardNode, CardRenderOptions } from './layout.js';
export { CARD_FONT_FAMILIES, CARD_THEMES, DEFAULT_CARD_THEME, isCardTheme, type CardTheme } from './themes.js';
export { cardAccessibleLabel } from './texts.js';
// Helpers the web preview and static page reuse: cardLabel (the aria-label of laid-out nodes), the root font stack,
// XML escaping and the SVG namespace.
export { cardLabel, CARD_FONT_FAMILY, escapeXml, SVG_NS } from './svg.js';

/** Lays out the card: a flat list of rect, circle and text nodes with resolved hex colours. */
export function layoutShareCard(vm: ShareViewModel, opts: CardRenderOptions): CardNode[] {
  return layout(vm, opts);
}

/** Standalone SVG document for nodes laid out at `size` in `theme` (presentation attributes only, no URL). */
export function cardToSvg(nodes: readonly CardNode[], size: ShareSize, theme: CardTheme): string {
  return serialize(nodes, size, theme);
}

/** Layout plus serialization in one call: the SVG every surface ships. */
export function renderShareCardSvg(vm: ShareViewModel, opts: CardRenderOptions): string {
  return serialize(layout(vm, opts), opts.size, opts.theme);
}
