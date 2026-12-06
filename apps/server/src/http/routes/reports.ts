import type { DbExecutor } from '@odw/db';
import { Hono } from 'hono';
import { readMonthly } from '../../read-model/monthly.js';
import type { WrappedBuilder } from '../../read-model/wrapped.js';
import type { ApiEnv } from '../env.js';

export interface ReportRouteDeps {
  db: DbExecutor;
  now: () => Date;
  build?: WrappedBuilder;
}

/**
 * `/api/reports` (P5, contract K3). `GET /monthly/:yyyy-mm`: the Wrapped story over one month, computed live and never
 * stored. Database only: no engine, no provider call. Admin-only (mounted behind requireSession + requireAdmin).
 */
export function reportRoutes(deps: ReportRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/monthly/:month', (c) => {
    const result = readMonthly(deps.db, c.req.param('month'), new URL(c.req.url).searchParams, {
      now: deps.now(),
      ...(deps.build !== undefined ? { build: deps.build } : {}),
    });
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json({ view: result.view });
  });
  return r;
}
