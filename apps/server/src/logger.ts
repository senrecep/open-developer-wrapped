import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import type { LogLevel } from './config.js';

export type { Logger } from 'pino';

/**
 * Logging policy (report §11.6): tokens, cookies, passwords, keys and emails are never logged. Three layers:
 *
 * 1. Call sites log typed, non-secret fields only (ids, paths, status codes, keyIds).
 * 2. {@link scrub} runs on every log call (message, interpolation args, merge object) and on child bindings: values
 *    under sensitive key names are replaced, and strings are scanned for emails, bearer/basic credentials, cookie
 *    pairs and long base64/hex runs (tokens, keys).
 * 3. pino `redact` paths as a last backstop for fixed-depth fields.
 */

export const REDACTED = '[Redacted]';
const MAX_DEPTH = 8;

/** Key names whose values are always replaced, at any depth. `keyId` is deliberately not matched. */
const SENSITIVE_KEY =
  /^(?:pass(?:word|wd|phrase)?|.*secret.*|.*token.*|.*cookie.*|authorization|proxy-authorization|.*api[-_]?key.*|.*private.*|credentials?|ciphertext|nonce|plaintext|material|key|.*email.*|otp|code_verifier|x-odw-.*)$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
/** `Token <credential>` (HTTP scheme); requires a digit so prose such as "token was written" is left alone. */
const TOKEN_SCHEME_RE = /\b(Token)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi;
/** `name=value` pairs that carry secrets (cookies, query strings, form bodies). */
const SECRET_PAIR_RE = /\b([A-Za-z0-9_.-]*(?:token|secret|password|session|cookie|key|code)[A-Za-z0-9_.-]*)=([^;&\s"',]+)/gi;
/** base64url / hex / unpadded base64 without '/' (tokens, keyed hashes): 32+ characters. */
const LONG_RUN_RE = /[A-Za-z0-9+_-]{32,}={0,2}/g;
/** Padded standard base64 (may contain '/'), e.g. an exported 32-byte key. */
const PADDED_B64_RE = /[A-Za-z0-9+/]{30,}={1,2}/g;

/** Removes secrets from a free-text string. */
export function scrubString(s: string): string {
  return s
    .replace(AUTH_SCHEME_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(TOKEN_SCHEME_RE, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(SECRET_PAIR_RE, (_m, name: string) => `${name}=${REDACTED}`)
    .replace(EMAIL_RE, '[email]')
    .replace(PADDED_B64_RE, REDACTED)
    .replace(LONG_RUN_RE, REDACTED);
}

/** Safe, serializable view of an error: type, code, scrubbed message and stack. Never the error's own fields. */
export function serializeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err, message: typeof err === 'string' ? scrubString(err) : '[non-error thrown]' };
  const out: Record<string, unknown> = { type: err.name, message: scrubString(err.message) };
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') out['code'] = code;
  const reason = (err as { reason?: unknown }).reason;
  if (typeof reason === 'string') out['reason'] = scrubString(reason);
  if (typeof err.stack === 'string') out['stack'] = scrubString(err.stack);
  if (err.cause !== undefined) out['cause'] = err.cause instanceof Error ? { type: err.cause.name, message: scrubString(err.cause.message) } : '[cause]';
  return out;
}

/** Deep copy of `value` with secrets removed (see module comment). Handles cycles, Errors, Buffers, Maps and class instances. */
export function scrub(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? `[${typeof value}]` : value;
  }
  if (value instanceof Error) return serializeError(value);
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
  if (value instanceof Date) return value;
  if (depth >= MAX_DEPTH) return '[depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1, seen));
  if (value instanceof Map) return scrub(Object.fromEntries(value), depth, seen);
  if (value instanceof Set) return scrub([...value], depth, seen);
  if (typeof Headers !== 'undefined' && value instanceof Headers) return scrub(Object.fromEntries(value.entries()), depth, seen);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? REDACTED : scrub(v, depth + 1, seen);
  return out;
}

/** Request summary for logs: method, path without query string (queries can carry tokens), status, duration. */
export function serializeRequest(req: unknown): Record<string, unknown> {
  if (typeof req !== 'object' || req === null) return {};
  const r = req as { method?: unknown; path?: unknown; url?: unknown; status?: unknown; ms?: unknown };
  let path = typeof r.path === 'string' ? r.path : undefined;
  if (path === undefined && typeof r.url === 'string') {
    try {
      path = new URL(r.url, 'http://local.invalid').pathname;
    } catch {
      path = undefined;
    }
  }
  const out: Record<string, unknown> = {};
  if (typeof r.method === 'string') out['method'] = r.method;
  if (path !== undefined) out['path'] = scrubString(path.split('?')[0] ?? '');
  if (typeof r.status === 'number') out['status'] = r.status;
  if (typeof r.ms === 'number') out['ms'] = r.ms;
  return out;
}

const REDACT_PATHS = [
  'password',
  '*.password',
  'token',
  '*.token',
  'secret',
  '*.secret',
  'cookie',
  '*.cookie',
  'authorization',
  '*.authorization',
  'email',
  '*.email',
  'key',
  '*.key',
  'headers.cookie',
  'headers.authorization',
  'req.headers.cookie',
  'req.headers.authorization',
  'res.headers["set-cookie"]',
];

export interface CreateLoggerOptions {
  level: LogLevel;
  /** Output stream (tests capture raw output here). Defaults to stdout. */
  destination?: DestinationStream;
}

/** Creates the ODW pino logger. Every log call and every child binding passes through {@link scrub}. */
export function createLogger(options: CreateLoggerOptions): Logger {
  const opts: LoggerOptions = {
    level: options.level,
    base: null,
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    serializers: {
      err: serializeLoggedError,
      error: serializeLoggedError,
      req: serializeRequest,
    },
    formatters: {
      level: (label) => ({ level: label }),
      bindings: (bindings) => scrub(bindings) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const [first, ...rest] = args as unknown[];
        if (first instanceof Error) {
          const err = serializeError(first);
          const msg = rest.length > 0 ? rest.map((a) => (typeof a === 'string' ? scrubString(a) : scrub(a))) : [err['message']];
          return method.apply(this, [{ err: first }, ...msg] as Parameters<typeof method>);
        }
        const cleaned = [scrub(first), ...rest.map((a) => (typeof a === 'string' ? scrubString(a) : scrub(a)))];
        return method.apply(this, cleaned as Parameters<typeof method>);
      },
    },
  };
  const logger = options.destination ? pino(opts, options.destination) : pino(opts);
  // pino skips `formatters.bindings` for children, so child bindings are scrubbed here. Children inherit this
  // property through their prototype chain, so grandchildren are covered too.
  const child = logger.child;
  logger.child = function scrubbedChild(this: Logger, bindings: Record<string, unknown>, childOptions?: Parameters<Logger['child']>[1]) {
    return child.call(this, scrub(bindings) as Record<string, unknown>, childOptions);
  } as Logger['child'];
  return logger;
}

/** `err` serializer: full treatment for Errors, deep scrub for anything else (e.g. an already serialized error). */
function serializeLoggedError(value: unknown): unknown {
  return value instanceof Error ? serializeError(value) : scrub(value);
}
