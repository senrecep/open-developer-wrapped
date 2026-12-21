import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { CidrError, parseCidrList } from './client-ip.js';
import { DEFAULT_BACKUP_RETENTION_DAYS, DEFAULT_DB_SIZE_WARN_MB, DEFAULT_MAINTENANCE_CRON } from './jobs/maintenance.js';
import { assertValidCron, DEFAULT_SYNC_CRON } from './jobs/scheduler.js';
import { isTestingSecret } from './lookup/turnstile.js';
import {
  loginProvidersFromEnv,
  MAX_EXTRA_INSTANCES,
  parseProviderIds,
  providerClientsFromEnv,
  providerEnvName,
  UnknownProviderError,
  type LoginProviderClient,
} from './providers.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Non-secret runtime configuration. Secrets (APP_ENCRYPTION_KEY, SESSION_SECRET) live in {@link SecretEnv}. */
export interface ServerConfig {
  /** Origin of ODW_PUBLIC_URL, e.g. `https://odw.example.com` (no trailing slash). */
  publicOrigin: string;
  /** True when ODW_PUBLIC_URL is https: Secure cookies and HSTS. */
  secure: boolean;
  /** Lower-cased Host header values accepted (host or host:port). */
  allowedHosts: string[];
  port: number;
  dataDir: string;
  databasePath: string;
  setupTokenPath: string;
  keyFile: string;
  webDist: string;
  /** ODW_PRIVACY_FILE: the operator's privacy policy (HTML), read once at startup and served at GET /privacy. Present only when set. */
  privacyHtml?: Buffer;
  logLevel: LogLevel;
  /**
   * ODW_TRUSTED_PROXIES as canonical CIDR ranges (empty: trust nothing). Only a TCP peer inside one of them may set
   * the client address through X-Forwarded-For (see client-ip.ts).
   */
  trustedProxies: string[];
  /** ODW_PROVIDERS: enabled provider ids (validated against the known providers). */
  providers: string[];
  /** ODW_SYNC_CRON: when the scheduled sync runs (server time). */
  syncCron: string;
  /** ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1: provider base URLs may resolve to private-network addresses. */
  allowPrivateProviderHosts: boolean;
  /** ODW_<ID>_CLIENT_ID per enabled provider (public OAuth app ids; absent when unset). */
  providerClientIds: Record<string, string>;
  /**
   * ODW_<ID>_BASE_URL per enabled self-managed-capable provider (GitHub Enterprise Server, GitLab self-managed):
   * the instance root URL, syntactically checked (https, no credentials, query or fragment). Absent: the provider's
   * cloud default. Whether the host resolves to a public address is checked per connection (deps-factory).
   */
  providerBaseUrls: Record<string, string>;
  /**
   * ODW_<ID>_EXTRA_BASE_URLS per enabled self-managed-capable provider (P8-A31): the roots of further instances of the
   * same provider (for example github.com next to a GitHub Enterprise Server set in ODW_GITHUB_BASE_URL), each checked
   * like a base URL. Absent: one instance. Extra instances offer the token methods only.
   */
  providerExtraBaseUrls: Record<string, string[]>;
  /** ODW_BACKUP_DIR (absolute): where the maintenance job writes `odw-YYYY-MM-DD.db`; null turns scheduled backups off. */
  backupDir: string | null;
  /** ODW_BACKUP_RETENTION_DAYS: dated backups kept (1-365). */
  backupRetentionDays: number;
  /** ODW_MAINTENANCE_CRON: when the maintenance job (backup, pruning, size check) runs (server time). */
  maintenanceCron: string;
  /** ODW_DB_SIZE_WARN_MB: database size that logs a warning; 0 disables the check. */
  dbSizeWarnMb: number;
  /**
   * ODW_FILTERED_MODE_THRESHOLD: commits per year above which an eligible repository is walked in filtered mode
   * (only the connected account's own commits; report §12.4). 1,000-10,000,000.
   */
  filteredModeThreshold: number;
  /**
   * ODW_COMMIT_WALK_MAX_PAGES: overrides the provider's commit-walk cost cap (pages per repository per run,
   * 1-100,000). Null keeps each provider's own default.
   */
  commitWalkMaxPages: number | null;
  /**
   * Hosted-mode capability flags (ODW_PUBLIC_LOOKUP, ODW_PUBLIC_SIGNUP, ODW_PROCESS_ROLE, ODW_OWNER_PROFILE_SLUG,
   * ODW_ANALYTICS_SINK with ODW_UMAMI_URL / ODW_UMAMI_WEBSITE_ID, ODW_AUDIT, ODW_AUDIT_RAW_IP), plus the process-role tuning (ODW_DB_BUSY_TIMEOUT_MS, ODW_WORKER_HEALTH_PORT). All default to
   * the self-host behaviour.
   */
  capabilities: Capabilities;
}

