// The shipped compose files, resolved by `docker compose config` for every supported overlay combination. Only the
// docker binary and its compose plugin are needed (no daemon, nothing is started). Without them the suite is not run:
// describe.runIf.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', timeout: 30_000 });
const hasDocker = probe.error === undefined && probe.status === 0;

type Volume = { type: string; source?: string; target: string; read_only?: boolean };
type Service = {
  image?: string;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  user?: string;
  command?: string[];
  ports?: unknown[];
  tmpfs?: string[];
  environment?: Record<string, string | null>;
  volumes?: Volume[];
  logging?: { driver?: string; options?: Record<string, string> };
  stop_grace_period?: string;
  deploy?: { update_config?: { order?: string } };
  healthcheck?: { test?: string[] };
};
type Config = { services: Record<string, Service>; volumes?: Record<string, unknown> };

const OVERLAYS = {
  base: [],
  caddy: ['docker/compose.caddy.yaml'],
  backup: ['docker/compose.backup.yaml'],
  litestream: ['docker/compose.litestream.yaml'],
  all: ['docker/compose.caddy.yaml', 'docker/compose.backup.yaml', 'docker/compose.litestream.yaml'],
  split: ['docker/compose.split.yaml'],
  splitBackup: ['docker/compose.split.yaml', 'docker/compose.backup.yaml', 'docker/compose.split-backup.yaml'],
} as const;

/** Only the variables the overlays need, plus what docker itself needs; host ODW_* values never leak in. */
function controlledEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'XDG_RUNTIME_DIR', 'TMPDIR', 'SystemRoot'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ODW_DOMAIN: 'odw.example.com', LITESTREAM_REPLICA_URL: 'file:///replica', ...extra };
}

function composeArgs(files: readonly string[]): string[] {
  return ['compose', '-p', 'odw-config-test', '-f', 'docker/compose.yaml', ...files.flatMap((f) => ['-f', f])];
}

function config(files: readonly string[], env = controlledEnv()): Config {
  const r = spawnSync('docker', [...composeArgs(files), 'config', '--format', 'json'], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`docker compose config failed for [${files.join(', ')}]: ${r.stderr}`);
  return JSON.parse(r.stdout) as Config;
}

function expectHardened(svc: Service | undefined, name: string) {
  expect(svc, name).toBeDefined();
  expect(svc?.read_only, `${name} read_only`).toBe(true);
  expect(svc?.cap_drop, `${name} cap_drop`).toEqual(['ALL']);
  expect(svc?.security_opt, `${name} security_opt`).toContain('no-new-privileges:true');
  expect(svc?.tmpfs, `${name} tmpfs`).toContain('/tmp');
}

/** Provider selection, OAuth apps and self-managed base URLs: without them in compose.yaml only the defaults work. */
const PROVIDER_VARS = [
  'ODW_PROVIDERS',
  'ODW_GITHUB_CLIENT_ID',
  'ODW_GITHUB_CLIENT_SECRET',
  'ODW_GITHUB_BASE_URL',
  'ODW_GITHUB_EXTRA_BASE_URLS',
  'ODW_GITLAB_CLIENT_ID',
  'ODW_GITLAB_CLIENT_SECRET',
  'ODW_GITLAB_BASE_URL',
  'ODW_GITLAB_EXTRA_BASE_URLS',
  'ODW_BITBUCKET_CLIENT_ID',
  'ODW_BITBUCKET_CLIENT_SECRET',
  'ODW_ALLOW_PRIVATE_PROVIDER_HOSTS',
  'ODW_SYNC_CRON',
] as const;

/**
 * Hosted-mode flags, sign-in apps and tuning (F1): passed through with empty defaults, which the server reads as unset
 * (off or the documented default), so the default compose behaves as a self-hosted instance without them.
 */
