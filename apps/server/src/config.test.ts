import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_FILTERED_MODE_THRESHOLD, loadConfig, loadLookupConfig } from './config.js';
import { DEFAULT_MAINTENANCE_CRON } from './jobs/maintenance.js';
import { DEFAULT_SYNC_CRON } from './jobs/scheduler.js';
import { DEFAULT_PROVIDER_IDS, providerEnvName, SELF_MANAGED_CAPABLE } from './providers.js';

const [DEFAULT_PROVIDER = ''] = DEFAULT_PROVIDER_IDS;
// Ids come from the exported lists, never written out (R12).
const [SELF_MANAGED = '', SELF_MANAGED_2 = ''] = [...SELF_MANAGED_CAPABLE];
const [CLOUD_ONLY = ''] = DEFAULT_PROVIDER_IDS.filter((id) => !SELF_MANAGED_CAPABLE.has(id));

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
    expect(secrets).toEqual({ appEncryptionKey: undefined, sessionSecret: undefined, providerClientSecrets: {}, loginProviders: [] });
    expect(config).toMatchObject({ providers: [...DEFAULT_PROVIDER_IDS], syncCron: DEFAULT_SYNC_CRON, allowPrivateProviderHosts: false, providerClientIds: {}, providerBaseUrls: {} });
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

  describe('provider base URLs (self-managed instances)', () => {
    const name = providerEnvName(SELF_MANAGED, 'BASE_URL');

    it('reads ODW_<ID>_BASE_URL for each enabled self-managed-capable provider, trimmed and kept as written', () => {
      const env = { [name]: ' https://forge.example.com ', [providerEnvName(SELF_MANAGED_2, 'BASE_URL')]: 'https://code.example.com/gitlab' };
      const { config, warnings } = loadConfig(env, '/');
      expect(config.providerBaseUrls).toEqual({ [SELF_MANAGED]: 'https://forge.example.com', [SELF_MANAGED_2]: 'https://code.example.com/gitlab' });
      expect(warnings).toEqual([]);
    });

    it('accepts a port, a path prefix and a trailing slash', () => {
      for (const ok of ['https://forge.example.com:8443', 'https://forge.example.com/', 'https://forge.example.com/tools/forge/', 'https://203.0.113.7']) {
        expect(loadConfig({ [name]: ok }, '/').config.providerBaseUrls).toEqual({ [SELF_MANAGED]: ok });
      }
    });

    it('treats an empty value as unset', () => {
      expect(loadConfig({ [name]: '' }, '/').config.providerBaseUrls).toEqual({});
      expect(loadConfig({ [name]: '   ' }, '/').config.providerBaseUrls).toEqual({});
    });

    it('ignores the base URL of a provider that is not enabled', () => {
      const env = { ODW_PROVIDERS: CLOUD_ONLY, [name]: 'http://not-even-https.example.com' };
      expect(loadConfig(env, '/').config.providerBaseUrls).toEqual({});
    });

    it('never reads a base URL for a cloud-only provider, even a malformed one', () => {
      const env = { [providerEnvName(CLOUD_ONLY, 'BASE_URL')]: 'http://user:pw@bad host/?q#f' };
      const { config } = loadConfig(env, '/');
      expect(config.providers).toContain(CLOUD_ONLY);
      expect(config.providerBaseUrls).toEqual({});
    });

    it.each([
      ['not a url', 'is not a valid URL'],
      ['forge.example.com', 'is not a valid URL'],
      ['http://forge.example.com', 'must use https'],
      ['ftp://forge.example.com', 'must use https'],
      ['https://user:pw@forge.example.com', 'must not contain credentials'],
      ['https://token@forge.example.com', 'must not contain credentials'],
      ['https://forge.example.com/?private_token=x', 'must not contain a query'],
      ['https://forge.example.com/?', 'must not contain a query'],
      ['https://forge.example.com/#top', 'must not contain a fragment'],
      ['https://forge.example.com/#', 'must not contain a fragment'],
    ])('rejects %j with a ConfigError naming the variable', (raw, fragment) => {
      expect(() => loadConfig({ [name]: raw }, '/')).toThrow(ConfigError);
      expect(() => loadConfig({ [name]: raw }, '/')).toThrow(`${name} ${fragment}`);
    });

    it('never echoes the URL in its error (it could carry a credential)', () => {
      const secret = ['hunter2', 'base', 'url'].join('-');
      let caught: unknown;
      try {
        loadConfig({ [name]: `https://admin:${secret}@forge.example.com` }, '/');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).message).not.toContain(secret);
      expect((caught as ConfigError).message).not.toContain('forge.example.com');
    });
  });

  describe('extra provider instances (P8-A31)', () => {
    const name = providerEnvName(SELF_MANAGED, 'EXTRA_BASE_URLS');

    it('reads ODW_<ID>_EXTRA_BASE_URLS as a comma-separated list, each entry trimmed and kept as written', () => {
      const { config, warnings } = loadConfig({ [name]: ' https://forge-a.example.com , https://forge-b.example.com/tools/ ,' }, '/');
      expect(config.providerExtraBaseUrls).toEqual({ [SELF_MANAGED]: ['https://forge-a.example.com', 'https://forge-b.example.com/tools/'] });
      expect(warnings).toEqual([]);
      expect(loadConfig({}, '/').config.providerExtraBaseUrls).toEqual({});
      expect(loadConfig({ [name]: ' , ' }, '/').config.providerExtraBaseUrls).toEqual({});
    });

    it('ignores the list of a provider that is not enabled or is cloud only', () => {
      expect(loadConfig({ ODW_PROVIDERS: CLOUD_ONLY, [name]: 'http://bad.example.com' }, '/').config.providerExtraBaseUrls).toEqual({});
      expect(loadConfig({ [providerEnvName(CLOUD_ONLY, 'EXTRA_BASE_URLS')]: 'http://user:pw@bad host/' }, '/').config.providerExtraBaseUrls).toEqual({});
    });

    it('checks every entry like a base URL and never echoes it', () => {
      const secret = ['hunter2', 'extra', 'url'].join('-');
      for (const [raw, fragment] of [
        ['http://forge.example.com', 'must use https'],
        [`https://admin:${secret}@forge.example.com`, 'must not contain credentials'],
        ['https://forge.example.com/?q=1', 'must not contain a query'],
      ] as const) {
        let caught: unknown;
        try {
          loadConfig({ [name]: `https://ok.example.com,${raw}` }, '/');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ConfigError);
        expect((caught as ConfigError).message).toBe(`${name} ${fragment}`);
        expect((caught as ConfigError).message).not.toContain(secret);
      }
    });

    it('refuses more than 16 instances', () => {
      const list = (n: number) => Array.from({ length: n }, (_, i) => `https://forge-${i}.example.com`).join(',');
      expect(loadConfig({ [name]: list(16) }, '/').config.providerExtraBaseUrls[SELF_MANAGED]).toHaveLength(16);
      expect(() => loadConfig({ [name]: list(17) }, '/')).toThrow(`${name} lists more than 16 instances`);
    });
  });

  describe('commit-walk settings', () => {
    it('defaults: filtered mode above 20,000 commits per year, provider walk caps', () => {
      const { config } = loadConfig({}, '/');
      expect(config.filteredModeThreshold).toBe(DEFAULT_FILTERED_MODE_THRESHOLD);
      expect(DEFAULT_FILTERED_MODE_THRESHOLD).toBe(20_000);
      expect(config.commitWalkMaxPages).toBeNull();
      expect(loadConfig({ ODW_FILTERED_MODE_THRESHOLD: '', ODW_COMMIT_WALK_MAX_PAGES: ' ' }, '/').config).toMatchObject({
        filteredModeThreshold: 20_000,
        commitWalkMaxPages: null,
      });
    });

    it('reads both variables within their ranges', () => {
      expect(loadConfig({ ODW_FILTERED_MODE_THRESHOLD: '1000', ODW_COMMIT_WALK_MAX_PAGES: '1' }, '/').config).toMatchObject({
        filteredModeThreshold: 1_000,
        commitWalkMaxPages: 1,
      });
      expect(loadConfig({ ODW_FILTERED_MODE_THRESHOLD: ' 10000000 ', ODW_COMMIT_WALK_MAX_PAGES: '100000' }, '/').config).toMatchObject({
        filteredModeThreshold: 10_000_000,
        commitWalkMaxPages: 100_000,
      });
    });

    it('rejects out-of-range or non-integer values with an error naming the variable', () => {
      for (const bad of ['999', '10000001', '-1', '2e4', '20000.5', 'many']) {
        expect(() => loadConfig({ ODW_FILTERED_MODE_THRESHOLD: bad }, '/'), bad).toThrow(ConfigError);
        expect(() => loadConfig({ ODW_FILTERED_MODE_THRESHOLD: bad }, '/'), bad).toThrow('ODW_FILTERED_MODE_THRESHOLD must be');
      }
      expect(() => loadConfig({ ODW_FILTERED_MODE_THRESHOLD: '999' }, '/')).toThrow('ODW_FILTERED_MODE_THRESHOLD must be between 1000 and 10000000');
      for (const bad of ['0', '100001', '-3', '1.5', 'all']) {
        expect(() => loadConfig({ ODW_COMMIT_WALK_MAX_PAGES: bad }, '/'), bad).toThrow('ODW_COMMIT_WALK_MAX_PAGES must be');
      }
    });
  });

  describe('backup and maintenance settings', () => {
    it('defaults: no scheduled backups, 7 days retention, 03:30 maintenance, 2048 MB size warning', () => {
      const { config } = loadConfig({}, '/srv/odw');
      expect(config).toMatchObject({ backupDir: null, backupRetentionDays: 7, maintenanceCron: '30 3 * * *', dbSizeWarnMb: 2048 });
      expect(config.maintenanceCron).toBe(DEFAULT_MAINTENANCE_CRON);
      expect(loadConfig({ ODW_BACKUP_DIR: '', ODW_BACKUP_RETENTION_DAYS: '', ODW_MAINTENANCE_CRON: '', ODW_DB_SIZE_WARN_MB: '' }, '/').config).toMatchObject({
        backupDir: null,
        backupRetentionDays: 7,
        maintenanceCron: '30 3 * * *',
        dbSizeWarnMb: 2048,
      });
    });

    it('resolves ODW_BACKUP_DIR against cwd and reads the numeric settings', () => {
      const { config } = loadConfig({ ODW_BACKUP_DIR: './backups', ODW_BACKUP_RETENTION_DAYS: '30', ODW_MAINTENANCE_CRON: ' 0 4 * * 0 ', ODW_DB_SIZE_WARN_MB: '0' }, '/srv/odw');
      expect(config).toMatchObject({ backupDir: '/srv/odw/backups', backupRetentionDays: 30, maintenanceCron: '0 4 * * 0', dbSizeWarnMb: 0 });
      expect(loadConfig({ ODW_BACKUP_DIR: '/var/backups/odw' }, '/srv').config.backupDir).toBe('/var/backups/odw');
      expect(loadConfig({ ODW_BACKUP_RETENTION_DAYS: '1' }, '/').config.backupRetentionDays).toBe(1);
      expect(loadConfig({ ODW_BACKUP_RETENTION_DAYS: '365' }, '/').config.backupRetentionDays).toBe(365);
    });

    it('rejects invalid values with an error naming the variable', () => {
      for (const bad of ['0', '366', '-1', '7.5', 'seven', '1e2']) {
        expect(() => loadConfig({ ODW_BACKUP_RETENTION_DAYS: bad }, '/')).toThrow(ConfigError);
        expect(() => loadConfig({ ODW_BACKUP_RETENTION_DAYS: bad }, '/')).toThrow('ODW_BACKUP_RETENTION_DAYS');
      }
      for (const bad of ['-5', '1.5', 'big', '99999999999999999999']) {
        expect(() => loadConfig({ ODW_DB_SIZE_WARN_MB: bad }, '/')).toThrow('ODW_DB_SIZE_WARN_MB');
      }
      for (const bad of ['nightly', '61 * * * *', '* * * *']) {
        expect(() => loadConfig({ ODW_MAINTENANCE_CRON: bad }, '/')).toThrow('ODW_MAINTENANCE_CRON');
      }
    });
  });

  describe('capability flags', () => {
    it('default to the self-host behaviour: every flag off, role all, no owner slug, no analytics', () => {
      expect(loadConfig({}, '/').config.capabilities).toEqual({
        publicLookup: false,
        publicSignup: false,
        processRole: 'all',
        ownerProfileSlug: null,
        analyticsSink: 'off',
        umami: null,
        audit: false,
        auditRawIp: false,
        dbBusyTimeoutMs: 5_000,
        workerHealthPort: null,
        renderWorkers: 0,
      });
    });

    it('treats empty values as unset (compose passes unset variables as "")', () => {
      const env = { ODW_PUBLIC_LOOKUP: '', ODW_PUBLIC_SIGNUP: ' ', ODW_PROCESS_ROLE: '', ODW_OWNER_PROFILE_SLUG: '', ODW_ANALYTICS_SINK: '', ODW_UMAMI_URL: '', ODW_UMAMI_WEBSITE_ID: '', ODW_AUDIT: '', ODW_AUDIT_RAW_IP: '' };
      expect(loadConfig(env, '/').config.capabilities).toEqual({
        publicLookup: false,
        publicSignup: false,
        processRole: 'all',
        ownerProfileSlug: null,
        analyticsSink: 'off',
        umami: null,
        audit: false,
        auditRawIp: false,
        dbBusyTimeoutMs: 5_000,
        workerHealthPort: null,
        renderWorkers: 0,
      });
    });

    it('parses every accepted value, trimmed and case-insensitive', () => {
      const env = {
        ODW_PUBLIC_LOOKUP: 'on',
        ODW_PUBLIC_SIGNUP: ' ON ',
        ODW_PROCESS_ROLE: 'Worker',
        ODW_OWNER_PROFILE_SLUG: 'octocat',
        ODW_ANALYTICS_SINK: 'umami',
        ODW_UMAMI_URL: 'https://umami.example.test/stats/',
        ODW_UMAMI_WEBSITE_ID: '0F0E0D0C-0B0A-4908-8706-050403020100',
        ODW_AUDIT_RAW_IP: 'On',
      };
      expect(loadConfig(env, '/').config.capabilities).toEqual({
        publicLookup: true,
        publicSignup: true,
        processRole: 'worker',
        ownerProfileSlug: 'octocat',
        analyticsSink: 'umami',
        umami: { url: 'https://umami.example.test/stats', websiteId: '0f0e0d0c-0b0a-4908-8706-050403020100' },
        audit: true,
        auditRawIp: true,
        dbBusyTimeoutMs: 5_000,
        workerHealthPort: null,
        renderWorkers: 0,
      });
      expect(loadConfig({ ODW_PROCESS_ROLE: 'web', ODW_PUBLIC_LOOKUP: 'off' }, '/').config.capabilities).toMatchObject({ processRole: 'web', publicLookup: false });
      expect(loadConfig({ ODW_OWNER_PROFILE_SLUG: 'example-org-2' }, '/').config.capabilities.ownerProfileSlug).toBe('example-org-2');
    });

    it.each([
      [{ ODW_PUBLIC_LOOKUP: '1' }, 'ODW_PUBLIC_LOOKUP must be one of on, off'],
      [{ ODW_PUBLIC_LOOKUP: 'true' }, 'ODW_PUBLIC_LOOKUP'],
      [{ ODW_PUBLIC_SIGNUP: 'yes' }, 'ODW_PUBLIC_SIGNUP must be one of on, off'],
      [{ ODW_PROCESS_ROLE: 'both' }, 'ODW_PROCESS_ROLE must be one of all, web, worker'],
      [{ ODW_ANALYTICS_SINK: 'plausible' }, 'ODW_ANALYTICS_SINK must be one of off, umami'],
      [{ ODW_ANALYTICS_SINK: 'umami' }, 'ODW_ANALYTICS_SINK=umami needs ODW_UMAMI_URL and ODW_UMAMI_WEBSITE_ID'],
      [{ ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'https://umami.example.test' }, 'needs ODW_UMAMI_URL and ODW_UMAMI_WEBSITE_ID'],
      [{ ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'http://umami.example.test', ODW_UMAMI_WEBSITE_ID: '0f0e0d0c-0b0a-4908-8706-050403020100' }, 'ODW_UMAMI_URL must use https'],
      [{ ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'https://u:p@umami.example.test', ODW_UMAMI_WEBSITE_ID: '0f0e0d0c-0b0a-4908-8706-050403020100' }, 'ODW_UMAMI_URL must not contain credentials'],
      [{ ODW_ANALYTICS_SINK: 'umami', ODW_UMAMI_URL: 'https://umami.example.test', ODW_UMAMI_WEBSITE_ID: 'site-1' }, 'ODW_UMAMI_WEBSITE_ID must be a UUID'],
      [{ ODW_UMAMI_URL: 'https://umami.example.test' }, 'only valid with ODW_ANALYTICS_SINK=umami'],
      [{ ODW_ANALYTICS_SINK: 'off', ODW_UMAMI_WEBSITE_ID: '0f0e0d0c-0b0a-4908-8706-050403020100' }, 'only valid with ODW_ANALYTICS_SINK=umami'],
      [{ ODW_AUDIT_RAW_IP: '1' }, 'ODW_AUDIT_RAW_IP must be one of on, off'],
      [{ ODW_AUDIT: 'yes' }, 'ODW_AUDIT must be one of on, off'],
      [{ ODW_AUDIT_RAW_IP: 'on' }, 'ODW_AUDIT_RAW_IP=on is only valid with ODW_AUDIT=on'],
      [{ ODW_AUDIT: 'off', ODW_AUDIT_RAW_IP: 'on' }, 'ODW_AUDIT_RAW_IP=on is only valid with ODW_AUDIT=on'],
      [{ ODW_PUBLIC_LOOKUP: 'on', ODW_AUDIT: 'off' }, 'ODW_AUDIT=off is not allowed with ODW_PUBLIC_LOOKUP or ODW_PUBLIC_SIGNUP'],
      [{ ODW_PUBLIC_SIGNUP: 'on', ODW_AUDIT: 'off' }, 'ODW_AUDIT=off is not allowed with ODW_PUBLIC_LOOKUP or ODW_PUBLIC_SIGNUP'],
      [{ ODW_OWNER_PROFILE_SLUG: 'Octocat' }, 'ODW_OWNER_PROFILE_SLUG'],
      [{ ODW_OWNER_PROFILE_SLUG: '-octocat' }, 'ODW_OWNER_PROFILE_SLUG'],
      [{ ODW_OWNER_PROFILE_SLUG: 'octocat-' }, 'ODW_OWNER_PROFILE_SLUG'],
      [{ ODW_OWNER_PROFILE_SLUG: 'octo/cat' }, 'ODW_OWNER_PROFILE_SLUG'],
      [{ ODW_OWNER_PROFILE_SLUG: 'a'.repeat(65) }, 'ODW_OWNER_PROFILE_SLUG'],
    ])('rejects %j', (env, fragment) => {
      expect(() => loadConfig(env, '/')).toThrow(ConfigError);
      expect(() => loadConfig(env, '/')).toThrow(fragment);
    });

    it('keeps the audit log off unless ODW_AUDIT=on or a public feature is on', () => {
      const caps = (env: Record<string, string>) => loadConfig(env, '/').config.capabilities;
      expect(caps({}).audit).toBe(false);
      expect(caps({ ODW_AUDIT: 'off' }).audit).toBe(false);
      expect(caps({ ODW_AUDIT: 'on' })).toMatchObject({ audit: true, auditRawIp: false });
      expect(caps({ ODW_AUDIT: 'on', ODW_AUDIT_RAW_IP: 'on' })).toMatchObject({ audit: true, auditRawIp: true });
      expect(caps({ ODW_PUBLIC_LOOKUP: 'on' }).audit).toBe(true);
      expect(caps({ ODW_PUBLIC_SIGNUP: 'on' }).audit).toBe(true);
      expect(caps({ ODW_PUBLIC_SIGNUP: 'on', ODW_AUDIT: 'on' }).audit).toBe(true);
    });

    it('gives role web a short database busy timeout and lets ODW_DB_BUSY_TIMEOUT_MS override it', () => {
      const caps = (env: Record<string, string>) => loadConfig(env, '/').config.capabilities;
      expect(caps({}).dbBusyTimeoutMs).toBe(5_000);
      expect(caps({ ODW_PROCESS_ROLE: 'worker' }).dbBusyTimeoutMs).toBe(5_000);
      expect(caps({ ODW_PROCESS_ROLE: 'web' }).dbBusyTimeoutMs).toBe(250);
      expect(caps({ ODW_PROCESS_ROLE: 'web', ODW_DB_BUSY_TIMEOUT_MS: '1000' }).dbBusyTimeoutMs).toBe(1_000);
      expect(caps({ ODW_DB_BUSY_TIMEOUT_MS: '0' }).dbBusyTimeoutMs).toBe(0);
      expect(() => caps({ ODW_DB_BUSY_TIMEOUT_MS: '60001' })).toThrow('ODW_DB_BUSY_TIMEOUT_MS must be between 0 and 60000');
      expect(() => caps({ ODW_DB_BUSY_TIMEOUT_MS: 'soon' })).toThrow('ODW_DB_BUSY_TIMEOUT_MS must be an integer');
    });

    it('accepts ODW_WORKER_HEALTH_PORT only for role worker (off by default)', () => {
      const caps = (env: Record<string, string>) => loadConfig(env, '/').config.capabilities;
      expect(caps({ ODW_PROCESS_ROLE: 'worker' }).workerHealthPort).toBeNull();
      expect(caps({ ODW_PROCESS_ROLE: 'worker', ODW_WORKER_HEALTH_PORT: '3001' }).workerHealthPort).toBe(3001);
      expect(caps({}).renderWorkers).toBe(0);
      expect(caps({ ODW_RENDER_WORKERS: '2' }).renderWorkers).toBe(2);
      expect(() => caps({ ODW_RENDER_WORKERS: '9' })).toThrow(/ODW_RENDER_WORKERS/);
      expect(() => caps({ ODW_WORKER_HEALTH_PORT: '3001' })).toThrow('only valid with ODW_PROCESS_ROLE=worker');
      expect(() => caps({ ODW_PROCESS_ROLE: 'web', ODW_WORKER_HEALTH_PORT: '3001' })).toThrow(ConfigError);
      expect(() => caps({ ODW_PROCESS_ROLE: 'worker', ODW_WORKER_HEALTH_PORT: '0' })).toThrow('between 1 and 65535');
    });

    it('accepts a 64-character slug and never echoes a rejected value', () => {
      expect(loadConfig({ ODW_OWNER_PROFILE_SLUG: 'a'.repeat(64) }, '/').config.capabilities.ownerProfileSlug).toBe('a'.repeat(64));
      expect(() => loadConfig({ ODW_OWNER_PROFILE_SLUG: 'Secret-Value' }, '/')).not.toThrow(/Secret-Value/);
      expect(() => loadConfig({ ODW_PROCESS_ROLE: 'Secret-Value' }, '/')).not.toThrow(/Secret-Value/);
    });
  });
});