export const PROCESS_ROLES = ['all', 'web', 'worker'] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];
export const ANALYTICS_SINKS = ['off', 'umami'] as const;
export type AnalyticsSink = (typeof ANALYTICS_SINKS)[number];

/** Where the server forwards allow-listed analytics events with ODW_ANALYTICS_SINK=umami. */
export interface UmamiTarget {
  /** Base URL of the Umami instance (https, no credentials, query or fragment), without a trailing slash. */
  url: string;
  /** Umami website id (a UUID). */
  websiteId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Typed capability flags. The defaults (every flag off, role `all`, no slug) keep a self-hosted instance unchanged. */
export interface Capabilities {
  /** ODW_PUBLIC_LOOKUP=on|off (default off). */
  publicLookup: boolean;
  /** ODW_PUBLIC_SIGNUP=on|off (default off). */
  publicSignup: boolean;
  /** ODW_PROCESS_ROLE=all|web|worker (default all). */
  processRole: ProcessRole;
  /** ODW_OWNER_PROFILE_SLUG: lowercase slug, or null when unset. */
  ownerProfileSlug: string | null;
  /** ODW_ANALYTICS_SINK=off|umami (default off). */
  analyticsSink: AnalyticsSink;
  /**
   * ODW_UMAMI_URL and ODW_UMAMI_WEBSITE_ID, both required with ODW_ANALYTICS_SINK=umami and rejected without it; null
   * when the sink is off.
   */
  umami: UmamiTarget | null;
  /**
   * ODW_AUDIT=on|off: write the audit log (plan §16a). Default off, so a self-hosted instance behaves like v1.2.5; on by
   * default, and required, when ODW_PUBLIC_LOOKUP or ODW_PUBLIC_SIGNUP is on (audit is mandatory before sign-up).
   */
  audit: boolean;
  /**
   * ODW_AUDIT_RAW_IP=on|off (default off): also store each audited request's raw client address for 30 days. Only
   * valid with the audit log on.
   */
  auditRawIp: boolean;
  /**
   * ODW_DB_BUSY_TIMEOUT_MS: how long a database write waits for another process's write before failing, 0-60,000.
   * Default 5,000 (the v1.2.5 value); 250 for role `web`, which answers 503 + Retry-After instead of hanging. Applied
   * only with role `web` or `worker`; role `all` keeps the v1.2.5 connection setting.
   */
  dbBusyTimeoutMs: number;
  /** ODW_WORKER_HEALTH_PORT: role `worker` only, an internal /health/live and /health/ready port; null (off) when unset. */
  workerHealthPort: number | null;
  /**
   * ODW_RENDER_WORKERS: card PNG renders run in this many worker threads (bounded queue, 10 s deadline, a crash fails
   * only its own render), 0-8. Default 0: rendered inline in the server process, as in v1.2.5.
   */
  renderWorkers: number;
}

/** SQLite busy_timeout of roles `all` and `worker` (the v1.2.5 value) and of role `web`. */
export const DEFAULT_DB_BUSY_TIMEOUT_MS = 5_000;
export const WEB_DB_BUSY_TIMEOUT_MS = 250;

/** Lowercase letters, digits and inner hyphens, 1-64 characters. */
const OWNER_PROFILE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Default ODW_FILTERED_MODE_THRESHOLD (commits per year). */
export const DEFAULT_FILTERED_MODE_THRESHOLD = 20_000;

/** Secret inputs, kept apart from {@link ServerConfig} so a config object can never leak them when printed. */
export interface SecretEnv {
  appEncryptionKey: string | undefined;
  sessionSecret: string | undefined;
  /** ODW_<ID>_CLIENT_SECRET per enabled provider (absent when unset). */
  providerClientSecrets: Record<string, string>;
  /** OAuth sign-in apps with both ODW_<ID>_LOGIN_CLIENT_ID and _SECRET set (P1.5-e); empty on a self-host default. */
  loginProviders: LoginProviderClient[];
}

/** An empty value means "use the default" (docker compose passes unset variables as ""). */
const optionalString = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().optional());