const HOSTED_VARS = [
  'ODW_RENDER_WORKERS',
  'ODW_DB_BUSY_TIMEOUT_MS',
  'ODW_AUDIT',
  'ODW_AUDIT_RAW_IP',
  'ODW_ANALYTICS_SINK',
  'ODW_UMAMI_URL',
  'ODW_UMAMI_WEBSITE_ID',
  'ODW_PUBLIC_SIGNUP',
  'ODW_OWNER_PROFILE_SLUG',
  'ODW_GITHUB_LOGIN_CLIENT_ID',
  'ODW_GITHUB_LOGIN_CLIENT_SECRET',
  'ODW_GITLAB_LOGIN_CLIENT_ID',
  'ODW_GITLAB_LOGIN_CLIENT_SECRET',
  'ODW_PUBLIC_LOOKUP',
  'ODW_GITHUB_LOOKUP_TOKEN',
  'ODW_TURNSTILE',
  'ODW_TURNSTILE_SITE_KEY',
  'ODW_TURNSTILE_SECRET_KEY',
  'ODW_LOOKUP_DAILY_LIMIT',
  'ODW_LOOKUP_QUOTA_ALARM',
  'ODW_GITLAB_LOOKUP',
  'ODW_BITBUCKET_LOOKUP',
  'ODW_BITBUCKET_LOGIN_CLIENT_ID',
  'ODW_BITBUCKET_LOGIN_CLIENT_SECRET',
] as const;

/** The services that run the server in an overlay: odw, and odw-worker under the split overlay. */
const serverServices = (c: Config) => (['odw', 'odw-worker'] as const).filter((n) => c.services[n] !== undefined);

const targets = (svc: Service | undefined) => (svc?.volumes ?? []).map((v) => v.target);

