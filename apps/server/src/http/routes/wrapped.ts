import type { OdwDatabase } from '@odw/db';
import type { Logger } from '../../logger.js';
import { Hono } from 'hono';
import {
  createWrapped,
  deleteWrapped,
  listWrapped,
  primaryDeveloperId,
  readWrapped,
  type WrappedBuilder,
  type WrappedDigester,
} from '../../read-model/wrapped.js';
import type { ApiEnv } from '../env.js';
import { handle } from './errors.js';
import { readJson } from '../body.js';

export interface WrappedRouteDeps {
  /** The database itself (not a transaction): a delete checkpoints the WAL. */
  db: OdwDatabase;
  /** Warns when the WAL checkpoint after a delete stayed blocked by another reader. */
  logger?: Logger;
  now: () => Date;
  build?: WrappedBuilder;
  digest?: WrappedDigester;
}

/**
 * `/api/wrapped` (P5, contract K3): create, list, read and delete frozen Wrapped snapshots. Database only: no engine,
 * no provider call. Admin-only (mounted behind requireSession + requireAdmin); writes are JSON-only app-wide.
 */
export function wrappedRoutes(deps: WrappedRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const opts = () => ({
    now: deps.now(),
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  });
  const notFound = { error: 'not_found' } as const;

  r.get('/', (c) => c.json(listWrapped(deps.db, { now: deps.now() })));

  r.post('/', (c) =>
    handle(c, async () => {
      const body = await readJson(c);
      const result = createWrapped(deps.db, body, opts());
      if (!result.ok) return c.json({ error: result.error }, 400);
      return c.json({ id: result.id }, 201);
    }),
  );

  r.get('/:id', (c) => {
    const developerId = primaryDeveloperId(deps.db);
    const report = developerId === undefined ? undefined : readWrapped(deps.db, developerId, c.req.param('id'), opts());
    if (report === undefined) return c.json(notFound, 404);
    return c.json(report);
  });

  r.delete('/:id', (c) =>
    handle(c, async () => {
      await readJson(c);
      const developerId = primaryDeveloperId(deps.db);
      const deleted = developerId === undefined ? false : await deleteWrapped(deps.db, developerId, c.req.param('id'));
      if (deleted === false) return c.json(notFound, 404);
      if (deleted.walCheckpoint === 'pending') {
        const { busy, log, checkpointed, attempts } = deleted.checkpoint;
        deps.logger?.warn(
          { event: 'db.wal_checkpoint_pending', reason: 'wrapped_delete', busy, log, checkpointed, attempts },
          'another database reader blocked the WAL checkpoint; deleted pages may stay on disk until the next checkpoint (daily maintenance or a restart)',
        );
        // The snapshot is deleted, but not yet erased from disk: say so instead of the plain 204.
        return c.json({ walCheckpoint: 'pending' }, 200);
      }
      return c.body(null, 204);
    }),
  );

  return r;
}