const envSchema = z.object({
  ODW_PUBLIC_URL: optionalString,
  ODW_ALLOWED_HOSTS: optionalString,
  PORT: optionalString,
  ODW_DATA_DIR: optionalString,
  ODW_DATABASE_PATH: optionalString,
  APP_ENCRYPTION_KEY_FILE: optionalString,
  ODW_WEB_DIST: optionalString,
  ODW_LOG_LEVEL: optionalString,
  ODW_TRUSTED_PROXIES: optionalString,
  BETTER_AUTH_TELEMETRY: optionalString,
  ODW_PROVIDERS: optionalString,
  ODW_SYNC_CRON: optionalString,
  ODW_ALLOW_PRIVATE_PROVIDER_HOSTS: optionalString,
  ODW_BACKUP_DIR: optionalString,
  ODW_BACKUP_RETENTION_DAYS: optionalString,
  ODW_MAINTENANCE_CRON: optionalString,
  ODW_DB_SIZE_WARN_MB: optionalString,
  ODW_FILTERED_MODE_THRESHOLD: optionalString,
  ODW_COMMIT_WALK_MAX_PAGES: optionalString,
  ODW_PUBLIC_LOOKUP: optionalString,
  ODW_PUBLIC_SIGNUP: optionalString,
  ODW_PROCESS_ROLE: optionalString,
  ODW_OWNER_PROFILE_SLUG: optionalString,
  ODW_ANALYTICS_SINK: optionalString,
  ODW_UMAMI_URL: optionalString,
  ODW_UMAMI_WEBSITE_ID: optionalString,
  ODW_AUDIT: optionalString,
  ODW_AUDIT_RAW_IP: optionalString,
  ODW_DB_BUSY_TIMEOUT_MS: optionalString,
  ODW_WORKER_HEALTH_PORT: optionalString,
  ODW_RENDER_WORKERS: optionalString,
});

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('ODW_PUBLIC_URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError('ODW_PUBLIC_URL must use http or https');
  if (url.username || url.password) throw new ConfigError('ODW_PUBLIC_URL must not contain credentials');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ConfigError('ODW_PUBLIC_URL must be an origin without path, query or fragment (ODW is served at the root)');
  }
  return url;
}

/**
 * Syntactic check of a provider instance URL (no DNS: deps-factory's validateBaseUrl resolves the host when a
 * connection is used). Returns the URL as written; the message names the variable and never echoes the value, which
 * could carry credentials.
 */
function parseProviderBaseUrl(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (url.protocol !== 'https:') throw new ConfigError(`${name} must use https`);
  if (url.username !== '' || url.password !== '') throw new ConfigError(`${name} must not contain credentials`);
  if (url.search !== '' || raw.includes('?')) throw new ConfigError(`${name} must not contain a query`);
  if (url.hash !== '' || raw.includes('#')) throw new ConfigError(`${name} must not contain a fragment`);
  return raw;
}

const HOST_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/;

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 3000;
  if (!/^\d+$/.test(raw)) throw new ConfigError('PORT must be an integer');
  const n = Number(raw);
  if (n < 1 || n > 65535) throw new ConfigError('PORT must be between 1 and 65535');
  return n;
}

/** Parses an optional decimal integer variable within [min, max]; unset means `fallback`. */
function parseIntegerVar(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) throw new ConfigError(`${name} must be an integer`);
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(max === Number.MAX_SAFE_INTEGER ? `${name} must be at least ${min}` : `${name} must be between ${min} and ${max}`);
  }
  return n;
}

/** Parses an optional enumerated variable (trimmed, case-insensitive); unset means `fallback`. */
function parseChoice<T extends string>(name: string, raw: string | undefined, choices: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (!(choices as readonly string[]).includes(v)) throw new ConfigError(`${name} must be one of ${choices.join(', ')}`);
  return v as T;
}

