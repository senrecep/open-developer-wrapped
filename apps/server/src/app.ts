import { createClaimStore, type DatabaseHandle } from '@odw/db';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type { AnalyticsForwarder } from './analytics/events.js';
import { AuditUnavailableError, auditUnavailableResponse, type AuditLog } from './audit/audit-log.js';
import type { OdwAuth } from './auth.js';
import { parseCidrList } from './client-ip.js';
import { isSqliteBusy } from './db-busy.js';
import type { LookupContact, ServerConfig } from './config.js';
import { createApi, healthHandler, type KeyInfo, type LifecycleDeps, type P2Deps } from './http/api.js';
import type { ReportJobs } from './http/report-jobs.js';
import { csrfGuard, hostGuard, securityHeaders } from './http/security.js';
import { createPublicGuards, rateLimited } from './http/public-rate-limit.js';
import { beaconHandler } from './http/routes/beacon.js';
import { userPageMeta, type ReadOwnToken } from './http/routes/claims.js';
import { liveUserCard, USER_CARD_PREFIX, userCardRoutes } from './http/routes/user-card.js';
import { embedRoutes } from './http/routes/embed.js';
import { mountSpa, USER_PAGE_PREFIX } from './http/spa.js';
import { publicPageMeta, publicUrls, readPublicShare } from './read-model/public.js';
import type { Logger } from './logger.js';
import { lookupLanes, type LookupLanes, type LookupService } from './lookup/types.js';
import { providerDisplayLabel } from './providers.js';
import type { SetupToken } from './setup-token.js';

export type { KeyInfo, P2Deps } from './http/api.js';

export interface AppDeps {
  /** Card PNG renderer for the share download and the embeds (ODW_RENDER_WORKERS > 0: the worker pool). Default inline. */
  renderPng?: (svg: string, opts: { width: number; provenance: { generatedAt: string; period: string } }) => Buffer | Promise<Buffer>;
  config: Pick<ServerConfig, 'publicOrigin' | 'secure' | 'allowedHosts' | 'webDist'> & Partial<Pick<ServerConfig, 'trustedProxies' | 'capabilities' | 'privacyHtml'>>;
  handle: DatabaseHandle;
  auth: OdwAuth;
  /** keyId, source and path of the active master key. The key itself never reaches the HTTP layer. */
  keyInfo: KeyInfo;
  setupToken: SetupToken;
  logger: Logger;
  /** Clock for the login throttle (tests). Defaults to Date.now. */
  clock?: () => number;
  /** Provider connections, sync engine and identity review. */
  p2: P2Deps;
  /** Export, delete everything and backups (report §11.6); cookie security follows `config.secure`. */
  lifecycle?: Omit<LifecycleDeps, 'secureCookies'>;
  /** Audit log (plan §11). Defaults to one with random hash keys (tests); bootstrap passes the keyed one. */
  audit?: AuditLog;
  /**
   * Analytics forwarder (plan §14), present only with ODW_ANALYTICS_SINK other than off. Absent: `/_e` answers 404 and
   * the served HTML carries no analytics marker.
   */
  analytics?: AnalyticsForwarder;
  /**
   * Public username lookup (ODW_PUBLIC_LOOKUP=on). Absent (the default): no lookup route, no lookup marker in the HTML
   * and the v1.2.5 Content-Security-Policy. One service per provider lane (the first is the default lane).
   */
  lookup?: LookupLanes;
  /**
   * Own-token-only lanes (P4, ODW_BITBUCKET_LOOKUP=on), used only beside `lookup`: never a lookup route or marker
   * entry; the signed-in user's own report is generated in the background (access.ts OWN_REPORT_JOB_ROUTES).
   */
  ownLookup?: readonly LookupService[];
  /**
   * ODW_OPERATOR_CONTACT / ODW_PRIVACY_URL, used only beside `lookup`: carried in the lookup marker for the erasure page
   * (/privacy/erasure). Absent (the default): the marker is exactly as before.
   */
  lookupPrivacy?: { operatorContact?: LookupContact; privacyUrl?: string };
  /** Job store of the own-lane generation (tests); a new one by default. */
  reportJobs?: ReportJobs;
  /**
   * Reads a public user's own sealed sign-in access token for a provider (connections/login-tokens.ts), for the P2
   * refresh of their claimed report. Server-side only: the token goes to the provider request and nowhere else.
   */
  readOwnToken?: ReadOwnToken;
}

