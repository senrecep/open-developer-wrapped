// One request path for every API call: credentials, AuthStrategy.authorize, the rate governor, the guarded HttpClient
// from deps, classification, a single refresh-and-retry on 401, and Page metadata (server date, budget).
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import type { z } from 'zod';
import { classify, type GithubApi } from './classify.js';
import { GRAPHQL_DOCUMENTS, type GraphqlDocumentId, type GraphqlDocumentSet } from './graphql.js';
import { API_VERSION, BUCKET } from './manifest.js';
import { parseJson, parseOrThrow } from './schemas.js';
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

export const REST_ACCEPT = 'application/vnd.github+json';
export const JSON_ACCEPT = 'application/json';

/** GraphQL page sizes after successive 502/504 answers: 50 -> 25 -> 12 -> 6 -> 5, then give up. */
export const GRAPHQL_PAGE_SIZE = 50;
export const GRAPHQL_MIN_PAGE_SIZE = 5;

export function halvePageSize(size: number): number | null {
  if (size <= GRAPHQL_MIN_PAGE_SIZE) return null;
  return Math.max(GRAPHQL_MIN_PAGE_SIZE, Math.floor(size / 2));
}

export interface PageMeta {
  serverDate?: InstantUtc;
  budget?: { remaining?: number; resetAt?: InstantUtc };
}

export interface RestResult extends PageMeta {
  body: unknown;
  /** `Link: <...>; rel="next"`, when present. */
  next?: URL;
  /** Response headers (lower-case names). */
  headers: Readonly<Record<string, string>>;
}

/**
 * Where the API lives under the instance root. github.com: REST at the root of api.github.com, GraphQL at `/graphql`.
 * GitHub Enterprise Server: REST under `/api/v3`, GraphQL at `/api/graphql`, both on the instance host.
 */
export interface TransportLayout {
  restPrefix: '' | '/api/v3';
  graphqlPath: '/graphql' | '/api/graphql';
  /** The persisted documents sent for each GraphqlDocumentId. */
  documents: GraphqlDocumentSet;
}

export const CLOUD_LAYOUT: TransportLayout = Object.freeze({ restPrefix: '', graphqlPath: '/graphql', documents: GRAPHQL_DOCUMENTS });

export interface GraphqlResult<T> extends PageMeta {
  data: T;
  partial?: { reason: string; affected: string[] };
}

export type RestBucket = typeof BUCKET.rest | typeof BUCKET.search;
export type GraphqlBucket = typeof BUCKET.graphql | typeof BUCKET.history;

export { throwIfAborted };

function headerInt(h: Readonly<Record<string, string>>, name: string): number | undefined {
  const v = h[name];
  return v !== undefined && /^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined;
}

function safeInstant(ms: number): InstantUtc | undefined {
  try {
    return toInstantUtc(ms);
  } catch {
    return undefined;
  }
}

export function pageMeta(res: HttpResponse): PageMeta {
  const out: PageMeta = {};
  const date = res.headers['date'];
  if (date !== undefined) {
    const ms = Date.parse(date);
    const instant = Number.isNaN(ms) ? undefined : safeInstant(ms);
    if (instant !== undefined) out.serverDate = instant;
  }
  const remaining = headerInt(res.headers, 'x-ratelimit-remaining');
  const reset = headerInt(res.headers, 'x-ratelimit-reset');
  const resetAt = reset === undefined ? undefined : safeInstant(reset * 1000);
  if (remaining !== undefined || resetAt !== undefined) {
    out.budget = {};
    if (remaining !== undefined) out.budget.remaining = remaining;
    if (resetAt !== undefined) out.budget.resetAt = resetAt;
  }
  return out;
}

/** The `rel="next"` target of a Link header. */
export function parseNextLink(link: string | undefined): string | undefined {
  if (link === undefined) return undefined;
  for (const part of link.split(',')) {
    const m = /^\s*<([^>]+)>\s*;(.*)$/.exec(part);
    if (m && /(?:^|;)\s*rel="?(?:[^";]*\s)?next(?:\s[^";]*)?"?\s*(?:;|$)/.test(m[2] ?? '')) return m[1];
  }
  return undefined;
}

export class GithubTransport {
  readonly baseUrl: URL;

  constructor(
    private readonly deps: ProviderDeps,
    private readonly auth: AuthStrategy,
    private readonly providerUserId: () => string,
    private readonly layout: TransportLayout = CLOUD_LAYOUT,
  ) {
    const base = new URL(deps.baseUrl);
    if (base.pathname.length > 1 && base.pathname.endsWith('/')) base.pathname = base.pathname.replace(/\/+$/, '');
    this.baseUrl = base;
  }

  /** Path prefix of the base URL ('' at the root). */
  private get basePrefix(): string {
    return this.baseUrl.pathname === '/' ? '' : this.baseUrl.pathname;
  }

  /** Path prefix of every REST route: base URL prefix + layout REST prefix (`/api/v3` on GHES). */
  private get restPrefix(): string {
    return this.basePrefix + this.layout.restPrefix;
  }

  /** A REST API URL under the base URL (adds the layout's REST prefix, e.g. `/api/v3` on GHES). */
  url(path: string, query?: Record<string, string | undefined>): URL {
    const u = new URL(this.baseUrl.origin + this.restPrefix + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, v);
    return u;
  }

  /** The GraphQL endpoint. */
  graphqlUrl(): URL {
    return new URL(this.baseUrl.origin + this.basePrefix + this.layout.graphqlPath);
  }