function parseCapabilities(e: z.infer<typeof envSchema>): Capabilities {
  const slug = e.ODW_OWNER_PROFILE_SLUG?.trim();
  if (slug !== undefined && !OWNER_PROFILE_SLUG_RE.test(slug)) {
    throw new ConfigError('ODW_OWNER_PROFILE_SLUG must be 1-64 lowercase letters, digits or inner hyphens');
  }
  const processRole = parseChoice('ODW_PROCESS_ROLE', e.ODW_PROCESS_ROLE, PROCESS_ROLES, 'all');
  const workerHealthPort =
    e.ODW_WORKER_HEALTH_PORT === undefined ? null : parseIntegerVar('ODW_WORKER_HEALTH_PORT', e.ODW_WORKER_HEALTH_PORT, 0, 1, 65_535);
  if (workerHealthPort !== null && processRole !== 'worker') {
    throw new ConfigError('ODW_WORKER_HEALTH_PORT is only valid with ODW_PROCESS_ROLE=worker');
  }
  const analyticsSink = parseChoice('ODW_ANALYTICS_SINK', e.ODW_ANALYTICS_SINK, ANALYTICS_SINKS, 'off');
  let umami: UmamiTarget | null = null;
  if (analyticsSink === 'umami') {
    if (e.ODW_UMAMI_URL === undefined || e.ODW_UMAMI_WEBSITE_ID === undefined) {
      throw new ConfigError('ODW_ANALYTICS_SINK=umami needs ODW_UMAMI_URL and ODW_UMAMI_WEBSITE_ID');
    }
    const websiteId = e.ODW_UMAMI_WEBSITE_ID.trim().toLowerCase();
    if (!UUID_RE.test(websiteId)) throw new ConfigError('ODW_UMAMI_WEBSITE_ID must be a UUID');
    umami = { url: parseProviderBaseUrl('ODW_UMAMI_URL', e.ODW_UMAMI_URL.trim()).replace(/\/+$/, ''), websiteId };
  } else if (e.ODW_UMAMI_URL !== undefined || e.ODW_UMAMI_WEBSITE_ID !== undefined) {
    throw new ConfigError('ODW_UMAMI_URL and ODW_UMAMI_WEBSITE_ID are only valid with ODW_ANALYTICS_SINK=umami');
  }
  const publicLookup = parseChoice('ODW_PUBLIC_LOOKUP', e.ODW_PUBLIC_LOOKUP, ['on', 'off'], 'off') === 'on';
  const publicSignup = parseChoice('ODW_PUBLIC_SIGNUP', e.ODW_PUBLIC_SIGNUP, ['on', 'off'], 'off') === 'on';
  const audit = parseChoice('ODW_AUDIT', e.ODW_AUDIT, ['on', 'off'], publicLookup || publicSignup ? 'on' : 'off') === 'on';
  if (!audit && (publicLookup || publicSignup)) {
    throw new ConfigError('ODW_AUDIT=off is not allowed with ODW_PUBLIC_LOOKUP or ODW_PUBLIC_SIGNUP: public features need the audit log');
  }
  const auditRawIp = parseChoice('ODW_AUDIT_RAW_IP', e.ODW_AUDIT_RAW_IP, ['on', 'off'], 'off') === 'on';
  if (auditRawIp && !audit) throw new ConfigError('ODW_AUDIT_RAW_IP=on is only valid with ODW_AUDIT=on');
  return {
    publicLookup,
    publicSignup,
    processRole,
    ownerProfileSlug: slug ?? null,
    analyticsSink,
    umami,
    audit,
    auditRawIp,
    dbBusyTimeoutMs: parseIntegerVar(
      'ODW_DB_BUSY_TIMEOUT_MS',
      e.ODW_DB_BUSY_TIMEOUT_MS,
      processRole === 'web' ? WEB_DB_BUSY_TIMEOUT_MS : DEFAULT_DB_BUSY_TIMEOUT_MS,
      0,
      60_000,
    ),
    workerHealthPort,
    renderWorkers: e.ODW_RENDER_WORKERS === undefined ? 0 : parseIntegerVar('ODW_RENDER_WORKERS', e.ODW_RENDER_WORKERS, 0, 0, 8),
  };
}

