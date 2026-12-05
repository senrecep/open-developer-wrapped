// /api/identity over the real app and database: alias review and manual email aliases. Each successful change
// re-runs attribution exactly once (engine.reattribute) and returns its result; a refused request runs it never.
import { user } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { ZERO_REATTRIBUTION } from '../../test-support/fake-engine.js';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { DATASET, seedCommit, seedDataset, seedEmailAlias, seedSha } from '../../test-support/seed.js';

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

const WORK = 'octocat@work.example.com';
const OLD = 'octocat@old.example.com';

async function setup() {
  const h = createP2Harness();
  harnesses.push(h);
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  seedEmailAlias(h.handle.db, 'alias-work', WORK, 'suggested');
  seedEmailAlias(h.handle.db, 'alias-old', OLD, 'suggested');
  seedEmailAlias(h.handle.db, 'alias-spam', 'noreply@example.com', 'rejected');
  // Two commits with the work address: evidence for the suggestion.
  for (const n of [31, 32]) {
    seedCommit(h.handle.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(n), at: `2026-08-0${n - 30}T10:00:00.000Z`, authorEmail: WORK });
  }
  const cookie = await h.signIn();
  return { h, cookie };
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

interface AliasJson {
  id: string;
  kind: string;
  value: string;
  status: string;
  source: string;
  evidenceCount: number;
}

const statusOf = async (h: P2Harness, cookie: string) =>
  Object.fromEntries((await json<{ aliases: AliasJson[] }>(await h.get('/api/identity/aliases', cookie))).aliases.map((a) => [a.value, a.status]));

describe('GET /api/identity/aliases', () => {
  it('lists every alias with its evidence count', async () => {
    const { h, cookie } = await setup();
    const res = await h.get('/api/identity/aliases', cookie);
    expect(res.status).toBe(200);
    const { aliases } = await json<{ aliases: AliasJson[] }>(res);
    const byValue = Object.fromEntries(aliases.map((a) => [a.value, a]));
    expect(byValue[WORK]).toMatchObject({ id: 'alias-work', kind: 'email', status: 'suggested', evidenceCount: 2 });
    expect(byValue[OLD]).toMatchObject({ status: 'suggested', evidenceCount: 0 });
    expect(byValue[DATASET.email]).toMatchObject({ status: 'confirmed', evidenceCount: 2 });
    // Three 2026 and two 2025 commits in app plus the merge in lib carry the account id.
    expect(byValue[DATASET.login]).toMatchObject({ kind: 'provider_account', status: 'confirmed', evidenceCount: 6 });
    expect(h.engine.calls.reattribute).toEqual([]);
  });
});

describe('alias changes re-run attribution exactly once', () => {
  it('confirm', async () => {
    const { h, cookie } = await setup();
    h.engine.reattributeResult = { attributed: 2, unattributed: 0, promoted: 0, statsJobsEnqueued: 2 };
    const res = await h.post('/api/identity/aliases/alias-work/confirm', undefined, cookie);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      alias: expect.objectContaining({ id: 'alias-work', value: WORK, status: 'confirmed', evidenceCount: 2 }),
      reattribution: { attributed: 2, unattributed: 0, promoted: 0, statsJobsEnqueued: 2 },
    });
    expect(h.engine.calls.reattribute).toHaveLength(1);
    expect((await statusOf(h, cookie))[WORK]).toBe('confirmed');
  });

  it('reject (also of a confirmed alias)', async () => {
    const { h, cookie } = await setup();
    let res = await h.post('/api/identity/aliases/alias-work/reject', undefined, cookie);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ alias: expect.objectContaining({ id: 'alias-work', status: 'rejected' }), reattribution: ZERO_REATTRIBUTION });
    expect(h.engine.calls.reattribute).toHaveLength(1);
    res = await h.post('/api/identity/aliases/alias-mail/reject', undefined, cookie);
    expect(res.status).toBe(200);
    expect(h.engine.calls.reattribute).toHaveLength(2);
    expect((await statusOf(h, cookie))[DATASET.email]).toBe('rejected');
  });

  it('confirm a rejected alias', async () => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/identity/aliases/alias-spam/confirm', undefined, cookie);
    expect(await json(res)).toMatchObject({ alias: { status: 'confirmed' } });
    expect(h.engine.calls.reattribute).toHaveLength(1);
  });

  it('confirm-all confirms every suggestion (not the rejected ones) with one re-run', async () => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/identity/aliases/confirm-all', undefined, cookie);
    expect(res.status).toBe(200);
    const body = await json<{ confirmed: number; aliases: AliasJson[]; reattribution: unknown }>(res);
    expect(body.confirmed).toBe(2);
    expect(body.reattribution).toEqual(ZERO_REATTRIBUTION);
    expect(body.aliases.filter((a) => a.status === 'suggested')).toEqual([]);
    expect(body.aliases.find((a) => a.id === 'alias-spam')?.status).toBe('rejected');
    expect(h.engine.calls.reattribute).toHaveLength(1);

    // Nothing left to confirm: still one re-run per request (the result reports 0 confirmed).
    expect(await json(await h.post('/api/identity/aliases/confirm-all', {}, cookie))).toMatchObject({ confirmed: 0 });
    expect(h.engine.calls.reattribute).toHaveLength(2);
  });

  it('manual add normalizes the address and stores a confirmed manual alias', async () => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/identity/aliases', { kind: 'email', email: '  Octocat@Laptop.Example.COM ' }, cookie);
    expect(res.status).toBe(201);
    expect(await json(res)).toEqual({
      alias: expect.objectContaining({ kind: 'email', value: 'octocat@laptop.example.com', status: 'confirmed', source: 'manual', evidenceCount: 0 }),
      reattribution: ZERO_REATTRIBUTION,
    });
    expect(h.engine.calls.reattribute).toHaveLength(1);
    expect((await statusOf(h, cookie))['octocat@laptop.example.com']).toBe('confirmed');
  });
});

