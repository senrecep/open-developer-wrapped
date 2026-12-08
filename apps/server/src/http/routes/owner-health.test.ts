// GET /api/owner/health (P1.5-e): owner-only (the route walk in access.test.ts pins 401/403), a fixed set of keys,
// no secrets; queue depth, worker heartbeat age and the last maintenance run come from the database.
import { enqueueJob } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { MAINTENANCE_LAST_RUN_KEY } from '../../jobs/maintenance.js';
import { createLifecycleHarness, type LifecycleHarness } from '../../test-support/lifecycle.js';

let h: LifecycleHarness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

describe('GET /api/owner/health', () => {
  it('reports db, migrations, worker heartbeat, queue, last maintenance run and flags, and nothing secret', async () => {
    h = createLifecycleHarness();
    const anon = await h.get('/api/owner/health');
    expect(anon.status).toBe(401);
    const jar = await h.signIn();

    const first = await h.get('/api/owner/health', jar);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const body = (await first.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['db', 'flags', 'maintenance', 'migrations', 'queue', 'worker']);
    expect(body).toMatchObject({
      db: { ok: true },
      migrations: { current: true },
      worker: { heartbeatAgeSeconds: null },
      queue: { queued: 0, running: 0 },
      maintenance: { lastRunAt: null, lastRunAgeSeconds: null },
      flags: { audit: expect.any(Boolean) as boolean, analytics: false },
    });
    const text = JSON.stringify(body);
    for (const secret of ['kid-test-01', '/secrets/', 'odw.key', 'admin@example.com']) expect(text).not.toContain(secret);

    const iso = new Date(Date.now() - 30_000).toISOString();
    enqueueJob(h.handle.db, { type: 't', dedupeKey: 'a', connectionId: null, runId: null, runAfter: iso, now: iso });
    const { id } = enqueueJob(h.handle.db, { type: 't', dedupeKey: 'b', connectionId: null, runId: null, runAfter: iso, now: iso });
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running', heartbeat_at = ? WHERE id = ?").run(iso, id);
    h.handle.sqlite
      .prepare('INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(MAINTENANCE_LAST_RUN_KEY, JSON.stringify({ at: iso }), iso);
    const later = (await (await h.get('/api/owner/health', jar)).json()) as {
      queue: { queued: number; running: number };
      worker: { heartbeatAgeSeconds: number };
      maintenance: { lastRunAt: string; lastRunAgeSeconds: number };
    };
    expect(later.queue).toEqual({ queued: 1, running: 1 });
    expect(later.worker.heartbeatAgeSeconds).toBeGreaterThanOrEqual(29);
    expect(later.maintenance.lastRunAt).toBe(iso);
    expect(later.maintenance.lastRunAgeSeconds).toBeGreaterThanOrEqual(29);
  });
});
