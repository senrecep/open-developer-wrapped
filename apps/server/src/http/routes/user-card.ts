import { createHash } from 'node:crypto';
import type { ClaimStore } from '@odw/db';
import { lookupCardData, renderLookupCardSvg, SHARE_SIZES, type CardTheme, type LookupCardData, type ShareSize } from '@odw/reports';
import { Hono, type Context } from 'hono';
import type { Cidr } from '../../client-ip.js';
import { renderCardPng } from '../../render/card-png.js';
import { isRetryableRenderError } from '../../render/render-pool.js';
import { GateFullError, rateLimited, type PublicGuards } from '../public-rate-limit.js';
import { USER_PAGE_CACHE_CONTROL } from './claims.js';
import { ifNoneMatchHits, parseEmbedQuery } from './embed.js';

/** Mount point of a published claimed report's card: under `/embed/` so it gets the image CSP and cross-origin CORP. */
export const USER_CARD_PREFIX = '/embed/u';

const SLUG = /^[A-Za-z0-9_-]{22}$/;
const NO_STORE = { 'Cache-Control': 'no-store' } as const;
/** Bumped when the card layout changes, so a cached PNG or a client ETag never outlives the drawing it named. */
const CARD_VERSION = 'lookup-card-1';

export interface UserCardRouteDeps {
  claims: ClaimStore;
  guards: PublicGuards;
  trustedProxies: readonly Cidr[];
  /** PNG renderer (the render pool in production; tests). Defaults to renderCardPng. */
  renderPng?: (svg: string, opts: Parameters<typeof renderCardPng>[1]) => Buffer | Promise<Buffer>;
}

/**
 * The card a published page's stored copy draws, or null when the slug is not live (malformed, unknown, unpublished,
 * an own-token copy, an operator takedown: the one `claims.published` read) or the stored copy is not a card's shape.
 * The link-preview meta uses the same function, so it never advertises an image that would answer 404.
 */
export function liveUserCard(claims: ClaimStore, slug: string): { data: LookupCardData; etag: string; generatedAt: string; period: string } | null {
  if (!SLUG.test(slug)) return null;
  const pub = claims.published(slug);
  if (pub === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(pub.payloadJson);
  } catch {
    return null;
  }
  const data = lookupCardData(parsed);
  if (data === null) return null;
  const p = parsed as { fetchedAt?: unknown; period?: { start?: unknown; endExclusive?: unknown } };
  const generatedAt = typeof p.fetchedAt === 'string' ? p.fetchedAt : '';
  const period = typeof p.period?.start === 'string' && typeof p.period.endExclusive === 'string' ? `${p.period.start}..${p.period.endExclusive}` : '';
  return { data, etag: pub.etag, generatedAt, period: period.replace(/[^\x20-\x7e]/g, '') };
}

/**
 * `/embed/u/:slug/card.svg` and `/embed/u/:slug/card.png`: the share card of a published claimed report, built from
 * its stored allow-listed copy (lookupCardData: no private count, no rank). The embed card's order and shape:
 * query validation (400), rate limit (429), the live read (one `404` body for every slug that is not live), then
 * the ETag (304), the PNG byte cache and the render gate (503 when full). The cache policy is the page's own
 * (`public, no-cache` with an ETag), so unpublish, account deletion and a takedown apply on the next request.
 */
export function userCardRoutes(deps: UserCardRouteDeps): Hono {
  const r = new Hono();
  const renderPng = deps.renderPng ?? renderCardPng;
  const handle = (ext: 'svg' | 'png') => async (c: Context) => {
    const q = parseEmbedQuery(c);
    if (q === undefined) return c.json({ error: 'invalid_query' }, 400, NO_STORE);
    const limited = rateLimited(c, deps.guards.embed, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const slug = c.req.param('slug') ?? '';
    const card = liveUserCard(deps.claims, slug);
    if (card === null) return c.json({ error: 'not_found' }, 404, NO_STORE);
    // Namespaced so it never meets an `/embed/:slug` key in the shared PNG cache; the stored copy's ETag changes
    // whenever the copy does.
    const etag = `"${createHash('sha256').update(`${CARD_VERSION}\0${ext}\0${q.size}\0${q.theme}\0${slug}\0${card.etag}`).digest('base64url').slice(0, 32)}"`;
    const headers = {
      'Cache-Control': USER_PAGE_CACHE_CONTROL,
      ETag: etag,
      'Content-Type': ext === 'svg' ? 'image/svg+xml; charset=utf-8' : 'image/png',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    };
    if (ifNoneMatchHits(c.req.header('if-none-match'), etag)) return c.body(null, 304, { 'Cache-Control': USER_PAGE_CACHE_CONTROL, ETag: etag });
    const svgOf = (size: ShareSize, theme: CardTheme) => renderLookupCardSvg(card.data, { size, theme });
    if (ext === 'svg') return c.body(svgOf(q.size, q.theme), 200, headers);
    let png = deps.guards.pngCache.get(etag);
    if (png === undefined) {
      try {
        png = await deps.guards.gate.run(() =>
          renderPng(svgOf(q.size, q.theme), { width: SHARE_SIZES[q.size].width, provenance: { generatedAt: card.generatedAt, period: card.period } }),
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
  return r;
}
