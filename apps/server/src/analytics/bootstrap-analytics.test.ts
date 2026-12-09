// Analytics as the real server wires it (plan §14): with the default configuration the started server answers /_e
// with 404, serves unmarked HTML and never calls fetch; with ODW_ANALYTICS_SINK=umami it forwards an accepted beacon
// to <ODW_UMAMI_URL>/api/send through the provider-sdk transport. The global fetch is a spy (mocked for Umami): no
// request leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { createTestWiring } from '../test-support/wiring.js';
import { ANALYTICS_USER_AGENT } from './umami.js';

const INDEX = '<!doctype html><html><head><title>ODW</title></head><body><div id="root"></div></body></html>';
const WEBSITE_ID = '00000000-0000-4000-8000-000000000002';
let dir: string;
const servers: RunningServer[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-analytics-boot-'));
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web', 'index.html'), INDEX);
});
afterEach(async () => {
  for (const s of servers.splice(0).reverse()) await s.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function boot(env: Record<string, string> = {}): Promise<RunningServer> {
  const { config, secrets } = loadConfig(
    { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ...env },
    dir,
  );
  config.port = 0;
  const server = await startServer(config, secrets, createLogger({ level: 'error', destination: { write: () => undefined } }), createTestWiring());
  servers.push(server);
  return server;
}

function send(port: number, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: 'localhost:3000', origin: 'http://localhost:3000', 'user-agent': 'Mozilla/5.0 (octocat-test-browser)' };
    if (body !== undefined) headers['content-type'] = 'text/plain;charset=UTF-8';
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('analytics wiring', () => {
  it('off by default: /_e is 404, the HTML is served as built, and fetch is never called', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const server = await boot();
    expect((await send(server.port, 'POST', '/_e', JSON.stringify({ e: 'landing_view' }))).status).toBe(404);
    for (const path of ['/', '/report']) {
      const res = await send(server.port, 'GET', path);
      expect(res.status, path).toBe(200);
      expect(res.text, path).toBe(INDEX);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ODW_ANALYTICS_SINK=umami: marks the HTML and forwards an accepted event without client headers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
    const server = await boot({ ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'https://umami.example.com', ODW_UMAMI_WEBSITE_ID: WEBSITE_ID });
    expect((await send(server.port, 'GET', '/')).text).toContain('<meta name="odw-analytics" content="on" />');
    expect((await send(server.port, 'POST', '/_e', JSON.stringify({ e: 'login_done', who: 'octocat' }))).status).toBe(204);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://umami.example.com/api/send');
    const headers = new Headers(init?.headers);
    expect(headers.get('user-agent')).toBe(ANALYTICS_USER_AGENT);
    expect([...headers.keys()].sort()).toEqual(['content-type', 'user-agent']);
    expect(JSON.parse(String(init?.body))).toEqual({
      type: 'event',
      payload: { website: WEBSITE_ID, hostname: 'localhost', url: '/', name: 'login_done' },
    });
    expect(String(init?.body)).not.toMatch(/octocat|127\.0\.0\.1|Mozilla/);
  });
});