  /** Path relative to the REST prefix (for classification: `/repos/...` on github.com and GHES alike). */
  private relPath(url: URL): string {
    const prefix = this.restPrefix;
    if (prefix === '') return url.pathname;
    return url.pathname === prefix || url.pathname.startsWith(prefix + '/') ? url.pathname.slice(prefix.length) : url.pathname;
  }

  /**
   * Validates a provider-supplied pagination URL before it is stored in a cursor or followed: same origin and path
   * prefix as the base URL. The guarded HttpClient re-checks it against the route allow-list on send.
   */
  sameOrigin(raw: string): URL {
    let u: URL;
    try {
      u = new URL(raw, this.baseUrl);
    } catch {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'next_link' });
    }
    const prefix = this.restPrefix;
    if (u.origin !== this.baseUrl.origin || !u.pathname.startsWith(prefix + '/') || u.hash !== '' || u.username !== '') {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'next_link' });
    }
    return u;
  }

  private key(bucket: string): BucketKey {
    return { host: this.baseUrl.host, providerUserId: this.providerUserId(), bucket };
  }

  private observe(buckets: readonly string[], res: HttpResponse, limited: RateObservation['limited']): void {
    const o: RateObservation = { status: res.status };
    if (limited !== undefined) o.limited = limited;
    const remaining = headerInt(res.headers, 'x-ratelimit-remaining');
    const limit = headerInt(res.headers, 'x-ratelimit-limit');
    const reset = headerInt(res.headers, 'x-ratelimit-reset');
    const retryAfter = headerInt(res.headers, 'retry-after');
    if (retryAfter !== undefined) o.retryAfterMs = retryAfter * 1000;
    const primary: RateObservation = { ...o };
    if (remaining !== undefined) primary.remaining = remaining;
    if (limit !== undefined) primary.limit = limit;
    const resetAt = reset === undefined ? undefined : safeInstant(reset * 1000);
    if (resetAt !== undefined) primary.resetAt = resetAt;
    buckets.forEach((b, i) => this.deps.governor.observe(this.key(b), i === 0 ? primary : o));
  }

  private async send(
    build: () => HttpRequest,
    api: GithubApi,
    buckets: readonly string[],
    signal: AbortSignal,
  ): Promise<{ res: HttpResponse; partial?: { reason: string; affected: string[] } }> {
    let creds: Credentials = await this.deps.credentials.get(signal);
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const req = this.auth.authorize(build(), creds);
      const res = await this.sendGoverned(req, buckets, signal);
      const c = classify({
        api,
        path: this.relPath(req.url),
        status: res.status,
        headers: res.headers,
        bodyText: res.bodyText,
        now: this.deps.clock.now(),
      });
      this.observe(buckets, res, c.kind === 'error' && c.error.kind === 'RateLimited' ? c.error.scope : undefined);
      if (c.kind === 'ok') return { res };
      if (c.kind === 'partial') return { res, partial: { reason: c.reason, affected: c.affected } };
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
   * Takes one slot of every bucket, sends, and gives the slots back when no response arrives (network error, abort,
   * route denied); with a response the caller's observe() releases them.
   */
  private async sendGoverned(req: HttpRequest, buckets: readonly string[], signal: AbortSignal): Promise<HttpResponse> {
    const held: string[] = [];
    try {
      for (const b of buckets) {
        await this.deps.governor.acquire(this.key(b), 1, signal);
        held.push(b);
      }
      return await this.deps.http.send(req, signal);
    } catch (e) {
      for (const b of held) this.deps.governor.release?.(this.key(b));
      throw e;
    }
  }

  /** GET a REST URL. */
  async rest(url: URL, signal: AbortSignal, bucket: RestBucket = BUCKET.rest): Promise<RestResult> {
    const buckets = [bucket, BUCKET.restSecondary];
    const { res } = await this.send(
      () => ({ method: 'GET', url: new URL(url), headers: { accept: REST_ACCEPT, 'x-github-api-version': API_VERSION } }),
      'rest',
      buckets,
      signal,
    );
    const out: RestResult = {
      ...pageMeta(res),
      body: res.bodyText.length === 0 ? null : parseJson(res.bodyText, 'rest'),
      headers: res.headers,
    };
    const next = parseNextLink(res.headers['link']);
    if (next !== undefined) out.next = this.sameOrigin(next);
    return out;
  }

  /** POST one persisted GraphQL document; `data` is parsed with `schema`. */
  async graphql<S extends z.ZodType>(
    doc: GraphqlDocumentId,
    variables: Record<string, unknown>,
    schema: S,
    signal: AbortSignal,
    bucket: GraphqlBucket = BUCKET.graphql,
  ): Promise<GraphqlResult<z.infer<S>>> {
    const vars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(variables)) if (v !== undefined) vars[k] = v;
    const body = JSON.stringify({ query: this.layout.documents[doc], variables: vars });
    const buckets = bucket === BUCKET.history ? [BUCKET.graphql, BUCKET.graphqlSecondary, BUCKET.history] : [BUCKET.graphql, BUCKET.graphqlSecondary];
    const { res, partial } = await this.send(
      () => ({
        method: 'POST',
        url: this.graphqlUrl(),
        headers: { accept: JSON_ACCEPT, 'content-type': 'application/json', 'x-github-api-version': API_VERSION },
        body,
      }),
      'graphql',
      buckets,
      signal,
    );
    const json = parseJson(res.bodyText, doc);
    const data = typeof json === 'object' && json !== null ? (json as { data?: unknown }).data : undefined;
    const out: GraphqlResult<z.infer<S>> = { ...pageMeta(res), data: parseOrThrow(schema, data, doc) };
    if (partial !== undefined) out.partial = partial;
    return out;
  }
}
