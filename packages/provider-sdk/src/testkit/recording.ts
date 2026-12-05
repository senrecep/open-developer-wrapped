// Records real exchanges for fixture capture (scripts only, never in CI). Request headers are never recorded;
// run every recorded exchange through redactExchange before writing it to disk.
import type { HttpClient, HttpRequest, HttpResponse } from '../infra.js';
import { graphqlDocumentId, type FixtureExchange, type FixtureRequest } from './exchange.js';

export interface RecordingOptions {
  /** Persisted GraphQL documents, to store a document id instead of the query text. */
  graphqlDocuments?: Readonly<Record<string, string>>;
}

function requestOf(req: HttpRequest, docs: Readonly<Record<string, string>> | undefined): FixtureRequest {
  const out: FixtureRequest = { method: req.method, url: req.url.href };
  if (req.body === undefined) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed === 'object' && parsed !== null && 'query' in parsed) {
    const { query, variables } = parsed as { query?: unknown; variables?: unknown };
    const documentId = graphqlDocumentId(docs, query);
    if (documentId !== undefined) {
      out.graphql =
        typeof variables === 'object' && variables !== null && !Array.isArray(variables)
          ? { documentId, variables: variables as Record<string, unknown> }
          : { documentId };
      return out;
    }
  }
  out.bodyText = req.body;
  return out;
}

function responseOf(res: HttpResponse): FixtureExchange['response'] {
  const headers = { ...res.headers };
  const isJson = /\bjson\b/i.test(headers['content-type'] ?? '');
  if (isJson && res.bodyText !== '') {
    try {
      return { status: res.status, headers, body: JSON.parse(res.bodyText) as unknown };
    } catch {
      // not JSON after all: keep the text
    }
  }
  return { status: res.status, headers, bodyText: res.bodyText };
}

/** Wraps `inner`; every completed exchange is appended to `sink` (request without headers). */
export function createRecordingHttpClient(inner: HttpClient, sink: FixtureExchange[], o: RecordingOptions = {}): HttpClient {
  return {
    async send(req, signal) {
      const res = await inner.send(req, signal);
      sink.push({ request: requestOf(req, o.graphqlDocuments), response: responseOf(res) });
      return res;
    },
  };
}
