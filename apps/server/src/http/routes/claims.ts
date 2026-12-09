// A public user's claimed lookup report (P2): claim, refresh with their own read-only token, publish/unpublish, and
// the self opt-out from the public lookup. No route takes an account, user or subject identifier: the subject is the
// session user's own sign-in `account` row of the lookup provider, read on the server, and every statement is keyed
// by the session's user id. The only path parameter is the report year. Bodies must be the empty JSON object.
import { randomBytes } from 'node:crypto';
import { type ClaimStore, type ClaimSubject, type DatabaseHandle, type LookupStore } from '@odw/db';
import { Hono, type Context } from 'hono';
import type { Cidr } from '../../client-ip.js';
import type { Logger } from '../../logger.js';
import type { LookupService } from '../../lookup/types.js';
import type { ApiEnv } from '../env.js';
import { rateLimited, type SlidingWindowLimiter } from '../public-rate-limit.js';
import { readBoundedJsonObject } from '../reauth.js';

/** Revalidated on every view, so an unpublished page is gone at once from any cache that honours HTTP. */
export const USER_PAGE_CACHE_CONTROL = 'public, no-cache';
const SLUG = /^[A-Za-z0-9_-]{22}$/;
const EMPTY_BODY_MAX_BYTES = 64;

export interface ClaimRouteDeps {
  handle: DatabaseHandle;
  claims: ClaimStore;
  lookupStore: LookupStore;
  lookup: Pick<LookupService, 'provider' | 'instance' | 'years' | 'fetchOwn'>;
  /** The session user's own sealed sign-in access token for `providerId`, opened server-side; null when none. */
  readOwnToken: ((userId: string, providerId: string) => string | null) | undefined;
  logger: Logger;
  now: () => Date;
}

/** The lookup subject that is `userId`'s own sign-in account of the lookup provider, or null (not linked). */
export function ownSubject(handle: DatabaseHandle, lookup: Pick<LookupService, 'provider' | 'instance'>, userId: string): ClaimSubject | null {
  const row = handle.sqlite.prepare('SELECT account_id AS accountId FROM account WHERE user_id = ? AND provider_id = ?').get(userId, lookup.provider) as
    | { accountId: string }
    | undefined;
  // Lookup subjects are keyed by the provider's numeric account id, which is what the sign-in stores.
  if (row === undefined || !/^\d{1,20}$/.test(row.accountId)) return null;
  return { provider: lookup.provider, instance: lookup.instance, externalId: row.accountId };
}

async function emptyBody(c: Context<ApiEnv>): Promise<boolean> {
  const read = await readBoundedJsonObject(c, EMPTY_BODY_MAX_BYTES);
  return 'value' in read && Object.keys(read.value).length === 0;
}

function parseYear(raw: string | undefined, years: { min: number; max: number }): number | null {
  if (raw === undefined || !/^\d{4}$/.test(raw)) return null;
  const y = Number(raw);
  return y >= years.min && y <= years.max ? y : null;
}

/** The view of one claimed report for its owner: the stored view model plus where it came from and its page. */
function reportView(r: { year: number; source: string; fetchedAt: string; slug: string | null; publishedAt: string | null }) {
  return { year: r.year, source: r.source, fetchedAt: r.fetchedAt, publication: r.slug === null ? null : { slug: r.slug, path: `/u/${r.slug}`, publishedAt: r.publishedAt } };
}

