// Contract 1.1.0 'workspace_scope' partial of listRepositories: one connection-level issue per affected owner, a
// partial (not failed) run, the listed repositories stored, and the issue resolved once a listing is clean again.
// Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, repo, type Harness } from './test-support/index.js';

let h: Harness;
afterEach(async () => {
  await h.engine.stop();
  h.close();
});

const wsA = [repo(1, { fullName: 'ws-a/repo-1' }), repo(2, { fullName: 'ws-a/repo-2' })];

async function sync(x: Harness): Promise<void> {
  const e = x.engine;
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
}

const sql = <T>(x: Harness, q: string, ...args: unknown[]) => x.handle.sqlite.prepare(q).all(...args) as T[];
const issues = (x: Harness) =>
  sql<{ code: string; repository_id: string | null; detail_json: string; resolved: number }>(
    x,
    `SELECT code, repository_id, detail_json, resolved_at IS NOT NULL AS resolved FROM sync_issue
      WHERE stream = 'repositories' ORDER BY code, detail_json`,
  ).map((r) => ({ ...r, detail: JSON.parse(r.detail_json) as unknown }));

describe('discover: workspace_scope partial', () => {
  it('records one issue per affected owner, runs partial, stores the listed repositories, resolves on a clean listing', async () => {
    h = createHarness({ repos: wsA, repoPages: [{ items: wsA, partial: { reason: 'workspace_scope', affected: ['ws-b'] } }] });
    h.addConnection('k1');
    await sync(h);
    expect(issues(h)).toEqual([
      expect.objectContaining({ code: 'workspace_scope', repository_id: null, detail: { owner: 'ws-b' }, resolved: 0 }),
    ]);
    expect(h.engine.view({}).runs[0]?.outcome).toBe('partial');
    expect(sql(h, 'SELECT full_name FROM repository ORDER BY full_name')).toEqual([
      { full_name: 'ws-a/repo-1' },
      { full_name: 'ws-a/repo-2' },
    ]);

    // A second scoped listing naming the same owner keeps a single issue.
    await sync(h);
    expect(issues(h)).toHaveLength(1);

    delete h.script.repoPages;
    await sync(h);
    expect(issues(h)).toEqual([expect.objectContaining({ code: 'workspace_scope', detail: { owner: 'ws-b' }, resolved: 1 })]);

    // The owner falls out of scope again: the same single issue reopens and the run is partial, not failed.
    h.script.repoPages = [{ items: wsA, partial: { reason: 'workspace_scope', affected: ['ws-b'] } }];
    await sync(h);
    expect(issues(h)).toEqual([expect.objectContaining({ code: 'workspace_scope', detail: { owner: 'ws-b' }, resolved: 0 })]);
    expect(h.engine.view({}).runs.map((r) => r.outcome)).not.toContain('failed');
  });

  it('two owners get two issues; a later listing naming only one resolves the other', async () => {
    h = createHarness({ repos: wsA, repoPages: [{ items: wsA, partial: { reason: 'workspace_scope', affected: ['ws-b', 'ws-c', 'ws-b'] } }] });
    h.addConnection('k1');
    await sync(h);
    expect(issues(h).map((i) => [i.detail, i.resolved])).toEqual([
      [{ owner: 'ws-b' }, 0],
      [{ owner: 'ws-c' }, 0],
    ]);
    h.script.repoPages = [{ items: wsA, partial: { reason: 'workspace_scope', affected: ['ws-c'] } }];
    await sync(h);
    expect(issues(h).map((i) => [i.detail, i.resolved])).toEqual([
      [{ owner: 'ws-b' }, 1],
      [{ owner: 'ws-c' }, 0],
    ]);
  });

  it('a partial without affected owners keeps the partial_listing issue', async () => {
    h = createHarness({ repos: wsA, repoPages: [{ items: wsA, partial: { reason: 'workspace_scope' } }] });
    h.addConnection('k1');
    await sync(h);
    expect(issues(h)).toEqual([
      expect.objectContaining({ code: 'partial_listing', repository_id: null, detail: { reason: 'workspace_scope' }, resolved: 0 }),
    ]);
    expect(h.engine.view({}).runs[0]?.outcome).toBe('partial');
  });
});
