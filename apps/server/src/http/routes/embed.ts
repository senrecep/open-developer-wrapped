import type { OdwDatabase } from '@odw/db';
import { isCardTheme, renderShareCardSvg, SHARE_SIZES, type CardTheme, type ShareSize } from '@odw/reports';
import { Hono, type Context } from 'hono';
import type { Cidr } from '../../client-ip.js';
import { providerDisplayLabel } from '../../providers.js';
import { asciiPeriod, DEFAULT_EMBED_SIZE, DEFAULT_EMBED_THEME, embedEtag, PUBLIC_SIZES, readPublicShare, type PublicShare } from '../../read-model/public.js';
import type { ShareReadDeps } from '../../read-model/share.js';
import { renderCardPng } from '../../render/card-png.js';
import { isRetryableRenderError } from '../../render/render-pool.js';
import { GateFullError, rateLimited, type PublicGuards } from '../public-rate-limit.js';

export const EMBED_CACHE_CONTROL = 'public, max-age=300';

export interface EmbedRouteDeps extends ShareReadDeps {
  db: OdwDatabase;
  now: () => Date;
  guards: PublicGuards;
  trustedProxies: readonly Cidr[];
  /** PNG renderer (tests). Defaults to renderCardPng. */
  renderPng?: (svg: string, opts: Parameters<typeof renderCardPng>[1]) => Buffer | Promise<Buffer>;
}

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** True when an If-None-Match header lists `etag` (weak or strong form) or is `*`. */
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.split(',').some((raw) => {
    const t = raw.trim();
    return t === '*' || t === etag || t === `W/${etag}`;
  });
}

/** Strict `size` and `theme` query of a card image (anything else is `400 invalid_query`). */
export function parseEmbedQuery(c: Context): { size: ShareSize; theme: CardTheme } | undefined {
  const all = c.req.queries();
  for (const [key, values] of Object.entries(all)) {
    if ((key !== 'size' && key !== 'theme') || values.length !== 1) return undefined;
  }
  const size = c.req.query('size') ?? DEFAULT_EMBED_SIZE;
  const theme = c.req.query('theme') ?? DEFAULT_EMBED_THEME;
  if (!(PUBLIC_SIZES as readonly string[]).includes(size) || !isCardTheme(theme)) return undefined;
  return { size: size as ShareSize, theme };
}

/**
 * `/embed/:slug/card.svg` and `/embed/:slug/card.png` (report §11.5): the published share card as an image other
 * sites may load (security.ts gives `/embed/*` a cross-origin resource policy and an image-only CSP).
 *
 * Order: query validation (400), rate limit (429, 120/min per client), the live lookup and share read (404 for a
 * malformed, unknown, revoked or stale slug), then the ETag (304 on If-None-Match), the PNG byte cache, and the PNG
 * render gate (503 when full). A 304 or cached bytes are never served before the publication is known to be live.
 * Successful answers are publicly cacheable for 5 minutes (no stale-while-revalidate, so a revoked card leaves shared caches within 5 minutes); errors are no-store.
 */
export function embedRoutes(deps: EmbedRouteDeps): Hono {
  const r = new Hono();
  const readDeps: ShareReadDeps = {
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  };
  const renderPng = deps.renderPng ?? renderCardPng;

  const svgOf = (p: PublicShare, size: ShareSize, theme: CardTheme) =>
    renderShareCardSvg(p.share, { size, theme, providerLabel: (k) => providerDisplayLabel(k), generatedAt: p.snapshotCreatedAt });

  const handle = (ext: 'svg' | 'png') => async (c: Context) => {
    const q = parseEmbedQuery(c);
    if (q === undefined) return c.json({ error: 'invalid_query' }, 400, NO_STORE);
    const limited = rateLimited(c, deps.guards.embed, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const read = readPublicShare(deps.db, c.req.param('slug') ?? '', deps.now(), readDeps, deps.guards.shareCache);
    if (read.status !== 'ok') return c.json({ error: 'not_found' }, 404, NO_STORE);
    const p = read.value;
    const etag = embedEtag(p, q.size, q.theme, ext);
    const headers = {
      'Cache-Control': EMBED_CACHE_CONTROL,
      ETag: etag,
      'Content-Type': ext === 'svg' ? 'image/svg+xml; charset=utf-8' : 'image/png',
      'X-Content-Type-Options': 'nosniff',
    };
    if (ifNoneMatchHits(c.req.header('if-none-match'), etag)) {
      return c.body(null, 304, { 'Cache-Control': EMBED_CACHE_CONTROL, ETag: etag });
    }
    if (ext === 'svg') return c.body(svgOf(p, q.size, q.theme), 200, headers);

    let png = deps.guards.pngCache.get(etag);
    if (png === undefined) {
      try {
        png = await deps.guards.gate.run(() =>
          renderPng(svgOf(p, q.size, q.theme), {
            width: SHARE_SIZES[q.size].width,
            provenance: { generatedAt: p.snapshotCreatedAt, period: asciiPeriod(p.share.period) },
          }),
        );
      } catch (err) {
        if (err instanceof GateFullError || isRetryableRenderError(err)) return c.json({ error: 'busy' }, 503, { ...NO_STORE, 'Retry-After': '1' });
        throw err;
      }
      deps.guards.pngCache.set(etag, png);
    }
    return c.body(new Uint8Array(png), 200, headers);
  };

  r.on(['GET', 'HEAD'], '/:slug/card.svg', handle('svg'));
  r.on(['GET', 'HEAD'], '/:slug/card.png', handle('png'));
  r.all('*', (c) => c.json({ error: 'not_found' }, 404, NO_STORE));
  return r;
}
