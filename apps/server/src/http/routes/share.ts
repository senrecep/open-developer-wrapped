import type { OdwDatabase } from '@odw/db';
import { isRetryableRenderError } from '../../render/render-pool.js';
import { isCardTheme, parseShareOptions, renderShareCardSvg, SHARE_SIZES, sharePeriodText, type CardTheme, type ShareDate, type ShareProviderKey, type ShareSize, type ShareViewModel } from '@odw/reports';
import { Hono } from 'hono';
import { providerDisplayLabel } from '../../providers.js';
import { readShare, type ShareReadDeps } from '../../read-model/share.js';
import { renderCardPng } from '../../render/card-png.js';
import type { ApiEnv } from '../env.js';

export interface ShareRouteDeps extends ShareReadDeps {
  db: OdwDatabase;
  now: () => Date;
  /** PNG raster of the card SVG; the default is the resvg raster with provenance chunks. A test seam. */
  renderPng?: (svg: string, opts: { width: number; provenance: { generatedAt: string; period: string } }) => Buffer | Promise<Buffer>;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const isoDate = (d: ShareDate): string => `${String(Math.trunc(d.year)).padStart(4, '0')}-${pad2(Math.trunc(d.month))}-${pad2(Math.trunc(d.day))}`;

/** Period part of the PNG file name: "2025", "2025-03" or "2025-01-01_2025-06-30". Never a name. Same scheme as the web export. */
export function periodSlug(period: ShareViewModel['period']): string {
  const start = isoDate(period.start);
  const raw = period.kind === 'year' ? start.slice(0, 4) : period.kind === 'month' ? start.slice(0, 7) : `${start}_${isoDate(period.end)}`;
  const safe = raw.replace(/[^0-9_-]/g, '');
  return safe === '' ? 'period' : safe;
}

/** `odw-wrapped-<periodSlug>-<size>.png`. */
export function cardPngFilename(vm: ShareViewModel, size: ShareSize): string {
  return `odw-wrapped-${periodSlug(vm.period)}-${size}.png`;
}

/** The period for the PNG Period chunk: tEXt is Latin-1, so the range dash becomes a hyphen. */
function latin1Period(vm: ShareViewModel): string {
  return sharePeriodText(vm.period)
    .replace(/–/g, '-')
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
}

/**
 * `/api/share` (P6, §11.5): the allow-list share view of a stored Wrapped. Database only: no engine, no provider call.
 * Owner-only (mounted behind the owner guard): the response also carries the composer's private details.
 * Every answer is `Cache-Control: no-store`. Nothing about the report is logged.
 *
 * GET `/:reportId?reveal=1,3&hidePublic=0&revealOrgs=0&round=0&initials=0&hideProviders=0&activity=auto`:
 * 200 ShareResponse; 400 `invalid_options` for an unknown, repeated or malformed option; 404 `not_found`;
 * 409 `snapshot_stale` (the data changed since the report was made) or `snapshot_unreadable`.
 *
 * GET `/:reportId/card.png?size=story&theme=paper&<the same options>`: the share card as a PNG at the size's pixel
 * dimensions, with provenance tEXt chunks, as an attachment named `odw-wrapped-<period>-<size>.png`. `size` and
 * `theme` are required and are presentation only: the card is built from the same allow-list view model as the JSON
 * route, with the same 400/404/409 answers (as JSON).
 */
export function shareRoutes(deps: ShareRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const readDeps: ShareReadDeps = {
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  };
  const renderPng = deps.renderPng ?? renderCardPng;

  r.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  r.get('/:reportId', (c) => {
    const all = c.req.queries();
    // A repeated key is ambiguous (which value wins?), so it is refused rather than resolved.
    if (Object.values(all).some((values) => values.length !== 1)) return c.json({ error: 'invalid_options' }, 400);
    const options = parseShareOptions(c.req.query());
    if ('error' in options) return c.json({ error: 'invalid_options' }, 400);
    const read = readShare(deps.db, c.req.param('reportId'), options, deps.now(), readDeps);
    switch (read.status) {
      case 'ok':
        return c.json(read.body);
      case 'not_found':
        return c.json({ error: 'not_found' }, 404);
      case 'snapshot_stale':
      case 'snapshot_unreadable':
        return c.json({ error: read.status }, 409);
      case 'invalid_options':
        return c.json({ error: 'invalid_options' }, 400);
    }
  });

  r.get('/:reportId/card.png', async (c) => {
    const all = c.req.queries();
    if (Object.values(all).some((values) => values.length !== 1)) return c.json({ error: 'invalid_options' }, 400);
    // size and theme are card presentation, not share options: take them out before the strict option parser.
    const { size, theme, ...rest } = c.req.query();
    if (size === undefined || !Object.hasOwn(SHARE_SIZES, size)) return c.json({ error: 'invalid_options' }, 400);
    if (theme === undefined || !isCardTheme(theme)) return c.json({ error: 'invalid_options' }, 400);
    const options = parseShareOptions(rest);
    if ('error' in options) return c.json({ error: 'invalid_options' }, 400);
    const now = deps.now();
    const read = readShare(deps.db, c.req.param('reportId'), options, now, readDeps);
    switch (read.status) {
      case 'ok':
        break;
      case 'not_found':
        return c.json({ error: 'not_found' }, 404);
      case 'snapshot_stale':
      case 'snapshot_unreadable':
        return c.json({ error: read.status }, 409);
      case 'invalid_options':
        return c.json({ error: 'invalid_options' }, 400);
    }
    const vm = read.body.share;
    const cardSize = size as ShareSize;
    const generatedAt = now.toISOString();
    const svg = renderShareCardSvg(vm, {
      size: cardSize,
      theme: theme as CardTheme,
      providerLabel: (k: ShareProviderKey) => providerDisplayLabel(k),
      generatedAt,
    });
    let png: Buffer;
    try {
      png = await renderPng(svg, { width: SHARE_SIZES[cardSize].width, provenance: { generatedAt, period: latin1Period(vm) } });
    } catch (err) {
      // Only the worker pool (ODW_RENDER_WORKERS > 0) refuses this way; the inline renderer never does.
      if (isRetryableRenderError(err)) return c.json({ error: 'busy' }, 503, { 'Cache-Control': 'no-store', 'Retry-After': '1' });
      throw err;
    }
    return c.body(new Uint8Array(png), 200, {
      'Content-Type': 'image/png',
      'Content-Disposition': `attachment; filename="${cardPngFilename(vm, cardSize)}"`,
      'X-Content-Type-Options': 'nosniff',
    });
  });

  return r;
}
