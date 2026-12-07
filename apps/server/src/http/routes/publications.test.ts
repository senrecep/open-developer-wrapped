// /api/publications (report §11.5) through the real application: admin-only, CSRF and content-type rules on writes,
// the publish → update → revoke lifecycle, the stale refusal, and slug format and uniqueness (a revoked slug never
// comes back).
import { createPublication, insertReportSnapshot, revokePublication, user } from '@odw/db';
import { DEFAULT_SHARE_OPTIONS, type ShareOptions } from '@odw/reports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedSha } from '../../test-support/seed.js';
import type { PublicationView } from './publications.js';

let h: P2Harness;
let cookie: string;
let reportId: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  cookie = await h.signIn();
  const res = await h.post('/api/wrapped', { year: 2026 }, cookie);
  expect(res.status).toBe(201);
  reportId = ((await res.json()) as { id: string }).id;
});
afterEach(() => h.close());

const OPTIONS: ShareOptions = { ...DEFAULT_SHARE_OPTIONS };
const SLUG = /^[A-Za-z0-9_-]{22}$/;

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const put = (options: unknown = OPTIONS, c: string | undefined = cookie, headers: Record<string, string> = {}) =>
  h.send('PUT', `/api/publications/${reportId}`, { options }, c, headers);
const get = (c: string | undefined = cookie) => h.get(`/api/publications/${reportId}`, c);
const del = (c: string | undefined = cookie, headers: Record<string, string> = {}) => h.send('DELETE', `/api/publications/${reportId}`, undefined, c, headers);

