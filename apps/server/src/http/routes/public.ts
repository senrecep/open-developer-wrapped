import type { OdwDatabase } from '@odw/db';
import { CARD_THEMES, type CardTheme, type ShareSize, type ShareViewModel } from '@odw/reports';
import { Hono } from 'hono';
import type { Cidr } from '../../client-ip.js';
import { PUBLIC_SIZES, publicUrls, readPublicShare, type PublicShareCache } from '../../read-model/public.js';
import type { ShareReadDeps } from '../../read-model/share.js';
import type { ApiEnv } from '../env.js';
import { rateLimited, type SlidingWindowLimiter } from '../public-rate-limit.js';

export interface PublicRouteDeps extends ShareReadDeps {
  db: OdwDatabase;
  now: () => Date;
  publicOrigin: string;
  limiter: SlidingWindowLimiter;
  /** Shared memo of recomputed shares (PublicGuards.shareCache). */
  shareCache?: PublicShareCache;
  trustedProxies: readonly Cidr[];
}

/** apps/web/src/api-client/public.ts PublicPageResponse. */
export interface PublicPageResponse {
  slug: string;
  publishedAt: string;
  share: ShareViewModel;
  themes: CardTheme[];
  cards: { size: ShareSize; svg: string; png: string }[];
}

/**
 * `/api/public/:slug` (report §11.5): the published share of a live publication, without a session. The body is the
 * allow-list share view model plus the public card URLs; nothing else. A malformed, unknown, revoked or stale slug is
 * the same `404 {error:'not_found'}`. Rate limited per client address (60/min); every answer is no-store (set by the
 * API sub-application), and nothing about the slug is logged.
 */
export function publicRoutes(deps: PublicRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const readDeps: ShareReadDeps = {
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  };

  r.get('/:slug', (c) => {
    const limited = rateLimited(c, deps.limiter, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const read = readPublicShare(deps.db, c.req.param('slug'), deps.now(), readDeps, deps.shareCache);
    if (read.status !== 'ok') return c.json({ error: 'not_found' }, 404);
    const { publication, share } = read.value;
    const urls = publicUrls(deps.publicOrigin, publication.slug);
    const body: PublicPageResponse = {
      slug: publication.slug,
      publishedAt: publication.createdAt,
      share,
      themes: [...CARD_THEMES],
      cards: PUBLIC_SIZES.map((size) => ({ size, svg: urls.svg(size), png: urls.png(size) })),
    };
    return c.json(body);
  });

  r.all('*', (c) => c.json({ error: 'not_found' }, 404));
  return r;
}