describe('loadLookupConfig: ODW_OPERATOR_CONTACT and ODW_PRIVACY_URL (erasure page)', () => {
  const required = { ODW_GITHUB_LOOKUP_TOKEN: 'synthetic-lookup-token', ODW_TURNSTILE: 'off' };
  const http = { secure: false };

  it('both unset: neither field is present (the lookup marker stays as before)', () => {
    const c = loadLookupConfig(required, http);
    expect('operatorContact' in c).toBe(false);
    expect('privacyUrl' in c).toBe(false);
  });

  it('an email address or an https URL is a contact; the privacy URL is an https URL', () => {
    expect(loadLookupConfig({ ...required, ODW_OPERATOR_CONTACT: ' privacy@example.org ' }, http).operatorContact).toEqual({ kind: 'email', value: 'privacy@example.org' });
    expect(loadLookupConfig({ ...required, ODW_OPERATOR_CONTACT: 'https://example.org/contact' }, http).operatorContact).toEqual({ kind: 'url', value: 'https://example.org/contact' });
    expect(loadLookupConfig({ ...required, ODW_PRIVACY_URL: 'https://example.org/privacy' }, http).privacyUrl).toBe('https://example.org/privacy');
  });

  it('http URLs only on an http instance', () => {
    expect(loadLookupConfig({ ...required, ODW_PRIVACY_URL: 'http://localhost:3000/privacy' }, http).privacyUrl).toBe('http://localhost:3000/privacy');
    const secure = { ODW_GITHUB_LOOKUP_TOKEN: 'synthetic-lookup-token', ODW_TURNSTILE_SITE_KEY: 'site-key', ODW_TURNSTILE_SECRET_KEY: 'real-looking-secret-key' };
    expect(() => loadLookupConfig({ ...secure, ODW_PRIVACY_URL: 'http://example.org/privacy' }, { secure: true })).toThrow(/ODW_PRIVACY_URL/);
    expect(() => loadLookupConfig({ ...secure, ODW_OPERATOR_CONTACT: 'http://example.org/contact' }, { secure: true })).toThrow(/ODW_OPERATOR_CONTACT/);
  });

  it.each([
    ['ODW_OPERATOR_CONTACT', 'javascript:alert(1)'],
    ['ODW_OPERATOR_CONTACT', 'Call the operator'],
    ['ODW_OPERATOR_CONTACT', 'https://user:pass@example.org/'],
    ['ODW_OPERATOR_CONTACT', 'mailto:privacy@example.org'],
    ['ODW_OPERATOR_CONTACT', 'a"b@example.org'],
    ['ODW_PRIVACY_URL', 'example.org/privacy'],
    ['ODW_PRIVACY_URL', 'data:text/html,hi'],
    ['ODW_PRIVACY_URL', 'https://example.org/<script>'],
    ['ODW_PRIVACY_URL', `https://example.org/${'a'.repeat(2048)}`],
  ])('refuses %s=%s', (name, value) => {
    expect(() => loadLookupConfig({ ...required, [name]: value }, http)).toThrow(ConfigError);
  });
});

