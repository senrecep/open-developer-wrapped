// GET /api/owner/health (P1.5-e): the owner's operational snapshot. Counts, ages and flags only: no secret, token,
// key id, path, address or user data.
import { appliedMigrationCount, bundledMigrationCount, type DatabaseHandle } from '@odw/db';
import { Hono } from 'hono';
import { MAINTENANCE_LAST_RUN_KEY } from '../../jobs/maintenance.js';
import type { ApiEnv } from '../env.js';

export interface OwnerHealthDeps {
  handle: DatabaseHandle;
  now: () => Date;
  flags: { audit: boolean; analytics: boolean };
}

/** The snapshot GET /api/owner/health answers with. Exported for the test's exact-keys check. */
export function ownerHealth(deps: OwnerHealthDeps) {
  const { sqlite } = deps.handle;
  const now = deps.now().getTime();
  let dbOk = true;
  try {
    sqlite.prepare('SELECT 1').get();
  } catch {
    dbOk = false;
  }
  const applied = dbOk ? appliedMigrationCount(deps.handle) : null;
  const bundled = bundledMigrationCount();
  const queue = sqlite.prepare("SELECT state, count(*) AS n FROM sync_job WHERE state IN ('queued', 'running') GROUP BY state").all() as Array<{
    state: string;
    n: number;
  }>;
  // The freshest heartbeat of a running job: a worker that holds a lease writes it while it works.
  const beat = sqlite.prepare("SELECT max(heartbeat_at) AS at FROM sync_job WHERE state = 'running' AND heartbeat_at IS NOT NULL").get() as {
    at: string | null;
  };
  const lastRun = sqlite.prepare('SELECT value_json AS v FROM app_settings WHERE key = ?').get(MAINTENANCE_LAST_RUN_KEY) as { v: string } | undefined;
  let lastMaintenanceAt: string | null = null;
  if (lastRun !== undefined) {
    try {
      const at = (JSON.parse(lastRun.v) as { at?: unknown }).at;
      if (typeof at === 'string' && Number.isFinite(Date.parse(at))) lastMaintenanceAt = new Date(Date.parse(at)).toISOString();
    } catch {
      lastMaintenanceAt = null;
    }
  }
  const age = (iso: string | null) => (iso === null || !Number.isFinite(Date.parse(iso)) ? null : Math.max(0, Math.round((now - Date.parse(iso)) / 1000)));
  return {
    db: { ok: dbOk },
    migrations: { applied, bundled, current: applied === bundled },
    worker: { heartbeatAgeSeconds: age(beat.at) },
    queue: { queued: queue.find((q) => q.state === 'queued')?.n ?? 0, running: queue.find((q) => q.state === 'running')?.n ?? 0 },
    maintenance: { lastRunAt: lastMaintenanceAt, lastRunAgeSeconds: age(lastMaintenanceAt) },
    flags: { audit: deps.flags.audit, analytics: deps.flags.analytics },
  };
}

export function ownerHealthRoutes(deps: OwnerHealthDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  r.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(ownerHealth(deps));
  });
  return r;
}
