import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentials, developer, openDatabase, providerAccount, providerConnection, runMigrations } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isRouteDeniedError } from '@odw/provider-sdk';
import { defaultWiring, screenedValidateBaseUrl, specialPurposeScreen, startServer, type RunningServer } from './bootstrap.js';
import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { DEFAULT_PROVIDER_IDS, providerEnvName, SELF_MANAGED_CAPABLE } from './providers.js';
import { createTestWiring } from './test-support/wiring.js';

let dir: string;
let server: RunningServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-boot-'));
  mkdirSync(join(dir, 'web'));
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function setup(extraEnv: Record<string, string> = {}) {
  const { config, secrets } = loadConfig(
    {
      ODW_DATA_DIR: join(dir, 'data'),
      APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'),
      ODW_WEB_DIST: join(dir, 'web'),
      ODW_LOG_LEVEL: 'debug',
      ...extraEnv,
    },
    dir,
  );
  config.port = 0; // ephemeral port for the test (PORT=0 is rejected by loadConfig)
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  return { config, secrets, logger, logs };
}

function send(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: 'localhost:3000', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const get = (port: number, path: string) => send(port, 'GET', path);
const ORIGIN = { origin: 'http://localhost:3000' };

describe('startServer', () => {
  it('generates a key, issues a setup token without logging it, and serves /healthz', async () => {
    const { config, secrets, logger, logs } = setup();
    server = await startServer(config, secrets, logger, createTestWiring());
    expect(server.port).toBeGreaterThan(0);

    const health = await get(server.port, '/healthz');
    expect(health).toEqual({ status: 200, body: '{"status":"ok"}' });
    const status = await get(server.port, '/api/setup/status');
    expect(JSON.parse(status.body)).toEqual({ adminExists: false, setupComplete: false, keyBackupConfirmed: false });

    expect(statSync(config.keyFile).mode & 0o777).toBe(0o600);
    const token = readFileSync(config.setupTokenPath, 'utf8').trim();
    const keyText = readFileSync(config.keyFile, 'utf8').trim();
    const all = logs.join('');
    expect(all).toContain('setup.token_issued');
    expect(all).toContain('key.generated');
    expect(all).not.toContain(token);
    expect(all).not.toContain(keyText);

    await server.close();
    await server.close();
    server = undefined;
  });

  it('refuses to start with ODW_KEY_MISSING when stored credentials use an unknown key', async () => {
    const { config, secrets, logger } = setup();
    mkdirSync(config.dataDir, { recursive: true });
    const h = openDatabase(config.databasePath);
    runMigrations(h.db);
    h.db.insert(developer).values({ id: 'dev-1', displayName: 'Dev' }).run();
    h.db
      .insert(providerAccount)
      .values({ id: 'pa-1', developerId: 'dev-1', provider: 'example', instanceBaseUrl: 'https://example.test', externalAccountId: '1', username: 'dev' })
      .run();
    h.db
      .insert(providerConnection)
      .values({
        id: 'conn-1',
        developerId: 'dev-1',
        providerAccountId: 'pa-1',
        provider: 'example',
        instanceBaseUrl: 'https://example.test',
        externalAccountId: '1',
        credentialScopeKey: 'default',
        authKind: 'oauth',
        authMethodId: 'oauth',
      })
      .run();
    credentials.upsert(h.db, {
      connectionId: 'conn-1',
      field: 'access_token',
      provider: 'example',
      keyId: 'kid-from-a-lost-key',
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAA',
      aadContext: 'ctx',
      expiresAt: null,
      refreshExpiresAt: null,
    });
    h.close();

    await expect(startServer(config, secrets, logger, createTestWiring())).rejects.toMatchObject({ code: 'ODW_KEY_MISSING' });
    expect(existsSync(config.keyFile)).toBe(false);
    expect(existsSync(config.setupTokenPath)).toBe(false);
  });

  it('treats a bodyless POST (no Content-Length) as an empty body over a real socket', async () => {
    const { config, secrets, logger } = setup();
    server = await startServer(config, secrets, logger, createTestWiring());
    const res = await send(server.port, 'POST', '/api/setup/admin', ORIGIN);
    expect(res).toEqual({ status: 401, body: '{"error":"invalid_setup_token"}' });
    const chunked = await send(server.port, 'POST', '/api/setup/admin', { ...ORIGIN, 'transfer-encoding': 'chunked' }, '');
    expect(chunked.status).toBe(401);
  });

  const signIn = (port: number, headers: Record<string, string> = {}) =>
    send(
      port,
      'POST',
      '/api/auth/sign-in/email',
      { ...ORIGIN, 'content-type': 'application/json', ...headers },
      JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password-123' }),
    );

  it('locks out sign-in per client socket address; spoofed client-address headers are ignored', async () => {
    const { config, secrets, logger } = setup();
    server = await startServer(config, secrets, logger, createTestWiring());
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      // Neither a client-sent x-odw-client-ip nor X-Forwarded-For may reset the limit (no proxy is trusted): all
      // requests share the loopback socket address.
      statuses.push((await signIn(server.port, { 'x-odw-client-ip': `203.0.113.${i}`, 'x-forwarded-for': `198.51.100.${i}` })).status);
    }
    // §11.7 (amended, A5): 5 credential failures per sliding 15 min, then lockout; no escalation.
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses.slice(5)).toEqual([429, 429, 429]);
    const locked = await signIn(server.port);
    expect(JSON.parse(locked.body)).toEqual({ error: 'too_many_attempts' });
  });

  it('does not count malformed sign-in requests over a real socket', async () => {
    // Better Auth's own per-minute cap is process-wide and every test here connects from loopback; a trusted loopback
    // proxy gives this test its own client address (203.0.113.10) in both limiters.
    const { config, secrets, logger } = setup({ ODW_TRUSTED_PROXIES: '127.0.0.1, ::1' });
    server = await startServer(config, secrets, logger, createTestWiring());
    const client = { 'x-forwarded-for': '203.0.113.10' };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await send(server.port, 'POST', '/api/auth/sign-in/email', { ...ORIGIN, ...client, 'content-type': 'application/json' }, '{"email":')).status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
    expect((await signIn(server.port, client)).status).toBe(401);
  });

  it('with ODW_TRUSTED_PROXIES set to loopback, keys the lockout on the forwarded client address', async () => {
    const { config, secrets, logger } = setup({ ODW_TRUSTED_PROXIES: '127.0.0.1, ::1' });
    expect(config.trustedProxies).toEqual(['127.0.0.1/32', '::1/128']);
    server = await startServer(config, secrets, logger, createTestWiring());
    const attacker = { 'x-forwarded-for': '203.0.113.66' };
    for (let i = 0; i < 5; i++) expect((await signIn(server.port, attacker)).status).toBe(401);
    expect((await signIn(server.port, attacker)).status).toBe(429);
    // A spoofed leftmost entry does not help: the rightmost untrusted address is still the attacker.
    expect((await signIn(server.port, { 'x-forwarded-for': '198.51.100.1, 203.0.113.66' })).status).toBe(429);
    // Another client behind the same proxy is unaffected.
    expect((await signIn(server.port, { 'x-forwarded-for': '203.0.113.77' })).status).toBe(401);
  });

  it('accepts IPv4-mapped ODW_TRUSTED_PROXIES entries and starts', async () => {
    const { config, secrets, logger } = setup({ ODW_TRUSTED_PROXIES: '::ffff:192.0.2.3, ::ffff:10.0.0.0/104' });
    expect(config.trustedProxies).toEqual(['192.0.2.3/32', '10.0.0.0/8']);
    server = await startServer(config, secrets, logger, createTestWiring());
    expect((await send(server.port, 'GET', '/healthz', {})).status).toBe(200);
  });

  it('refuses an invalid ODW_TRUSTED_PROXIES at startup with a ConfigError naming the variable', () => {
    expect(() => setup({ ODW_TRUSTED_PROXIES: '10.0.0.0/8, 10.0.0.1/33' })).toThrow(ConfigError);
    expect(() => setup({ ODW_TRUSTED_PROXIES: '10.0.0.0/8, 10.0.0.1/33' })).toThrow('ODW_TRUSTED_PROXIES entry 2');
  });

  it('rejects a SESSION_SECRET shorter than 32 characters', async () => {
    const { config, secrets, logger } = setup();
    await expect(startServer(config, { ...secrets, sessionSecret: 'too-short' }, logger, createTestWiring())).rejects.toThrow('SESSION_SECRET');
  });

  describe('provider connections and sync', () => {
    const [PROVIDER = ''] = DEFAULT_PROVIDER_IDS;

    it('wires the registry, the engine and the scheduler, guards the new routes, and stops the engine on close', async () => {
      const secret = ['client', 'secret', 'for', 'boot', 'test', '42'].join('-');
      const { config, secrets, logger, logs } = setup({
        [providerEnvName(PROVIDER, 'CLIENT_ID')]: 'Iv1.boot',
        [providerEnvName(PROVIDER, 'CLIENT_SECRET')]: secret,
        ODW_SYNC_CRON: '15 4 * * *',
      });
      const wiring = createTestWiring();
      server = await startServer(config, secrets, logger, wiring);

      // Every default provider is requested; only the first has client values configured.
      const presence = Object.fromEntries(
        DEFAULT_PROVIDER_IDS.map((id) => [id, id === PROVIDER ? { clientId: true, clientSecret: true } : { clientId: false, clientSecret: false }]),
      );
      expect(wiring.registryRequests).toEqual([{ ids: [...DEFAULT_PROVIDER_IDS], clients: presence }]);
      const engine = wiring.engine();
      expect(engine?.started).toBe(true);
      const deps = wiring.engineDeps();
      expect(deps?.registry.list().length).toBeGreaterThan(0);
      expect(typeof deps?.providerDeps).toBe('function');

      for (const path of ['/api/providers', '/api/connections', '/api/sync', '/api/identity/aliases']) {
        expect(await get(server.port, path)).toEqual({ status: 401, body: '{"error":"unauthorized"}' });
      }
      const write = await send(server.port, 'POST', '/api/connections/token', { 'content-type': 'application/json' }, '{}');
      expect(write.status).toBe(403);

      const armed = logs.map((l) => JSON.parse(l) as { event?: string; cron?: string; nextRun?: string | null }).find((l) => l.event === 'scheduler.started');
      expect(armed?.cron).toBe('15 4 * * *');
      expect(armed?.nextRun).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(logs.join('')).not.toContain(secret);

      await server.close();
      expect(engine?.stopped).toBe(true);
      await server.close(); // idempotent
      server = undefined;
    });

    it('hands each self-managed base URL to the registry, and none to the other providers', async () => {
      const selfManaged = [...SELF_MANAGED_CAPABLE];
      const env = Object.fromEntries(selfManaged.map((id, i) => [providerEnvName(id, 'BASE_URL'), `https://forge-${i}.example.com`]));
      const { config, secrets, logger } = setup(env);
      const wiring = createTestWiring();
      server = await startServer(config, secrets, logger, wiring);
      const expected = Object.fromEntries(
        DEFAULT_PROVIDER_IDS.map((id) => {
          const i = selfManaged.indexOf(id);
          return [id, { clientId: false, clientSecret: false, ...(i >= 0 ? { baseUrl: `https://forge-${i}.example.com` } : {}) }];
        }),
      );
      expect(wiring.registryRequests).toEqual([{ ids: [...DEFAULT_PROVIDER_IDS], clients: expected }]);
    });

    it('refuses a plain-http self-managed base URL at startup with a ConfigError naming the variable', () => {
      const [id = ''] = [...SELF_MANAGED_CAPABLE];
      expect(() => setup({ [providerEnvName(id, 'BASE_URL')]: 'http://forge.example.com' })).toThrow(ConfigError);
      expect(() => setup({ [providerEnvName(id, 'BASE_URL')]: 'http://forge.example.com' })).toThrow(`${providerEnvName(id, 'BASE_URL')} must use https`);
    });

    it('arms the maintenance job with the configured cron and backup directory, and mounts the account routes', async () => {
      const { config, secrets, logger, logs } = setup({ ODW_BACKUP_DIR: join(dir, 'backups'), ODW_MAINTENANCE_CRON: '45 2 * * *', ODW_BACKUP_RETENTION_DAYS: '3' });
      server = await startServer(config, secrets, logger, createTestWiring());
      const armed = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'maintenance.started');
      expect(armed).toMatchObject({ cron: '45 2 * * *', backups: true, retentionDays: 3 });
      expect(armed?.['nextRun']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      for (const path of ['/api/account/export', '/api/account/delete-everything']) {
        const res = await send(server.port, 'POST', path, { 'content-type': 'application/json', ...ORIGIN }, '{}');
        expect(res, path).toEqual({ status: 401, body: '{"error":"unauthorized"}' });
      }
    });

    it('logs that automatic backups are off when ODW_BACKUP_DIR is unset', async () => {
      const { config, secrets, logger, logs } = setup();
      server = await startServer(config, secrets, logger, createTestWiring());
      const armed = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['event'] === 'maintenance.started');
      expect(armed).toMatchObject({ cron: '30 3 * * *', backups: false });
    });

    it('does not start serving when the sync engine cannot be built', async () => {
      const { config, secrets, logger } = setup();
      await expect(startServer(config, secrets, logger, createTestWiring({ failEngine: new Error('engine unavailable') }))).rejects.toThrow('engine unavailable');
      // The database was closed: a later start on the same data directory succeeds.
      server = await startServer(config, secrets, logger, createTestWiring());
      expect((await get(server.port, '/healthz')).status).toBe(200);
    });
  });
});

