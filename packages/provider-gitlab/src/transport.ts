// One request path for every API read: credentials, AuthStrategy.authorize, the rate governor, the guarded HttpClient
// from deps, classification, a single refresh-and-retry on 401, RateLimit-* header accounting and Page metadata.
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import { classify } from './classify.js';
import { BUCKET } from './manifest.js';
import { parseJson } from './schemas.js';
import {
  ProviderFailure,
  nextLinkUrl,
  serverDateOf,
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
  /** Lowercase names. */
  headers: Readonly<Record<string, string>>;
  url: URL;
  serverDate?: InstantUtc;
}

export type QueryEntries = ReadonlyArray<readonly [string, string | undefined]>;

/**
 * The instance root a connection talks to: `origin + relative root` of its base URL (trailing slashes dropped), or
 * `fallback` when the base URL is empty.
 */
export function connectionRoot(baseUrl: string, fallback: string): string {
  const u = new URL(baseUrl.length > 0 ? baseUrl : fallback);
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function headerInt(h: Readonly<Record<string, string>>, name: string): number | undefined {
  const v = h[name]?.trim();
  return v !== undefined && /^\d{1,15}$/.test(v) ? Number(v) : undefined;
}

/** Rate-limit accounting from GitLab's `RateLimit-*` headers (and `Retry-After`). */
export function rateObservation(res: HttpResponse): RateObservation {
  const o: RateObservation = { status: res.status };
  const remaining = headerInt(res.headers, 'ratelimit-remaining');
  if (remaining !== undefined) o.remaining = remaining;
  const limit = headerInt(res.headers, 'ratelimit-limit');
  if (limit !== undefined) o.limit = limit;
  const reset = headerInt(res.headers, 'ratelimit-reset');
  if (reset !== undefined) {
    try {
      o.resetAt = toInstantUtc(reset * 1000);
    } catch {
      // Out-of-range epoch: no reset instant.
    }
  }
  const retryAfter = headerInt(res.headers, 'retry-after');
  if (retryAfter !== undefined) o.retryAfterMs = retryAfter * 1000;
  return o;
}

/**
 * `GET /projects` (list and search) has its own GitLab limit, `GET /projects/{id}` another; everything else counts
 * against the authenticated API limit. `path` is relative to the instance root.
 */
export function bucketFor(path: string): string {
  if (path === '/api/v4/projects') return BUCKET.projectsList;
  if (/^\/api\/v4\/projects\/\d+$/.test(path)) return BUCKET.projectGet;
  return BUCKET.api;
}

export class GitlabTransport {
  /** `origin + relative root`, e.g. `https://gitlab.example.com/gitlab`. */
  readonly root: string;
  private readonly rootUrl: URL;
  private readonly rootPath: string;

  constructor(
    private readonly deps: ProviderDeps,
    private readonly auth: AuthStrategy,
    root: string,
    private readonly providerUserId: () => string,
  ) {
    this.root = root;
    this.rootUrl = new URL(root);
    this.rootPath = this.rootUrl.pathname === '/' ? '' : this.rootUrl.pathname;
  }

  /** An API URL under the instance root. Query entries keep their order; repeated names are appended. */
  url(path: string, query: QueryEntries = []): URL {
    const u = new URL(this.root + path);
    for (const [k, v] of query) if (v !== undefined) u.searchParams.append(k, v);
    return u;
  }

  /** `url`'s path relative to the instance root. */
  relativePath(url: URL): string {
    return url.pathname.startsWith(this.rootPath) ? url.pathname.slice(this.rootPath.length) : url.pathname;
  }

  /**
   * The `rel="next"` target of a response's Link header, only when it stays on the instance (same origin, under the
   * root). Never followed as-is: callers read one parameter from it and rebuild their own request.
   */
  nextLink(res: GetResult): URL | undefined {
    const next = nextLinkUrl(res.headers['link'], res.url);
    if (next === undefined) return undefined;
    if (next.origin !== this.rootUrl.origin || !next.pathname.startsWith(`${this.rootPath}/api/v4/`)) {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'next_link' });
    }
    return next;
  }

  private key(bucket: string): BucketKey {
    return { host: this.rootUrl.host, providerUserId: this.providerUserId(), bucket };
  }

  private async send(build: () => HttpRequest, bucket: string, signal: AbortSignal): Promise<HttpResponse> {
    let creds: Credentials = await this.deps.credentials.get(signal);
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const req = this.auth.authorize(build(), creds);
      const res = await this.sendGoverned(req, bucket, signal);
      const refreshable = creds.kind === 'oauth' && creds.tokens.refreshToken !== undefined;
      const c = classify({
        path: this.relativePath(req.url),
        status: res.status,
        headers: res.headers,
        bodyText: res.bodyText,
        refreshable,
        now: this.deps.clock.now(),
      });
      const o = rateObservation(res);
      if (c.kind === 'error' && c.error.kind === 'RateLimited') {
        o.limited = c.error.scope;
        if (c.error.retryAfterMs !== undefined) o.retryAfterMs = c.error.retryAfterMs;
      }
      this.deps.governor.observe(this.key(bucket), o);
      if (c.kind === 'ok') return res;
      if (c.error.kind === 'AuthExpired') {
        if (attempt === 0 && refreshable) {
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
    const res = await this.send(() => ({ method: 'GET', url: new URL(url), headers: { accept: JSON_ACCEPT } }), bucketFor(this.relativePath(url)), signal);
    const out: GetResult = { body: res.bodyText.length === 0 ? null : parseJson(res.bodyText, 'rest'), headers: res.headers, url };
    const serverDate = serverDateOf(res);
    if (serverDate !== undefined) out.serverDate = serverDate;
    return out;
  }
}
