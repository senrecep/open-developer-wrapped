// One request path for every API read: credentials, AuthStrategy.authorize, the rate governor, the guarded HttpClient
// from deps, classification, a single refresh-and-retry on 401, and Page metadata (server date).
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import { classify } from './classify.js';
import { BUCKET } from './manifest.js';
import { parseJson } from './schemas.js';
import {
  ProviderFailure,
  throwIfAborted,
  type AuthStrategy,
  type BucketKey,
  type Credentials,
  type HttpRequest,
  type HttpResponse,
  type ProviderDeps,
  type RateObservation,
} from './sdk-seam.js';

export const JSON_ACCEPT = 'application/json';

export interface GetResult {
  body: unknown;
  serverDate?: InstantUtc;
}

export type QueryEntries = ReadonlyArray<readonly [string, string | undefined]>;

function headerInt(h: Readonly<Record<string, string>>, name: string): number | undefined {
  const v = h[name];
  return v !== undefined && /^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined;
}

export function serverDateOf(res: HttpResponse): InstantUtc | undefined {
  const date = res.headers['date'];
  if (date === undefined) return undefined;
  const ms = Date.parse(date);
  if (Number.isNaN(ms)) return undefined;
  try {
    return toInstantUtc(ms);
  } catch {
    return undefined;
  }
}

/** `/2.0/repositories/*` reads count against the repositories limit; everything else (`/2.0/user*`) against `api`. */
export function bucketFor(path: string): string {
  return path.startsWith('/2.0/repositories/') ? BUCKET.repositories : BUCKET.api;
}

export class BitbucketTransport {
  readonly baseUrl: URL;

  constructor(
    private readonly deps: ProviderDeps,
    private readonly auth: AuthStrategy,
    private readonly providerUserId: () => string,
  ) {
    this.baseUrl = new URL(new URL(deps.baseUrl).origin);
  }

  /** An API URL. Query entries keep their order; repeated names (e.g. `state`) are appended, never overwritten. */
  url(path: string, query: QueryEntries = []): URL {
    const u = new URL(this.baseUrl.origin + path);
    for (const [k, v] of query) if (v !== undefined) u.searchParams.append(k, v);
    return u;
  }

  /**
   * Validates a provider-supplied `next` URL before it is stored in a cursor or followed: same origin, under `/2.0/`.
   * The guarded HttpClient re-checks it against the route allow-list on send.
   */
  sameOrigin(raw: string): URL {
    let u: URL;
    try {
      u = new URL(raw, this.baseUrl);
    } catch {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'next_link' });
    }
    if (u.origin !== this.baseUrl.origin || !u.pathname.startsWith('/2.0/') || u.hash !== '' || u.username !== '' || u.password !== '') {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'next_link' });
    }
    return u;
  }

  private key(bucket: string): BucketKey {
    return { host: this.baseUrl.host, providerUserId: this.providerUserId(), bucket };
  }

  private async send(build: () => HttpRequest, bucket: string, signal: AbortSignal): Promise<HttpResponse> {
    let creds: Credentials = await this.deps.credentials.get(signal);
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const req = this.auth.authorize(build(), creds);
      const res = await this.sendGoverned(req, bucket, signal);
      const c = classify({ path: req.url.pathname, status: res.status, headers: res.headers, bodyText: res.bodyText });
      const o: RateObservation = { status: res.status };
      const retryAfter = headerInt(res.headers, 'retry-after');
      if (retryAfter !== undefined) o.retryAfterMs = retryAfter * 1000;
      if (c.kind === 'error' && c.error.kind === 'RateLimited') o.limited = c.error.scope;
      this.deps.governor.observe(this.key(bucket), o);
      if (c.kind === 'ok') return res;
      if (c.error.kind === 'AuthExpired') {
        if (attempt === 0) {
          // One refresh (single-flight in the connections module), then one retry; a second 401 is final.
          creds = await this.deps.credentials.refresh(signal);
          continue;
        }
        throw new ProviderFailure({ kind: 'AuthExpired', refreshable: false });
      }
      throw new ProviderFailure(c.error);
    }
  }

  /**
   * Takes one slot, sends, and gives the slot back when no response arrives (network error, abort, route denied or a
   * cross-origin redirect); with a response the caller's observe() releases it.
   */
  private async sendGoverned(req: HttpRequest, bucket: string, signal: AbortSignal): Promise<HttpResponse> {
    const key = this.key(bucket);
    await this.deps.governor.acquire(key, 1, signal);
    try {
      throwIfAborted(signal);
      return await this.deps.http.send(req, signal);
    } catch (e) {
      this.deps.governor.release?.(key);
      throw e;
    }
  }

  /** GET an API URL and parse its JSON body. */
  async get(url: URL, signal: AbortSignal): Promise<GetResult> {
    throwIfAborted(signal);
    const res = await this.send(() => ({ method: 'GET', url: new URL(url), headers: { accept: JSON_ACCEPT } }), bucketFor(url.pathname), signal);
    const out: GetResult = { body: res.bodyText.length === 0 ? null : parseJson(res.bodyText, 'rest') };
    const serverDate = serverDateOf(res);
    if (serverDate !== undefined) out.serverDate = serverDate;
    return out;
  }
}
