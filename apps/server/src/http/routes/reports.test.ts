// GET /api/reports/monthly/:yyyy-mm over the real app (contract K3): admin-only, computed live from the database and
// never stored.
import { reportSnapshot, user } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedDataset } from '../../test-support/seed.js';

const SCREEN_IDS = ['welcome', 'total_activity', 'busiest_month', 'busiest_day', 'longest_streak', 'top_repos', 'languages', 'pull_requests', 'providers', 'archetype', 'summary'];

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

async function setup() {
  const h = createP2Harness();
  harnesses.push(h);
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  return { h, cookie: await h.signIn() };
}

interface ViewJson {
  schemaVersion: number;
  kind: string;
  period: { start: string; end: string; label: string; kind: string };
  screens: Array<{ id: string; state: string; skipReason?: string }>;
}

describe('GET /api/reports/monthly/:yyyy-mm', () => {
  it('answers 401 without a session and 403 for a non-admin', async () => {
    const { h, cookie } = await setup();
    expect((await h.get('/api/reports/monthly/2026-03')).status).toBe(401);
    h.handle.db.update(user).set({ role: 'member' }).run();
    expect((await h.get('/api/reports/monthly/2026-03', cookie)).status).toBe(403);
  });

  it("returns the month's view with busiest_month skipped as period_too_short, and stores nothing", async () => {
    const { h, cookie } = await setup();
    const res = await h.get('/api/reports/monthly/2026-03', cookie);
    expect(res.status).toBe(200);
    const { view, ...rest } = (await res.json()) as { view: ViewJson };
    expect(rest).toEqual({});
    expect(view).toMatchObject({ schemaVersion: 1, kind: 'monthly', period: { kind: 'month', start: '2026-03-01', end: '2026-03-31' } });
    expect(view.screens.map((s) => s.id)).toEqual(SCREEN_IDS);
    expect(view.screens.find((s) => s.id === 'busiest_month')).toMatchObject({ state: 'skipped', skipReason: 'period_too_short' });
    expect(h.handle.db.select().from(reportSnapshot).all()).toEqual([]);
  });

  it('reports the current month', async () => {
    const { h, cookie } = await setup();
    const res = await h.get('/api/reports/monthly/2026-12', cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { view: ViewJson }).view.period).toMatchObject({ kind: 'month', start: '2026-12-01' });
  });

  it('applies the dashboard query keys', async () => {
    const { h, cookie } = await setup();
    expect((await h.get(`/api/reports/monthly/2026-03?scope=default_branch&basis=committer&connections=${DATASET.connectionId}`, cookie)).status).toBe(200);
  });

  it.each(['2027-01', '2026-13', '2026-00', '2026-3', '202603', 'march', '0000-01'])('answers 400 for the month %s', async (month) => {
    const { h, cookie } = await setup();
    const res = await h.get(`/api/reports/monthly/${month}`, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: month === '2027-01' ? 'future_period' : 'invalid_period' });
  });

  it.each(['year=2026', 'from=2026-03-01&to=2026-03-31', 'scope=everything'])('answers 400 invalid_query for ?%s', async (qs) => {
    const { h, cookie } = await setup();
    const res = await h.get(`/api/reports/monthly/2026-03?${qs}`, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_query' });
  });
});
