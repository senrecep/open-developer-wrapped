import { describe, expect, it } from 'vitest';
import { SHARE_SIZES, type ShareProviderKey, type ShareSize } from '../types.js';
import { SHARE_VMS } from './fixtures/share-view-models.js';
import { layoutShareCard } from './layout.js';
import { cardToSvg } from './svg.js';
import { CARD_FONT_FAMILIES, CARD_PALETTES, CARD_THEMES, cardPalette, contrastRatio, DEFAULT_CARD_THEME, isCardTheme, type CardPalette } from './themes.js';

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
const label = (k: ShareProviderKey): string => `Provider ${String(k).toUpperCase()}`;
const HEX = /^#[0-9a-f]{6}$/;

function colours(p: CardPalette): string[] {
  return [p.bg, p.grid, p.rule, p.text, p.figure, p.label, p.muted, p.display, p.record, p.recordInk, p.partial, p.remainder, ...p.heat, ...p.series];
}

describe('card themes', () => {
  it('lists the three theme ids with paper as the default', () => {
    expect(CARD_THEMES).toEqual(['paper', 'night', 'survey']);
    expect(DEFAULT_CARD_THEME).toBe('paper');
    expect(Object.isFrozen(CARD_THEMES)).toBe(true);
  });

  it('isCardTheme accepts exactly the theme ids', () => {
    for (const t of CARD_THEMES) expect(isCardTheme(t)).toBe(true);
    for (const v of ['', 'Paper', 'dark', 'light', 'constructor', '__proto__', null, undefined, 1, {}]) expect(isCardTheme(v)).toBe(false);
  });

  it('names the vendored font families', () => {
    expect(CARD_FONT_FAMILIES).toEqual({ sans: 'IBM Plex Sans', mono: 'IBM Plex Mono', display: 'Fraunces' });
  });

  it.each(CARD_THEMES)('%s: a palette of plain lower-case hex colours, red kept for records', (theme) => {
    const p = cardPalette(theme);
    expect(p).toBe(CARD_PALETTES[theme]);
    expect(p.heat).toHaveLength(5);
    expect(p.series.length).toBeGreaterThan(0);
    for (const c of colours(p)) expect(c).toMatch(HEX);
    for (const c of [...p.series, ...p.heat]) expect([p.record, p.recordInk]).not.toContain(c);
  });

  it.each(CARD_THEMES)('%s: no series colour is ochre (ochre means partial coverage, one ink one meaning)', (theme) => {
    const p = cardPalette(theme);
    const hue = (hex: string): { h: number; s: number } => {
      const n = Number.parseInt(hex.slice(1), 16);
      const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255) as [number, number, number];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (d === 0) return { h: 0, s: 0 };
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return { h: (h * 60 + 360) % 360, s: d / (1 - Math.abs(max + min - 1)) };
    };
    for (const c of p.series) {
      const { h, s } = hue(c);
      expect(s > 0.35 && h >= 25 && h <= 55, c).toBe(false);
    }
    expect(p.series).not.toContain(p.partial);
    expect(p.series).not.toContain(p.remainder);
    expect(p.remainder).not.toBe(p.partial);
  });

  it('gives each theme its own ground', () => {
    expect(new Set(CARD_THEMES.map((t) => cardPalette(t).bg)).size).toBe(3);
    expect(cardPalette('paper').bg).toBe('#f4f1e8');
    expect(cardPalette('survey').bg).toBe('#1d3557');
    expect(cardPalette('night').text).toBe('#e7edf5');
  });

  it('contrastRatio follows WCAG', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBe(1);
  });

  for (const theme of CARD_THEMES) {
    for (const size of SIZES) {
      it(`${theme} / ${size}: renders with only that theme's colours`, () => {
        const nodes = layoutShareCard(SHARE_VMS['activityShown']!, { size, theme, providerLabel: label, generatedAt: '2026-01-01T00:00:00.000Z' });
        const allowed = new Set([...colours(cardPalette(theme)), 'none']);
        for (const n of nodes) {
          if ('fill' in n) expect(allowed.has(n.fill), n.fill).toBe(true);
          if ('stroke' in n && n.stroke !== undefined) expect(allowed.has(n.stroke), n.stroke).toBe(true);
        }
        expect(nodes[0]).toMatchObject({ type: 'rect', fill: cardPalette(theme).bg });
        expect(cardToSvg(nodes, size, theme).startsWith('<svg ')).toBe(true);
      });
    }
  }

  it('cardToSvg rejects an unknown theme id', () => {
    expect(() => cardToSvg([], 'square', 'neon' as never)).toThrow(RangeError);
  });
});

describe('card contrast (WCAG 2.2 AA, every theme × size × persona)', () => {
  for (const theme of CARD_THEMES) {
    const p = cardPalette(theme);
    for (const size of SIZES) {
      for (const [variant, vm] of Object.entries(SHARE_VMS)) {
        it(`${theme} / ${size} / ${variant}`, () => {
          const nodes = layoutShareCard(vm, { size, theme, providerLabel: label, generatedAt: '2026-01-01T00:00:00.000Z' });
          // Every text sits directly on the ground: 4.5:1, or 3:1 for large text (24px+ at weight 600+).
          for (const n of nodes) {
            if (n.type !== 'text') continue;
            const need = n.size >= 24 && n.weight >= 600 ? 3 : 4.5;
            expect(contrastRatio(n.fill, p.bg), `${n.text} ${n.fill}`).toBeGreaterThanOrEqual(need);
          }
          // Graphic marks: 3:1 against the ground. The ground itself, the grid and the empty-day cell are decorative.
          const decorative = new Set([p.bg, p.grid, p.heat[0]]);
          for (const n of nodes.slice(1)) {
            if (n.type === 'text') continue;
            const colour = n.type === 'line' ? n.stroke : n.type === 'path' ? (n.stroke ?? n.fill) : n.fill;
            if (decorative.has(colour)) continue;
            expect(contrastRatio(colour, p.bg), `${n.type} ${colour}`).toBeGreaterThanOrEqual(3);
          }
        });
      }
    }
  }

  it.each(CARD_THEMES)('%s: palette text roles meet 4.5:1 and mark roles 3:1 on the ground', (theme) => {
    const p = cardPalette(theme);
    for (const c of [p.text, p.figure, p.label, p.muted, p.display, p.recordInk]) expect(contrastRatio(c, p.bg), c).toBeGreaterThanOrEqual(4.5);
    for (const c of [p.rule, p.record, p.partial, p.remainder, ...p.heat.slice(1), ...p.series]) expect(contrastRatio(c, p.bg), c).toBeGreaterThanOrEqual(3);
  });
});
