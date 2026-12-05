// Rate limiting: Bitbucket answers 429 (no rate-limit headers, an optional Retry-After). The run backs off on the
// engine clock instead of failing, retries the same read and finishes `ok` with every commit stored.
import { HttpResponse } from 'msw';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BB_USERNAME, METHOD_IDS, PROVIDER_IDS, bbMainWorld, bbSha, bitbucketWorld, type BbWorldServer } from './fixtures/index.js';
import { createE2eHarness, type E2eConnectionView, type E2eHarness } from './harness.js';

describe.each([
  { name: 'with Retry-After: 120', headers: { 'retry-after': '120' } as Record<string, string>, minWaitMs: 120_000 },
  { name: 'without Retry-After', headers: {} as Record<string, string>, minWaitMs: 60_000 },
])('a 429 on the commit walk $name', ({ headers, minWaitMs }) => {
  const world = bbMainWorld();
  let server: BbWorldServer;
  let h: E2eHarness;
  let connection: E2eConnectionView;
  let limitedAt = 0;
  let retriedAt = 0;
  let cookie: string;

  beforeAll(async () => {
    server = bitbucketWorld(world);
    let limitedUrl: string | undefined;
    server.intercept = (path, url) => {
      if (!path.endsWith('/commits')) return undefined;
      if (limitedUrl === undefined) {
        limitedUrl = url.href;
        limitedAt = h.clock.now().getTime();
        return new HttpResponse('Rate limit for this resource has been exceeded', { status: 429, headers: { 'content-type': 'text/plain', ...headers } });
      }
      // The same read again (other walks may run meanwhile).
      if (retriedAt === 0 && url.href === limitedUrl) retriedAt = h.clock.now().getTime();
      return undefined;
    };
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_IDS.bitbucket }], handlers: [server.handler] });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_IDS.bitbucket, authMethodId: METHOD_IDS.bitbucketApiToken, token: world.token, username: BB_USERNAME });
    await h.engine.settled();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('answers the 429 once and retries the walk later on the engine clock', () => {
    expect(server.calls.filter((c) => c.status === 429)).toHaveLength(1);
    expect(retriedAt).toBeGreaterThan(0);
    expect(retriedAt - limitedAt).toBeGreaterThanOrEqual(minWaitMs);
  });

  it('finishes the run ok with no failed job and every commit of the viewer stored', async () => {
    const sync = h.engine.view({ connectionId: connection.id });
    expect(sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state, error: j.lastErrorCode }))).toEqual([]);
    const { connections } = (await (await h.get('/api/connections', cookie)).json()) as { connections: E2eConnectionView[] };
    expect(connections.find((c) => c.id === connection.id)?.lastRun?.outcome).toBe('ok');
    const shas = (h.handle.sqlite.prepare('SELECT DISTINCT sha FROM commit_observation ORDER BY sha').all() as Array<{ sha: string }>).map((r) => r.sha);
    expect(shas).toEqual([0x101, 0x102, 0x103, 0x104].map(bbSha));
    expect(h.unmatched).toEqual([]);
  });
});