/**
 * Parses the process environment (see docs/env-reference.md). Relative paths resolve against `cwd`.
 * Throws {@link ConfigError} with a message that never echoes secret values.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): { config: ServerConfig; secrets: SecretEnv; warnings: string[] } {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError('invalid environment');
  const e = parsed.data;
  const warnings: string[] = [];

  const port = parsePort(e.PORT);
  // Without ODW_PUBLIC_URL the server is assumed to be reached directly on localhost at PORT.
  const publicUrl = parsePublicUrl(e.ODW_PUBLIC_URL ?? `http://localhost:${port}`);
  const allowedHosts = (e.ODW_ALLOWED_HOSTS ?? publicUrl.host)
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
  for (const h of allowedHosts) if (!HOST_RE.test(h)) throw new ConfigError(`ODW_ALLOWED_HOSTS entry "${h}" is not a host name`);
  if (allowedHosts.length === 0) throw new ConfigError('ODW_ALLOWED_HOSTS is empty');

  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  const dataDir = abs(e.ODW_DATA_DIR ?? './data');
  const logLevel = (e.ODW_LOG_LEVEL ?? 'info').toLowerCase();
  if (!(LOG_LEVELS as readonly string[]).includes(logLevel)) throw new ConfigError(`ODW_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  if (e.BETTER_AUTH_TELEMETRY !== undefined && e.BETTER_AUTH_TELEMETRY !== '0' && e.BETTER_AUTH_TELEMETRY.toLowerCase() !== 'false') {
    warnings.push('BETTER_AUTH_TELEMETRY is ignored: telemetry is always off');
  }

  let trustedProxies: string[];
  try {
    trustedProxies = parseCidrList(e.ODW_TRUSTED_PROXIES ?? '').map((c) => c.text);
  } catch (err) {
    if (err instanceof CidrError) throw new ConfigError(`ODW_TRUSTED_PROXIES ${err.message}`);
    throw err;
  }
  if (trustedProxies.some((c) => c.endsWith('/0'))) {
    warnings.push('ODW_TRUSTED_PROXIES contains a /0 range: every client can choose its own address through X-Forwarded-For');
  }

  let providers: string[];
  try {
    providers = parseProviderIds(e.ODW_PROVIDERS);
  } catch (err) {
    if (err instanceof UnknownProviderError) throw new ConfigError(err.message);
    throw err;
  }
  const syncCron = e.ODW_SYNC_CRON?.trim() ?? DEFAULT_SYNC_CRON;
  try {
    assertValidCron(syncCron);
  } catch {
    throw new ConfigError('ODW_SYNC_CRON is not a valid cron expression');
  }
  const allowPrivate = e.ODW_ALLOW_PRIVATE_PROVIDER_HOSTS;
  if (allowPrivate !== undefined && allowPrivate !== '0' && allowPrivate !== '1') {
    throw new ConfigError('ODW_ALLOW_PRIVATE_PROVIDER_HOSTS must be 0 or 1');
  }
  const backupRetentionDays = parseIntegerVar('ODW_BACKUP_RETENTION_DAYS', e.ODW_BACKUP_RETENTION_DAYS, DEFAULT_BACKUP_RETENTION_DAYS, 1, 365);
  const dbSizeWarnMb = parseIntegerVar('ODW_DB_SIZE_WARN_MB', e.ODW_DB_SIZE_WARN_MB, DEFAULT_DB_SIZE_WARN_MB, 0, Number.MAX_SAFE_INTEGER);
  const filteredModeThreshold = parseIntegerVar(
    'ODW_FILTERED_MODE_THRESHOLD',
    e.ODW_FILTERED_MODE_THRESHOLD,
    DEFAULT_FILTERED_MODE_THRESHOLD,
    1_000,
    10_000_000,
  );
  const commitWalkMaxPages =
    e.ODW_COMMIT_WALK_MAX_PAGES === undefined ? null : parseIntegerVar('ODW_COMMIT_WALK_MAX_PAGES', e.ODW_COMMIT_WALK_MAX_PAGES, 1, 1, 100_000);
  const maintenanceCron = e.ODW_MAINTENANCE_CRON?.trim() ?? DEFAULT_MAINTENANCE_CRON;
  try {
    assertValidCron(maintenanceCron);
  } catch {
    throw new ConfigError('ODW_MAINTENANCE_CRON is not a valid cron expression');
  }
  const capabilities = parseCapabilities(e);
  const clients = providerClientsFromEnv(providers, env);
  const login = loginProvidersFromEnv(env);
  warnings.push(...login.warnings);
  const providerClientIds: Record<string, string> = {};
  const providerClientSecrets: Record<string, string> = {};
  const providerBaseUrls: Record<string, string> = {};
  const providerExtraBaseUrls: Record<string, string[]> = {};
  for (const [id, c] of Object.entries(clients)) {
    if (c.baseUrl !== undefined) providerBaseUrls[id] = parseProviderBaseUrl(providerEnvName(id, 'BASE_URL'), c.baseUrl);
    if (c.extraBaseUrls !== undefined) {
      const name = providerEnvName(id, 'EXTRA_BASE_URLS');
      if (c.extraBaseUrls.length > MAX_EXTRA_INSTANCES) throw new ConfigError(`${name} lists more than ${MAX_EXTRA_INSTANCES} instances`);
      providerExtraBaseUrls[id] = c.extraBaseUrls.map((u) => parseProviderBaseUrl(name, u));
    }
    if (c.clientId !== undefined) providerClientIds[id] = c.clientId;
    if (c.clientSecret !== undefined) providerClientSecrets[id] = c.clientSecret;
    if (c.clientSecret !== undefined && c.clientId === undefined) {
      warnings.push(`a client secret is set for provider "${id}" without a client id: its OAuth sign-in stays unavailable`);
    }
  }

  const config: ServerConfig = {
    publicOrigin: publicUrl.origin,
    secure: publicUrl.protocol === 'https:',
    allowedHosts,
    port,
    dataDir,
    databasePath: e.ODW_DATABASE_PATH !== undefined ? abs(e.ODW_DATABASE_PATH) : join(dataDir, 'odw.db'),
    setupTokenPath: join(dataDir, 'setup-token'),
    keyFile: abs(e.APP_ENCRYPTION_KEY_FILE ?? './secrets/odw.key'),
    webDist: abs(e.ODW_WEB_DIST ?? 'apps/web/dist'),
    ...privacyFile(env),
    logLevel: logLevel as LogLevel,
    trustedProxies,
    providers,
    syncCron,
    allowPrivateProviderHosts: allowPrivate === '1',
    providerClientIds,
    providerBaseUrls,
    providerExtraBaseUrls,
    backupDir: e.ODW_BACKUP_DIR !== undefined ? abs(e.ODW_BACKUP_DIR.trim()) : null,
    backupRetentionDays,
    maintenanceCron,
    dbSizeWarnMb,
    filteredModeThreshold,
    commitWalkMaxPages,
    capabilities,
  };
  const blank = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v);
  const secrets: SecretEnv = {
    appEncryptionKey: blank(env['APP_ENCRYPTION_KEY']),
    sessionSecret: blank(env['SESSION_SECRET']),
    providerClientSecrets,
    loginProviders: login.clients,
  };
  return { config, secrets, warnings };
}

// ---------------------------------------------------------------------------------------------------------------------
// Public username lookup configuration (ODW_PUBLIC_LOOKUP=on). Parsed apart from loadConfig, by main() and only with the
// flag on, so the self-host configuration (Capabilities, SecretEnv) stays exactly as in v1.2.5: with the flag off none
// of these variables is read. It lives here so every variable the server reads is in this file (env contract test).
// Error messages name the variable, never its value.

/** Global cold lookups per day when ODW_LOOKUP_DAILY_LIMIT is unset. */
export const LOOKUP_DAILY_LIMIT_DEFAULT = 1_000;
const DAILY_LIMIT_MAX = 100_000;

