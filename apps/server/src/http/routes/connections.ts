import { AuditUnavailableError } from '../../audit/audit-log.js';
import { Hono } from 'hono';
import { ConnectionError, type DisconnectMode } from '../../connections/ports.js';
import type { ConnectionsService } from '../../connections/service.js';
import type { Logger } from '../../logger.js';
import type { ApiEnv } from '../env.js';
import { isSameOriginNavigation } from '../security.js';
import { handle, jsonBody } from './errors.js';

const DATA_MODES: Readonly<Record<string, DisconnectMode>> = { keep: 'keep_data', delete: 'delete_data' };

/** Where the browser lands after the OAuth web flow (the SPA's connections screen). */
const RETURN_PATH = '/connections';
const returnUrl = (key: 'connected' | 'error', value: string) => `${RETURN_PATH}?${key}=${encodeURIComponent(value)}`;

/** `/api/connections/*`: token, device and web connect; rename; disconnect; manual sync; coverage; opt-ins. */
export function connectionRoutes(service: ConnectionsService, logger: Logger): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const signalOf = (c: { req: { raw: Request } }) => c.req.raw.signal;

  r.get('/', (c) => c.json({ connections: service.list() }));

  r.post('/token', (c) =>
    handle(c, async () => {
      const connection = await service.connectWithToken(await jsonBody(c), signalOf(c));
      return c.json({ connection }, 201);
    }),
  );

  r.post('/device/start', (c) =>
    handle(c, async () => c.json(await service.startDevice(await jsonBody(c), c.get('session').user.id, signalOf(c)))),
  );

  r.post('/device/poll', (c) =>
    handle(c, async () => c.json(await service.pollDevice(await jsonBody(c), c.get('session').user.id, signalOf(c)))),
  );

  // The web flow is browser navigation: failures come back as a redirect with an error code, never as JSON.
  r.get('/oauth/callback', async (c) => {
    const q = (k: string) => c.req.query(k);
    try {
      const conn = await service.completeWeb({ code: q('code'), state: q('state'), error: q('error') }, c.get('session').user.id, signalOf(c));
      return c.redirect(returnUrl('connected', conn.id), 302);
    } catch (err) {
      if (err instanceof ConnectionError) return c.redirect(returnUrl('error', err.code), 302);
      // Fail-closed audit: nothing was stored; the user can start the flow again.
      if (err instanceof AuditUnavailableError) return c.redirect(returnUrl('error', 'audit_unavailable'), 302);
      logger.error({ event: 'connection.oauth_callback_failed', err }, 'OAuth callback failed');
      return c.redirect(returnUrl('error', 'oauth_failed'), 302);
    }
  });

  // Starting a flow mints state the callback accepts, so only a navigation from ODW itself may start one. The
  // callback stays unguarded: the provider's redirect back is always cross-site.
  r.get('/oauth/:provider/start', async (c) => {
    if (!isSameOriginNavigation((name) => c.req.header(name), service.publicOrigin)) {
      logger.warn({ event: 'connection.oauth_start_refused' }, 'OAuth start refused: not a same-origin navigation');
      return c.redirect(returnUrl('error', 'csrf'), 302);
    }
    try {
      const url = await service.startWeb(
        c.req.param('provider'),
        c.req.query('authMethodId'),
        c.get('session').user.id,
        signalOf(c),
        c.req.query('instanceBaseUrl'),
      );
      return c.redirect(url.toString(), 302);
    } catch (err) {
      if (err instanceof ConnectionError) return c.redirect(returnUrl('error', err.code), 302);
      logger.error({ event: 'connection.oauth_start_failed', err }, 'OAuth start failed');
      return c.redirect(returnUrl('error', 'oauth_failed'), 302);
    }
  });

  // 200 `{ connection }`: `{ label: "Work" }` names the connection, `{ label: null }` clears its name.
  r.patch('/:id', (c) => handle(c, async () => c.json({ connection: service.rename(c.req.param('id'), await jsonBody(c)) })));

  // 200 `{ revoke, dataDeleted, instanceBaseUrl }` (DisconnectView): revoke is revoked | not_supported | failed |
  // skipped_instance_changed (the configured instance differs from the stored one, so nothing was sent) |
  // no_credentials (nothing was stored to revoke with).
  r.delete('/:id', (c) =>
    handle(c, async () => {
      const data = c.req.query('data') ?? '';
      const mode = Object.hasOwn(DATA_MODES, data) ? DATA_MODES[data] : undefined;
      if (mode === undefined) throw new ConnectionError(400, 'invalid_body');
      return c.json(await service.disconnect(c.req.param('id'), mode, signalOf(c)));
    }),
  );

  r.post('/:id/sync', (c) => handle(c, () => c.json(service.requestSync(c.req.param('id')), 202)));

  r.get('/:id/coverage', (c) => handle(c, () => c.json(service.coverage(c.req.param('id')))));

  r.get('/:id/opt-ins', (c) => handle(c, () => c.json({ optIns: service.listOptIns(c.req.param('id')) })));

  r.put('/:id/opt-ins/:capability', (c) =>
    handle(c, async () => c.json(service.setOptIn(c.req.param('id'), c.req.param('capability'), await jsonBody(c)))),
  );

  return r;
}
