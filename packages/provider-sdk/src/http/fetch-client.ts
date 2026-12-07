// The only place that touches the global fetch (rule R10). No undici dependency: Node's built-in fetch.
import { abortError, isAbortError, throwIfAborted } from '../abort.js';
import { ProviderFailure } from '../errors.js';
import type { Clock, HttpClient, HttpRequest, HttpResponse, TransportAttempt, TransportObserver } from '../infra.js';

const RETRY_STATUSES = new Set([502, 503, 504]);
const BASE_DELAY_MS = 500;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Default cap on a response body, counted after decompression (32 MiB; GraphQL pages and large PR lists fit). */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** The per-attempt timeout fired (as opposed to a caller abort or another network error). */
class AttemptTimeout extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttemptTimeout';
  }
}

export interface FetchHttpClientOptions {
  clock: Clock;
  userAgent: string;
  /** Extra attempts after the first one, on network errors and 502/503/504 only. Default 2. */
  maxRetries?: number;
  /** Per-attempt timeout; a timeout counts as a network error. Default 60 s. */
  timeoutMs?: number;
  /** Cap on the decompressed response body in bytes; exceeding it fails the request without a retry. Default 32 MiB. */
  maxResponseBytes?: number;
  /** Jitter source in [0, 1). Default Math.random. */
  random?: () => number;
  /** Milliseconds for TransportAttempt.durationMs (default `performance.now`). */
  now?: () => number;
}

/**
 * Raw transport: `redirect: 'manual'` (3xx responses are returned as-is for the guard to judge), lowercase response
 * headers, the body as text. Retries network errors and 502/503/504 at most `maxRetries` times with jittered
 * 500 ms * 2^n waits on `clock.sleep`. A network error that survives the retries becomes ProviderFailure Transient
 * (no status, no URL); a final 502/503/504 is returned for the adapter to classify. Every attempt, the retried ones
 * included, is reported to the optional observer before any backoff wait (an exception from the observer is
 * swallowed). An attempt the caller aborts while it is in flight is reported as 'aborted'; an abort before an attempt
 * starts or during a backoff wait reports nothing new. Never logs.
 */
export function createFetchHttpClient(o: FetchHttpClientOptions): HttpClient {
  const maxRetries = o.maxRetries ?? 2;
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new RangeError('maxRetries must be a non-negative integer');
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1) throw new RangeError('maxResponseBytes must be a positive integer');
  const random = o.random ?? Math.random;
  const now = o.now ?? (() => performance.now());

  const backoff = (attempt: number, signal: AbortSignal): Promise<void> => {
    const base = BASE_DELAY_MS * 2 ** attempt;
    // Equal jitter: half fixed, half random, so waits never collapse to zero.
    return o.clock.sleep(Math.round(base / 2 + random() * (base / 2)), signal);
  };

  return {
    async send(req: HttpRequest, signal: AbortSignal, observer?: TransportObserver): Promise<HttpResponse> {
      for (let attempt = 0; ; attempt++) {
        throwIfAborted(signal);
        const started = now();
        const report = (status: number | null, outcome: TransportAttempt['outcome']): void => {
          if (observer === undefined) return;
          try {
            observer.onAttempt({ attempt: attempt + 1, status, durationMs: Math.max(0, Math.round(now() - started)), outcome });
          } catch {
            // An observer never breaks a request.
          }
        };
        let outcome: HttpResponse | 'network_error' | 'timeout';
        try {
          outcome = await attemptOnce(req, o.userAgent, signal, timeoutMs, maxResponseBytes);
        } catch (e) {
          // An oversized body is final: never retried, never re-downloaded.
          if (e instanceof ProviderFailure) {
            report(null, 'response_too_large');
            throw e;
          }
          if (signal.aborted || isAbortError(e)) {
            report(null, 'aborted');
            if (signal.aborted) throw abortError(signal);
            throw e;
          }
          outcome = e instanceof AttemptTimeout ? 'timeout' : 'network_error';
        }
        if (typeof outcome === 'string') report(null, outcome);
        else report(outcome.status, 'response');
        const retryable = typeof outcome === 'string' || RETRY_STATUSES.has(outcome.status);
        if (retryable && attempt < maxRetries) {
          await sleepOrAbort(() => backoff(attempt, signal), signal);
          continue;
        }
        if (typeof outcome === 'string') throw new ProviderFailure({ kind: 'Transient', retryable: true });
        return outcome;
      }
    },
  };
}

async function sleepOrAbort(sleep: () => Promise<void>, signal: AbortSignal): Promise<void> {
  try {
    await sleep();
  } catch (e) {
    if (signal.aborted) throw abortError(signal);
    throw e;
  }
  throwIfAborted(signal);
}

async function attemptOnce(req: HttpRequest, userAgent: string, signal: AbortSignal, timeoutMs: number, maxBytes: number): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeout]);
  const headers: Record<string, string> = { ...req.headers, 'user-agent': userAgent };
  const init: RequestInit = { method: req.method, headers, redirect: 'manual', signal: combined };
  if (req.body !== undefined) init.body = req.body;
  let res: Response;
  try {
    res = await fetch(req.url, init);
  } catch (e) {
    // A timeout is a network error for the retry policy; a caller abort is handled by send().
    if (timeout.aborted && !signal.aborted) throw new AttemptTimeout('request timed out');
    throw e;
  }
  let bodyText: string;
  try {
    bodyText = req.method === 'HEAD' ? '' : await readCapped(res, maxBytes);
  } catch (e) {
    if (e instanceof ProviderFailure) throw e;
    if (timeout.aborted && !signal.aborted) throw new AttemptTimeout('response timed out');
    throw e;
  }
  const out: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    out[name.toLowerCase()] = value;
  });
  return { status: res.status, headers: out, bodyText };
}

const tooLarge = (): ProviderFailure => new ProviderFailure({ kind: 'InvalidResponse', detail: 'response body exceeds the size cap' });

/** Reads the body as a stream, counting decompressed bytes, and cancels the stream as soon as `maxBytes` is exceeded. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}
