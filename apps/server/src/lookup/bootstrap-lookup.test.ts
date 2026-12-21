// The public lookup as the real server wires it: off by default (no route, no provider request), refused at start
// without its configuration, and on with ODW_PUBLIC_LOOKUP=on through the provider-sdk transport with the instance
// token in the authorization header only. The global fetch is a spy: no request leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOOKUP_PROVIDER as BITBUCKET } from '@odw/provider-bitbucket';
import { LOOKUP_PROVIDER } from '@odw/provider-github';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOKUP_USER_AGENT, startServer, type RunningServer } from '../bootstrap.js';
import { ConfigError, loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { lookupUserBody, SYNTHETIC_LOOKUP_TOKEN } from '../test-support/fixtures/lookup.js';
import { PRIVACY_CONTENT_SECURITY_POLICY } from '../http/security.js';
import { createTestWiring } from '../test-support/wiring.js';
import { loadLookupConfig } from './config.js';

const INDEX = '<!doctype html><html><head><title>ODW</title></head><body><div id="root"></div></body></html>';
/** The lookup marker with only the default privacy link: the built-in /privacy page of the instance. */
const DEFAULT_MARKER = '<meta name="odw-lookup" content="on" data-privacy-url="http://localhost:3000/privacy" />';
const P = LOOKUP_PROVIDER.provider;
const BB = BITBUCKET.provider;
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

function get(port: number, path: string, method = 'GET', body?: string): Promise<{ status: number; text: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: 'localhost:3000', ...(body !== undefined ? { 'content-type': 'application/json', origin: 'http://localhost:3000' } : {}) };
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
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
    expect(page.text).toContain(DEFAULT_MARKER);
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

  it('ODW_OPERATOR_CONTACT and ODW_PRIVACY_URL ride on the lookup marker (escaped) for /privacy/erasure; ignored with the lookup off', async () => {
    const privacy = { ODW_OPERATOR_CONTACT: 'privacy@example.org', ODW_PRIVACY_URL: 'https://example.org/privacy?a=1&b=2' };
    const off = await boot(privacy);
    expect((await get(off.port, '/privacy/erasure')).text).toBe(INDEX);
    await servers.pop()!.close();

    const s = await boot({ ODW_PUBLIC_LOOKUP: 'on', ODW_TURNSTILE: 'off', ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN, ...privacy }, true);
    const page = await get(s.port, '/privacy/erasure');
    expect(page.status).toBe(200);
    expect(page.text).toContain(
      '<meta name="odw-lookup" content="on" data-operator-contact="{&quot;kind&quot;:&quot;email&quot;,&quot;value&quot;:&quot;privacy@example.org&quot;}" data-privacy-url="https://example.org/privacy?a=1&amp;b=2" />',
    );
  });

  it('ODW_BITBUCKET_LOOKUP=on: Bitbucket sign-in and the own-token lane are wired (no username lane), and generate needs a session', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const base = { ODW_PUBLIC_LOOKUP: 'on', ODW_TURNSTILE: 'off', ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN };
    const generate = `/api/me/report/${new Date().getUTCFullYear()}/generate`;
    // Off: no generate route, no Bitbucket sign-in.
    const off = await boot(base, true);
    expect((await get(off.port, generate, 'POST', '{}')).status).toBe(404);
    expect((await get(off.port, '/login')).text).not.toContain(BB);
    await servers.pop()!.close();
    lines = [];

    const secret = ['bb', 'synthetic', 'consumer', 'secret'].join('-');
    const s = await boot({ ...base, ODW_BITBUCKET_LOOKUP: 'on', ODW_BITBUCKET_LOGIN_CLIENT_ID: 'bb-consumer-key', ODW_BITBUCKET_LOGIN_CLIENT_SECRET: secret }, true);
    const enabled = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'lookup.enabled');
    expect(enabled).toMatchObject({ lanes: [P], ownLanes: [BB] });
    const page = await get(s.port, '/login');
    expect(page.text).toMatch(new RegExp(`<meta name="odw-sign-in" content="on" data-providers="[^"]*${BB}`));
    // The lookup marker names no Bitbucket lane: there is no lookup by username.
    expect(page.text).toContain(DEFAULT_MARKER);
    expect((await get(s.port, `/api/lookup/${BB}/octocat`)).status).toBe(404);
    // The route exists behind the signed-in guard.
    expect((await get(s.port, generate, 'POST', '{}')).status).toBe(401);
    expect((await get(s.port, '/api/me/report-jobs/AAAAAAAAAAAAAAAAAAAAAA')).status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain(secret);
  });
});

