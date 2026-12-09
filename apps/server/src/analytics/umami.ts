// Server-side forwarding of analytics events to an Umami instance (ODW_ANALYTICS_SINK=umami). The request carries a
// fixed user agent and no client header: Umami sees the ODW server, never the visitor's address or browser string.
import type { HttpClient } from '@odw/provider-sdk';
import type { UmamiTarget } from '../config.js';
import type { Logger } from '../logger.js';
import type { AnalyticsForwarder, ForwardedEvent } from './events.js';

/** Events waiting to be sent; beyond it new events are dropped (a slow Umami never grows memory). */
export const UMAMI_QUEUE_MAX = 256;
/** Per-request timeout of the transport ODW builds for Umami. */
export const UMAMI_TIMEOUT_MS = 5_000;
/** Fixed User-Agent of every forwarded event. */
export const ANALYTICS_USER_AGENT = 'open-developer-wrapped-analytics';

export interface UmamiForwarderOptions {
  target: UmamiTarget;
  /** Transport: createFetchHttpClient with no retries and a short timeout in production, a fake in tests. */
  http: HttpClient;
  /** Host name reported to Umami: the public origin's, so events land on the configured website. */
  hostname: string;
  logger: Logger;
  maxQueue?: number;
}

/** The `/api/send` body of one event; `url` is fixed so no page path (share slugs, report years) is forwarded. */
export function umamiPayload(target: UmamiTarget, hostname: string, event: ForwardedEvent): string {
  const data =
    event.name === 'provider_quota'
      ? { provider: event.provider, remaining: event.remaining }
      : event.target !== undefined
        ? { target: event.target }
        : undefined;
  return JSON.stringify({
    type: 'event',
    payload: {
      website: target.websiteId,
      hostname,
      url: '/',
      name: event.name,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

/**
 * Sends events one at a time in arrival order. A failed send is logged (status only) and dropped: analytics is
 * best-effort and never retried. `close` empties the queue and aborts the request in flight.
 */
export function createUmamiForwarder(o: UmamiForwarderOptions): AnalyticsForwarder {
  const url = new URL(`${o.target.url}/api/send`);
  const maxQueue = o.maxQueue ?? UMAMI_QUEUE_MAX;
  const queue: ForwardedEvent[] = [];
  const controller = new AbortController();
  let draining: Promise<void> | undefined;
  let dropped = 0;

  async function sendOne(event: ForwardedEvent): Promise<void> {
    try {
      const res = await o.http.send(
        { method: 'POST', url, headers: { 'content-type': 'application/json', 'user-agent': ANALYTICS_USER_AGENT }, body: umamiPayload(o.target, o.hostname, event) },
        controller.signal,
      );
      if (res.status < 200 || res.status >= 300) o.logger.warn({ event: 'analytics.forward_failed', status: res.status }, 'Umami refused an analytics event');
    } catch {
      if (!controller.signal.aborted) o.logger.warn({ event: 'analytics.forward_failed', status: null }, 'Umami could not be reached');
    }
  }

  async function drain(): Promise<void> {
    for (let next = queue.shift(); next !== undefined && !controller.signal.aborted; next = queue.shift()) await sendOne(next);
    draining = undefined;
  }

  return {
    forward(event) {
      if (controller.signal.aborted) return;
      if (queue.length >= maxQueue) {
        dropped += 1;
        // One line per burst, not per event.
        if (dropped === 1) o.logger.warn({ event: 'analytics.queue_full', max: maxQueue }, 'analytics queue full; events dropped');
        return;
      }
      dropped = 0;
      queue.push(event);
      draining ??= drain();
    },
    async close() {
      controller.abort();
      queue.length = 0;
      await draining;
    },
  };
}
