// A pull request someone else opened, kept only because the viewer reviewed it (stream 'reviewed_prs'), is not the
// developer's work: its commit count is stored as not_collected 'out_of_scope', stays so on a re-sync, and reads back
// from the domain read model as notCollected('out_of_scope'). The viewer's own pull request keeps its counted commits.
import { notCollected } from '@odw/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bitbucketWorld } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

interface Row {
  number: number;
  stream: string;
  status: string;
  reason: string | null;
  count: number | null;
}

const rows = (h: E2eHarness, connectionId: string): Row[] =>
  h.handle.sqlite
    .prepare(
      `SELECT number, json_extract(source_json, '$.stream') AS stream, commit_count_status AS status,
         commit_count_reason AS reason, commit_count AS count
       FROM pull_request WHERE connection_id = ? ORDER BY number`,
    )
    .all(connectionId) as Row[];

let open: E2eHarness[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

describe('Bitbucket reviewed-only pull request commit count', () => {
  it('is not_collected out_of_scope in storage and in the domain read model, across a re-sync', async () => {
    const world = bbMainWorld();
    const server = bitbucketWorld(world);
    const h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    open.push(h);
    const cookie = await h.signIn();
    const connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();

    const check = (): void => {
      const stored = rows(h, connection.id);
      expect(stored.map((r) => [r.number, r.stream])).toEqual([
        [1, 'prs'],
        [2, 'reviewed_prs'],
      ]);
      expect(stored[0]).toMatchObject({ status: 'available', reason: null, count: 1 });
      expect(stored[1]).toMatchObject({ status: 'not_collected', reason: 'out_of_scope', count: null });

      const input = loadAnalyticsInput(h.handle.db);
      const byNumber = new Map(input.pullRequests.map((p) => [p.number, p]));
      expect(byNumber.get(2)?.commitCount).toEqual(notCollected('out_of_scope'));
      expect(byNumber.get(1)?.commitCount).toEqual({ status: 'available', value: 1 });
    };

    check();
    const res = await h.post(`/api/connections/${connection.id}/sync`, {}, cookie);
    expect([200, 202]).toContain(res.status);
    await h.engine.settled();
    check();
    expect(h.unmatched).toEqual([]);
  }, 60_000);
});
