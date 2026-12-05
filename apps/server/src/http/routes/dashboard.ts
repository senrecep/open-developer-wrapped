import type { DbExecutor } from '@odw/db';
import { Hono } from 'hono';
import { readDashboard, type DashboardBuilder } from '../../read-model/dashboard.js';
import type { ApiEnv } from '../env.js';

export interface DashboardRouteDeps {
  db: DbExecutor;
  now: () => Date;
  build?: DashboardBuilder;
}

/** `GET /api/dashboard`: the dashboard view model, built from the database only (no engine, no provider call). */
export function dashboardRoutes(deps: DashboardRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/', (c) => {
    const result = readDashboard(deps.db, new URL(c.req.url).searchParams, {
      now: deps.now(),
      ...(deps.build !== undefined ? { build: deps.build } : {}),
    });
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json(result.view);
  });
  return r;
}
