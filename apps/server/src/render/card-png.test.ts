// The share-card rasteriser draws real glyphs from the vendored fonts (a PNG signature alone would pass with no fonts
// at all), sizes the output to the requested width and stamps its provenance.
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FONT_FILES, rasterizeSvg, renderCardPng } from './card-png.js';
import { readPngText } from './png-text.js';

const BG = [0xf4, 0xf1, 0xe8] as const;

function textOnly(family: string, weight: number): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="120" viewBox="0 0 600 120">',
    '<rect width="600" height="120" fill="#f4f1e8"/>',
    `<text x="20" y="80" font-family="${family}" font-weight="${weight}" font-size="56" fill="#0f1a2b">Ag 8,412 Record</text>`,
    '</svg>',
  ].join('');
}

/** Pixels that differ visibly from the flat background (any channel off by more than 40). */
function inkPixels(pixels: Buffer): number {
  let n = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (Math.abs(pixels[i]! - BG[0]) > 40 || Math.abs(pixels[i + 1]! - BG[1]) > 40 || Math.abs(pixels[i + 2]! - BG[2]) > 40) n++;
  }
  return n;
}

describe('vendored raster fonts', () => {
  it('are all on disk', () => {
    for (const f of FONT_FILES) expect(existsSync(f), f).toBe(true);
  });

  it.each([
    ['IBM Plex Sans', 400],
    ['IBM Plex Sans', 600],
    ['IBM Plex Mono', 400],
    ['IBM Plex Mono', 600],
    ['Fraunces', 600],
  ])('draws glyphs in %s %i', (family, weight) => {
    const img = rasterizeSvg(textOnly(family, weight), 600);
    // 15 glyphs at 56px cover several thousand pixels; an empty render (missing font) covers none.
    expect(inkPixels(img.pixels)).toBeGreaterThan(3000);
  });

  it('counts no ink on a background-only render (sanity check of the counter)', () => {
    const blank = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="100" height="40" fill="#f4f1e8"/></svg>';
    expect(inkPixels(rasterizeSvg(blank, 100).pixels)).toBe(0);
  });

  it('sets the display face as wide as the web card (the opsz 14 instance, not a lighter display-size one)', () => {
    // The browser card uses the @fontsource Fraunces 600 static, which is the opsz 14 instance. A display-size instance
    // (opsz 72) draws this string about 5% narrower and visibly lighter: its ink ends near x=303, the opsz 14 one near 318.
    const svg = textOnly('Fraunces', 600).replace('Ag 8,412 Record', 'ODW 2025');
    const px = rasterizeSvg(svg, 600).pixels;
    let right = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (Math.abs(px[i]! - BG[0]) > 40 || Math.abs(px[i + 2]! - BG[2]) > 40) right = Math.max(right, (i / 4) % 600);
    }
    expect(right).toBeGreaterThan(311);
  });

  it('renders the sans, mono and display families with different shapes', () => {
    const sans = rasterizeSvg(textOnly('IBM Plex Sans', 600), 600).pixels;
    const mono = rasterizeSvg(textOnly('IBM Plex Mono', 600), 600).pixels;
    const display = rasterizeSvg(textOnly('Fraunces', 600), 600).pixels;
    expect(sans.equals(mono)).toBe(false);
    expect(sans.equals(display)).toBe(false);
    expect(mono.equals(display)).toBe(false);
  });
});

describe('renderCardPng', () => {
  const provenance = { generatedAt: '2026-01-02T03:04:05.000Z', period: '2026' };

  it('outputs exactly the requested width, keeping the aspect ratio', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#f4f1e8"/></svg>';
    const png = renderCardPng(svg, { width: 600, provenance });
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(600); // IHDR width
    expect(png.readUInt32BE(20)).toBe(315); // IHDR height
  });

  it('stamps provenance tEXt chunks that parse back', () => {
    const png = renderCardPng(textOnly('IBM Plex Sans', 400), { width: 300, provenance });
    expect(readPngText(png)).toEqual([
      ['Software', 'Open Developer Wrapped'],
      ['Source', 'Share card from a Wrapped snapshot (allow-list projection)'],
      ['Creation Time', '2026-01-02T03:04:05.000Z'],
      ['Period', '2026'],
    ]);
  });

  it('rejects a nonsensical width', () => {
    expect(() => rasterizeSvg(textOnly('IBM Plex Sans', 400), 0)).toThrow(RangeError);
    expect(() => rasterizeSvg(textOnly('IBM Plex Sans', 400), 1.5)).toThrow(RangeError);
  });
});