/**
 * Threshold of the lookup token quota alarm (ODW_LOOKUP_QUOTA_ALARM): a share of the limit the provider reports
 * (`percent`, 1-99) or a count of remaining requests (`remaining`).
 */
export type LookupQuotaAlarm = { percent: number } | { remaining: number };
/**
 * Default alarm threshold: 30 % of the limit, above the 20 % floor below which cold lookups pause (LOOKUP_LIMITS
 * budgetFloor), so the warning comes before lookups start answering 503.
 */
export const LOOKUP_QUOTA_ALARM_DEFAULT: LookupQuotaAlarm = { percent: 30 };
const QUOTA_ALARM_REMAINING_MAX = 1_000_000;
/** Turnstile site keys and secrets are opaque; this bounds them and keeps whitespace or control characters out. */
const TURNSTILE_KEY_RE = /^[\x21-\x7e]{1,256}$/;
/** Instance token: printable ASCII only (it is sent in a header). */
const TOKEN_RE = /^[\x21-\x7e]{1,512}$/;

export interface LookupConfig {
  /** ODW_GITHUB_LOOKUP_TOKEN: instance-level, read-only token. Never logged, never sent to the browser. */
  token: string;
  /** Cloudflare Turnstile keys, or null with ODW_TURNSTILE=off (allowed only when ODW_PUBLIC_URL is http). */
  turnstile: { siteKey: string; secretKey: string } | null;
  /** ODW_LOOKUP_DAILY_LIMIT: cold lookups per day across all clients. */
  dailyLimit: number;
  /**
   * ODW_GITLAB_LOOKUP=on: a second lookup lane for gitlab.com usernames, read from the public event feed without any
   * token (default off: the lookup stays GitHub-only, exactly as before). Present only when on.
   */
  gitlab?: true;
  /**
   * ODW_BITBUCKET_LOOKUP=on: Bitbucket Cloud sign-in and an own-account report made with the signed-in user's own
   * read-only token (no username lookup). Its OAuth consumer is ODW_BITBUCKET_LOGIN_CLIENT_ID and
   * ODW_BITBUCKET_LOGIN_CLIENT_SECRET (both required when on; never logged). Present only when on.
   */
  bitbucket?: { clientId: string; clientSecret: string };
  /**
   * ODW_LOOKUP_QUOTA_ALARM: the quota alarm threshold, or null with `off`. Present only when the variable is set
   * (unset: LOOKUP_QUOTA_ALARM_DEFAULT).
   */
  quotaAlarm?: LookupQuotaAlarm | null;
  /**
   * ODW_OPERATOR_CONTACT: where people ask the operator to remove their data (an email address or an https URL), shown
   * on /privacy/erasure. Public by design. Present only when set.
   */
  operatorContact?: LookupContact;
  /** ODW_PRIVACY_URL: the operator's published privacy policy, linked from /privacy/erasure. Present only when set. */
  privacyUrl?: string;
  /** ODW_OPERATOR_NAME: who runs the instance, named in the built-in privacy policy. Public by design. Present only when set. */
  operatorName?: string;
}

/** ODW_OPERATOR_CONTACT, parsed: an email address or an https (http on an http instance) URL. */
export type LookupContact = { kind: 'email'; value: string } | { kind: 'url'; value: string };

