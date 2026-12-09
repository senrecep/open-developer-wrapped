// The public lookup as the real server wires it: off by default (no route, no provider request), refused at start
// without its configuration, and on with ODW_PUBLIC_LOOKUP=on through the provider-sdk transport with the instance
// token in the authorization header only. The global fetch is a spy: no request leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOKUP_USER_AGENT, startServer, type RunningServer } from '../bootstrap.js';
import { ConfigError, loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { lookupUserBody, SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { createTestWiring } from '../test-support/wiring.js';
import { loadLookupConfig } from './config.js';

const INDEX = '<!doctype html><html><head><title>ODW</title></head><body><div id="root"></div></body></html>';
const P = LOOKUP_PROVIDER.provider;
let dir: string;
let lines: string[];
const servers: RunningServer[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-lookup-boot-'));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'index.html'), INDEX);
  lines = [];
});
afterEach(async () => {
  for (const s of servers.splice(0).reverse()) await s.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function boot(env: Record<string, string> = {}, withLookup = false): Promise<RunningServer> {
  const full = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ...env };
  const { config, secrets } = loadConfig(full, dir);
  config.port = 0;
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void lines.push(s) } });
  const options = withLookup ? { lookup: loadLookupConfig(full, config) } : {};
  const server = await startServer(config, secrets, logger, createTestWiring(), options);
  servers.push(server);
  return server;
}

function get(port: number, path: string): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: 'localhost:3000' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('public lookup wiring', () => {
  it('off by default: no lookup route, unmarked HTML, no provider request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const s = await boot();
    expect((await get(s.port, `/api/lookup/${P}/octocat`)).status).toBe(404);
    const html = await get(s.port, '/lookup');
    expect(html.text).toBe(INDEX);
    expect(html.headers['x-robots-tag']).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('on without its configuration: refuses to start', async () => {
    const { config, secrets } = loadConfig(
      { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ODW_PUBLIC_LOOKUP: 'on' },
      dir,
    );
    config.port = 0;
    const logger = createLogger({ level: 'error', destination: { write: () => undefined } });
    await expect(startServer(config, secrets, logger, createTestWiring())).rejects.toBeInstanceOf(ConfigError);
  });

  it('on: answers through the transport with the token in the authorization header only, never in logs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(lookupUserBody(), { status: 200, headers: { 'content-type': 'application/json' } }));
    const s = await boot({ ODW_PUBLIC_LOOKUP: 'on', ODW_TURNSTILE: 'off', ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN }, true);
    const page = await get(s.port, '/lookup');
    expect(page.text).toContain('<meta name="odw-lookup" content="on" />');
    expect(page.text).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(page.headers['x-robots-tag']).toBe('noindex');

    const res = await get(s.port, `/api/lookup/${P}/octocat`);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ stale: false, report: { account: { login: 'octocat' } } });
    expect(res.text).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [unknown, RequestInit];
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${SYNTHETIC_LOOKUP_TOKEN}`);
    expect(headers.get('user-agent')).toBe(LOOKUP_USER_AGENT);
    expect(String(init.body)).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
    expect(lines.join('\n')).toContain('lookup.enabled');
    expect(lines.join('\n')).not.toContain(SYNTHETIC_LOOKUP_TOKEN);
  });
});
