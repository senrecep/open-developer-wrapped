import type { DatabaseHandle } from '@odw/db';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type { OdwAuth } from './auth.js';
import { parseCidrList } from './client-ip.js';
import type { ServerConfig } from './config.js';
import { createApi, healthHandler, type KeyInfo, type LifecycleDeps, type P2Deps } from './http/api.js';
import { csrfGuard, hostGuard, securityHeaders } from './http/security.js';
import { mountSpa } from './http/spa.js';
import type { Logger } from './logger.js';
import type { SetupToken } from './setup-token.js';

export type { KeyInfo, P2Deps } from './http/api.js';

export interface AppDeps {
  config: Pick<ServerConfig, 'publicOrigin' | 'secure' | 'allowedHosts' | 'webDist'> & Partial<Pick<ServerConfig, 'trustedProxies'>>;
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
}

/**
 * Builds the ODW Hono application (pure: no listening socket, no process state). Order: security headers wrap
 * everything, then request logging, the Host allow-list, the CSRF Origin check, `/healthz`, `/api/*` and the SPA.
 */
export function createApp(deps: AppDeps): Hono {
  const { config, logger } = deps;
  const app = new Hono();

  app.use('*', securityHeaders({ secure: config.secure }));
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
  app.route(
    '/api',
    createApi({
      ...deps,
      trustedProxies: parseCidrList((config.trustedProxies ?? []).join(',')),
      lifecycle: { ...deps.lifecycle, secureCookies: config.secure },
    }),
  );
  mountSpa(app, config.webDist);
  app.all('*', (c) => c.json({ error: 'not_found' }, 404));

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    logger.error({ err, req: { method: c.req.method, route: routePath(c) } }, 'unhandled error');
    return c.json({ error: 'internal' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  return app;
}
