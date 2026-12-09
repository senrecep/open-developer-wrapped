// The lookup quota alarm as the real server wires it (P6): ODW_LOOKUP_QUOTA_ALARM reaches the lanes, a low budget
// logs one `lookup.quota_low` without the token, the Umami sink (when on) gets `provider_quota`, and the owner health
// report shows the lane's last-seen quota and breakers to the owner only. The global fetch is a spy: no request leaves
// the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { lookupUserBody, OCTOCAT_ID, SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { httpSend, setupAdminOverHttp } from '../test-support/lifecycle.js';
import { createTestWiring } from '../test-support/wiring.js';
import { loadLookupConfig } from './config.js';

const P = LOOKUP_PROVIDER.provider;
const WEBSITE_ID = '00000000-0000-4000-8000-000000000001';
let dir: string;
let lines: string[];
const servers: RunningServer[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-lookup-quota-boot-'));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  lines = [];
});
afterEach(async () => {
  for (const s of servers.splice(0).reverse()) await s.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function boot(env: Record<string, string>): Promise<RunningServer> {
  const full = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ...env };
  const { config, secrets } = loadConfig(full, dir);
  config.port = 0;
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void lines.push(s) } });
  const server = await startServer(config, secrets, logger, createTestWiring(), { lookup: loadLookupConfig(full, config) });
  servers.push(server);
  return server;
}

const LOOKUP_ENV = { ODW_PUBLIC_LOOKUP: 'on', ODW_TURNSTILE: 'off', ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN };
const events = (name: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === name);

describe('lookup quota alarm wiring', () => {
  it('a budget below ODW_LOOKUP_QUOTA_ALARM warns once, forwards provider_quota to Umami, and shows on the owner health report', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).startsWith('https://umami.example.com/')) return new Response('{}', { status: 200 });
      return new Response(lookupUserBody('octocat', Number(OCTOCAT_ID), { limit: 5000, remaining: 2400, resetAt: '2099-01-01T00:00:00Z' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const s = await boot({ ...LOOKUP_ENV, ODW_LOOKUP_QUOTA_ALARM: '50%', ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'https://umami.example.com', ODW_UMAMI_WEBSITE_ID: WEBSITE_ID });

    // Before any lookup: no quota seen yet, both breakers closed. Owner only.
    expect((await httpSend(s.port, 'GET', '/api/owner/health')).status).toBe(401);
    const owner = await setupAdminOverHttp(s.port, join(dir, 'data'));
    const before = JSON.parse((await httpSend(s.port, 'GET', '/api/owner/health', { cookie: owner })).text) as { lookup: unknown };
    expect(before.lookup).toEqual([{ provider: P, instance: LOOKUP_PROVIDER.instance, quota: null, breaker: { state: 'closed', openUntil: null }, ownBreaker: { state: 'closed', openUntil: null } }]);

    expect((await httpSend(s.port, 'GET', `/api/lookup/${P}/octocat`)).status).toBe(200);
    await vi.waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => String(u).startsWith('https://umami.example.com/'))).toBe(true));

    expect(events('lookup.quota_low')).toEqual([expect.objectContaining({ level: 'warn', provider: P, remaining: 2400, limit: 5000, resetAt: '2099-01-01T00:00:00.000Z' })]);
    const umami = fetchSpy.mock.calls.filter(([u]) => String(u).startsWith('https://umami.example.com/'));
    expect(umami).toHaveLength(1);
    const sent = JSON.parse(String((umami[0]?.[1] as RequestInit).body)) as { payload: Record<string, unknown> };
    expect(sent.payload).toMatchObject({ name: 'provider_quota', url: '/', data: { provider: P, remaining: 2400 } });
    expect(String((umami[0]?.[1] as RequestInit).body)).not.toContain(SYNTHETIC_LOOKUP_TOKEN);

    const health = await httpSend(s.port, 'GET', '/api/owner/health', { cookie: owner });
    expect(health.status).toBe(200);
    const body = JSON.parse(health.text) as { lookup: Array<{ quota: unknown }> };
    expect(body.lookup[0]?.quota).toMatchObject({ remaining: 2400, limit: 5000, resetAt: '2099-01-01T00:00:00.000Z', low: true });
    expect(health.text).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(lines.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
  });

  it('unset uses the 30 % default, without a sink sends nothing but the provider request; ODW_LOOKUP_QUOTA_ALARM=off logs nothing', async () => {
    // 1500 of 5000 is exactly 30 % (not below it): no warning; 1450 (29 %) warns. That pins the default to 30 %, not
    // 25 % or 31 %. Both stay above the 20 % floor, so both lookups reach the provider.
    let remaining = 1500;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(lookupUserBody('octocat', Number(OCTOCAT_ID), { limit: 5000, remaining, resetAt: '2099-01-01T00:00:00Z' }), { status: 200 }));
    const s = await boot(LOOKUP_ENV);
    const thisYear = new Date().getUTCFullYear();
    expect((await httpSend(s.port, 'GET', `/api/lookup/${P}/octocat?year=${thisYear}`)).status).toBe(200);
    expect(events('lookup.quota_low')).toHaveLength(0);
    remaining = 1450;
    expect((await httpSend(s.port, 'GET', `/api/lookup/${P}/octocat?year=${thisYear - 1}`)).status).toBe(200);
    expect(events('lookup.quota_low')).toHaveLength(1);
    // ODW_ANALYTICS_SINK unset: the alarm fired, yet every request the server sent went to the provider's API (no
    // analytics forward to any other host).
    const hosts = fetchSpy.mock.calls.map(([input]) => new URL(input instanceof Request ? input.url : String(input)).origin);
    expect(hosts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(hosts)).toEqual(new Set([new URL(LOOKUP_PROVIDER.instance).origin]));

    await s.close();
    servers.splice(servers.indexOf(s), 1);
    rmSync(join(dir, 'data'), { recursive: true, force: true });
    lines.length = 0;
    const off = await boot({ ...LOOKUP_ENV, ODW_LOOKUP_QUOTA_ALARM: 'off' });
    expect((await httpSend(off.port, 'GET', `/api/lookup/${P}/octocat`)).status).toBe(200);
    expect(events('lookup.quota_low')).toHaveLength(0);
  });
});