describe('special-purpose provider addresses', () => {
  /** A validator whose resolver maps every host to `addresses`, recording the hosts asked for. */
  function resolvingTo(...addresses: string[]) {
    const asked: string[] = [];
    const validate = screenedValidateBaseUrl(async (host) => {
      asked.push(host);
      return addresses;
    });
    return { validate, asked };
  }

  async function code(p: Promise<URL>): Promise<string> {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return isRouteDeniedError(e) ? e.code : 'other';
    }
  }

  const strict = { allowPrivateNetwork: false };
  const optIn = { allowPrivateNetwork: true };

  it('classifies the ranges the SDK screen lets through', () => {
    expect(specialPurposeScreen('192.0.0.170')).toBe('forbidden');
    expect(specialPurposeScreen('192.0.0.8')).toBe('forbidden');
    expect(specialPurposeScreen('198.18.0.1')).toBe('private');
    expect(specialPurposeScreen('198.19.255.254')).toBe('private');
    expect(specialPurposeScreen('100::1')).toBe('forbidden');
    expect(specialPurposeScreen('64:ff9b::7f00:1')).toBe('forbidden');
    expect(specialPurposeScreen('64:ff9b::127.0.0.1')).toBe('forbidden');
    expect(specialPurposeScreen('64:ff9b::a9fe:a9fe')).toBe('forbidden');
    expect(specialPurposeScreen('64:ff9b::a14:1e28')).toBe('private');
    expect(specialPurposeScreen('64:ff9b::c000:aa')).toBe('forbidden');
    expect(specialPurposeScreen('2002:7f00:1::')).toBe('forbidden');
    expect(specialPurposeScreen('2002:c0a8:101::1')).toBe('private');
    expect(specialPurposeScreen('::ffff:192.0.0.170')).toBe('forbidden');
    // Documentation and public addresses stay public.
    expect(specialPurposeScreen('203.0.113.20')).toBe('public');
    expect(specialPurposeScreen('198.51.100.7')).toBe('public');
    expect(specialPurposeScreen('198.20.0.1')).toBe('public');
    expect(specialPurposeScreen('192.0.2.1')).toBe('public');
    expect(specialPurposeScreen('64:ff9b::cb00:7114')).toBe('public');
    expect(specialPurposeScreen('2002:cb00:7114::')).toBe('public');
    expect(specialPurposeScreen('2001:db8::1')).toBe('public');
    expect(specialPurposeScreen('101::1')).toBe('public');
  });

  it('refuses a host that resolves into a forbidden special-purpose range, with or without the private opt-in', async () => {
    for (const address of ['64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2002:a9fe:a9fe::', '192.0.0.170', '100::1']) {
      expect(await code(resolvingTo(address).validate('https://forge.example.com', strict)), address).toBe('forbidden_address');
      expect(await code(resolvingTo(address).validate('https://forge.example.com', optIn)), address).toBe('forbidden_address');
    }
    // One bad address among good ones is enough.
    expect(await code(resolvingTo('203.0.113.20', '64:ff9b::7f00:1').validate('https://forge.example.com', strict))).toBe('forbidden_address');
  });

  it('treats a private special-purpose range like any private address: allowed only with the opt-in', async () => {
    for (const address of ['198.18.0.1', '64:ff9b::a14:1e28', '2002:c0a8:101::1']) {
      expect(await code(resolvingTo(address).validate('https://forge.example.com', strict)), address).toBe('forbidden_address');
      expect(await code(resolvingTo(address).validate('https://forge.example.com', optIn)), address).toBe('ok');
    }
  });

  it('screens a literal address host and keeps every SDK check', async () => {
    const r = resolvingTo('203.0.113.20');
    expect(await code(r.validate('https://[64:ff9b::7f00:1]', strict))).toBe('forbidden_address');
    expect(await code(r.validate('https://[2002:7f00:1::]/gitlab', optIn))).toBe('forbidden_address');
    expect(await code(r.validate('https://192.0.0.170', optIn))).toBe('forbidden_address');
    expect(await code(r.validate('https://127.0.0.1', optIn))).toBe('forbidden_address');
    expect(await code(r.validate('http://forge.example.com', strict))).toBe('insecure_base_url');
    expect(r.asked).toEqual([]);
    const url = await r.validate('https://forge.example.com/gitlab/', strict);
    expect(url.href).toBe('https://forge.example.com/gitlab');
    expect(r.asked).toEqual(['forge.example.com']);
  });

  it('is what the production wiring validates base URLs with (a literal host needs no DNS)', async () => {
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://[64:ff9b::7f00:1]', strict))).toBe('forbidden_address');
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://[2002:a9fe:a9fe::]', optIn))).toBe('forbidden_address');
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://[100::1]', optIn))).toBe('forbidden_address');
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://198.18.0.1', strict))).toBe('forbidden_address');
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://198.18.0.1', optIn))).toBe('ok');
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://203.0.113.20', strict))).toBe('ok');
  });
});