/**
 * Builds the ODW Hono application (pure: no listening socket, no process state). Order: security headers wrap
 * everything, then request logging, the Host allow-list, the CSRF Origin check, `/healthz`, `/api/*`, the public
 * card embeds (`/embed/*`), the analytics beacon (`/_e`, 404 unless a sink is configured) and the SPA (with
 * link-preview meta on `/p/:slug`).
 */
export function createApp(deps: AppDeps): Hono {
  const { config, logger } = deps;
  const app = new Hono();

  const lanes = lookupLanes(deps.lookup);
  const firstLane = lanes[0];
  const turnstile = lanes.some((l) => l.turnstileSiteKey !== null);
  app.use('*', securityHeaders({ secure: config.secure, ...(turnstile ? { turnstile } : {}), ...(config.privacyHtml !== undefined ? { privacyPage: true } : {}) }));
  app.use('*', async (c, next) => {
    const start = performance.now();
    await next();
    const status = c.res.status;
    // The matched route template (`/api/connections/:id`), never the concrete path: ids and query values stay out.
    const entry = { req: { method: c.req.method, route: routePath(c), status, ms: Math.round(performance.now() - start) } };
    if (status >= 500) logger.warn(entry, 'request failed');
    else logger.debug(entry, 'request');
  });
  app.use('*', hostGuard(config.allowedHosts));
  app.use('*', csrfGuard(config.publicOrigin));

  app.get('/healthz', healthHandler(deps.handle));
  // Already validated by loadConfig; absent means trust nothing.
  const trustedProxies = parseCidrList((config.trustedProxies ?? []).join(','));
  const read = deps.p2.read ?? {};
  const now = read.now ?? (() => new Date());
  const shareDeps = {
    ...(deps.renderPng !== undefined ? { renderPng: deps.renderPng } : {}),
    ...(read.buildWrapped !== undefined ? { build: read.buildWrapped } : {}),
    ...(read.wrappedDigest !== undefined ? { digest: read.wrappedDigest } : {}),
  };
  // Public pages (§11.5): one set of rate limits, render gate and PNG cache per application.
  const publicGuards = createPublicGuards(deps.clock ?? Date.now);
  app.route(
    '/api',
    createApi({
      ...deps,
      trustedProxies,
      publicOrigin: config.publicOrigin,
      publicGuards,
      lifecycle: { ...deps.lifecycle, secureCookies: config.secure },
      busyIs503: (config.capabilities?.processRole ?? 'all') !== 'all',
      ...(config.capabilities !== undefined ? { auditEnabled: config.capabilities.audit } : {}),
      auditRawIp: config.capabilities?.auditRawIp === true,
      analyticsEnabled: deps.analytics !== undefined,
    }),
  );
  // Claimed reports (P2) only with OAuth sign-in and the public lookup, so the flags-off route table is unchanged.
  const claims = deps.auth.socialProviderIds.length > 0 && firstLane !== undefined ? createClaimStore(deps.handle.sqlite) : undefined;
  // A published claimed report's card, before `/embed` (whose catch-all answers 404 for anything it does not serve).
  if (claims !== undefined) {
    app.route(
      USER_CARD_PREFIX,
      userCardRoutes({ claims, guards: publicGuards, trustedProxies, ...(deps.renderPng !== undefined ? { renderPng: deps.renderPng } : {}) }),
    );
  }
  app.route('/embed', embedRoutes({ db: deps.handle.db, now, guards: publicGuards, trustedProxies, ...shareDeps }));
  // The page HTML reads the share for its link-preview meta: it counts against the public API budget.
  app.on(['GET', 'HEAD'], '/p/:slug', async (c, next) => rateLimited(c, publicGuards.api, trustedProxies) ?? next());
  // A published claimed report's HTML reads the stored copy for its meta: the same budget as `/api/u/*`.
  if (claims !== undefined) app.on(['GET', 'HEAD'], `${USER_PAGE_PREFIX}:slug`, async (c, next) => rateLimited(c, publicGuards.api, trustedProxies) ?? next());
  app.post('/_e', beaconHandler({ forwarder: deps.analytics, trustedProxies, ...(deps.clock !== undefined ? { clock: deps.clock } : {}) }));
  mountSpa(app, config.webDist, {
    ...(config.privacyHtml !== undefined ? { privacyHtml: config.privacyHtml } : {}),
    analytics: deps.analytics !== undefined,
    ...(firstLane !== undefined
      ? {
          lookup: {
            turnstileSiteKey: firstLane.turnstileSiteKey,
            providers: lanes.map((l) => l.provider),
            isReportPath: (provider: string, login: string) => lanes.some((l) => l.provider === provider && l.canonicalLogin(login) !== null),
            ...(deps.lookupPrivacy?.operatorContact !== undefined ? { operatorContact: deps.lookupPrivacy.operatorContact } : {}),
            ...(deps.lookupPrivacy?.privacyUrl !== undefined ? { privacyUrl: deps.lookupPrivacy.privacyUrl } : {}),
          },
        }
      : {}),
    ...(deps.auth.socialProviderIds.length > 0
      ? { signIn: { providers: deps.auth.socialProviderIds.map((id) => ({ id, name: providerDisplayLabel(id) })), claims: firstLane !== undefined } }
      : {}),
    publicPageMeta: (slug) => {
      const pub = readPublicShare(deps.handle.db, slug, now(), shareDeps, publicGuards.shareCache);
      if (pub.status !== 'ok') return undefined;
      const urls = publicUrls(config.publicOrigin, pub.value.publication.slug);
      return { ...publicPageMeta(pub.value.share), url: urls.page, image: urls.png('landscape') };
    },
    ...(claims !== undefined
      ? {
          userPageMeta: (slug: string) => {
            // The same read as `/api/u/:slug`: unpublished, own-token copies and taken-down accounts are not live.
            const pub = /^[A-Za-z0-9_-]{22}$/.test(slug) ? claims.published(slug) : null;
            if (pub === null) return undefined;
            const meta = { ...userPageMeta(pub.payloadJson), url: new URL(`${USER_PAGE_PREFIX}${slug}`, config.publicOrigin).toString() };
            // The card image only when the card route would serve it (the same live read and allow-list).
            if (liveUserCard(claims, slug) === null) return meta;
            return { ...meta, image: new URL(`${USER_CARD_PREFIX}/${slug}/card.png`, config.publicOrigin).toString() };
          },
        }
      : {}),
  });
  app.all('*', (c) => c.json({ error: 'not_found' }, 404));

  // Process role `web` (P1.5) shares the database with a worker process and waits only briefly for its write lock;
  // a write that still finds the database busy answers 503 with Retry-After instead of failing as an internal error.
  // Role `all` keeps the v1.2.5 behaviour.
  const busyIs503 = (deps.config.capabilities?.processRole ?? 'all') !== 'all';
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    // Fail-closed audit (plan §11): a service that could not write its audit row did nothing; the client may retry.
    if (err instanceof AuditUnavailableError) return auditUnavailableResponse(c);
    if (busyIs503 && isSqliteBusy(err)) {
      logger.warn({ event: 'db.busy', req: { method: c.req.method, route: routePath(c) } }, 'database busy; the client was asked to retry');
      c.header('Retry-After', String(BUSY_RETRY_AFTER_S));
      return c.json({ error: 'busy' }, 503);
    }
    logger.error({ err, req: { method: c.req.method, route: routePath(c) } }, 'unhandled error');
    return c.json({ error: 'internal' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  return app;
}

/** Seconds a client waits before retrying a write the database was too busy for. */
export const BUSY_RETRY_AFTER_S = 2;

export { isSqliteBusy };
