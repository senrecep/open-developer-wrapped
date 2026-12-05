// Bitbucket's pull request listing carries no commit count. pr.details lists each kept pull request's commits, and the
// count of that complete list becomes the pull request's commit count, so `avgCommits` can become available. A later
// listing (which again carries no count) must not reset it to a pending state, not even until pr.details runs again.
import { afterEach, describe, expect, it } from 'vitest';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bitbucketWorld } from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

interface CountRow {
  number: number;
  status: string;
  reason: string | null;
  count: number | null;
  listed: number;
}

const counts = (h: E2eHarness, connectionId: string): CountRow[] =>
  h.handle.sqlite
    .prepare(
      `SELECT p.number, p.commit_count_status AS status, p.commit_count_reason AS reason, p.commit_count AS count,
         (SELECT COUNT(*) FROM pr_commit c WHERE c.pull_request_id = p.id) AS listed
       FROM pull_request p WHERE p.connection_id = ? AND json_extract(p.source_json, '$.stream') = 'prs' ORDER BY p.number`,
    )
    .all(connectionId) as CountRow[];

let open: E2eHarness[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

describe('Bitbucket pull request commit count', () => {
  it('is the size of the commit list pr.details read, and survives a re-listing', async () => {
    const world = bbMainWorld();
    const server = bitbucketWorld(world);
    let prListings = 0;
    // During the second sync: the counts as they stand when pr.details starts reading commits, after the re-listing.
    let midway: CountRow[] | undefined;
    let snapshot: (() => CountRow[]) | undefined;
    server.intercept = (path) => {
      if (path.endsWith('/pullrequests')) prListings += 1;
      if (snapshot !== undefined && midway === undefined && /\/pullrequests\/\d+\/commits$/.test(path)) midway = snapshot();
      return undefined;
    };
    const h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    open.push(h);
    const cookie = await h.signIn();
    const connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();

    const first = counts(h, connection.id);
    expect(first.length).toBeGreaterThan(0);
    expect(first.some((r) => r.listed > 0)).toBe(true);
    for (const r of first) expect(r).toMatchObject({ status: 'available', reason: null, count: r.listed });

    const listingsBefore = prListings;
    snapshot = () => counts(h, connection.id);
    const res = await h.post(`/api/connections/${connection.id}/sync`, {}, cookie);
    expect([200, 202]).toContain(res.status);
    await h.engine.settled();
    expect(prListings).toBeGreaterThan(listingsBefore);
    expect(midway).toEqual(first);
    expect(counts(h, connection.id)).toEqual(first);
    expect(h.unmatched).toEqual([]);
  }, 60_000);
});
