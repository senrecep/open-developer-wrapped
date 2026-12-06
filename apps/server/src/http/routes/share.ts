import type { OdwDatabase } from '@odw/db';
import { parseShareOptions } from '@odw/reports';
import { Hono } from 'hono';
import { readShare, type ShareReadDeps } from '../../read-model/share.js';
import type { ApiEnv } from '../env.js';

export interface ShareRouteDeps extends ShareReadDeps {
  db: OdwDatabase;
  now: () => Date;
}

/**
 * `/api/share` (P6, §11.5): the allow-list share view of a stored Wrapped. Database only: no engine, no provider call.
 * Admin-only (mounted behind requireSession + requireAdmin): the response also carries the composer's private details.
 * Every answer is `Cache-Control: no-store`. Nothing about the report is logged.
 *
 * GET `/:reportId?reveal=1,3&hidePublic=0&revealOrgs=0&round=0&initials=0&hideProviders=0&activity=auto`:
 * 200 ShareResponse; 400 `invalid_options` for an unknown, repeated or malformed option; 404 `not_found`;
 * 409 `snapshot_stale` (the data changed since the report was made) or `snapshot_unreadable`.
 */
export function shareRoutes(deps: ShareRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const readDeps: ShareReadDeps = {
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  };

  r.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  r.get('/:reportId', (c) => {
    const all = c.req.queries();
    // A repeated key is ambiguous (which value wins?), so it is refused rather than resolved.
    if (Object.values(all).some((values) => values.length !== 1)) return c.json({ error: 'invalid_options' }, 400);
    const options = parseShareOptions(c.req.query());
    if ('error' in options) return c.json({ error: 'invalid_options' }, 400);
    const read = readShare(deps.db, c.req.param('reportId'), options, deps.now(), readDeps);
    switch (read.status) {
      case 'ok':
        return c.json(read.body);
      case 'not_found':
        return c.json({ error: 'not_found' }, 404);
      case 'snapshot_stale':
      case 'snapshot_unreadable':
        return c.json({ error: read.status }, 409);
      case 'invalid_options':
        return c.json({ error: 'invalid_options' }, 400);
    }
  });

  return r;
}
