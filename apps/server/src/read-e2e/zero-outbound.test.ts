// The read path makes no outbound request (§16 P3): the dashboard and repository reads are built from the database
// only. MSW intercepts every fetch in this process with no handlers and fails unhandled requests; a `request:start`
// listener counts what reached it. The positive control at the end proves the counter does see a request.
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

const READS = [
  '/api/dashboard',
  '/api/dashboard?year=2026',
  // A custom range across a year boundary, and one inside 2025.
  '/api/dashboard?from=2025-11-01&to=2026-02-28',
  '/api/dashboard?from=2025-01-01&to=2025-12-31',
  '/api/dashboard?year=2026&scope=default_branch',
  '/api/dashboard?year=2026&scope=per_repo',
  '/api/dashboard?year=2025&scope=all_branches&basis=committer&activity=commits',
  '/api/repos',
];

describe('read path: zero outbound requests', () => {
  it.each(READS)('GET %s answers 200 without any outbound request', async (path) => {
    const res = await h.get(path, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    await res.json();
    expect(outbound).toEqual([]);
  });

  it('still makes none with per-repository scope overrides and exclusions stored', async () => {
    for (const [method, path, body] of [
      ['PUT', '/api/repos/settings', { defaultScope: 'default_branch', exclusionMode: 'this_copy_only' }],
      ['PATCH', '/api/repos/repo-app', { scope: 'all_branches' }],
      ['PATCH', '/api/repos/repo-lib', { excluded: true }],
    ] as const) {
      expect((await h.send(method, path, body, cookie)).status, path).toBe(200);
    }
    for (const path of READS) expect((await h.get(path, cookie)).status, path).toBe(200);
    expect(outbound).toEqual([]);
  });

  it('positive control: a request through the provider HTTP transport is seen by the counter and refused', async () => {
    // The transport every provider adapter uses (the only code allowed to touch fetch, rule R10); no retries.
    const client = createFetchHttpClient({ clock: h.clock, userAgent: 'odw-test', maxRetries: 0 });
    const probe = client.send({ method: 'GET', url: new URL('https://api.example.test/zero-outbound-probe'), headers: {} }, new AbortController().signal);
    await expect(probe).rejects.toThrow();
    expect(outbound).toEqual(['GET https://api.example.test/zero-outbound-probe']);
  });
});