/** Signed-in routes under `/me` (mounted behind the signed-in guard). */
export function claimRoutes(deps: ClaimRouteDeps): Hono<ApiEnv> {
  const { handle, claims, lookup, logger } = deps;
  const r = new Hono<ApiEnv>();
  const userId = (c: Context<ApiEnv>) => c.get('session').user.id;
  const badBody = (c: Context<ApiEnv>) => c.json({ error: 'invalid_body' }, 400);

  r.get('/me/claim', (c) => {
    const id = userId(c);
    const subject = ownSubject(handle, lookup, id);
    const claim = claims.get(id);
    return c.json({
      linked: subject !== null,
      claim: claim === null ? null : { login: claim.login, createdAt: claim.createdAt },
      reports: claim === null ? [] : claims.reports(id).map(reportView),
      lookupBlock: subject === null ? null : claims.blockState(subject),
      years: lookup.years(),
    });
  });

  r.get('/me/report/:year', (c) => {
    const year = parseYear(c.req.param('year'), lookup.years());
    const report = year === null ? null : claims.report(userId(c), year);
    if (report === null) return c.json({ error: 'not_found' }, 404);
    return c.json({ ...reportView(report), report: JSON.parse(report.payloadJson) as unknown });
  });

  r.post('/me/claim', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const id = userId(c);
    const subject = ownSubject(handle, lookup, id);
    if (subject === null) return c.json({ error: 'no_linked_account' }, 409);
    const out = claims.claim(id, subject, deps.now().toISOString());
    switch (out.kind) {
      case 'claimed':
        logger.info({ event: 'lookup.claimed', copied: out.copied }, 'lookup report claimed');
        return c.json({ claimed: true, copied: out.copied });
      case 'no_report':
        return c.json({ error: 'no_report' }, 404);
      case 'taken':
      case 'other_subject':
        return c.json({ error: 'claim_conflict' }, 409);
    }
  });

  r.post('/me/unclaim', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    return c.json({ unclaimed: claims.unclaim(userId(c)) });
  });

  r.post('/me/report/:year/refresh', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const year = parseYear(c.req.param('year'), lookup.years());
    if (year === null) return c.json({ error: 'not_found' }, 404);
    const id = userId(c);
    const claim = claims.get(id);
    const subject = ownSubject(handle, lookup, id);
    // The claim must still be the user's own sign-in account (a claim never outlives the account row it came from).
    if (claim === null || subject === null || claim.externalId !== subject.externalId) return c.json({ error: 'not_claimed' }, 404);
    // An operator or subject-request block takes the account's pages down; nothing new is fetched for it either.
    if (claims.claimBlocked(id)) return c.json({ error: 'operator_block' }, 403);
    const token = deps.readOwnToken?.(id, lookup.provider) ?? null;
    if (token === null) return c.json({ error: 'sign_in_again' }, 409);
    const out = await lookup.fetchOwn({ token, login: claim.login, year, externalId: claim.externalId });
    switch (out.kind) {
      case 'ok': {
        const now = deps.now().toISOString();
        claims.putOwnReport(id, { year, login: out.login, payloadJson: out.payloadJson, etag: out.etag, fetchedAt: out.fetchedAt }, now);
        const stored = claims.report(id, year)!;
        return c.json({ ...reportView(stored), report: JSON.parse(stored.payloadJson) as unknown });
      }
      case 'mismatch':
        return c.json({ error: 'account_changed' }, 409);
      case 'rate_limited':
        c.header('Retry-After', String(out.retryAfterSeconds));
        return c.json({ error: 'rate_limited', retryAfterSeconds: out.retryAfterSeconds }, 429);
      case 'refused':
        return c.json({ error: 'sign_in_again' }, 409);
      case 'unavailable':
        return c.json({ error: 'unavailable' }, 503);
    }
  });

  r.post('/me/report/:year/publish', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const year = parseYear(c.req.param('year'), lookup.years());
    const out = year === null ? 'not_found' : claims.publish(userId(c), year, randomBytes(16).toString('base64url'), deps.now().toISOString());
    if (out === 'not_found') return c.json({ error: 'not_found' }, 404);
    // A copy fetched with the user's own token is never published (claims.ts `publish`).
    if (out === 'own_token') return c.json({ error: 'own_token_report' }, 409);
    if (out === 'subject_blocked') return c.json({ error: 'operator_block' }, 403);
    return c.json({ slug: out.slug, path: `/u/${out.slug}` });
  });

  r.post('/me/report/:year/unpublish', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const year = parseYear(c.req.param('year'), lookup.years());
    if (year === null || claims.report(userId(c), year) === null) return c.json({ error: 'not_found' }, 404);
    return c.json({ unpublished: claims.unpublish(userId(c), year, deps.now().toISOString()) });
  });

  r.post('/me/lookup-block', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const subject = ownSubject(handle, lookup, userId(c));
    if (subject === null) return c.json({ error: 'no_linked_account' }, 409);
    // Same effect as an operator block (cached public data deleted, same answer as an unknown login), but liftable by
    // the account holder. An existing block of another reason is kept as it is.
    deps.lookupStore.block(subject, subject.externalId, 'self', deps.now().toISOString());
    return c.json({ lookupBlock: claims.blockState(subject) });
  });

  r.post('/me/lookup-unblock', async (c) => {
    if (!(await emptyBody(c))) return badBody(c);
    const subject = ownSubject(handle, lookup, userId(c));
    if (subject === null) return c.json({ error: 'no_linked_account' }, 409);
    const out = claims.selfUnblock(subject);
    if (out === 'not_self') return c.json({ error: 'operator_block' }, 403);
    return c.json({ lookupBlock: null });
  });

  return r;
}

