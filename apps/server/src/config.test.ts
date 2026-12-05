import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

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
    expect(secrets).toEqual({ appEncryptionKey: undefined, sessionSecret: undefined });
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
});
