// First-party analytics beacon `POST /_e` (plan §14). Public and session-free: it accepts one allow-listed event name
// per request and hands it to the configured forwarder. With ODW_ANALYTICS_SINK=off there is no forwarder and the
// route answers exactly like an unknown path (404), so a self-hosted instance behaves as before.
import type { Context } from 'hono';
import { parseAnalyticsEvent, type AnalyticsForwarder } from '../../analytics/events.js';
import type { Cidr } from '../../client-ip.js';
import { rateLimited, SlidingWindowLimiter, PUBLIC_WINDOW_MS } from '../public-rate-limit.js';

/** Largest accepted beacon body in bytes; an event is a few dozen. */
export const BEACON_MAX_BYTES = 1024;
/** Beacons one client address may send per minute. */
export const BEACON_LIMIT_PER_MIN = 30;

export interface BeaconOptions {
  /** Undefined when ODW_ANALYTICS_SINK=off. */
  forwarder: AnalyticsForwarder | undefined;
  trustedProxies: readonly Cidr[];
  clock?: () => number;
}

/** Reads at most `max` bytes of the body; undefined when it is longer (the rest is not read). */
async function readCapped(req: Request, max: number): Promise<string | undefined> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The browser asked not to be tracked (`DNT: 1`) or opted out of sale and sharing (`Sec-GPC: 1`). */
export function optedOut(headers: Headers): boolean {
  return headers.get('dnt')?.trim() === '1' || headers.get('sec-gpc')?.trim() === '1';
}

/**
 * The `/_e` handler. Order: off → 404; opted-out browsers → 204 with nothing read or forwarded; per-address rate limit
 * (429); body over {@link BEACON_MAX_BYTES} → 413; anything but `{ e, t? }` with a known event → 400; otherwise the
 * projected event is queued and the answer is 204. The client address and user agent are used for the rate limit only.
 */
export function beaconHandler(o: BeaconOptions): (c: Context) => Promise<Response> {
  const limiter = new SlidingWindowLimiter(BEACON_LIMIT_PER_MIN, PUBLIC_WINDOW_MS, o.clock ?? Date.now);
  return async (c) => {
    const forwarder = o.forwarder;
    if (forwarder === undefined) return c.json({ error: 'not_found' }, 404);
    c.header('Cache-Control', 'no-store');
    if (optedOut(c.req.raw.headers)) return c.body(null, 204);
    const limited = rateLimited(c, limiter, o.trustedProxies);
    if (limited !== undefined) return limited;
    const text = await readCapped(c.req.raw, BEACON_MAX_BYTES);
    if (text === undefined) return c.json({ error: 'too_large' }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: 'validation' }, 400);
    }
    const event = parseAnalyticsEvent(body);
    if (event === undefined) return c.json({ error: 'validation' }, 400);
    forwarder.forward(event);
    return c.body(null, 204);
  };
}
