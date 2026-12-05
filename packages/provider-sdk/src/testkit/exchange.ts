// Fixture exchange format shared by recording, redaction and the MSW handlers. Request headers are never stored.
import { isDeepStrictEqual } from 'node:util';
import type { HttpMethod } from '../infra.js';

export interface FixtureRequest {
  method: HttpMethod;
  /** Absolute URL; the order of query parameters does not matter when matching. */
  url: string;
  /** GraphQL POSTs: the persisted document id the body's `query` must equal, and the variables (when given). */
  graphql?: { documentId: string; variables?: Record<string, unknown> };
  /** Exact body of a non-GraphQL request, when it matters for matching (e.g. a token route). */
  bodyText?: string;
}

export interface FixtureResponse {
  status: number;
  /** Lowercase names. */
  headers?: Record<string, string>;
  /** JSON body. */
  body?: unknown;
  /** Raw body, used instead of `body`. */
  bodyText?: string;
}

export interface FixtureExchange {
  request: FixtureRequest;
  response: FixtureResponse;
}

/** Query parameters as sorted [name, value] pairs, so order does not matter. */
function queryPairs(url: URL): Array<[string, string]> {
  return [...url.searchParams.entries()].sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1));
}

/** The id of the document whose text equals `query`, if any. */
export function graphqlDocumentId(docs: Readonly<Record<string, string>> | undefined, query: unknown): string | undefined {
  if (docs === undefined || typeof query !== 'string') return undefined;
  for (const [id, text] of Object.entries(docs)) if (text === query) return id;
  return undefined;
}

export interface ObservedRequest {
  method: string;
  url: URL;
  bodyText: string | undefined;
}

/** True when an outgoing request matches a fixture request (method, origin, path, query multiset, body rules). */
export function fixtureMatches(
  fx: FixtureRequest,
  req: ObservedRequest,
  docs: Readonly<Record<string, string>> | undefined,
): boolean {
  if (fx.method !== req.method.toUpperCase()) return false;
  let fxUrl: URL;
  try {
    fxUrl = new URL(fx.url);
  } catch {
    return false;
  }
  if (fxUrl.origin !== req.url.origin || fxUrl.pathname !== req.url.pathname) return false;
  if (!isDeepStrictEqual(queryPairs(fxUrl), queryPairs(req.url))) return false;
  if (fx.graphql !== undefined) {
    let body: unknown;
    try {
      body = JSON.parse(req.bodyText ?? '');
    } catch {
      return false;
    }
    if (typeof body !== 'object' || body === null) return false;
    const { query, variables } = body as { query?: unknown; variables?: unknown };
    if (graphqlDocumentId(docs, query) !== fx.graphql.documentId) return false;
    if (fx.graphql.variables !== undefined && !isDeepStrictEqual(variables ?? {}, fx.graphql.variables)) return false;
  }
  if (fx.bodyText !== undefined && fx.bodyText !== (req.bodyText ?? '')) return false;
  return true;
}