describe('docker compose passes unset variables as empty strings (F1)', () => {
  // Every `NAME: ${NAME:-}` entry of docker/compose.yaml: compose sets each of them, empty when the shell has no value.
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const names = [...compose.matchAll(/^\s+((?:ODW|APP)_[A-Z0-9_]+): \$\{\1:-\}$/gm)].map((m) => m[1] as string);
  const empty = Object.fromEntries(names.map((n) => [n, '']));

  it('passes the hosted-mode variables through', () => {
    expect(names).toEqual(expect.arrayContaining(['ODW_PUBLIC_LOOKUP', 'ODW_PUBLIC_SIGNUP', 'ODW_GITHUB_LOOKUP_TOKEN', 'ODW_LOOKUP_QUOTA_ALARM', 'ODW_ANALYTICS_SINK', 'ODW_AUDIT']));
    expect(names).not.toContain('ODW_PROCESS_ROLE');
  });

  it('every empty value reads exactly as unset: same configuration, secrets and warnings as an empty environment', () => {
    expect(loadConfig(empty, '/srv/odw')).toEqual(loadConfig({}, '/srv/odw'));
  });

  it('the lookup configuration too: empty optional lookup variables are their defaults', () => {
    const required = { ODW_GITHUB_LOOKUP_TOKEN: 'synthetic-lookup-token', ODW_TURNSTILE: 'off' };
    const secure = { secure: false };
    expect(loadLookupConfig({ ...empty, ...required }, secure)).toEqual(loadLookupConfig(required, secure));
  });
});