describe.runIf(hasDocker)('docker compose config', () => {
  // Resolved in beforeAll, not at collection time: a skipped suite still runs its factory.
  let resolved: Record<keyof typeof OVERLAYS, Config>;
  beforeAll(() => {
    resolved = Object.fromEntries(Object.entries(OVERLAYS).map(([name, files]) => [name, config(files)])) as Record<keyof typeof OVERLAYS, Config>;
  }, 120_000);

  it.each(Object.keys(OVERLAYS))('%s: odw is read-only, drops all capabilities and keeps its data and key volumes', (name) => {
    const odw = resolved[name as keyof typeof OVERLAYS].services.odw;
    expectHardened(odw, 'odw');
    expect(targets(odw)).toEqual(expect.arrayContaining(['/data', '/secrets']));
    expect(odw?.cap_add ?? []).toEqual([]);
  });

  it.each(Object.keys(OVERLAYS))('%s: odw logs rotate (json-file, 10m x 5)', (name) => {
    const logging = resolved[name as keyof typeof OVERLAYS].services.odw?.logging;
    expect(logging?.driver).toBe('json-file');
    expect(logging?.options).toEqual({ 'max-size': '10m', 'max-file': '5' });
  });

  it('base: publishes on 127.0.0.1 only and has no backup or litestream wiring', () => {
    const { services } = resolved.base;
    expect(Object.keys(services)).toEqual(['odw']);
    expect(JSON.stringify(services.odw?.ports)).toContain('"host_ip":"127.0.0.1"');
    expect(targets(services.odw)).not.toContain('/backups');
    expect(services.odw?.environment?.['ODW_BACKUP_DIR']).toBeUndefined();
  });

  it.each(Object.keys(OVERLAYS))('%s: odw receives the provider and OAuth app variables from the environment (OPS-2)', (name) => {
    const env = resolved[name as keyof typeof OVERLAYS].services.odw?.environment ?? {};
    for (const key of PROVIDER_VARS) expect(env[key], key).toBe('');
  });

  it('base: provider values set in the shell reach odw', () => {
    const extra = Object.fromEntries(PROVIDER_VARS.map((k) => [k, `synthetic-${k.toLowerCase()}`]));
    const env = config(OVERLAYS.base, controlledEnv(extra)).services.odw?.environment ?? {};
    for (const key of PROVIDER_VARS) expect(env[key], key).toBe(`synthetic-${key.toLowerCase()}`);
  });

  it.each(Object.keys(OVERLAYS))('%s: every server process receives the hosted-mode variables, empty by default (F1)', (name) => {
    const c = resolved[name as keyof typeof OVERLAYS];
    for (const svc of serverServices(c)) {
      const env = c.services[svc]?.environment ?? {};
      for (const key of HOSTED_VARS) expect(env[key], `${svc} ${key}`).toBe('');
    }
  });

  it.each(['base', 'split'] as const)('%s: hosted-mode values set in the shell reach every server process', (name) => {
    const extra = Object.fromEntries(HOSTED_VARS.map((k) => [k, `synthetic-${k.toLowerCase()}`]));
    const c = config(OVERLAYS[name], controlledEnv(extra));
    expect(serverServices(c)).toEqual(name === 'base' ? ['odw'] : ['odw', 'odw-worker']);
    for (const svc of serverServices(c)) {
      const env = c.services[svc]?.environment ?? {};
      for (const key of HOSTED_VARS) expect(env[key], `${svc} ${key}`).toBe(`synthetic-${key.toLowerCase()}`);
    }
  });

  it.each(Object.keys(OVERLAYS))('%s: the process role and the worker health port come from the split overlay only', (name) => {
    const c = resolved[name as keyof typeof OVERLAYS];
    const split = name.startsWith('split');
    expect(c.services.odw?.environment?.['ODW_PROCESS_ROLE']).toBe(split ? 'web' : undefined);
    expect(c.services.odw?.environment?.['ODW_WORKER_HEALTH_PORT']).toBeUndefined();
  });

  it('split: only the web service publishes a port; the worker shares the volumes and stops gracefully', () => {
    const { services } = resolved.split;
    expect(Object.keys(services).sort()).toEqual(['odw', 'odw-worker']);
    const web = services.odw;
    const worker = services['odw-worker'];
    expect(JSON.stringify(web?.ports)).toContain('"host_ip":"127.0.0.1"');
    expect(web?.environment?.['ODW_PROCESS_ROLE']).toBe('web');
    expect(worker?.ports ?? []).toEqual([]);
    expect(worker?.environment?.['ODW_PROCESS_ROLE']).toBe('worker');
    expectHardened(worker, 'odw-worker');
    expect(worker?.cap_add ?? []).toEqual([]);
    expect(targets(worker)).toEqual(expect.arrayContaining(['/data', '/secrets']));
    expect(worker?.volumes?.find((v) => v.target === '/data')?.source).toBe(web?.volumes?.find((v) => v.target === '/data')?.source);
    expect(worker?.volumes?.find((v) => v.target === '/secrets')?.source).toBe(web?.volumes?.find((v) => v.target === '/secrets')?.source);
    const grace = worker?.stop_grace_period ?? '';
    const seconds = /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(grace);
    expect(seconds, grace).not.toBeNull();
    expect(Number(seconds?.[1] ?? 0) * 60 + Number(seconds?.[2] ?? 0)).toBeGreaterThanOrEqual(30);
    expect(worker?.deploy?.update_config?.order).toBe('stop-first');
    expect(JSON.stringify(worker?.healthcheck?.test)).toContain('/health/live');
  });

  it('split + backup: the worker, which runs the scheduled backup, gets the same /backups volume and settings as odw', () => {
    const { services } = resolved.splitBackup;
    expect(Object.keys(services).sort()).toEqual(['odw', 'odw-worker']);
    for (const name of ['odw', 'odw-worker'] as const) {
      const svc = services[name];
      expect(svc?.volumes?.find((v) => v.target === '/backups'), name).toMatchObject({ type: 'volume', source: 'odw-backups' });
      expect(svc?.environment?.['ODW_BACKUP_DIR'], name).toBe('/backups');
      expect(svc?.environment?.['ODW_BACKUP_RETENTION_DAYS'], name).toBe('7');
    }
    expect(services.odw?.environment?.['ODW_PROCESS_ROLE']).toBe('web');
    expect(services['odw-worker']?.environment?.['ODW_PROCESS_ROLE']).toBe('worker');
    expect(services['odw-worker']?.ports ?? []).toEqual([]);
    expectHardened(services['odw-worker'], 'odw-worker');
  });

  it('split + backup without compose.split-backup.yaml leaves the worker without backups (why the third file exists)', () => {
    const { services } = config(['docker/compose.split.yaml', 'docker/compose.backup.yaml']);
    expect(services.odw?.environment?.['ODW_BACKUP_DIR']).toBe('/backups');
    expect(services['odw-worker']?.environment?.['ODW_BACKUP_DIR']).toBeUndefined();
  });

  it('base: the default compose has no worker service and no process role', () => {
    expect(resolved.base.services['odw-worker']).toBeUndefined();
    expect(resolved.base.services.odw?.environment?.['ODW_PROCESS_ROLE']).toBeUndefined();
  });

  it('caddy: odw has no host port and the public URL uses ODW_DOMAIN over https', () => {
    const { services } = resolved.caddy;
    expect(services.odw?.ports ?? []).toEqual([]);
    expect(services.odw?.environment?.['ODW_PUBLIC_URL']).toBe('https://odw.example.com');
    expect(services.caddy?.read_only).toBe(true);
    expect(services.caddy?.cap_drop).toEqual(['ALL']);
  });

  it.each(['backup', 'all'] as const)('%s: the backup overlay mounts /backups and sets ODW_BACKUP_DIR=/backups', (name) => {
    const { services, volumes } = resolved[name];
    const mount = services.odw?.volumes?.find((v) => v.target === '/backups');
    expect(mount).toMatchObject({ type: 'volume', source: 'odw-backups' });
    expect(mount?.read_only ?? false).toBe(false);
    expect(services.odw?.environment?.['ODW_BACKUP_DIR']).toBe('/backups');
    expect(services.odw?.environment?.['ODW_BACKUP_RETENTION_DAYS']).toBe('7');
    expect(Object.keys(volumes ?? {})).toContain('odw-backups');
  });

  it('backup: ODW_BACKUP_RETENTION_DAYS passes through from the environment', () => {
    const { services } = config(OVERLAYS.backup, controlledEnv({ ODW_BACKUP_RETENTION_DAYS: '14' }));
    expect(services.odw?.environment?.['ODW_BACKUP_RETENTION_DAYS']).toBe('14');
  });

  it.each(['litestream', 'all'] as const)('%s: litestream is read-only, unprivileged and never mounts odw-secrets', (name) => {
    const ls = resolved[name].services.litestream;
    expectHardened(ls, 'litestream');
    expect(ls?.image).toMatch(/^litestream\/litestream:\d+\.\d+\.\d+$/);
    expect(ls?.user).toBe('1000:1000');
    expect(ls?.command).toEqual(['replicate', '-config', '/etc/litestream.yml']);
    expect(ls?.ports ?? []).toEqual([]);
    expect(ls?.environment?.['LITESTREAM_REPLICA_URL']).toBe('file:///replica');
    const vols = ls?.volumes ?? [];
    expect(vols.some((v) => v.source === 'odw-secrets' || v.target.startsWith('/secrets'))).toBe(false);
    expect(vols.find((v) => v.target === '/data')).toMatchObject({ type: 'volume', source: 'odw-data' });
    expect(vols.find((v) => v.target === '/etc/litestream.yml')).toMatchObject({ type: 'bind', read_only: true });
  });

  it('litestream: credentials are passed through only when set, never given a value in the file', () => {
    const env = resolved.litestream.services.litestream?.environment ?? {};
    expect(env['LITESTREAM_ACCESS_KEY_ID'] ?? null).toBeNull();
    expect(env['LITESTREAM_SECRET_ACCESS_KEY'] ?? null).toBeNull();
    const set = config(OVERLAYS.litestream, controlledEnv({ LITESTREAM_ACCESS_KEY_ID: 'synthetic-access-key-id' })).services.litestream?.environment ?? {};
    expect(set['LITESTREAM_ACCESS_KEY_ID']).toBe('synthetic-access-key-id');
  });

  it('litestream: config fails without LITESTREAM_REPLICA_URL', () => {
    const env = controlledEnv();
    delete env['LITESTREAM_REPLICA_URL'];
    const r = spawnSync('docker', [...composeArgs(OVERLAYS.litestream), 'config', '-q'], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('LITESTREAM_REPLICA_URL');
  });

  it('caddy: config fails without ODW_DOMAIN', () => {
    const env = controlledEnv();
    delete env['ODW_DOMAIN'];
    const r = spawnSync('docker', [...composeArgs(OVERLAYS.caddy), 'config', '-q'], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('ODW_DOMAIN');
  });
});
