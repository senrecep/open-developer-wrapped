import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';
import { DEFAULT_SYNC_CRON } from './jobs/scheduler.js';
import { DEFAULT_PROVIDER_IDS, providerEnvName } from './providers.js';

const [DEFAULT_PROVIDER = ''] = DEFAULT_PROVIDER_IDS;

describe('loadConfig', () => {
  it('uses safe defaults relative to cwd; the public origin follows PORT', () => {
    const { config, secrets } = loadConfig({ PORT: '8080' }, '/srv/odw');
    expect(config).toMatchObject({
      publicOrigin: 'http://localhost:8080',
      secure: false,
      allowedHosts: ['localhost:8080'],
      port: 8080,
      dataDir: '/srv/odw/data',
      databasePath: '/srv/odw/data/odw.db',
      setupTokenPath: '/srv/odw/data/setup-token',
      keyFile: '/srv/odw/secrets/odw.key',
      logLevel: 'info',
    });
    expect(secrets).toEqual({ appEncryptionKey: undefined, sessionSecret: undefined, providerClientSecrets: {} });
    expect(config).toMatchObject({ providers: [...DEFAULT_PROVIDER_IDS], syncCron: DEFAULT_SYNC_CRON, allowPrivateProviderHosts: false, providerClientIds: {} });
  });

  it('derives secure mode and allowed hosts from ODW_PUBLIC_URL and treats empty strings as unset', () => {
    const { config, secrets } = loadConfig({ ODW_PUBLIC_URL: 'https://ODW.example.test', ODW_ALLOWED_HOSTS: '', SESSION_SECRET: '' }, '/');
    expect(config.publicOrigin).toBe('https://odw.example.test');
    expect(config.secure).toBe(true);
    expect(config.allowedHosts).toEqual(['odw.example.test']);
    expect(secrets.sessionSecret).toBeUndefined();
  });

  it.each([
    [{ ODW_PUBLIC_URL: 'https://odw.example.test/app' }, 'origin'],
    [{ ODW_PUBLIC_URL: 'https://user:pw@odw.example.test' }, 'credentials'],
    [{ ODW_PUBLIC_URL: 'ftp://odw.example.test' }, 'http or https'],
    [{ PORT: '0' }, 'PORT'],
    [{ PORT: 'abc' }, 'PORT'],
    [{ ODW_LOG_LEVEL: 'loud' }, 'ODW_LOG_LEVEL'],
    [{ ODW_ALLOWED_HOSTS: 'bad host/' }, 'ODW_ALLOWED_HOSTS'],
  ])('rejects %j', (env, fragment) => {
    expect(() => loadConfig(env, '/')).toThrow(ConfigError);
    expect(() => loadConfig(env, '/')).toThrow(fragment);
  });

  it('never echoes a secret-bearing public URL in its error', () => {
    const env = { ODW_PUBLIC_URL: 'https://user:hunter2-secret@odw.example.test' };
    expect(() => loadConfig(env, '/')).toThrow(ConfigError);
    let caught: unknown;
    try {
      loadConfig(env, '/');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as ConfigError).message;
    expect(message).toContain('ODW_PUBLIC_URL');
    expect(message).not.toContain('hunter2');
  });

  describe('provider settings', () => {
    it('parses ODW_PROVIDERS case-insensitively, dropping blanks and duplicates', () => {
      const raw = ` ${DEFAULT_PROVIDER.toUpperCase()} , ,${DEFAULT_PROVIDER}`;
      expect(loadConfig({ ODW_PROVIDERS: raw }, '/').config.providers).toEqual([DEFAULT_PROVIDER]);
      expect(loadConfig({ ODW_PROVIDERS: '' }, '/').config.providers).toEqual([...DEFAULT_PROVIDER_IDS]);
    });

    it('refuses an unknown provider id with a ConfigError naming it', () => {
      expect(() => loadConfig({ ODW_PROVIDERS: `${DEFAULT_PROVIDER},nosuchforge` }, '/')).toThrow(ConfigError);
      expect(() => loadConfig({ ODW_PROVIDERS: 'nosuchforge' }, '/')).toThrow('"nosuchforge"');
    });

    it('accepts a valid ODW_SYNC_CRON and refuses an invalid one', () => {
      expect(loadConfig({ ODW_SYNC_CRON: ' 30 2 * * 1 ' }, '/').config.syncCron).toBe('30 2 * * 1');
      for (const bad of ['not a cron', '61 * * * *', '* * * *']) {
        expect(() => loadConfig({ ODW_SYNC_CRON: bad }, '/')).toThrow('ODW_SYNC_CRON');
      }
    });

    it('reads ODW_ALLOW_PRIVATE_PROVIDER_HOSTS as 0 or 1 only', () => {
      expect(loadConfig({ ODW_ALLOW_PRIVATE_PROVIDER_HOSTS: '1' }, '/').config.allowPrivateProviderHosts).toBe(true);
      expect(loadConfig({ ODW_ALLOW_PRIVATE_PROVIDER_HOSTS: '0' }, '/').config.allowPrivateProviderHosts).toBe(false);
      for (const bad of ['true', 'yes', '2']) {
        expect(() => loadConfig({ ODW_ALLOW_PRIVATE_PROVIDER_HOSTS: bad }, '/')).toThrow('ODW_ALLOW_PRIVATE_PROVIDER_HOSTS must be 0 or 1');
      }
    });

    it('keeps the client id in config and the client secret with the secrets', () => {
      const secret = ['cs', 'example', 'value', '0123456789'].join('-');
      const env = { [providerEnvName(DEFAULT_PROVIDER, 'CLIENT_ID')]: ' Iv1.example ', [providerEnvName(DEFAULT_PROVIDER, 'CLIENT_SECRET')]: secret };
      const { config, secrets, warnings } = loadConfig(env, '/');
      expect(config.providerClientIds).toEqual({ [DEFAULT_PROVIDER]: 'Iv1.example' });
      expect(secrets.providerClientSecrets).toEqual({ [DEFAULT_PROVIDER]: secret });
      expect(JSON.stringify(config)).not.toContain(secret);
      expect(warnings).toEqual([]);
    });

    it('warns when a client secret is set without a client id, and ignores blank values', () => {
      const secret = ['cs', 'example', 'value', 'abcdef'].join('-');
      const { config, secrets, warnings } = loadConfig({ [providerEnvName(DEFAULT_PROVIDER, 'CLIENT_SECRET')]: secret }, '/');
      expect(config.providerClientIds).toEqual({});
      expect(secrets.providerClientSecrets).toEqual({ [DEFAULT_PROVIDER]: secret });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('without a client id');
      expect(warnings[0]).not.toContain(secret);

      const blank = loadConfig({ [providerEnvName(DEFAULT_PROVIDER, 'CLIENT_ID')]: '  ', [providerEnvName(DEFAULT_PROVIDER, 'CLIENT_SECRET')]: '' }, '/');
      expect(blank.config.providerClientIds).toEqual({});
      expect(blank.secrets.providerClientSecrets).toEqual({});
      expect(blank.warnings).toEqual([]);
    });
  });
});
