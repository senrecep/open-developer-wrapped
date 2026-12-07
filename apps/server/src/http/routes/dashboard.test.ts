// GET /api/dashboard over the real app: session-guarded, query-validated, built from the database only.
import { user } from '@odw/db';
import { DASHBOARD_KPI_ORDER } from '@odw/reports';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeDashboard } from '../../test-support/fake-dashboard.js';
import { createP2Harness, type P2Harness, type P2HarnessOptions } from '../../test-support/p2-harness.js';
import { seedDataset } from '../../test-support/seed.js';

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

async function setup(o: { seed?: boolean; dashboard?: P2HarnessOptions['dashboard'] } = {}) {
  const h = createP2Harness({ ...(o.dashboard !== undefined ? { dashboard: o.dashboard } : {}) });
  harnesses.push(h);
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  if (o.seed ?? true) seedDataset(h.handle);
  return { h, cookie: await h.signIn() };
}

interface ViewJson {
  state: string;
  kpis: Array<{ id: string; state: { kind: string; value?: number } }>;
  header: { period: { start: string; endExclusive: string }; availableYears: number[] };
}

describe('GET /api/dashboard', () => {
  it('returns the nine readings for the seeded database', async () => {
    const { h, cookie } = await setup();
    const res = await h.get('/api/dashboard?year=2026', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const view = (await res.json()) as ViewJson;
    expect(view.state).toBe('ready');
    expect(view.kpis.map((k) => k.id)).toEqual([...DASHBOARD_KPI_ORDER]);
    expect(view.kpis.find((k) => k.id === 'commits')?.state).toMatchObject({ kind: 'value', value: 5 });
    expect(view.header.availableYears).toEqual([2025, 2026]);
    expect(h.engine.calls).toEqual({ requestSync: [], cancelConnection: [], cancelRun: [], reattribute: [] });
  });

  it("is 'empty' with no connection", async () => {
    const { h, cookie } = await setup({ seed: false });
    const view = (await (await h.get('/api/dashboard', cookie)).json()) as ViewJson;
    expect(view.state).toBe('empty');
    expect(view.kpis).toHaveLength(9);
    expect(view.header.period).toMatchObject({ start: '2026-01-01', endExclusive: '2027-01-01' });
  });

  it('uses the harness clock for "now" and passes the parsed query on', async () => {
    const fake = createFakeDashboard();
    const { h, cookie } = await setup({ dashboard: fake.build });
    await h.get('/api/dashboard?from=2025-01-01&to=2025-06-30&scope=default_branch', cookie);
    expect(fake.calls[0]?.params).toMatchObject({ period: { kind: 'custom', start: '2025-01-01', endExclusive: '2025-07-01' }, scope: 'default_branch', now: '2026-12-05T12:00:00.000Z' });
  });

  it.each(['year=abc', 'year=2026&from=2026-01-01&to=2026-01-31', 'scope=everything', 'basis=push', 'from=2026-02-01&to=2026-01-01', 'year=2025&year=2026'])('answers 400 invalid_query for %s', async (qs) => {
    const { h, cookie } = await setup();
    const res = await h.get(`/api/dashboard?${qs}`, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_query' });
  });

  it('answers 401 without a session, 403 for a member and 200 for the admin', async () => {
    const { h, cookie } = await setup();
    const anonymous = await h.get('/api/dashboard');
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: 'unauthorized' });
    expect((await h.get('/api/dashboard', cookie)).status).toBe(200);
    h.handle.db.update(user).set({ role: 'member' }).run();
    expect((await h.get('/api/dashboard', cookie)).status).toBe(403);
  });

  it('accepts no writes', async () => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/dashboard', {}, cookie);
    expect(res.status).toBe(404);
  });
});
