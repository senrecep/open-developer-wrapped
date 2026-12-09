// Public username lookup configuration (ODW_PUBLIC_LOOKUP=on). Parsed apart from loadConfig so the self-host
// configuration (Capabilities, SecretEnv) stays exactly as in v1.2.5: with the flag off none of these variables is
// read. Error messages name the variable, never its value.
import { ConfigError, type ServerConfig } from '../config.js';

/** Global cold lookups per day when ODW_LOOKUP_DAILY_LIMIT is unset. */
export const LOOKUP_DAILY_LIMIT_DEFAULT = 1_000;
const DAILY_LIMIT_MAX = 100_000;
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
  if (token === undefined) throw new ConfigError('ODW_PUBLIC_LOOKUP=on needs ODW_GITHUB_LOOKUP_TOKEN (a read-only token without scopes)');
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
  return { token, turnstile, dailyLimit };
}