const CONTACT_EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** An absolute https URL (http too when `allowHttp`) without credentials, at most 2048 characters; null otherwise. */
function publicPageUrl(raw: string, allowHttp: boolean): string | null {
  if (raw.length > 2048 || /[\s<>"'`]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return null;
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null;
  return url.href;
}

/** ODW_OPERATOR_NAME: printable text (no control or format characters), 1-120 characters. */
const OPERATOR_NAME_RE = /^[^\p{C}]{1,120}$/u;

/** ODW_OPERATOR_CONTACT, ODW_PRIVACY_URL and ODW_OPERATOR_NAME (read only with ODW_PUBLIC_LOOKUP=on); undefined when unset. */
function parseLookupPrivacy(env: NodeJS.ProcessEnv, secure: boolean): Pick<LookupConfig, 'operatorContact' | 'privacyUrl' | 'operatorName'> {
  const contact = blank(env['ODW_OPERATOR_CONTACT']);
  let operatorContact: LookupContact | undefined;
  if (contact !== undefined) {
    if (contact.length <= 254 && CONTACT_EMAIL_RE.test(contact)) operatorContact = { kind: 'email', value: contact };
    else {
      const url = publicPageUrl(contact, !secure);
      if (url === null) throw new ConfigError('ODW_OPERATOR_CONTACT must be an email address or an https URL without credentials');
      operatorContact = { kind: 'url', value: url };
    }
  }
  const rawPrivacy = blank(env['ODW_PRIVACY_URL']);
  let privacyUrl: string | undefined;
  if (rawPrivacy !== undefined) {
    const url = publicPageUrl(rawPrivacy, !secure);
    if (url === null) throw new ConfigError('ODW_PRIVACY_URL must be an https URL without credentials');
    privacyUrl = url;
  }
  const operatorName = blank(env['ODW_OPERATOR_NAME']);
  if (operatorName !== undefined && !OPERATOR_NAME_RE.test(operatorName)) {
    throw new ConfigError('ODW_OPERATOR_NAME must be printable text of at most 120 characters');
  }
  return {
    ...(operatorContact !== undefined ? { operatorContact } : {}),
    ...(privacyUrl !== undefined ? { privacyUrl } : {}),
    ...(operatorName !== undefined ? { operatorName } : {}),
  };
}

const PRIVACY_FILE_MAX_BYTES = 256 * 1024;

/** ODW_PRIVACY_FILE: an absolute path to an HTML file of at most 256 KiB, read once; never echoes the contents. */
function privacyFile(env: NodeJS.ProcessEnv): { privacyHtml?: Buffer } {
  const path = blank(env['ODW_PRIVACY_FILE'])?.trim();
  if (path === undefined) return {};
  if (!isAbsolute(path)) throw new ConfigError('ODW_PRIVACY_FILE must be an absolute path');
  try {
    if (statSync(path).size > PRIVACY_FILE_MAX_BYTES) throw new ConfigError('ODW_PRIVACY_FILE must be at most 256 KiB');
    return { privacyHtml: readFileSync(path) };
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError('ODW_PRIVACY_FILE must be a readable file');
  }
}

/** ODW_LOOKUP_QUOTA_ALARM: `off`, `N%` (1-99) or a remaining-request count; undefined when unset. */
function parseQuotaAlarm(raw: string | undefined): LookupQuotaAlarm | null | undefined {
  if (raw === undefined) return undefined;
  if (raw.toLowerCase() === 'off') return null;
  const pct = /^(\d{1,2})\s*%$/.exec(raw);
  if (pct !== null && Number(pct[1]) >= 1) return { percent: Number(pct[1]) };
  if (/^\d{1,7}$/.test(raw)) {
    const n = Number(raw);
    if (n >= 1 && n <= QUOTA_ALARM_REMAINING_MAX) return { remaining: n };
  }
  throw new ConfigError(`ODW_LOOKUP_QUOTA_ALARM must be off, a percentage from 1% to 99%, or a count of remaining requests from 1 to ${QUOTA_ALARM_REMAINING_MAX}`);
}

function blank(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t === undefined || t === '' ? undefined : t;
}

/**
 * Reads the lookup variables from `env`. Throws ConfigError when the token is missing, when Turnstile keys are
 * missing (unless ODW_TURNSTILE=off on an http instance) or when a value is malformed.
 */
export function loadLookupConfig(env: NodeJS.ProcessEnv, config: Pick<ServerConfig, 'secure'>): LookupConfig {
  const token = blank(env['ODW_GITHUB_LOOKUP_TOKEN']);
  if (token === undefined) throw new ConfigError('ODW_PUBLIC_LOOKUP=on needs ODW_GITHUB_LOOKUP_TOKEN (a classic token without scopes, or a fine-grained token limited to public repositories)');
  if (!TOKEN_RE.test(token)) throw new ConfigError('ODW_GITHUB_LOOKUP_TOKEN must be printable ASCII without spaces');

  const mode = (blank(env['ODW_TURNSTILE']) ?? 'on').toLowerCase();
  if (mode !== 'on' && mode !== 'off') throw new ConfigError('ODW_TURNSTILE must be one of on, off');
  const siteKey = blank(env['ODW_TURNSTILE_SITE_KEY']);
  const secretKey = blank(env['ODW_TURNSTILE_SECRET_KEY']);
  let turnstile: LookupConfig['turnstile'] = null;
  if (mode === 'off') {
    if (config.secure) throw new ConfigError('ODW_TURNSTILE=off is only allowed when ODW_PUBLIC_URL is http (local testing)');
    if (siteKey !== undefined || secretKey !== undefined) {
      throw new ConfigError('ODW_TURNSTILE_SITE_KEY and ODW_TURNSTILE_SECRET_KEY are only valid with ODW_TURNSTILE=on');
    }
  } else {
    if (siteKey === undefined || secretKey === undefined) {
      throw new ConfigError('ODW_PUBLIC_LOOKUP=on needs ODW_TURNSTILE_SITE_KEY and ODW_TURNSTILE_SECRET_KEY (or ODW_TURNSTILE=off on an http instance)');
    }
    if (!TURNSTILE_KEY_RE.test(siteKey)) throw new ConfigError('ODW_TURNSTILE_SITE_KEY must be printable ASCII without spaces');
    if (!TURNSTILE_KEY_RE.test(secretKey)) throw new ConfigError('ODW_TURNSTILE_SECRET_KEY must be printable ASCII without spaces');
    if (config.secure && isTestingSecret(secretKey)) {
      throw new ConfigError('ODW_TURNSTILE_SECRET_KEY is a Cloudflare testing key (it always passes or always fails); use the secret of a real widget when ODW_PUBLIC_URL is https');
    }
    turnstile = { siteKey, secretKey };
  }

  const rawLimit = blank(env['ODW_LOOKUP_DAILY_LIMIT']);
  let dailyLimit = LOOKUP_DAILY_LIMIT_DEFAULT;
  if (rawLimit !== undefined) {
    const n = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(n) || n < 1 || n > DAILY_LIMIT_MAX) {
      throw new ConfigError(`ODW_LOOKUP_DAILY_LIMIT must be between 1 and ${DAILY_LIMIT_MAX}`);
    }
    dailyLimit = n;
  }
  const gitlabMode = (blank(env['ODW_GITLAB_LOOKUP']) ?? 'off').toLowerCase();
  if (gitlabMode !== 'on' && gitlabMode !== 'off') throw new ConfigError('ODW_GITLAB_LOOKUP must be one of on, off');
  const bitbucketMode = (blank(env['ODW_BITBUCKET_LOOKUP']) ?? 'off').toLowerCase();
  if (bitbucketMode !== 'on' && bitbucketMode !== 'off') throw new ConfigError('ODW_BITBUCKET_LOOKUP must be one of on, off');
  let bitbucket: { clientId: string; clientSecret: string } | undefined;
  if (bitbucketMode === 'on') {
    const clientId = blank(env['ODW_BITBUCKET_LOGIN_CLIENT_ID']);
    const clientSecret = blank(env['ODW_BITBUCKET_LOGIN_CLIENT_SECRET']);
    if (clientId === undefined || clientSecret === undefined) {
      throw new ConfigError('ODW_BITBUCKET_LOOKUP=on needs ODW_BITBUCKET_LOGIN_CLIENT_ID and ODW_BITBUCKET_LOGIN_CLIENT_SECRET (a Bitbucket OAuth consumer with the Account, Repositories and Pull requests read permissions only)');
    }
    if (!TOKEN_RE.test(clientId)) throw new ConfigError('ODW_BITBUCKET_LOGIN_CLIENT_ID must be printable ASCII without spaces');
    if (!TOKEN_RE.test(clientSecret)) throw new ConfigError('ODW_BITBUCKET_LOGIN_CLIENT_SECRET must be printable ASCII without spaces');
    bitbucket = { clientId, clientSecret };
  }
  const quotaAlarm = parseQuotaAlarm(blank(env['ODW_LOOKUP_QUOTA_ALARM']));
  const privacy = parseLookupPrivacy(env, config.secure);
  return {
    token,
    turnstile,
    dailyLimit,
    ...(gitlabMode === 'on' ? { gitlab: true as const } : {}),
    ...(bitbucket !== undefined ? { bitbucket } : {}),
    ...(quotaAlarm !== undefined ? { quotaAlarm } : {}),
    ...privacy,
  };
}
