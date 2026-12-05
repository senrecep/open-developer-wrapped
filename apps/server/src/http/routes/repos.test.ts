// /api/repos over the real app: the repository list (any signed-in user) and its admin-only settings writes. The
// writes change how stored data is read; none of them may call the sync engine or a provider.
import { user } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../../test-support/p2-harness.js';
import { FAKE_PROVIDER_ID } from '../../test-support/fixtures/provider.js';
import { DATASET, seedCommit, seedConnection, seedDataset, seedRepo, seedSha } from '../../test-support/seed.js';

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

async function setup(o: { seed?: boolean } = {}) {
  const h = createP2Harness();
  harnesses.push(h);
  // The dataset's "today": after its last sync.
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  if (o.seed ?? true) seedDataset(h.handle);
  const cookie = await h.signIn();
  return { h, cookie };
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

interface RepoJson {
  id: string;
  fullName: string;
  scope: string;
  scopeSource: string;
  excluded: boolean;
  filtered: boolean;
  accessState: string;
  groupIds: string[];
  lastSyncedAt: string | null;
}
interface ReposJson {
  defaultScope: string;
  exclusionMode: string;
  repos: RepoJson[];
  groups: Array<{ id: string; name: string; kind: string; repositoryIds: string[] }>;
}

/** Engine activity must stay at zero: repository settings never re-run attribution or a sync. */
function expectNoEngineCalls(h: P2Harness) {
  expect(h.engine.calls.reattribute).toEqual([]);
}

const { app, lib, gone } = DATASET.repos;

describe('GET /api/repos', () => {
  it('lists every repository with its effective scope, exclusion, filter and last sync', async () => {
    const { h, cookie } = await setup();
    const res = await h.get('/api/repos', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await json<ReposJson>(res);
    expect(body).toMatchObject({ defaultScope: 'all_branches', exclusionMode: 'sha_set', groups: [] });
    expect(body.repos.map((r) => r.id)).toEqual([app, gone, lib]);
    expect(body.repos.find((r) => r.id === app)).toEqual({
      id: app,
      fullName: 'octocat/app',
      connectionId: DATASET.connectionId,
      providerId: FAKE_PROVIDER_ID,
      accessState: 'accessible',
      excluded: false,
      scope: 'all_branches',
      scopeSource: 'default',
      filtered: false,
      isFork: false,
      groupIds: [],
      lastSyncedAt: '2026-12-01T06:00:00.000Z',
    });
    expect(body.repos.find((r) => r.id === lib)).toMatchObject({ filtered: true });
    expect(body.repos.find((r) => r.id === gone)).toMatchObject({ accessState: 'lost', lastSyncedAt: null });
    expectNoEngineCalls(h);
  });

  it('lists nothing before any connection', async () => {
    const { h, cookie } = await setup({ seed: false });
    expect(await json(await h.get('/api/repos', cookie))).toEqual({ defaultScope: 'all_branches', exclusionMode: 'sha_set', repos: [], groups: [] });
  });

  it('answers 401 without a session, 403 for a member and 200 for the admin', async () => {
    const { h, cookie } = await setup();
    expect((await h.get('/api/repos')).status).toBe(401);
    expect((await h.get('/api/repos', cookie)).status).toBe(200);
    h.handle.db.update(user).set({ role: 'member' }).run();
    expect((await h.get('/api/repos', cookie)).status).toBe(403);
  });
});

describe('repository settings writes', () => {
  it('PATCH sets and clears a scope override and the exclusion', async () => {
    const { h, cookie } = await setup();
    let res = await h.send('PATCH', `/api/repos/${lib}`, { scope: 'default_branch', excluded: true }, cookie);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id: lib, scope: 'default_branch', scopeSource: 'override', excluded: true });

    res = await h.send('PATCH', `/api/repos/${lib}`, { scope: null }, cookie);
    expect(await json(res)).toMatchObject({ id: lib, scope: 'all_branches', scopeSource: 'default', excluded: true });

    res = await h.send('PATCH', `/api/repos/${lib}`, { excluded: false }, cookie);
    expect(await json(res)).toMatchObject({ excluded: false });
    expectNoEngineCalls(h);
  });

  it('PATCH changes what the dashboard reads', async () => {
    const { h, cookie } = await setup();
    const commits = async () => {
      const view = await json<{ kpis: Array<{ id: string; state: { kind: string; value?: number } }> }>(await h.get('/api/dashboard?year=2026', cookie));
      return view.kpis.find((k) => k.id === 'commits')?.state;
    };
    expect(await commits()).toMatchObject({ kind: 'value', value: 5 });
    await h.send('PATCH', `/api/repos/${app}`, { excluded: true }, cookie);
    expect(await commits()).not.toMatchObject({ kind: 'value', value: 5 });
    await h.send('PATCH', `/api/repos/${app}`, { excluded: false }, cookie);
    expect(await commits()).toMatchObject({ kind: 'value', value: 5 });
    expectNoEngineCalls(h);
  });

  it('PATCH scope decides whether a commit seen only on a branch counts on the dashboard', async () => {
    const { h, cookie } = await setup();
    // One more own 2026 commit in repo-app that the walk saw only off the default branch.
    seedCommit(h.handle.db, {
      connectionId: DATASET.connectionId,
      repositoryId: app,
      sha: seedSha(31),
      at: '2026-08-08T10:00:00.000Z',
      authorUserId: DATASET.externalAccountId,
      onDefaultBranch: false,
    });
    const commits = async () => {
      const view = await json<{ kpis: Array<{ id: string; state: { kind: string; value?: number } }> }>(await h.get('/api/dashboard?year=2026', cookie));
      return view.kpis.find((k) => k.id === 'commits')?.state;
    };
    expect(await commits()).toMatchObject({ kind: 'value', value: 6 });
    let res = await h.send('PATCH', `/api/repos/${app}`, { scope: 'default_branch' }, cookie);
    expect(res.status).toBe(200);
    expect(await commits()).toMatchObject({ kind: 'value', value: 5 });
    res = await h.send('PATCH', `/api/repos/${app}`, { scope: 'all_branches' }, cookie);
    expect(res.status).toBe(200);
    expect(await commits()).toMatchObject({ kind: 'value', value: 6 });
    res = await h.send('PATCH', `/api/repos/${app}`, { scope: null }, cookie);
    expect(await commits()).toMatchObject({ kind: 'value', value: 6 });
    expectNoEngineCalls(h);
  });

  it('PUT /settings changes the default scope and exclusion mode', async () => {
    const { h, cookie } = await setup();
    await h.send('PATCH', `/api/repos/${lib}`, { scope: 'all_branches' }, cookie);
    const res = await h.send('PUT', '/api/repos/settings', { defaultScope: 'default_branch', exclusionMode: 'this_copy_only' }, cookie);
    expect(res.status).toBe(200);
    const body = await json<ReposJson>(res);
    expect(body).toMatchObject({ defaultScope: 'default_branch', exclusionMode: 'this_copy_only' });
    expect(body.repos.find((r) => r.id === app)).toMatchObject({ scope: 'default_branch', scopeSource: 'default' });
    expect(body.repos.find((r) => r.id === lib)).toMatchObject({ scope: 'all_branches', scopeSource: 'override' });
    expect(await json(await h.send('PUT', '/api/repos/settings', { defaultScope: 'all_branches' }, cookie))).toMatchObject({ defaultScope: 'all_branches', exclusionMode: 'this_copy_only' });
    expectNoEngineCalls(h);
  });

  it('creates and deletes a group', async () => {
    const { h, cookie } = await setup();
    let res = await h.post('/api/repos/groups', { name: '  Mirrors  ', kind: 'mirror_set', repositoryIds: [app, lib, app] }, cookie);
    expect(res.status).toBe(201);
    const group = await json<{ id: string; name: string; kind: string; repositoryIds: string[] }>(res);
    expect(group).toMatchObject({ name: 'Mirrors', kind: 'mirror_set', repositoryIds: [app, lib] });

    const listed = await json<ReposJson>(await h.get('/api/repos', cookie));
    expect(listed.groups).toEqual([group]);
    expect(listed.repos.find((r) => r.id === app)?.groupIds).toEqual([group.id]);

    // A repository can be in one mirror set only; custom groups may overlap.
    seedRepo(h.handle.db, { id: 'repo-x', connectionId: DATASET.connectionId, name: 'x' });
    res = await h.post('/api/repos/groups', { name: 'Again', kind: 'mirror_set', repositoryIds: [app, 'repo-x'] }, cookie);
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'group_conflict' });
    expect((await h.post('/api/repos/groups', { name: 'Mine', kind: 'custom', repositoryIds: [app, 'repo-x'] }, cookie)).status).toBe(201);

    res = await h.del(`/api/repos/groups/${group.id}`, cookie);
    expect(res.status).toBe(204);
    expect((await h.del(`/api/repos/groups/${group.id}`, cookie)).status).toBe(404);
    expect((await json<ReposJson>(await h.get('/api/repos', cookie))).groups.map((g) => g.name)).toEqual(['Mine']);
    expectNoEngineCalls(h);
  });

  it('treats copies of one repository as a single member', async () => {
    const { h, cookie } = await setup();
    seedConnection(h.handle, { id: 'conn-b', login: 'octocat-b', externalAccountId: '2' });
    seedRepo(h.handle.db, { id: 'repo-app-b', connectionId: 'conn-b', name: 'app', canonicalId: `c-${app}`, externalId: `ext-${app}` });
    const res = await h.post('/api/repos/groups', { name: 'Same', kind: 'lineage', repositoryIds: [app, 'repo-app-b'] }, cookie);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_body' });
    const ok = await h.post('/api/repos/groups', { name: 'Two', kind: 'lineage', repositoryIds: [app, lib] }, cookie);
    expect((await json<{ repositoryIds: string[] }>(ok)).repositoryIds).toEqual([app, 'repo-app-b', lib]);
  });

  it('answers 404 for unknown repositories and groups', async () => {
    const { h, cookie } = await setup();
    for (const res of [
      await h.send('PATCH', '/api/repos/repo-missing', { excluded: true }, cookie),
      await h.send('PATCH', `/api/repos/${'x'.repeat(129)}`, { excluded: true }, cookie),
      await h.del('/api/repos/groups/g-missing', cookie),
    ]) {
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ error: 'not_found' });
    }
    const res = await h.post('/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: [app, 'repo-missing'] }, cookie);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: 'repository_not_found' });
  });

  it.each([
    ['PATCH', `/api/repos/${'repo-app'}`, {}],
    ['PATCH', '/api/repos/repo-app', { scope: 'mine' }],
    ['PATCH', '/api/repos/repo-app', { excluded: 'yes' }],
    ['PATCH', '/api/repos/repo-app', { excluded: true, extra: 1 }],
    ['PATCH', '/api/repos/repo-app', [true]],
    ['PUT', '/api/repos/settings', {}],
    ['PUT', '/api/repos/settings', { defaultScope: 'per_repo' }],
    ['PUT', '/api/repos/settings', { exclusionMode: 'hide' }],
    ['PUT', '/api/repos/settings', { forkCredit: 'both' }],
    ['POST', '/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: ['repo-app'] }],
    ['POST', '/api/repos/groups', { name: '   ', kind: 'custom', repositoryIds: ['repo-app', 'repo-lib'] }],
    ['POST', '/api/repos/groups', { name: 'x'.repeat(101), kind: 'custom', repositoryIds: ['repo-app', 'repo-lib'] }],
    ['POST', '/api/repos/groups', { name: 'G', kind: 'team', repositoryIds: ['repo-app', 'repo-lib'] }],
    ['POST', '/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: ['repo-app', ''] }],
    ['POST', '/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: Array.from({ length: 501 }, (_, i) => `r${i}`) }],
  ] as const)('%s %s answers 400 for %j', async (method, path, body) => {
    const { h, cookie } = await setup();
    const res = await h.send(method, path, body, cookie);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_body' });
    expectNoEngineCalls(h);
  });

  it('answers 400 for malformed JSON and 415 for a non-JSON body', async () => {
    const { h, cookie } = await setup();
    const malformed = await h.request(`/api/repos/${app}`, { method: 'PATCH', headers: { origin: h.origin, cookie, 'content-type': 'application/json' }, body: '{"excluded":' });
    expect(malformed.status).toBe(400);
    expect(await json(malformed)).toEqual({ error: 'invalid_json' });
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded']) {
      const res = await h.request(`/api/repos/${app}`, { method: 'PATCH', headers: { origin: h.origin, cookie, 'content-type': contentType }, body: 'excluded=true' });
      expect(res.status).toBe(415);
      expect(await json(res)).toEqual({ error: 'unsupported_media_type' });
    }
    const bare = await h.request('/api/repos/settings', { method: 'PUT', headers: { origin: h.origin, cookie }, body: 'x' });
    expect(bare.status).toBe(415);
    expect((await json<ReposJson>(await h.get('/api/repos', cookie))).repos.every((r) => !r.excluded)).toBe(true);
  });

  it('answers 413 for a body over 64 KiB', async () => {
    const { h, cookie } = await setup();
    const res = await h.post('/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: [app, lib], pad: 'x'.repeat(64 * 1024) }, cookie);
    expect(res.status).toBe(413);
    expect(await json(res)).toEqual({ error: 'payload_too_large' });
    expect((await json<ReposJson>(await h.get('/api/repos', cookie))).groups).toEqual([]);
  });

  it('answers 401 without a session, 403 for a member and 403 cross-origin, writing nothing', async () => {
    const { h, cookie } = await setup();
    const writes = [
      () => h.send('PATCH', `/api/repos/${app}`, { excluded: true }, undefined),
      () => h.send('PUT', '/api/repos/settings', { defaultScope: 'default_branch' }, undefined),
      () => h.post('/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: [app, lib] }),
      () => h.del('/api/repos/groups/g1'),
    ];
    for (const w of writes) expect((await w()).status).toBe(401);

    const crossOrigin = await h.request(`/api/repos/${app}`, { method: 'PATCH', headers: { origin: 'https://evil.example', cookie, 'content-type': 'application/json' }, body: '{"excluded":true}' });
    expect(crossOrigin.status).toBe(403);

    h.handle.db.update(user).set({ role: 'member' }).run();
    const memberWrites = [
      h.send('PATCH', `/api/repos/${app}`, { excluded: true }, cookie),
      h.send('PUT', '/api/repos/settings', { defaultScope: 'default_branch' }, cookie),
      h.post('/api/repos/groups', { name: 'G', kind: 'custom', repositoryIds: [app, lib] }, cookie),
      h.del('/api/repos/groups/g1', cookie),
    ];
    for (const res of await Promise.all(memberWrites)) {
      expect(res.status).toBe(403);
      expect(await json(res)).toEqual({ error: 'forbidden' });
    }
    h.handle.db.update(user).set({ role: 'admin' }).run();
    const after = await json<ReposJson>(await h.get('/api/repos', cookie));
    expect(after).toMatchObject({ defaultScope: 'all_branches', groups: [] });
    expect(after.repos.every((r) => !r.excluded)).toBe(true);
    expectNoEngineCalls(h);
  });
});
