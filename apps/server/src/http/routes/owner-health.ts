// GET /api/owner/health (P1.5-e): the owner's operational snapshot. Counts, ages and flags only: no secret, token,
// key id, path, address or user data. With the public lookup on (P6) it adds each lane's last-seen provider quota and
// breaker states (`lookup`); off, the key is absent and the answer is as before.
import { appliedMigrationCount, bundledMigrationCount, type DatabaseHandle } from '@odw/db';
import { Hono } from 'hono';
import { MAINTENANCE_LAST_RUN_KEY } from '../../jobs/maintenance.js';
import type { LookupLaneStatus, LookupService } from '../../lookup/types.js';
import type { ApiEnv } from '../env.js';

export interface OwnerHealthDeps {
  handle: DatabaseHandle;
  now: () => Date;
  flags: { audit: boolean; analytics: boolean };
  /** The lookup lanes (public and own-token-only), only with ODW_PUBLIC_LOOKUP=on; absent or empty adds no key. */
  lookup?: readonly Pick<LookupService, 'status'>[];
}

/** What ownerHealth reads from the database; null when the database cannot be read. */
interface HealthReads {
  applied: number;
  queued: number;
  running: number;
  heartbeatAt: string | null;
  lastRunJson: string | null;
}

function readHealth(handle: DatabaseHandle): HealthReads | null {
  const { sqlite } = handle;
  try {
    sqlite.prepare('SELECT 1').get();
    const queue = sqlite.prepare("SELECT state, count(*) AS n FROM sync_job WHERE state IN ('queued', 'running') GROUP BY state").all() as Array<{
      state: string;
      n: number;
    }>;
    // The freshest heartbeat of a running job: a worker that holds a lease writes it while it works.
    const beat = sqlite.prepare("SELECT max(heartbeat_at) AS at FROM sync_job WHERE state = 'running' AND heartbeat_at IS NOT NULL").get() as {
      at: string | null;
    };
    const lastRun = sqlite.prepare('SELECT value_json AS v FROM app_settings WHERE key = ?').get(MAINTENANCE_LAST_RUN_KEY) as { v: string } | undefined;
    return {
      applied: appliedMigrationCount(handle),
      queued: queue.find((q) => q.state === 'queued')?.n ?? 0,
      running: queue.find((q) => q.state === 'running')?.n ?? 0,
      heartbeatAt: beat.at,
      lastRunJson: lastRun?.v ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * The snapshot GET /api/owner/health answers with. Exported for the test's exact-keys check. A database that cannot be
 * read gives a degraded report (`db.ok: false`, every database-derived value null), never an error response.
 */
export function ownerHealth(deps: OwnerHealthDeps) {
  const now = deps.now().getTime();
  const reads = readHealth(deps.handle);
  const bundled = bundledMigrationCount();
  let lastMaintenanceAt: string | null = null;
  if (reads !== null && reads.lastRunJson !== null) {
    try {
      const at = (JSON.parse(reads.lastRunJson) as { at?: unknown }).at;
      if (typeof at === 'string' && Number.isFinite(Date.parse(at))) lastMaintenanceAt = new Date(Date.parse(at)).toISOString();
    } catch {
      lastMaintenanceAt = null;
    }
  }
  const age = (iso: string | null) => (iso === null || !Number.isFinite(Date.parse(iso)) ? null : Math.max(0, Math.round((now - Date.parse(iso)) / 1000)));
  const applied = reads?.applied ?? null;
  const lanes = deps.lookup ?? [];
  const lookup: LookupLaneStatus[] = lanes.flatMap((l) => (l.status !== undefined ? [l.status()] : []));
  return {
    db: { ok: reads !== null },
    migrations: { applied, bundled, current: applied === bundled },
    // null: no running job holds a lease, either because the worker is idle or because it is not running at all.
    worker: { heartbeatAgeSeconds: age(reads?.heartbeatAt ?? null) },
    queue: { queued: reads?.queued ?? null, running: reads?.running ?? null },
    maintenance: { lastRunAt: lastMaintenanceAt, lastRunAgeSeconds: age(lastMaintenanceAt) },
    flags: { audit: deps.flags.audit, analytics: deps.flags.analytics },
    ...(lanes.length > 0 ? { lookup } : {}),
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
