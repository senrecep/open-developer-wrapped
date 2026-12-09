// GET /api/owner/health (P1.5-e): owner-only (the route walk in access.test.ts pins 401/403), a fixed set of keys,
// no secrets; queue depth, worker heartbeat age and the last maintenance run come from the database.
import { enqueueJob, type DatabaseHandle } from '@odw/db';
import { generateRandomString, hashPassword } from 'better-auth/crypto';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { MAINTENANCE_LAST_RUN_KEY } from '../../jobs/maintenance.js';
import type { LookupLaneStatus, LookupService } from '../../lookup/types.js';
import { cookieJar, createLifecycleHarness, type LifecycleHarness } from '../../test-support/lifecycle.js';
import { ownerHealth, ownerHealthRoutes } from './owner-health.js';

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

  it('answers a degraded report (200, db.ok false, same keys) when the database cannot be read, not a 500', async () => {
    const broken = {
      sqlite: {
        prepare() {
          throw new Error('SQLITE_IOERR: disk I/O error');
        },
      },
    } as unknown as DatabaseHandle;
    const deps = { handle: broken, now: () => new Date(), flags: { audit: true, analytics: false } };
    expect(ownerHealth(deps)).toEqual({
      db: { ok: false },
      migrations: { applied: null, bundled: expect.any(Number) as number, current: false },
      worker: { heartbeatAgeSeconds: null },
      queue: { queued: null, running: null },
      maintenance: { lastRunAt: null, lastRunAgeSeconds: null },
      flags: { audit: true, analytics: false },
    });
    const app = new Hono().route('/api/owner/health', ownerHealthRoutes(deps));
    const res = await app.request('/api/owner/health');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { db: { ok: boolean } }).db.ok).toBe(false);
  });

  it('with lookup lanes: adds each lane\'s quota and breakers for the owner; 401 without a session, 403 for a user', async () => {
    const LANE: LookupLaneStatus = {
      provider: 'example-host',
      instance: 'example-host.example.com',
      quota: { remaining: 900, limit: 5000, resetAt: '2026-06-01T01:00:00.000Z', observedAt: '2026-06-01T00:00:00.000Z', low: true },
      breaker: { state: 'open', openUntil: '2026-06-01T00:01:00.000Z' },
      ownBreaker: { state: 'closed', openUntil: null },
    };
    const unused = () => {
      throw new Error('not used by the health report');
    };
    const lane: LookupService = {
      provider: LANE.provider,
      instance: LANE.instance,
      turnstileSiteKey: null,
      canonicalLogin: (raw) => raw,
      years: () => ({ min: 2008, max: 2026 }),
      lookup: unused,
      fetchOwn: unused,
      status: () => LANE,
      close: () => undefined,
    };
    h = createLifecycleHarness({ appDeps: () => ({ lookup: [lane] }) });
    expect((await h.get('/api/owner/health')).status).toBe(401);
    const owner = await h.signIn();

    // A second account with role `user` (inserted the way createAdmin does), signed in with its password.
    const id = generateRandomString(32, 'a-z', 'A-Z', '0-9');
    const at = Date.now();
    h.handle.sqlite.prepare(`INSERT INTO "user" (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, 'Octo User', 'octocat@example.com', 0, NULL, ?, ?)`).run(id, at, at);
    h.handle.sqlite
      .prepare(`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)`)
      .run(generateRandomString(32, 'a-z', 'A-Z', '0-9'), id, id, await hashPassword('another correct horse battery staple'), at, at);
    const signedIn = await h.post('/api/auth/sign-in/email', { email: 'octocat@example.com', password: 'another correct horse battery staple' });
    expect(signedIn.status).toBe(200);
    const asUser = await h.get('/api/owner/health', cookieJar(signedIn));
    expect(asUser.status).toBe(403);
    expect(await asUser.json()).toEqual({ error: 'forbidden' });

    const res = await h.get('/api/owner/health', owner);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['db', 'flags', 'lookup', 'maintenance', 'migrations', 'queue', 'worker']);
    expect(body['lookup']).toEqual([LANE]);
  });
});