describe('built-in privacy policy (ODW_PUBLIC_LOOKUP=on without ODW_PRIVACY_FILE)', () => {
  const on = { ODW_PUBLIC_LOOKUP: 'on', ODW_TURNSTILE: 'off', ODW_GITHUB_LOOKUP_TOKEN: SYNTHETIC_LOOKUP_TOKEN };

  it('serves the rendered page with the operator env escaped, the script-free CSP, and links it from the marker', async () => {
    const s = await boot({ ...on, ODW_OPERATOR_NAME: 'Octo <Cat> & Co', ODW_OPERATOR_CONTACT: 'privacy@example.org' }, true);
    const page = await get(s.port, '/privacy');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toBe(PRIVACY_CONTENT_SECURITY_POLICY);
    expect(page.text).toContain('run by Octo &lt;Cat&gt; &amp; Co');
    expect(page.text).toContain('<a href="mailto:privacy@example.org">privacy@example.org</a>');
    expect(page.text).toContain('<a href="http://localhost:3000/privacy/erasure">');
    expect(page.text).not.toMatch(/<script/i);
    const erasure = await get(s.port, '/privacy/erasure');
    expect(erasure.text).toContain('data-privacy-url="http://localhost:3000/privacy"');
    expect(erasure.headers['content-security-policy']).not.toBe(PRIVACY_CONTENT_SECURITY_POLICY);
  });

  it('names sign-in providers only when visitors can sign up', async () => {
    const login = { ...on, ODW_BITBUCKET_LOOKUP: 'on', ODW_BITBUCKET_LOGIN_CLIENT_ID: 'bb-consumer-key', ODW_BITBUCKET_LOGIN_CLIENT_SECRET: ['bb', 'synthetic', 'secret'].join('-') };
    const owner = await boot(login, true);
    expect((await get(owner.port, '/privacy')).text).not.toContain('Sign-in providers');
    const open = await boot({ ...login, ODW_PUBLIC_SIGNUP: 'on' }, true);
    expect((await get(open.port, '/privacy')).text).toContain('Sign-in providers');
  });

  it('ODW_PRIVACY_URL set: the marker keeps it, the built-in page is still served', async () => {
    const s = await boot({ ...on, ODW_PRIVACY_URL: 'https://example.org/privacy' }, true);
    expect((await get(s.port, '/privacy/erasure')).text).toContain('data-privacy-url="https://example.org/privacy"');
    expect((await get(s.port, '/privacy')).text).toContain('<h1>Privacy policy</h1>');
  });

  it('ODW_PRIVACY_FILE wins over the built-in page', async () => {
    const file = join(dir, 'policy.html');
    writeFileSync(file, '<p>operator file</p>');
    const s = await boot({ ...on, ODW_PRIVACY_FILE: file }, true);
    const page = await get(s.port, '/privacy');
    expect(page.text).toBe('<p>operator file</p>');
    expect(page.headers['content-security-policy']).toBe(PRIVACY_CONTENT_SECURITY_POLICY);
    // The file route never set a default link: the marker is as before.
    expect((await get(s.port, '/privacy/erasure')).text).toContain('<meta name="odw-lookup" content="on" />');
  });

  it('lookup off: /privacy stays the SPA fallback', async () => {
    const s = await boot({ ODW_OPERATOR_NAME: 'Example Operator' });
    const page = await get(s.port, '/privacy');
    expect(page.text).toBe(INDEX);
    expect(page.headers['content-security-policy']).not.toBe(PRIVACY_CONTENT_SECURITY_POLICY);
  });
});