describe('access', () => {
  it('401 without a session on every method', async () => {
    const path = `/api/publications/${reportId}`;
    for (const res of [await h.get(path), await h.send('PUT', path, { options: OPTIONS }), await h.send('DELETE', path)]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('403 for a non-admin', async () => {
    h.handle.db.update(user).set({ role: 'member' }).run();
    expect((await get()).status).toBe(403);
    expect((await put()).status).toBe(403);
    expect((await del()).status).toBe(403);
  });

  it('403 for a write from a foreign Origin, before anything is stored', async () => {
    expect((await put(OPTIONS, cookie, { origin: 'https://attacker.example.invalid' })).status).toBe(403);
    expect((await del(cookie, { origin: 'https://attacker.example.invalid' })).status).toBe(403);
    expect(h.handle.sqlite.prepare('select count(*) as n from publication').get()).toEqual({ n: 0 });
  });

  it('415 for a write that is not JSON', async () => {
    const res = await h.request(`/api/publications/${reportId}`, {
      method: 'PUT',
      headers: { origin: h.origin, cookie, 'content-type': 'text/plain' },
      body: JSON.stringify({ options: OPTIONS }),
    });
    expect(res.status).toBe(415);
    const form = await h.request(`/api/publications/${reportId}`, {
      method: 'PUT',
      headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'options=1',
    });
    expect(form.status).toBe(415);
  });
});

describe('lifecycle', () => {
  it('GET null, publish, update keeps the slug, revoke, then a new slug on re-publish', async () => {
    expect(await json(await get())).toEqual({ publication: null });

    const created = await put();
    expect(created.status).toBe(201);
    expect(created.headers.get('Cache-Control')).toBe('no-store');
    const first = (await json<{ publication: PublicationView }>(created)).publication;
    expect(first.slug).toMatch(SLUG);
    expect(first).toEqual({
      slug: first.slug,
      url: `${h.origin}/p/${first.slug}`,
      publishedAt: '2026-12-05T12:00:00.000Z',
      options: OPTIONS,
      status: 'live',
      embed: { svg: `${h.origin}/embed/${first.slug}/card.svg?size=landscape`, png: `${h.origin}/embed/${first.slug}/card.png?size=landscape` },
    });
    expect((await json<{ publication: PublicationView }>(await get())).publication).toEqual(first);

    h.clock.advance(60_000);
    const changed = { ...OPTIONS, roundCounts: true, revealPrivateOrdinals: [3, 1] };
    const updated = await put(changed);
    expect(updated.status).toBe(200);
    const second = (await json<{ publication: PublicationView }>(updated)).publication;
    expect(second.slug).toBe(first.slug);
    expect(second.options).toEqual({ ...changed, revealPrivateOrdinals: [1, 3] });
    expect(second.publishedAt).toBe(first.publishedAt);
    const row = h.handle.sqlite.prepare('select options_json, updated_at from publication').get() as { options_json: string; updated_at: string };
    expect(JSON.parse(row.options_json)).toEqual(second.options);
    expect(row.updated_at).toBe('2026-12-05T12:01:00.000Z');

    const revoked = await del();
    expect(revoked.status).toBe(204);
    expect(await json(await get())).toEqual({ publication: null });
    expect((await del()).status).toBe(204);

    const again = (await json<{ publication: PublicationView }>(await put())).publication;
    expect(again.slug).toMatch(SLUG);
    expect(again.slug).not.toBe(first.slug);
    expect(h.handle.sqlite.prepare('select count(*) as n from publication').get()).toEqual({ n: 2 });
  });

  it('404 for an unknown report, and for a monthly report', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await h.get(`/api/publications/${unknown}`, cookie)).status).toBe(404);
    expect((await h.send('PUT', `/api/publications/${unknown}`, { options: OPTIONS }, cookie)).status).toBe(404);
    expect((await h.send('DELETE', `/api/publications/${unknown}`, undefined, cookie)).status).toBe(404);
    const developerId = (h.handle.sqlite.prepare('select id from developer').get() as { id: string }).id;
    const monthly = insertReportSnapshot(h.handle.db, { developerId, kind: 'monthly', periodStart: '2026-08-01', periodEnd: '2026-09-01', reportJson: '{}' });
    expect((await h.send('PUT', `/api/publications/${monthly.id}`, { options: OPTIONS }, cookie)).status).toBe(404);
    expect((await h.get(`/api/publications/${monthly.id}`, cookie)).status).toBe(404);
  });

  it.each([
    ['a missing field', (() => { const { initials: _i, ...rest } = OPTIONS; return rest; })()],
    ['an unknown field', { ...OPTIONS, colour: 'red' }],
    ['a repeated ordinal', { ...OPTIONS, revealPrivateOrdinals: [1, 1] }],
    ['an ordinal of 0', { ...OPTIONS, revealPrivateOrdinals: [0] }],
    ['an ordinal above 50', { ...OPTIONS, revealPrivateOrdinals: [51] }],
    ['a fractional ordinal', { ...OPTIONS, revealPrivateOrdinals: [1.5] }],
    ['a string flag', { ...OPTIONS, roundCounts: 'true' }],
    ['an unknown activity mode', { ...OPTIONS, activity: 'always' }],
    ['null', null],
  ])('400 invalid_options for %s', async (_name, options) => {
    const res = await put(options);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_options' });
  });

  it('400 for a body with keys other than options', async () => {
    const res = await h.send('PUT', `/api/publications/${reportId}`, { options: OPTIONS, slug: 'A'.repeat(22) }, cookie);
    expect(res.status).toBe(400);
  });

  it('409 snapshot_stale when the data changed; GET then reports the live publication as stale', async () => {
    const created = (await json<{ publication: PublicationView }>(await put())).publication;
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(600), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    const res = await put({ ...OPTIONS, roundCounts: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'snapshot_stale' });
    expect((await json<{ publication: PublicationView }>(await get())).publication).toMatchObject({ slug: created.slug, status: 'stale', options: OPTIONS });
  });

  it('a snapshot that can no longer be recomputed reads as stale', async () => {
    await put();
    h.handle.sqlite.prepare("update report_snapshot set config_json = 'nope' where id = ?").run(reportId);
    expect((await json<{ publication: PublicationView }>(await get())).publication?.status).toBe('stale');
    expect((await put()).status).toBe(409);
  });
});

describe('slugs', () => {
  it('1,000 publish/revoke cycles mint 1,000 distinct 22-character slugs', () => {
    const developerId = (h.handle.sqlite.prepare('select id from developer').get() as { id: string }).id;
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const row = createPublication(h.handle.db, { developerId, reportSnapshotId: reportId, optionsJson: JSON.stringify(OPTIONS) });
      expect(row.slug).toMatch(SLUG);
      seen.add(row.slug);
      revokePublication(h.handle.db, developerId, reportId);
    }
    expect(seen.size).toBe(1000);
  });

  it('the publish response and the logs never pair the slug with a log line', async () => {
    const created = (await json<{ publication: PublicationView }>(await put())).publication;
    expect(h.logs.join('\n')).not.toContain(created.slug);
  });
});
