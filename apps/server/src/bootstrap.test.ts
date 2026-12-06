import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentials, developer, openDatabase, providerAccount, providerConnection, runMigrations } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRouteDeniedError } from '@odw/provider-sdk';
import { defaultWiring, startServer, type RunningServer } from './bootstrap.js';
import { ConfigError, DEFAULT_FILTERED_MODE_THRESHOLD, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { main } from './main.js';
import { DEFAULT_PROVIDER_IDS, ProviderConfigError, providerEnvName, SELF_MANAGED_CAPABLE } from './providers.js';
import { FAKE_PROVIDER_ID } from './test-support/fixtures/provider.js';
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
    expect(JSON.parse(status.body)).toEqual({ adminExists: false, setupComplete: false, keyBackupConfirmed: false, passkeyAvailable: false });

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

    describe('a base URL the provider refuses (P7-CFG-1)', () => {
      // The self-managed provider that takes only an instance root (the fixture id is the one with an `/api/v3` form).
      const [ROOT_ONLY = ''] = [...SELF_MANAGED_CAPABLE].filter((id) => id !== FAKE_PROVIDER_ID);
      const env = () => ({ ODW_PROVIDERS: ROOT_ONLY, [providerEnvName(ROOT_ONLY, 'BASE_URL')]: 'https://gitlab.example.com/api/v4' });

      it('stops startup before the database, the key or a setup token is created, naming the variable', async () => {
        const { config, secrets, logger, logs } = setup(env());
        const wiring = { ...createTestWiring(), loadRegistry: defaultWiring.loadRegistry };
        const err = await startServer(config, secrets, logger, wiring).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderConfigError);
        expect((err as Error).message).toContain(providerEnvName(ROOT_ONLY, 'BASE_URL'));
        expect((err as Error).message).not.toContain('gitlab.example.com');
        expect(existsSync(config.databasePath)).toBe(false);
        expect(existsSync(config.keyFile)).toBe(false);
        expect(existsSync(config.setupTokenPath)).toBe(false);
        expect(logs.some((l) => l.includes('server.listening'))).toBe(false);
      });

      it('makes main() exit 1 with `odw: <message>` on stderr, like a ConfigError', async () => {
        const base = { ODW_DATA_DIR: join(dir, 'data'), APP_ENCRYPTION_KEY_FILE: join(dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(dir, 'web'), ODW_LOG_LEVEL: 'fatal' };
        for (const [k, v] of Object.entries({ ...base, ...env() })) vi.stubEnv(k, v);
        const stderr: string[] = [];
        const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => (stderr.push(String(chunk)), true));
        const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const before = process.exitCode;
        try {
          await main();
          expect(process.exitCode).toBe(1);
        } finally {
          process.exitCode = before;
          errSpy.mockRestore();
          outSpy.mockRestore();
          vi.unstubAllEnvs();
        }
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toMatch(new RegExp(`^odw: ${providerEnvName(ROOT_ONLY, 'BASE_URL')} is not accepted by the ${ROOT_ONLY} provider: .+\\n$`));
        expect(stderr[0]).not.toContain('gitlab.example.com');
        expect(existsSync(join(dir, 'data', 'odw.db'))).toBe(false);
      });
    });

    it('hands the commit-walk settings to the engine', async () => {
      const defaults = setup();
      const unset = createTestWiring();
      server = await startServer(defaults.config, defaults.secrets, defaults.logger, unset);
      expect(unset.engineDeps()?.commitWalk).toEqual({ filteredThresholdPerYear: DEFAULT_FILTERED_MODE_THRESHOLD });
      await server.close();
      server = undefined;

      const tuned = setup({ ODW_FILTERED_MODE_THRESHOLD: '50000', ODW_COMMIT_WALK_MAX_PAGES: '120' });
      const wiring = createTestWiring();
      server = await startServer(tuned.config, tuned.secrets, tuned.logger, wiring);
      expect(wiring.engineDeps()?.commitWalk).toEqual({ filteredThresholdPerYear: 50_000, maxPagesOverride: 120 });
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

describe('provider base URL validation in the production wiring', () => {
  async function code(p: Promise<URL>): Promise<string> {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return isRouteDeniedError(e) ? e.code : 'other';
    }
  }

  it('uses the SDK validator as is: a host resolving to 192.0.0.8 is refused, with or without the private opt-in', async () => {
    const resolve = async () => ['192.0.0.8'];
    for (const allowPrivateNetwork of [false, true]) {
      expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://forge.example.com', { allowPrivateNetwork, resolve })), String(allowPrivateNetwork)).toBe(
        'forbidden_address',
      );
    }
    expect(await code(defaultWiring.depsSdk.validateBaseUrl('https://forge.example.com', { allowPrivateNetwork: false, resolve: async () => ['203.0.113.20'] }))).toBe('ok');
  });
});
