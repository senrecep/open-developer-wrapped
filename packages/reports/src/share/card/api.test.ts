// Pins the FROZEN share card entry point (card/index.ts). Slices may change the layout and the palettes behind it,
// never these names; a change here is a contract change for the web preview, the browser export and the server.
import { describe, expect, it } from 'vitest';
import * as card from './index.js';
import * as share from '../index.js';
import { SHARE_SIZES, type ShareProviderKey, type ShareSize } from '../types.js';
import { SHARE_VMS } from './fixtures/share-view-models.js';

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
const label = (k: ShareProviderKey): string => `Provider ${String(k).toUpperCase()}`;

describe('share card API (frozen)', () => {
  it('exports exactly the pinned runtime names', () => {
    expect(Object.keys(card).sort()).toEqual(
      [
        'CARD_FONT_FAMILIES',
        'CARD_FONT_FAMILY',
        'CARD_THEMES',
        'DEFAULT_CARD_THEME',
        'SVG_NS',
        'cardAccessibleLabel',
        'cardLabel',
        'cardToSvg',
        'escapeXml',
        'isCardTheme',
        'layoutShareCard',
        'renderShareCardSvg',
      ].sort(),
    );
  });

  it('is re-exported from @odw/reports/share', () => {
    for (const [name, value] of Object.entries(card)) expect((share as Record<string, unknown>)[name], name).toBe(value);
  });

  it('pins the theme ids, the default and the font families', () => {
    expect(card.CARD_THEMES).toEqual(['paper', 'night', 'survey']);
    expect(card.DEFAULT_CARD_THEME).toBe('paper');
    expect(card.CARD_FONT_FAMILIES).toEqual({ sans: 'IBM Plex Sans', mono: 'IBM Plex Mono', display: 'Fraunces' });
    expect(card.isCardTheme('night')).toBe(true);
    expect(card.isCardTheme('dark')).toBe(false);
  });

  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    for (const theme of card.CARD_THEMES) {
      for (const size of SIZES) {
        it(`${variant} / ${theme} / ${size}: renderShareCardSvg is layout + serialize, with no style, link, image or url`, () => {
          const opts: card.CardRenderOptions = { size, theme, providerLabel: label, generatedAt: '2026-01-01T00:00:00.000Z' };
          const svg = card.renderShareCardSvg(vm, opts);
          expect(svg).toBe(card.cardToSvg(card.layoutShareCard(vm, opts), size, theme));
          for (const banned of ['style', 'href', '<image', 'foreignObject', 'url(', '<script']) expect(svg.includes(banned), banned).toBe(false);
          expect(svg.replace(`xmlns="${card.SVG_NS}"`, '')).not.toMatch(/https?:/);
          const { width, height } = SHARE_SIZES[size];
          expect(svg.startsWith(`<svg xmlns="${card.SVG_NS}" width="${width}" height="${height}" `)).toBe(true);
          expect(svg.endsWith('</svg>')).toBe(true);
        });
      }
    }
  }

  it('cardAccessibleLabel reads the card strings without size or theme', () => {
    const vm = SHARE_VMS['default']!;
    const text = card.cardAccessibleLabel(vm);
    expect(text.startsWith('Developer Wrapped, 2025, Octo Cat')).toBe(true);
    expect(text).toContain('Steady Builder');
    expect(text.endsWith('Made with Open Developer Wrapped')).toBe(true);
    expect(text).not.toContain('secret');
  });
});