/**
 * Text-only link-preview meta of a published claimed report: allow-listed fields of the stored view model (login,
 * year, the provider's public contribution total) and fixed templates. No image: a claimed report has no share card.
 */
export function userPageMeta(payloadJson: string): { title: string; description: string } {
  let vm: unknown;
  try {
    vm = JSON.parse(payloadJson);
  } catch {
    vm = null;
  }
  const v = vm as { account?: { login?: unknown }; year?: unknown; providerName?: unknown; period?: { complete?: unknown }; contributions?: { total?: unknown; label?: unknown } } | null;
  const login = v?.account?.login;
  const year = v?.year;
  const total = v?.contributions?.total;
  const label = v?.contributions?.label;
  const provider = v?.providerName;
  if (typeof login !== 'string' || typeof year !== 'number' || typeof provider !== 'string') {
    return { title: 'Published report · Open Developer Wrapped', description: 'A fast report from public totals, published from Open Developer Wrapped.' };
  }
  const title = `${login} · ${year} · Open Developer Wrapped`;
  const soFar = v?.period?.complete === false ? ' so far' : '';
  const description =
    typeof total === 'number' && Number.isInteger(total) && typeof label === 'string'
      ? `${total.toLocaleString('en-US')} ${label} in ${year}${soFar}, from what ${provider} shows publicly. Published from Open Developer Wrapped.`
      : `A fast report of ${year} from what ${provider} shows publicly. Published from Open Developer Wrapped.`;
  return { title, description };
}

/** `GET /api/u/:slug`: a published claimed report, the stored allow-listed view model only; one 404 for the rest. */
export function userPageRoutes(deps: { claims: ClaimStore; limiter: SlidingWindowLimiter; trustedProxies: readonly Cidr[] }): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/:slug', (c) => {
    const limited = rateLimited(c, deps.limiter, deps.trustedProxies);
    if (limited !== undefined) return limited;
    const slug = c.req.param('slug');
    const pub = SLUG.test(slug) ? deps.claims.published(slug) : null;
    if (pub === null) return c.json({ error: 'not_found' }, 404);
    c.set('cacheControl', USER_PAGE_CACHE_CONTROL);
    c.header('ETag', pub.etag);
    c.header('X-Robots-Tag', 'noindex');
    if (c.req.header('if-none-match') === pub.etag) return c.body(null, 304);
    return c.body(pub.payloadJson, 200, { 'Content-Type': 'application/json; charset=utf-8' });
  });
  r.all('*', (c) => c.json({ error: 'not_found' }, 404));
  return r;
}
