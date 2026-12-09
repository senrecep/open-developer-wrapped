// First-party analytics (plan §14). Off (the default): `/_e` is a 404 like any unknown path, the HTML carries no
// marker and no outbound request is made — MSW fails on any unhandled request and a spy watches the global fetch.
// Umami: the beacon accepts allow-listed events only, drops opted-out browsers, is rate limited and size capped, and
// the forwarded request carries neither the visitor's address nor their browser string. No live network.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFetchHttpClient, type HttpClient, type HttpRequest } from '@odw/provider-sdk';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../connections/clock.js';
import { createLogger } from '../logger.js';
import { BEACON_LIMIT_PER_MIN, BEACON_MAX_BYTES } from '../http/routes/beacon.js';
import { ANALYTICS_META } from '../http/spa.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { ANALYTICS_EVENTS, parseAnalyticsEvent, type AnalyticsForwarder, type ForwardedEvent } from './events.js';
import { ANALYTICS_USER_AGENT, createUmamiForwarder, umamiPayload } from './umami.js';

const UMAMI = { url: 'https://umami.example.com', websiteId: '00000000-0000-4000-8000-000000000001' };

import { CONTENT_SECURITY_POLICY, PERMISSIONS_POLICY } from '../http/security.js';
const server = setupServer();
const outbound: string[] = [];
server.events.on('request:start', ({ request }) => void outbound.push(request.url));
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  server.resetHandlers();
  outbound.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

function harness(analytics?: AnalyticsForwarder): P2Harness {
  const h = createP2Harness(analytics !== undefined ? { analytics } : {});
  harnesses.push(h);
  return h;
}

/** A forwarder that records what it is given. */
function recorder(): AnalyticsForwarder & { events: ForwardedEvent[] } {
  const events: ForwardedEvent[] = [];
  return { events, forward: (e) => void events.push(e), close: async () => undefined };
}

