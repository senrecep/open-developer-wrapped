// A token scoped to some workspaces only: a workspace whose repository listing answers 403 (or 404) becomes one
// `workspace_scope` issue on the repositories stream, naming the workspace, while every other workspace syncs fully.
import { afterEach, describe, expect, it } from 'vitest';
import { BB_DENIED_WORKSPACE, BB_MAIN_REPO, BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbScopedWorld, bitbucketWorld } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

let h: E2eHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe.each([403, 404] as const)('a workspace listing answering %i', (status) => {
  it('raises workspace_scope for that workspace and still syncs the others', async () => {
    const world = bbScopedWorld(status);
    const server = bitbucketWorld(world);
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    const cookie = await h.signIn();
    const connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
    expect(h.unmatched).toEqual([]);
    const sync = h.engine.view({ connectionId: connection.id });
    expect(sync.issues.map((i) => ({ stream: i.stream, code: i.code, repo: i.repoFullName }))).toEqual([{ stream: 'repositories', code: 'workspace_scope', repo: null }]);
    const row = h.handle.sqlite.prepare("SELECT repository_id AS repo, detail_json AS detail FROM sync_issue WHERE code = 'workspace_scope'").get() as { repo: string | null; detail: string };
    expect(row.repo).toBeNull();
    expect(JSON.parse(row.detail)).toMatchObject({ owner: BB_DENIED_WORKSPACE });
    const repos = h.handle.sqlite.prepare('SELECT full_name AS name FROM repository').all();
    expect(repos).toEqual([{ name: BB_MAIN_REPO }]);
    const commits = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM commit_observation').get() as { n: number };
    expect(commits.n).toBeGreaterThan(0);
    // Discovery is partial (one listing refused); every other job succeeds.
    expect(sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state }))).toEqual([{ type: 'connection.discover', state: 'partial' }]);
  });
});