describe('refused alias changes never re-run attribution', () => {
  it('answers 409 for a duplicate manual alias, whatever its status or case', async () => {
    const { h, cookie } = await setup();
    for (const email of [DATASET.email, WORK.toUpperCase(), 'noreply@example.com']) {
      const res = await h.post('/api/identity/aliases', { kind: 'email', email }, cookie);
      expect(res.status, email).toBe(409);
      expect(await json(res)).toEqual({ error: 'alias_exists' });
    }
    expect((await h.post('/api/identity/aliases', { kind: 'email', email: 'new@example.com' }, cookie)).status).toBe(201);
    const again = await h.post('/api/identity/aliases', { kind: 'email', email: 'new@example.com' }, cookie);
    expect(again.status).toBe(409);
    expect(h.engine.calls.reattribute).toHaveLength(1);
    expect((await statusOf(h, cookie))[WORK]).toBe('suggested');
  });

  it.each([
    [{}],
    [{ kind: 'email' }],
    [{ kind: 'git_name', email: 'a@example.com' }],
    [{ kind: 'email', email: 'not-an-address' }],
    [{ kind: 'email', email: 'two@@example.com' }],
    [{ kind: 'email', email: 'a b@example.com' }],
    [{ kind: 'email', email: '<a@example.com>' }],
    [{ kind: 'email', email: '' }],
    [{ kind: 'email', email: 42 }],
    [{ kind: 'email', email: `${'a'.repeat(250)}@example.com` }],
    [{ kind: 'email', email: 'a@example.com', status: 'suggested' }],
    [['a@example.com']],
  ])('answers 400 invalid_alias for %j', async (body) => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/identity/aliases', body, cookie);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_alias' });
    expect(h.engine.calls.reattribute).toEqual([]);
  });

  it('answers 404 for an unknown alias id', async () => {
    const { h, cookie } = await setup();
    for (const path of ['/api/identity/aliases/alias-missing/confirm', '/api/identity/aliases/alias-missing/reject', `/api/identity/aliases/${'x'.repeat(129)}/confirm`]) {
      const res = await h.post(path, undefined, cookie);
      expect(res.status, path).toBe(404);
      expect(await json(res)).toEqual({ error: 'not_found' });
    }
    expect(h.engine.calls.reattribute).toEqual([]);
  });

  it('answers 400 for malformed JSON, 415 for a non-JSON body and 413 above 64 KiB', async () => {
    const { h, cookie } = await setup();
    const headers = (ct: string) => ({ origin: h.origin, cookie, 'content-type': ct });
    const malformed = await h.request('/api/identity/aliases', { method: 'POST', headers: headers('application/json'), body: '{"kind":' });
    expect(malformed.status).toBe(400);
    expect(await json(malformed)).toEqual({ error: 'invalid_json' });

    const confirmMalformed = await h.request('/api/identity/aliases/alias-work/confirm', { method: 'POST', headers: headers('application/json'), body: 'nope' });
    expect(confirmMalformed.status).toBe(400);

    for (const path of ['/api/identity/aliases', '/api/identity/aliases/alias-work/confirm', '/api/identity/aliases/confirm-all']) {
      const res = await h.request(path, { method: 'POST', headers: headers('text/plain'), body: 'email=a@example.com' });
      expect(res.status, path).toBe(415);
      expect(await json(res)).toEqual({ error: 'unsupported_media_type' });
    }

    const big = await h.post('/api/identity/aliases', { kind: 'email', email: 'big@example.com', pad: 'x'.repeat(64 * 1024) }, cookie);
    expect(big.status).toBe(413);
    expect(await json(big)).toEqual({ error: 'payload_too_large' });

    expect(h.engine.calls.reattribute).toEqual([]);
    expect((await statusOf(h, cookie))[WORK]).toBe('suggested');
  });

  it('answers 401 without a session, 403 for a member and 403 cross-origin', async () => {
    const { h, cookie } = await setup();
    const paths = ['/api/identity/aliases/alias-work/confirm', '/api/identity/aliases/alias-work/reject', '/api/identity/aliases/confirm-all'];
    expect((await h.get('/api/identity/aliases')).status).toBe(401);
    for (const p of paths) expect((await h.post(p)).status).toBe(401);
    expect((await h.post('/api/identity/aliases', { kind: 'email', email: 'a@example.com' })).status).toBe(401);

    const cross = await h.request(paths[0] as string, { method: 'POST', headers: { origin: 'https://evil.example', cookie } });
    expect(cross.status).toBe(403);

    h.handle.db.update(user).set({ role: 'member' }).run();
    expect((await h.get('/api/identity/aliases', cookie)).status).toBe(403);
    for (const p of paths) {
      const res = await h.post(p, undefined, cookie);
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ error: 'forbidden' });
    }
    expect((await h.post('/api/identity/aliases', { kind: 'email', email: 'a@example.com' }, cookie)).status).toBe(403);
    expect(h.engine.calls.reattribute).toEqual([]);
  });
});