const beacon = (h: P2Harness, body: string, headers: Record<string, string> = {}) =>
  h.request('/_e', { method: 'POST', headers: { origin: h.origin, 'content-type': 'text/plain;charset=UTF-8', ...headers }, body });

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe('analytics sink off (default)', () => {
  it('answers /_e like an unknown path, serves the HTML unmarked and makes no outbound request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const h = harness();
    const res = await beacon(h, JSON.stringify({ e: 'landing_view' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    // Same answer as a path that never existed.
    const unknown = await h.request('/_nope', { method: 'POST', headers: { origin: h.origin }, body: '{}' });
    expect(unknown.status).toBe(404);

    const built = readFileSync(join(webDistOf(h), 'index.html'), 'utf8');
    for (const path of ['/', '/index.html', '/report', '/p/no-such-page']) {
      const html = await (await h.get(path)).text();
      expect(html, path).not.toContain('odw-analytics');
      if (path !== '/p/no-such-page') expect(html, path).toBe(built);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(outbound).toEqual([]);
  });
});

/** The harness's web build directory: `<dir>/web`, next to `<dir>/data/odw.db`. */
function webDistOf(h: P2Harness): string {
  return join(h.handle.sqlite.name, '..', '..', 'web');
}

describe('analytics beacon', () => {
  it('marks every served index.html when the sink is on, except public pages', async () => {
    const h = harness(recorder());
    for (const path of ['/', '/index.html', '/report/2025']) {
      const html = await (await h.get(path)).text();
      expect(html, path).toContain(ANALYTICS_META);
      expect(html.match(/odw-analytics/g), path).toHaveLength(1);
    }
    const pub = await h.get('/p/no-such-page');
    expect(pub.status).toBe(404);
    expect(await pub.text()).not.toContain('odw-analytics');
  });

  it('forwards allow-listed events only, projecting away every other field', async () => {
    const rec = recorder();
    const h = harness(rec);
    for (const e of ANALYTICS_EVENTS.filter((n) => n !== 'outbound_click')) {
      expect((await beacon(h, JSON.stringify({ e, extra: 'octocat', email: 'octocat@example.com' }))).status, e).toBe(204);
    }
    expect((await beacon(h, JSON.stringify({ e: 'outbound_click', t: 'docs', href: 'https://example.org/private' }))).status).toBe(204);
    expect(rec.events).toEqual([...ANALYTICS_EVENTS.filter((n) => n !== 'outbound_click').map((name) => ({ name })), { name: 'outbound_click', target: 'docs' }]);
    expect(JSON.stringify(rec.events)).not.toMatch(/octocat|example\.org|extra|href/);

    for (const body of ['not json', '[]', 'null', '{}', JSON.stringify({ e: 'page_view' }), JSON.stringify({ e: 'outbound_click' }), JSON.stringify({ e: 'outbound_click', t: 'https://example.org' })]) {
      expect((await beacon(h, body)).status, body).toBe(400);
    }
    expect(rec.events).toHaveLength(ANALYTICS_EVENTS.length);
  });

  it('drops events of browsers that send DNT: 1 or Sec-GPC: 1', async () => {
    const rec = recorder();
    const h = harness(rec);
    expect((await beacon(h, JSON.stringify({ e: 'landing_view' }), { dnt: '1' })).status).toBe(204);
    expect((await beacon(h, JSON.stringify({ e: 'landing_view' }), { 'sec-gpc': '1' })).status).toBe(204);
    expect(rec.events).toEqual([]);
    expect((await beacon(h, JSON.stringify({ e: 'landing_view' }), { dnt: '0' })).status).toBe(204);
    expect(rec.events).toHaveLength(1);
  });

  it('caps the body size', async () => {
    const rec = recorder();
    const h = harness(rec);
    const padded = JSON.stringify({ e: 'landing_view', pad: 'x'.repeat(BEACON_MAX_BYTES) });
    expect((await beacon(h, padded)).status).toBe(413);
    // A body without a Content-Length (streamed) is cut off at the cap as well.
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(padded));
        ctl.close();
      },
    });
    const res = await h.request('/_e', { method: 'POST', headers: { origin: h.origin }, body: stream, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(413);
    expect(rec.events).toEqual([]);
  });

  it('rate limits each client address', async () => {
    const rec = recorder();
    const h = harness(rec);
    for (let i = 0; i < BEACON_LIMIT_PER_MIN; i++) expect((await beacon(h, JSON.stringify({ e: 'report_view' }))).status).toBe(204);
    const limited = await beacon(h, JSON.stringify({ e: 'report_view' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(rec.events).toHaveLength(BEACON_LIMIT_PER_MIN);
  });

  it('refuses a cross-origin beacon like any other write', async () => {
    const rec = recorder();
    const h = harness(rec);
    expect((await beacon(h, JSON.stringify({ e: 'landing_view' }), { origin: 'https://example.org' })).status).toBe(403);
    expect(rec.events).toEqual([]);
  });
});

describe('Umami forwarding', () => {
  it('posts the event to <url>/api/send with a fixed user agent and no client address, browser string or cookie', async () => {
    const seen: Array<{ headers: Record<string, string>; body: unknown }> = [];
    server.use(
      http.post(`${UMAMI.url}/api/send`, async ({ request }) => {
        seen.push({ headers: Object.fromEntries(request.headers), body: await request.json() });
        return HttpResponse.json({ ok: true });
      }),
    );
    const logs: string[] = [];
    const forwarder = createUmamiForwarder({
      target: UMAMI,
      http: createFetchHttpClient({ clock: systemClock, userAgent: ANALYTICS_USER_AGENT, maxRetries: 0, timeoutMs: 5_000 }),
      hostname: 'localhost',
      logger: createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } }),
    });
    const h = harness(forwarder);
    const res = await beacon(h, JSON.stringify({ e: 'outbound_click', t: 'repo', user: 'octocat' }), {
      'user-agent': 'Mozilla/5.0 (octocat-test-browser)',
      'x-forwarded-for': '198.51.100.7',
      cookie: 'odw_session=secret-session-value',
      referer: 'http://localhost:3000/report/octocat',
      'accept-language': 'en-US',
    });
    expect(res.status).toBe(204);
    await until(() => seen.length === 1);
    await forwarder.close();

    expect(seen[0]?.body).toEqual({
      type: 'event',
      payload: { website: UMAMI.websiteId, hostname: 'localhost', url: '/', name: 'outbound_click', data: { target: 'repo' } },
    });
    const headers = seen[0]?.headers ?? {};
    expect(headers['user-agent']).toBe(ANALYTICS_USER_AGENT);
    for (const name of ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cookie', 'referer', 'origin']) expect(headers, name).not.toHaveProperty(name);
    // Node's fetch sets its own `accept-language: *`; the visitor's value is never copied.
    expect(headers['accept-language']).not.toBe('en-US');
    const wire = JSON.stringify(seen);
    for (const leak of ['198.51.100.7', '192.0.2.', 'octocat', 'Mozilla', 'secret-session-value']) expect(wire, leak).not.toContain(leak);
    expect(outbound).toEqual([`${UMAMI.url}/api/send`]);
  });

  it('sends in order, drops beyond the queue bound, logs failures without the URL and stops on close', async () => {
    const sent: HttpRequest[] = [];
    let release: (() => void) | undefined;
    const fake: HttpClient = {
      send: (req, signal) =>
        new Promise((resolve, reject) => {
          sent.push(req);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          release = () => resolve({ status: sent.length === 1 ? 500 : 202, headers: {}, bodyText: '' });
        }),
    };
    const logs: string[] = [];
    const f = createUmamiForwarder({
      target: UMAMI,
      http: fake,
      hostname: 'wrapped.example.com',
      logger: createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } }),
      maxQueue: 2,
    });
    f.forward({ name: 'landing_view' }); // in flight
    f.forward({ name: 'lookup_submit' });
    f.forward({ name: 'report_view' });
    f.forward({ name: 'share_click' }); // over the bound: dropped
    f.forward({ name: 'login_start' }); // dropped
    await until(() => sent.length === 1);
    release?.();
    await until(() => sent.length === 2);
    release?.();
    await until(() => sent.length === 3);
    expect(sent.map((r) => (JSON.parse(r.body ?? '{}') as { payload: { name: string } }).payload.name)).toEqual(['landing_view', 'lookup_submit', 'report_view']);
    expect(sent.every((r) => r.url.href === `${UMAMI.url}/api/send` && r.method === 'POST')).toBe(true);
    await f.close();
    f.forward({ name: 'login_done' });
    expect(sent).toHaveLength(3);
    const text = logs.join('');
    expect(text).toContain('analytics.forward_failed');
    expect(text).toContain('"status":500');
    expect(text).toContain('analytics.queue_full');
    expect(text).not.toContain('umami.example.com');
  });

  it('builds the payload from the allow-listed event alone', () => {
    expect(JSON.parse(umamiPayload(UMAMI, 'wrapped.example.com', { name: 'login_done' }))).toEqual({
      type: 'event',
      payload: { website: UMAMI.websiteId, hostname: 'wrapped.example.com', url: '/', name: 'login_done' },
    });
    expect(parseAnalyticsEvent({ e: 'share_click', t: 'docs' })).toEqual({ name: 'share_click' });
  });

  it('forwards the server-side provider_quota event with its provider and count only; a browser cannot send it', () => {
    expect(JSON.parse(umamiPayload(UMAMI, 'wrapped.example.com', { name: 'provider_quota', provider: 'example-host', remaining: 42 }))).toEqual({
      type: 'event',
      payload: { website: UMAMI.websiteId, hostname: 'wrapped.example.com', url: '/', name: 'provider_quota', data: { provider: 'example-host', remaining: 42 } },
    });
    expect(ANALYTICS_EVENTS as readonly string[]).not.toContain('provider_quota');
    expect(parseAnalyticsEvent({ e: 'provider_quota' })).toBeUndefined();
    expect(parseAnalyticsEvent({ e: 'provider_quota', provider: 'example-host', remaining: 1 })).toBeUndefined();
  });
});

describe('security headers on the beacon (P1.5-e)', () => {
  it('still accepts an allow-listed event and answers with the full security header set', async () => {
    const rec = recorder();
    const h = harness(rec);
    const res = await h.request('/_e', {
      method: 'POST',
      headers: { origin: h.origin, 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ e: 'landing_view' }),
    });
    expect(res.status).toBe(204);
    expect(rec.events).toHaveLength(1);
    expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
  });
});
