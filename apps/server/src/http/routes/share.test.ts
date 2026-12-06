// GET /share/:reportId (P6, §11.5) over a real database: status codes, strict options, the stale-snapshot refusal and
// `Cache-Control: no-store` on every answer. Most cases mount the route on its own; the last block goes through the
// real API, which mounts it behind requireSession + requireAdmin.
import { user } from '@odw/db';
import type { ShareResponse } from '@odw/reports';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';
import type { ApiEnv } from '../env.js';
import { shareRoutes } from './share.js';

let h: P2Harness;
let app: Hono<ApiEnv>;
let cookie: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  cookie = await h.signIn();
  app = new Hono<ApiEnv>().route('/share', shareRoutes({ db: h.handle.db, now: () => h.clock.now() }));
});
afterEach(() => h.close());

async function createReport(body: unknown = { year: 2026 }): Promise<string> {
  const res = await h.post('/api/wrapped', body, cookie);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const res = await app.request(path);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
  return { status: res.status, body: await res.json() };
}

describe('GET /share/:reportId', () => {
  it('200 with the share view model and the composer details', async () => {
    const id = await createReport();
    const { status, body } = await get(`/share/${id}`);
    expect(status).toBe(200);
    const share = body as ShareResponse;
    expect(Object.keys(share).sort()).toEqual(['composer', 'share']);
    expect(share.share).toMatchObject({ schemaVersion: 1, reportKind: 'wrapped', period: { kind: 'year', start: { year: 2026, month: 1, day: 1 } } });
    expect(share.composer.reportId).toBe(id);
    expect(share.composer.privateRepos.map((r) => r.fullName)).toEqual(['octocat/app']);
  });

  it('applies valid options', async () => {
    const id = await createReport();
    const { status, body } = await get(`/share/${id}?reveal=1&round=1&initials=1&activity=hide&hidePublic=1&revealOrgs=1&hideProviders=1`);
    expect(status).toBe(200);
    const { share } = body as ShareResponse;
    expect(share.topRepos[0]?.name).toEqual({ kind: 'private_revealed', name: 'octocat/app' });
    expect(share.identity.kind).toBe('initials');
    expect(share.redaction).toMatchObject({ countsRounded: true, activityHidden: true, activityHiddenReason: 'option', privateNamesRevealed: 1 });
  });

  it('404 not_found for an unknown report', async () => {
    expect(await get('/share/00000000-0000-4000-8000-000000000000')).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it.each([
    ['an unknown option', '?colour=red'],
    ['an empty reveal', '?reveal='],
    ['a reveal ordinal of 0', '?reveal=0'],
    ['a reveal ordinal above 50', '?reveal=51'],
    ['a non-numeric reveal', '?reveal=one'],
    ['a duplicated ordinal', '?reveal=1,1'],
    ['a leading zero', '?reveal=01'],
    ['a flag that is not 0 or 1', '?round=true'],
    ['an unknown activity mode', '?activity=always'],
    ['a repeated key', '?round=1&round=0'],
  ])('400 invalid_options for %s', async (_name, query) => {
    const id = await createReport();
    expect(await get(`/share/${id}${query}`)).toEqual({ status: 400, body: { error: 'invalid_options' } });
  });

  it('400 invalid_options comes before the report lookup', async () => {
    expect(await get('/share/unknown?colour=red')).toEqual({ status: 400, body: { error: 'invalid_options' } });
  });

  it('409 snapshot_stale once data inside the report window changed', async () => {
    const id = await createReport();
    expect((await get(`/share/${id}`)).status).toBe(200);
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(600), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(await get(`/share/${id}`)).toEqual({ status: 409, body: { error: 'snapshot_stale' } });
  });

  it('409 snapshot_unreadable for a snapshot that cannot be recomputed', async () => {
    const id = await createReport();
    h.handle.sqlite.prepare("update report_snapshot set config_json = 'nope' where id = ?").run(id);
    expect(await get(`/share/${id}`)).toEqual({ status: 409, body: { error: 'snapshot_unreadable' } });
  });
});

describe('GET /api/share/:reportId through the API', () => {
  it('200 for the admin, with no-store', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}`, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(((await res.json()) as ShareResponse).composer.reportId).toBe(id);
  });

  it('401 without a session', async () => {
    const id = await createReport();
    const res = await h.get(`/api/share/${id}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('403 for a non-admin', async () => {
    const id = await createReport();
    h.handle.db.update(user).set({ role: 'member' }).run();
    const res = await h.get(`/api/share/${id}`, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });
});
