// The P5 report paths make no outbound request: creating, listing, reading (with its staleness recompute) and
// deleting a Wrapped, and the monthly report, are built from the database only. MSW intercepts every fetch in this
// process with no handlers and fails unhandled requests; a `request:start` listener counts what reached it. The
// positive control at the end proves the counter does see a request.
import { createFetchHttpClient } from '@odw/provider-sdk';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { seedDataset } from '../test-support/seed.js';

const server = setupServer();
let outbound: string[] = [];
server.events.on('request:start', ({ request }) => {
  outbound.push(`${request.method} ${request.url}`);
});
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

let h: P2Harness;
let cookie: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  cookie = await h.signIn();
  outbound = [];
});
afterEach(() => h.close());

const BODIES: unknown[] = [
  undefined,
  { year: 2025 },
  { year: 2026, scope: 'default_branch', basis: 'committer', activity: 'commits' },
  { from: '2025-11-01', to: '2026-02-28', scope: 'per_repo', connections: ['conn-a'] },
];

describe('report paths: zero outbound requests', () => {
  it.each(BODIES)('POST /api/wrapped, GET list and GET /:id for %j make no outbound request', async (body) => {
    const created = await h.post('/api/wrapped', body, cookie);
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const list = await h.get('/api/wrapped', cookie);
    expect(list.status).toBe(200);
    await list.json();
    const got = await h.get(`/api/wrapped/${id}`, cookie);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { stale: unknown }).stale).toBeDefined();
    expect(outbound).toEqual([]);
  });

  it.each(['/api/reports/monthly/2026-03', '/api/reports/monthly/2026-12', '/api/reports/monthly/2025-04?scope=default_branch&basis=committer'])(
    'GET %s makes no outbound request',
    async (path) => {
      const res = await h.get(path, cookie);
      expect(res.status).toBe(200);
      await res.json();
      expect(outbound).toEqual([]);
    },
  );

  it('DELETE /api/wrapped/:id makes no outbound request', async () => {
    const { id } = (await (await h.post('/api/wrapped', { year: 2025 }, cookie)).json()) as { id: string };
    expect((await h.del(`/api/wrapped/${id}`, cookie)).status).toBe(204);
    expect(outbound).toEqual([]);
  });

  it('positive control: a request through the provider HTTP transport is seen by the counter and refused', async () => {
    const client = createFetchHttpClient({ clock: h.clock, userAgent: 'odw-test', maxRetries: 0 });
    const probe = client.send({ method: 'GET', url: new URL('https://api.example.test/wrapped-zero-outbound-probe'), headers: {} }, new AbortController().signal);
    await expect(probe).rejects.toThrow();
    expect(outbound).toEqual(['GET https://api.example.test/wrapped-zero-outbound-probe']);
  });
});
