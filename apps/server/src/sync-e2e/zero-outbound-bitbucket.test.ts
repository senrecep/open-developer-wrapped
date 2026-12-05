// The read path stays offline with a Bitbucket connection (§16 P3, next to read-e2e/zero-outbound.test.ts): once the
// initial sync settled, dashboard, repository, connection, coverage and opt-in reads reach no provider host. The MSW
// server of the harness sees every request, so its count must not move.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bitbucketWorld } from './fixtures/index.js';
import { createE2eHarness, type E2eConnectionView, type E2eHarness } from './harness.js';

describe('read path with a Bitbucket connection: zero outbound requests', () => {
  const world = bbMainWorld();
  let h: E2eHarness;
  let cookie: string;
  let connection: E2eConnectionView;
  let before: number;

  beforeAll(async () => {
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [bitbucketWorld(world).handler] });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
    before = (await h.requests()).length;
  });

  afterAll(async () => {
    await h?.close();
  });

  const reads = () => [
    '/api/dashboard',
    '/api/dashboard?year=2026',
    '/api/dashboard?year=2026&scope=per_repo',
    '/api/repos',
    '/api/providers',
    '/api/connections',
    `/api/connections/${connection.id}/coverage`,
    `/api/connections/${connection.id}/opt-ins`,
  ];

  it('the sync itself reached the provider (positive control)', () => {
    expect(before).toBeGreaterThan(0);
  });

  it('answers every read 200 without a provider request', async () => {
    for (const path of reads()) {
      const res = await h.get(path, cookie);
      expect(res.status, path).toBe(200);
      await res.json();
    }
    expect((await h.requests()).length).toBe(before);
    expect(h.unmatched).toEqual([]);
  });
});
