import { createHash } from 'node:crypto';
import type { ProviderError, RedactingLogger } from '@odw/provider-sdk';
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
  /^(?:pass(?:word|wd|phrase)?|.*secret.*|.*token.*|.*cookie.*|authorization|proxy-authorization|.*api[-_]?key.*|.*private.*|credentials?|ciphertext|nonce|plaintext|material|key|.*email.*|otp|code_?verifier|device_?code|x-odw-.*)$/i;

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

/**
 * Record ids (connection, run, job, alias, developer) are canonical UUIDs, which the long-run rule would otherwise
 * hide. Kept only as the whole value of one of these fields, never inside free text; session, flow and user ids are
 * not listed and stay redacted.
 */
const ID_KEY = /^(?:connectionId|runId|jobId|aliasId|developerId)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(k)) out[k] = REDACTED;
    else if (typeof v === 'string' && ID_KEY.test(k) && UUID_RE.test(v)) out[k] = v;
    else out[k] = scrub(v, depth + 1, seen);
  }
  return out;
}

/**
 * First path segment after `/p/`, `/u/`, `/embed/`, `/api/public/` or `/api/u/`: a public page slug (a bearer
 * capability).
 */
const PUBLIC_SLUG_SEGMENT = /^(\/(?:p|u|embed|api\/public|api\/u))\/(?!:)[^/?#]+/;

/**
 * Masks the slug of a public page or embed path (`/p/<slug>` → `/p/:slug`): the slug is the only thing standing
 * between a visitor and a published page, so it never reaches the logs. Route templates (`:slug`) pass unchanged.
 */
export function maskPublicSlug(path: string): string {
  return path.replace(PUBLIC_SLUG_SEGMENT, '$1/:slug');
}

/**
 * Request summary for logs: method, the matched route template (`/api/connections/:id`, never the concrete path when
 * a route is known), status and duration. Without a route, the path without its query string (queries can carry
 * tokens). Never headers.
 */
export function serializeRequest(req: unknown): Record<string, unknown> {
  if (typeof req !== 'object' || req === null) return {};
  const r = req as { method?: unknown; route?: unknown; path?: unknown; url?: unknown; status?: unknown; ms?: unknown };
  const out: Record<string, unknown> = {};
  if (typeof r.method === 'string') out['method'] = r.method;
  if (typeof r.route === 'string') {
    out['route'] = scrubString(maskPublicSlug(r.route.split('?')[0] ?? ''));
  } else {
    let path = typeof r.path === 'string' ? r.path : undefined;
    if (path === undefined && typeof r.url === 'string') {
      try {
        path = new URL(r.url, 'http://local.invalid').pathname;
      } catch {
        path = undefined;
      }
    }
    if (path !== undefined) out['path'] = scrubString(maskPublicSlug(path.split('?')[0] ?? ''));
  }
  if (typeof r.status === 'number') out['status'] = r.status;
  if (typeof r.ms === 'number') out['ms'] = r.ms;
  return out;
}

/** A provider error for logs: the kind and its enum or numeric fields only (never `detail`, URLs or bodies). */
export function serializeProviderError(e: ProviderError): Record<string, unknown> {
  switch (e.kind) {
    case 'AuthExpired':
      return { kind: e.kind, refreshable: e.refreshable };
    case 'Forbidden':
      return { kind: e.kind, cause: e.cause };
    case 'NotFound':
      return { kind: e.kind, resource: e.resource };
    case 'RateLimited':
      return { kind: e.kind, scope: e.scope, ...(e.resetAt !== undefined ? { resetAt: e.resetAt } : {}), ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) };
    case 'Transient':
      return { kind: e.kind, ...(e.status !== undefined ? { status: e.status } : {}), ...(e.halvePageSize === true ? { halvePageSize: true } : {}) };
    case 'PartialFailure':
      return { kind: e.kind, succeeded: e.succeeded, failed: e.failed.length };
    case 'InvalidResponse':
      return { kind: e.kind };
    case 'Unsupported':
      return { kind: e.kind, capability: e.capability };
  }
}

/** Short keyed-free digest for values that identify but must not be readable in logs (job dedupe keys). */
export function logDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** A sync job for logs: id, type, state and attempt; the dedupe key (it names repositories) only as a digest. */
export function serializeJob(job: unknown): Record<string, unknown> {
  if (typeof job !== 'object' || job === null) return {};
  const j = job as { id?: unknown; type?: unknown; state?: unknown; attempt?: unknown; dedupeKey?: unknown };
  const out: Record<string, unknown> = {};
  if (typeof j.id === 'string') out['id'] = j.id;
  if (typeof j.type === 'string') out['type'] = j.type;
  if (typeof j.state === 'string') out['state'] = j.state;
  if (typeof j.attempt === 'number') out['attempt'] = j.attempt;
  if (typeof j.dedupeKey === 'string') out['dedupeKey'] = logDigest(j.dedupeKey);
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
  '*.headers.authorization',
  'err.request.headers.authorization',
  'access_token',
  '*.access_token',
  'refresh_token',
  '*.refresh_token',
  'client_secret',
  '*.client_secret',
  'deviceCode',
  '*.deviceCode',
  'commit.message',
  'pr.title',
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
      job: serializeJob,
      providerError: (v: unknown) => (isProviderErrorLike(v) ? serializeProviderError(v) : scrub(v)),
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

function isProviderErrorLike(v: unknown): v is ProviderError {
  return typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string';
}

/**
 * The provider-sdk logger port over pino. Fields go through the same scrubbing as every other log call; a
 * `providerError` field is reduced to its kind and enums.
 */
export function createRedactingLogger(logger: Logger): RedactingLogger {
  const wrap = (l: Logger): RedactingLogger => ({
    debug: (fields, msg) => l.debug(fields, msg),
    info: (fields, msg) => l.info(fields, msg),
    warn: (fields, msg) => l.warn(fields, msg),
    error: (fields, msg) => l.error(fields, msg),
    child: (bindings) => wrap(l.child(bindings)),
  });
  return wrap(logger);
}
