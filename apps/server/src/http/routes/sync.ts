import { asConnectionId } from '@odw/domain';
import { Hono } from 'hono';
import type { ConnectionsService } from '../../connections/service.js';
import type { SyncEnginePort } from '../../connections/ports.js';
import type { ApiEnv } from '../env.js';
import { handle } from './errors.js';

/** `/api/sync/*`: the sync overview and run cancellation. */
export function syncRoutes(engine: SyncEnginePort, service: ConnectionsService): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();

  r.get('/', (c) =>
    handle(c, () => {
      const connectionId = c.req.query('connectionId');
      if (connectionId === undefined || connectionId === '') return c.json(engine.view({}));
      // 404 for an unknown connection rather than an empty view.
      const conn = service.get(connectionId);
      return c.json(engine.view({ connectionId: asConnectionId(conn.id) }));
    }),
  );

  r.post('/runs/:runId/cancel', async (c) => {
    const runId = c.req.param('runId');
    const cancelled = runId.length > 0 && runId.length <= 128 ? await engine.cancelRun(runId) : false;
    return c.json({ cancelled });
  });

  return r;
}
