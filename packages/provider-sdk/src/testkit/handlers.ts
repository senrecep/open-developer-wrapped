// MSW handlers serving recorded fixture exchanges. A request no exchange matches is answered with a network error
// by default, so it can never reach the real network. Also use `server.listen({ onUnhandledFrame: 'error' })`.
import { http, HttpResponse, type HttpHandler } from 'msw';
import { fixtureMatches, type FixtureExchange } from './exchange.js';

export interface FixtureHandlerOptions {
  /** Persisted GraphQL documents, to map a request's `query` text to the fixture's document id. */
  graphqlDocuments?: Readonly<Record<string, string>>;
  /**
   * What happens to a request no exchange matches. 'error' (default) answers it with a network error, which the
   * fetch client reports as a Transient without a status. 'fallthrough' leaves it to the next handler, for layering
   * several handler sets; end the last layer with `blockNetworkHandler()`. In 'fallthrough' mode the handler does not
   * match such a request at all, so with no later handler MSW sees it as unhandled and
   * `server.listen({ onUnhandledFrame: 'error' })` rejects it; it is never passed through to the network.
   */
  unmatched?: 'error' | 'fallthrough';
}

/** A final catch-all answering every request with a network error, so nothing unmatched reaches the network. */
export function blockNetworkHandler(): HttpHandler {
  return http.all(
    () => true,
    () => HttpResponse.error(),
  );
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * One handler answering from `exchanges`. Several exchanges matching the same request are served in order, and the
 * last one repeats. A request no exchange matches gets a network error, or with `unmatched: 'fallthrough'` is left
 * to the next handler.
 */
export function fixtureHandlers(exchanges: readonly FixtureExchange[], o: FixtureHandlerOptions = {}): HttpHandler[] {
  const used = new Set<number>();
  const matchingExchanges = async (request: Request): Promise<number[]> => {
    const bodyText = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.clone().text();
    const observed = { method: request.method, url: new URL(request.url), bodyText };
    const matching: number[] = [];
    exchanges.forEach((ex, i) => {
      if (fixtureMatches(ex.request, observed, o.graphqlDocuments)) matching.push(i);
    });
    return matching;
  };
  // A handler that matches a request but returns no response makes MSW perform the request for real, so in
  // 'fallthrough' mode an unmatched request must not match this handler at all.
  const predicate =
    o.unmatched === 'fallthrough' ? async ({ request }: { request: Request }) => (await matchingExchanges(request)).length > 0 : () => true;
  return [
    http.all(
      predicate,
      async ({ request }) => {
        const matching = await matchingExchanges(request);
        if (matching.length === 0) return HttpResponse.error();
        const index = matching.find((i) => !used.has(i)) ?? (matching[matching.length - 1] as number);
        used.add(index);
        const res = (exchanges[index] as FixtureExchange).response;
        const headers: Record<string, string> = { ...res.headers };
        let body: string | null;
        if (NULL_BODY_STATUSES.has(res.status) || request.method === 'HEAD') {
          body = null;
        } else if (res.bodyText !== undefined) {
          body = res.bodyText;
        } else if (res.body !== undefined) {
          body = JSON.stringify(res.body);
          if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
        } else {
          body = '';
        }
        return new HttpResponse(body, { status: res.status, headers });
      },
    ),
  ];
}
