import { Hono, type Context } from 'hono';
import type { Cidr } from '../../client-ip.js';
import type { LookupService } from '../../lookup/types.js';
import type { ApiEnv } from '../env.js';
import { publicClientKey, rateLimited, type SlidingWindowLimiter } from '../public-rate-limit.js';

/** Requests per client address per minute, counted in memory before anything else. */
export const LOOKUP_LIMIT_PER_MIN = 10;
/** A fresh report may be kept by a shared cache (CDN) for ten minutes; browsers revalidate (ETag). */
export const LOOKUP_CACHE_CONTROL = 'public, max-age=0, s-maxage=600';

export interface LookupRouteDeps {
  /** One service per provider lane; `:provider` picks one, any other provider is 404. */
  services: readonly LookupService[];
  limiter: SlidingWindowLimiter;
  trustedProxies: readonly Cidr[];
}

const YEAR_RE = /^\d{4}$/;

function notFound(c: Context<ApiEnv>): Response {
  return c.json({ error: 'not_found' }, 404);
}

/**
 * `GET /api/lookup/:provider/:login?year=` (ODW_PUBLIC_LOOKUP=on): the public aggregate report of one account for one
 * year, without a session. The body is `{ stale, report }`, `report` the allow-listed LookupViewModel. Answers:
 * 200 (cached or fetched), 301 to the canonical (lower-case) login, 400 for a malformed login or year, 403
 * `challenge_required` / `challenge_failed`, 404 for an unknown login and for an account that opted out (the same
 * bytes), 422 for an organization, 429 and 503 with Retry-After. Only a fresh 200 is cacheable; everything else is
 * no-store (set by the API sub-application). Every answer is `X-Robots-Tag: noindex`. Nothing about the login is logged.
 */
export function lookupRoutes(deps: LookupRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  r.use('*', async (c, next) => {
    await next();
    c.res.headers.set('X-Robots-Tag', 'noindex');
  });

  r.get('/:provider/:login', async (c) => {
    const limited = rateLimited(c, deps.limiter, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const provider = c.req.param('provider');
    const service = deps.services.find((s) => s.provider === provider);
    if (service === undefined) return notFound(c);
    const raw = c.req.param('login');
    const login = service.canonicalLogin(raw);
    if (login === null) return c.json({ error: 'invalid_login' }, 400);
    const { min, max } = service.years();
    const yearParam = c.req.query('year');
    const year = yearParam === undefined ? max : YEAR_RE.test(yearParam) ? Number(yearParam) : Number.NaN;
    if (!Number.isInteger(year) || year < min || year > max) return c.json({ error: 'invalid_year' }, 400);
    if (raw !== login) {
      const query = yearParam === undefined ? '' : `?year=${year}`;
      return c.redirect(`/api/lookup/${encodeURIComponent(service.provider)}/${login}${query}`, 301);
    }

    const out = await service.lookup({ login, year, clientKey: publicClientKey(c, deps.trustedProxies), challenge: c.req.header('x-turnstile-token') });
    switch (out.kind) {
      case 'ok': {
        if (!out.stale) c.set('cacheControl', LOOKUP_CACHE_CONTROL);
        c.header('ETag', out.etag);
        if (c.req.header('if-none-match') === out.etag) return c.body(null, 304);
        return c.body(`{"stale":${out.stale ? 'true' : 'false'},"report":${out.payloadJson}}`, 200, { 'Content-Type': 'application/json; charset=UTF-8' });
      }
      case 'not_found':
        return notFound(c);
      case 'organization':
        return c.json({ error: 'organization' }, 422);
      case 'challenge_required':
      case 'challenge_failed':
        return c.json({ error: out.kind }, 403);
      case 'rate_limited':
        return c.json({ error: 'too_many_requests' }, 429, { 'Retry-After': String(out.retryAfterSeconds) });
      case 'unavailable':
        return c.json({ error: 'unavailable' }, 503, { 'Retry-After': String(out.retryAfterSeconds) });
    }
  });

  r.all('*', notFound);
  return r;
}
