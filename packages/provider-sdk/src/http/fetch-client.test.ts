import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isAbortError } from '../abort.js';
import { isProviderFailure, type ProviderError } from '../errors.js';
import type { Clock, HttpRequest } from '../infra.js';
import { createFakeClock } from '../testkit/clock.js';
import { createFetchHttpClient } from './fetch-client.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://api.example.com';

/** Auto-advancing fake clock that records every sleep. */
function recordingClock(): Clock & { sleeps: number[] } {
  const inner = createFakeClock(undefined, { autoAdvance: true });
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => inner.now(),
    sleep: (ms, signal) => {
      sleeps.push(ms);
      return inner.sleep(ms, signal);
    },
  };
}

const get = (path: string, headers: Record<string, string> = {}): HttpRequest => ({ method: 'GET', url: new URL(path, BASE), headers });
const signal = () => new AbortController().signal;

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

describe('createFetchHttpClient', () => {
  it('sends method, headers, body and user agent and returns lowercase headers and text', async () => {
    let seen: { method: string; ua: string | null; auth: string | null; body: string } | undefined;
    server.use(
      http.post(`${BASE}/echo`, async ({ request }) => {
        seen = {
          method: request.method,
          ua: request.headers.get('user-agent'),
          auth: request.headers.get('authorization'),
          body: await request.text(),
        };
        return HttpResponse.json({ ok: true }, { status: 201, headers: { 'X-RateLimit-Remaining': '42' } });
      }),
    );
    const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'odw-test/1.0' });
    const res = await client.send(
      { method: 'POST', url: new URL(`${BASE}/echo`), headers: { authorization: 'Bearer synthetic', 'user-agent': 'spoofed' }, body: '{"a":1}' },
      signal(),
    );
    expect(seen).toEqual({ method: 'POST', ua: 'odw-test/1.0', auth: 'Bearer synthetic', body: '{"a":1}' });
    expect(res.status).toBe(201);
    expect(res.headers['x-ratelimit-remaining']).toBe('42');
    expect(Object.keys(res.headers).every((k) => k === k.toLowerCase())).toBe(true);
    expect(JSON.parse(res.bodyText)).toEqual({ ok: true });
  });

  it('returns an empty body for HEAD', async () => {
    server.use(http.head(`${BASE}/user`, () => new HttpResponse(null, { status: 200, headers: { etag: '"x"' } })));
    const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send({ ...get('/user'), method: 'HEAD' }, signal());
    expect(res).toEqual({ status: 200, headers: expect.objectContaining({ etag: '"x"' }), bodyText: '' });
  });

  it('does not follow redirects', async () => {
    let followed = false;
    server.use(
      http.get(`${BASE}/old`, () => new HttpResponse(null, { status: 302, headers: { location: `${BASE}/new` } })),
      http.get(`${BASE}/new`, () => {
        followed = true;
        return HttpResponse.json({});
      }),
    );
    const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/old'), signal());
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe(`${BASE}/new`);
    expect(followed).toBe(false);
  });

  it.each([502, 503, 504])('retries %i with jittered backoff and returns the recovered response', async (status) => {
    let calls = 0;
    server.use(http.get(`${BASE}/flaky`, () => (++calls < 3 ? new HttpResponse('busy', { status }) : HttpResponse.json({ n: calls }))));
    const clock = recordingClock();
    const res = await createFetchHttpClient({ clock, userAgent: 'ua', random: () => 0 }).send(get('/flaky'), signal());
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
    expect(clock.sleeps).toEqual([250, 500]);
  });

  it('returns the last 5xx once retries are exhausted', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/down`, () => {
        calls++;
        return new HttpResponse('down', { status: 503 });
      }),
    );
    const clock = recordingClock();
    const res = await createFetchHttpClient({ clock, userAgent: 'ua', maxRetries: 3, random: () => 0.999999 }).send(get('/down'), signal());
    expect(res.status).toBe(503);
    expect(res.bodyText).toBe('down');
    expect(calls).toBe(4);
    expect(clock.sleeps).toEqual([500, 1000, 2000]);
  });

  it.each([400, 401, 403, 404, 429, 500])('does not retry %i', async (status) => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/once`, () => {
        calls++;
        return new HttpResponse(null, { status });
      }),
    );
    const clock = recordingClock();
    const res = await createFetchHttpClient({ clock, userAgent: 'ua' }).send(get('/once'), signal());
    expect(res.status).toBe(status);
    expect(calls).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('retries network errors, then fails with Transient without status', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/broken`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    const clock = recordingClock();
    const err = await failure(createFetchHttpClient({ clock, userAgent: 'ua', random: () => 0 }).send(get('/broken'), signal()));
    expect(err).toEqual({ kind: 'Transient', retryable: true });
    expect(calls).toBe(3);
    expect(clock.sleeps).toEqual([250, 500]);
  });

  it('recovers from a network error', async () => {
    let calls = 0;
    server.use(http.get(`${BASE}/blip`, () => (++calls === 1 ? HttpResponse.error() : HttpResponse.json({ ok: 1 }))));
    const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/blip'), signal());
    expect(res.status).toBe(200);
  });

  it('treats a request without a handler as a network error (never reaches the network)', async () => {
    const err = await failure(createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 0 }).send(get('/unmocked'), signal()));
    expect(err.kind).toBe('Transient');
  });

  it('times out a hanging attempt and counts it as a network error', async () => {
    server.use(
      http.get(`${BASE}/hang`, async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    const err = await failure(createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 0, timeoutMs: 20 }).send(get('/hang'), signal()));
    expect(err).toEqual({ kind: 'Transient', retryable: true });
  });

  it('rejects with AbortError when aborted before sending', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/x`, () => {
        calls++;
        return HttpResponse.json({});
      }),
    );
    const ac = new AbortController();
    ac.abort();
    const p = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/x'), ac.signal);
    await expect(p).rejects.toSatisfy(isAbortError);
    expect(calls).toBe(0);
  });

  it('rejects with AbortError when aborted during the backoff, without another attempt', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/slow`, () => {
        calls++;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const clock = createFakeClock();
    const ac = new AbortController();
    const p = createFetchHttpClient({ clock, userAgent: 'ua' }).send(get('/slow'), ac.signal);
    await expect.poll(() => clock.pending()).toBe(1);
    ac.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
    expect(calls).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it('rejects with AbortError when aborted while the request is in flight', async () => {
    server.use(
      http.get(`${BASE}/inflight`, async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    const ac = new AbortController();
    const p = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/inflight'), ac.signal);
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toSatisfy(isAbortError);
  });

  it('validates maxRetries', () => {
    expect(() => createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: -1 })).toThrow(RangeError);
    expect(() => createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 1.5 })).toThrow(RangeError);
  });
});
