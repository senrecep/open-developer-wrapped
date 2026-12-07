// Share-card PNG rasteriser (resvg). Fonts are the vendored OFL TTFs under apps/server/assets/fonts: the runtime
// image has no usable system fonts and the npm font packages ship only woff/woff2. No system fonts and no external
// resources are ever loaded: image hrefs are never resolved, and the card SVG carries none (see the card API test).
import { Resvg } from '@resvg/resvg-js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insertPngText, provenanceText } from './png-text.js';

/** ../../assets/fonts/ resolves the same from src/render (tsx, tests) and dist/render (the image). */
export const FONT_DIR = fileURLToPath(new URL('../../assets/fonts/', import.meta.url));

export const FONT_FILES: readonly string[] = Object.freeze(
  [
    'IBMPlexSans-Regular.ttf',
    'IBMPlexSans-Medium.ttf',
    'IBMPlexSans-SemiBold.ttf',
    'IBMPlexMono-Regular.ttf',
    'IBMPlexMono-Medium.ttf',
    'IBMPlexMono-SemiBold.ttf',
    'Fraunces-SemiBold.ttf',
  ].map((f) => join(FONT_DIR, f)),
);

export interface RasterImage {
  width: number;
  height: number;
  /** RGBA, row-major. */
  pixels: Buffer;
  png: Buffer;
}

/** Renders `svg` at `width` pixels wide with only the vendored fonts. */
export function rasterizeSvg(svg: string, width: number): RasterImage {
  if (!Number.isInteger(width) || width < 1 || width > 4096) throw new RangeError(`invalid raster width ${width}`);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      loadSystemFonts: false,
      fontFiles: [...FONT_FILES],
      defaultFontFamily: 'IBM Plex Sans',
      sansSerifFamily: 'IBM Plex Sans',
      monospaceFamily: 'IBM Plex Mono',
      serifFamily: 'Fraunces',
    },
    logLevel: 'off',
  });
  const img = resvg.render();
  return { width: img.width, height: img.height, pixels: img.pixels, png: img.asPng() };
}

/** Share-card PNG with provenance tEXt chunks (Software, Source, Creation Time, Period). */
export function renderCardPng(svg: string, opts: { width: number; provenance: { generatedAt: string; period: string } }): Buffer {
  return insertPngText(rasterizeSvg(svg, opts.width).png, provenanceText(opts.provenance));
}
