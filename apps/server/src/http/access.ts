import type { Hono, MiddlewareHandler } from 'hono';
import type { AuthSession } from '../auth.js';
import type { ApiEnv } from './env.js';

/**
 * Route access (P1.5): every API route is owner-only unless it is listed here. The lists hold the route templates as
 * Hono registers them (method, full path), so the route-enumeration test (access.test.ts) can compare them with
 * `app.routes` exactly. Adding a public route means adding it here, where review sees it.
 *
 * Routes reachable without a session and by a signed-in `user`:
 * - the API middleware and the API catch-all (`ALL /api/*`, answers 404),
 * - the Better Auth endpoints, behind their own inner allow-list (`AUTH_ALLOWED_ROUTES`: get-session, email sign-in,
 *   passkey sign-in, sign-out; every other auth path answers 404),
 * - setup status and the setup-token admin creation (409 once any account exists),
 * - the published public share and its catch-all.
 */
export const PUBLIC_API_ROUTES: readonly string[] = [
  'ALL /api/*',
  'GET /api/auth/*',
  'POST /api/auth/*',
  'GET /api/setup/status',
  'POST /api/setup/admin',
  'GET /api/public/:slug',
  'ALL /api/public/*',
];

/**
 * Routes of the public username lookup, registered only with ODW_PUBLIC_LOOKUP=on (off: none of them exists and the
 * paths answer the API catch-all's 404). No session is read; the answer is the allow-listed lookup view model.
 */
export const LOOKUP_API_ROUTES: readonly string[] = ['GET /api/lookup/:provider/:login', 'ALL /api/lookup/*'];

/**
 * Public routes of a published claimed report (P2), registered only with both OAuth sign-in and the public lookup
 * configured: the allow-listed lookup view model a user chose to publish, no session read, one 404 for every slug
 * that is not live.
 */
export const USER_PAGE_API_ROUTES: readonly string[] = ['GET /api/u/:slug', 'ALL /api/u/*'];

/**
 * The HTML of a published claimed report (`/u/:slug`), registered with the same two flags: the SPA page with
 * text-only link-preview meta for a live slug (rate limited like `/api/u/*`), a 404 with generic meta otherwise.
 * Without them `/u/:slug` is an ordinary client route of the SPA fallback.
 */
export const USER_PAGE_HTML_ROUTES: readonly string[] = ['GET /u/:slug', 'HEAD /u/:slug'];

/**
 * The share card of a published claimed report, registered with the same two flags, under `/embed/` (image-only CSP,
 * cross-origin resource policy): the one live read of `/api/u/:slug`, an allow-listed card, `public, no-cache` with an
 * ETag. Without the flags these paths fall to the `/embed/*` catch-all `404`.
 */
export const USER_CARD_ROUTES: readonly string[] = ['GET /embed/u/:slug/card.svg', 'HEAD /embed/u/:slug/card.svg', 'GET /embed/u/:slug/card.png', 'HEAD /embed/u/:slug/card.png'];

/**
 * Signed-in routes of a public user's claimed report (P2), registered only with both OAuth sign-in and the public
 * lookup configured. Any signed-in account may call them; each handler reads and writes only the session user's
 * own rows, and the claimed subject is the session user's own sign-in account (no identifier in the request).
 */
export const CLAIM_API_ROUTES: readonly string[] = [
  'GET /api/me/claim',
  'GET /api/me/report/:year',
  'POST /api/me/claim',
  'POST /api/me/unclaim',
  'POST /api/me/report/:year/refresh',
  'POST /api/me/report/:year/publish',
  'POST /api/me/report/:year/unpublish',
  'POST /api/me/lookup-block',
  'POST /api/me/lookup-unblock',
];

/**
 * Signed-in routes of an own-token-only lane (P4, ODW_BITBUCKET_LOOKUP=on), registered with the claim routes only
 * when such a lane is on: start the background generation of the session user's own report (202 with a job id) and
 * read that job. A job is readable only by the user who started it.
 */
export const OWN_REPORT_JOB_ROUTES: readonly string[] = ['POST /api/me/report/:year/generate', 'GET /api/me/report-jobs/:jobId'];

/**
 * Non-API routes, all public: app middleware and catch-all, the health check, embeddable cards, public page HTML, the
 * analytics beacon (`POST /_e`: 404 with ODW_ANALYTICS_SINK=off, otherwise an allow-listed event name in, nothing out)
 * and the SPA (static assets and index.html). None of them reads owner data except a published page's allow-listed
 * share.
 */
export const PUBLIC_APP_ROUTES: readonly string[] = [
  'ALL /*',
  'GET /healthz',
  'GET /embed/:slug/card.svg',
  'HEAD /embed/:slug/card.svg',
  'GET /embed/:slug/card.png',
  'HEAD /embed/:slug/card.png',
  'ALL /embed/*',
  'GET /p/:slug',
  'HEAD /p/:slug',
  'POST /_e',
  'GET /*',
  'HEAD /*',
];

type Lookup = (headers: Headers) => Promise<AuthSession | null>;

/**
 * The owner guard: 401 without a session, 403 for a session whose role is not `owner`. The session is looked up once
 * per request and kept in the context, so a route with several guarded handlers does not read it again.
 */
export function ownerGuard(getSession: Lookup): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    let session = c.get('session') as AuthSession | undefined;
    if (session === undefined) {
      const found = await getSession(c.req.raw.headers);
      if (!found) return c.json({ error: 'unauthorized' }, 401);
      c.set('session', found);
      session = found;
    }
    if (session.user.role !== 'owner') return c.json({ error: 'forbidden' }, 403);
    return next();
  };
}

/**
 * Like {@link ownerGuard} without the role check: any signed-in user (401 without a session). Only for routes scoped
 * to the session's own user id (/api/me, P1.5-e).
 */
export function signedInGuard(getSession: Lookup): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (c.get('session') === undefined) {
      const found = await getSession(c.req.raw.headers);
      if (!found) return c.json({ error: 'unauthorized' }, 401);
      c.set('session', found);
    }
    return next();
  };
}

/** Role check only, for handlers already behind {@link ownerGuard} (defence in depth on writes). */
export const requireOwnerRole: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if ((c.get('session') as AuthSession | undefined)?.user.role !== 'owner') return c.json({ error: 'forbidden' }, 403);
  return next();
};

/**
 * Mounts every route of `owner` on `parent` with `guard` in front of each handler (default deny): no handler or
 * middleware of `owner` runs before the guard. Unlike a `parent.use('*', guard)`, a path no route matches still
 * reaches the parent's 404 catch-all. Equivalent to `parent.route('/', owner)` for sub-apps without their own
 * `onError` (none have one; errors reach the application's handler).
 */
export function mountGuarded(parent: Hono<ApiEnv>, owner: Hono<ApiEnv>, guard: MiddlewareHandler<ApiEnv>): void {
  for (const r of owner.routes) parent.on(r.method, r.path, guard, r.handler as MiddlewareHandler<ApiEnv>);
}
