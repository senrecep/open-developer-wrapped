// Paginators (report §9.2, §12.4): Link-header, next-field and GraphQL-connection walks with resumable cursors.
// Every page request goes through the given HttpClient (guarded, so provider-supplied next URLs are re-checked).
import { throwIfAborted } from './abort.js';
import { failureFromResponse, isSuccess, serverDateOf, type ResponseClassifier } from './classify.js';
import type { Cursor, Page } from './dto.js';
import { ProviderFailure } from './errors.js';
import type { Clock, HttpClient, HttpRequest, HttpResponse } from './infra.js';

interface UrlPaginatorBase {
  /** Sends one page request; it should already authorize and go through the governor and the guard. */
  http: HttpClient;
  /** First page request (GET). On resume only its method and headers are reused. */
  first: HttpRequest;
  signal: AbortSignal;
  /** Resume point: a `next` value from an earlier page (the absolute next-page URL). */
  cursor?: Cursor;
  /**
   * Classifier for non-2xx responses, tried before classifyCommon and the fallback (403 Forbidden, 429 RateLimited,
   * 5xx Transient, else InvalidResponse). A non-2xx response always ends the walk with a thrown ProviderFailure.
   */
  classify?: ResponseClassifier;
  /** Time source for Retry-After dates. Default: the system clock. */
  clock?: Clock;
}

export interface LinkPaginatorOptions<T> extends UrlPaginatorBase {
  /** Items of one page; throw ProviderFailure InvalidResponse on bad data (see parseDto). */
  parse: (res: HttpResponse) => T[];
}

export interface NextFieldPaginatorOptions<T> extends UrlPaginatorBase {
  /** Items plus the next-page URL from the body (absolute or relative to the current URL), null on the last page. */
  parse: (res: HttpResponse) => { items: T[]; next: string | null };
}

export interface ConnectionPage<T> {
  items: T[];
  hasNextPage: boolean;
  endCursor: string | null;
  partial?: { reason: string; affected?: string[] };
  serverDate?: Page<T>['serverDate'];
}

export interface ConnectionPaginatorOptions<T> {
  /** Fetches one page after the given cursor (null = first page) and maps it. */
  fetchPage: (after: string | null, signal: AbortSignal) => Promise<ConnectionPage<T>>;
  signal: AbortSignal;
  /** Resume point: a `next` value from an earlier page (the connection endCursor). */
  cursor?: Cursor;
}

function invalid(detail: string): ProviderFailure {
  return new ProviderFailure({ kind: 'InvalidResponse', detail });
}

function cursorUrl(cursor: Cursor): URL {
  try {
    return new URL(cursor);
  } catch {
    throw invalid('invalid pagination cursor');
  }
}

function withUrl(first: HttpRequest, url: URL): HttpRequest {
  return { method: first.method, url, headers: { ...first.headers } };
}

/** The `rel="next"` target of a Link header (RFC 8288), resolved against `base`; undefined when there is none. */
export function nextLinkUrl(header: string | undefined, base: URL): URL | undefined {
  if (header === undefined) return undefined;
  const re = /<([^>]*)>((?:\s*;\s*[^;,]+)*)/g;
  for (const m of header.matchAll(re)) {
    const params = m[2] ?? '';
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/i.exec(params);
    const rels = (rel?.[1] ?? rel?.[2] ?? '').toLowerCase().split(/\s+/);
    if (!rels.includes('next')) continue;
    try {
      return new URL(m[1] ?? '', base);
    } catch {
      throw invalid('invalid Link header');
    }
  }
  return undefined;
}

async function* walkUrls<T>(
  o: UrlPaginatorBase,
  readPage: (res: HttpResponse, url: URL) => { items: T[]; next: URL | undefined },
): AsyncGenerator<Page<T>, void, undefined> {
  let req = o.cursor === undefined ? o.first : withUrl(o.first, cursorUrl(o.cursor));
  const seen = new Set<string>();
  for (;;) {
    throwIfAborted(o.signal);
    seen.add(req.url.href);
    const res = await o.http.send(req, o.signal);
    if (!isSuccess(res)) throw failureFromResponse(res, o.clock?.now() ?? new Date(), o.classify);
    const { items, next } = readPage(res, req.url);
    const page: Page<T> = { items };
    const serverDate = serverDateOf(res);
    if (serverDate !== undefined) page.serverDate = serverDate;
    if (next !== undefined) {
      if (seen.has(next.href)) throw invalid('pagination loop: next page repeats an earlier page');
      page.next = next.href as Cursor;
    }
    yield page;
    if (next === undefined) return;
    req = withUrl(o.first, next);
  }
}

/** Pages by the `Link: <...>; rel="next"` response header. `next` cursors are absolute URLs. */
export function paginateLink<T>(o: LinkPaginatorOptions<T>): AsyncIterable<Page<T>> {
  return walkUrls(o, (res, url) => ({ items: o.parse(res), next: nextLinkUrl(res.headers['link'], url) }));
}

/** Pages by a next-page URL in the response body (`parse` returns it). `next` cursors are absolute URLs. */
export function paginateNextField<T>(o: NextFieldPaginatorOptions<T>): AsyncIterable<Page<T>> {
  return walkUrls(o, (res, url) => {
    const { items, next } = o.parse(res);
    if (next === null) return { items, next: undefined };
    let resolved: URL;
    try {
      resolved = new URL(next, url);
    } catch {
      throw invalid('invalid next page URL');
    }
    return { items, next: resolved };
  });
}

/** Pages a GraphQL-style connection by `endCursor`. `next` cursors are the provider's endCursor values. */
export async function* paginateConnection<T>(o: ConnectionPaginatorOptions<T>): AsyncGenerator<Page<T>, void, undefined> {
  let after: string | null = o.cursor ?? null;
  const seen = new Set<string>();
  if (after !== null) seen.add(after);
  for (;;) {
    throwIfAborted(o.signal);
    const p = await o.fetchPage(after, o.signal);
    const page: Page<T> = { items: p.items };
    if (p.partial !== undefined) page.partial = p.partial;
    if (p.serverDate !== undefined) page.serverDate = p.serverDate;
    if (p.hasNextPage) {
      if (p.endCursor === null || p.endCursor === '') throw invalid('connection has a next page but no endCursor');
      if (seen.has(p.endCursor)) throw invalid('pagination loop: endCursor repeats');
      seen.add(p.endCursor);
      page.next = p.endCursor as Cursor;
    }
    yield page;
    if (!p.hasNextPage) return;
    after = p.endCursor;
  }
}

/**
 * Stops a walk after `maxPages` pages. The last page keeps its `next`, so the caller can resume later; the source
 * iterator is closed (no further requests).
 */
export function withCostCap<T>(pages: AsyncIterable<Page<T>>, o: { maxPages: number }): AsyncIterable<Page<T>> {
  if (!Number.isInteger(o.maxPages) || o.maxPages < 1) throw new RangeError('maxPages must be a positive integer');
  return capped(pages, o.maxPages);
}

async function* capped<T>(pages: AsyncIterable<Page<T>>, maxPages: number): AsyncGenerator<Page<T>, void, undefined> {
  let n = 0;
  for await (const page of pages) {
    yield page;
    n++;
    if (n >= maxPages) return;
  }
}
