import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isAbortError } from '../abort.js';
import { isProviderFailure, type ProviderError } from '../errors.js';
import type { Clock, HttpRequest, TransportAttempt, TransportObserver } from '../infra.js';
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

/** An observer that records every attempt; `log` interleaves attempts with backoff sleeps. */
function recordingObserver(log?: string[]): TransportObserver & { attempts: TransportAttempt[] } {
  const attempts: TransportAttempt[] = [];
  return {
    attempts,
    onAttempt: (a) => {
      attempts.push(a);
      log?.push(`attempt ${a.attempt}`);
    },
  };
}

/** A duration source that advances 5 ms per call. */
function steppingNow(): () => number {
  let t = 0;
  return () => (t += 5);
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

  describe('transport observer', () => {
    it('reports every attempt with maxRetries=2 and 503, 503, 200: attempts 1, 2, 3, each before the backoff wait', async () => {
      let calls = 0;
      server.use(http.get(`${BASE}/flaky`, () => (++calls < 3 ? new HttpResponse('busy', { status: 503 }) : HttpResponse.json({ ok: true }))));
      const log: string[] = [];
      const inner = createFakeClock(undefined, { autoAdvance: true });
      const clock: Clock = {
        now: () => inner.now(),
        sleep: (ms, signal) => {
          log.push(`sleep ${ms}`);
          return inner.sleep(ms, signal);
        },
      };
      const observer = recordingObserver(log);
      const res = await createFetchHttpClient({ clock, userAgent: 'ua', maxRetries: 2, random: () => 0, now: steppingNow() }).send(get('/flaky'), signal(), observer);
      expect(res.status).toBe(200);
      expect(observer.attempts).toEqual([
        { attempt: 1, status: 503, durationMs: 5, outcome: 'response' },
        { attempt: 2, status: 503, durationMs: 5, outcome: 'response' },
        { attempt: 3, status: 200, durationMs: 5, outcome: 'response' },
      ]);
      expect(log).toEqual(['attempt 1', 'sleep 250', 'attempt 2', 'sleep 500', 'attempt 3']);
    });

    it('reports the final retryable status once retries are exhausted', async () => {
      server.use(http.get(`${BASE}/down`, () => new HttpResponse(null, { status: 502 })));
      const observer = recordingObserver();
      const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 1 }).send(get('/down'), signal(), observer);
      expect(res.status).toBe(502);
      expect(observer.attempts.map((a) => [a.attempt, a.status, a.outcome])).toEqual([
        [1, 502, 'response'],
        [2, 502, 'response'],
      ]);
    });

    it('reports network errors with status null, then the recovered response', async () => {
      let calls = 0;
      server.use(http.get(`${BASE}/blip`, () => (++calls < 3 ? HttpResponse.error() : HttpResponse.json({}))));
      const observer = recordingObserver();
      const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/blip'), signal(), observer);
      expect(res.status).toBe(200);
      expect(observer.attempts.map((a) => [a.attempt, a.status, a.outcome])).toEqual([
        [1, null, 'network_error'],
        [2, null, 'network_error'],
        [3, 200, 'response'],
      ]);
    });

    it('reports every failed attempt before failing with Transient', async () => {
      server.use(http.get(`${BASE}/broken`, () => HttpResponse.error()));
      const observer = recordingObserver();
      const err = await failure(createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 2 }).send(get('/broken'), signal(), observer));
      expect(err.kind).toBe('Transient');
      expect(observer.attempts.map((a) => [a.attempt, a.outcome])).toEqual([
        [1, 'network_error'],
        [2, 'network_error'],
        [3, 'network_error'],
      ]);
    });

    it('reports a per-attempt timeout as timeout, distinct from a network error', async () => {
      let calls = 0;
      server.use(
        http.get(`${BASE}/hang-once`, async () => {
          if (++calls === 1) await delay('infinite');
          return HttpResponse.json({});
        }),
      );
      const observer = recordingObserver();
      const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 1, timeoutMs: 20 }).send(get('/hang-once'), signal(), observer);
      expect(res.status).toBe(200);
      expect(observer.attempts.map((a) => [a.attempt, a.status, a.outcome])).toEqual([
        [1, null, 'timeout'],
        [2, 200, 'response'],
      ]);
    });

    it('reports a non-retryable status once', async () => {
      server.use(http.get(`${BASE}/missing`, () => new HttpResponse(null, { status: 404 })));
      const observer = recordingObserver();
      await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/missing'), signal(), observer);
      expect(observer.attempts).toEqual([expect.objectContaining({ attempt: 1, status: 404, outcome: 'response' })]);
    });

    it('reports an attempt aborted in flight as aborted, after the earlier attempts', async () => {
      let calls = 0;
      server.use(
        http.get(`${BASE}/abort-second`, async () => {
          if (++calls === 1) return new HttpResponse(null, { status: 503 });
          await delay('infinite');
          return HttpResponse.json({});
        }),
      );
      const ac = new AbortController();
      const observer = recordingObserver();
      const p = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/abort-second'), ac.signal, observer);
      await expect.poll(() => calls).toBe(2);
      ac.abort();
      await expect(p).rejects.toSatisfy(isAbortError);
      expect(observer.attempts.map((a) => [a.attempt, a.status, a.outcome])).toEqual([
        [1, 503, 'response'],
        [2, null, 'aborted'],
      ]);
    });

    it('reports nothing new for an abort during the backoff wait, and nothing for an abort before the first attempt', async () => {
      let calls = 0;
      server.use(
        http.get(`${BASE}/slow`, () => {
          calls++;
          return new HttpResponse(null, { status: 503 });
        }),
      );
      const clock = createFakeClock();
      const ac = new AbortController();
      const observer = recordingObserver();
      const p = createFetchHttpClient({ clock, userAgent: 'ua' }).send(get('/slow'), ac.signal, observer);
      await expect.poll(() => clock.pending()).toBe(1);
      ac.abort();
      await expect(p).rejects.toSatisfy(isAbortError);
      expect(observer.attempts.map((a) => [a.attempt, a.outcome])).toEqual([[1, 'response']]);

      const early = recordingObserver();
      await expect(createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/slow'), ac.signal, early)).rejects.toSatisfy(isAbortError);
      expect(early.attempts).toEqual([]);
      expect(calls).toBe(1);
    });

    it('swallows an observer exception: the request and its retries still complete', async () => {
      let calls = 0;
      server.use(http.get(`${BASE}/flaky`, () => (++calls < 2 ? new HttpResponse(null, { status: 504 }) : HttpResponse.json({}))));
      let seen = 0;
      const throwing: TransportObserver = {
        onAttempt: () => {
          seen++;
          throw new Error('observer down');
        },
      };
      const res = await createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' }).send(get('/flaky'), signal(), throwing);
      expect(res.status).toBe(200);
      expect(seen).toBe(2);
      expect(calls).toBe(2);
    });

    it('works without an observer and never puts the URL, headers or token into an attempt', async () => {
      server.use(http.get(`${BASE}/repos/:owner/:repo`, () => HttpResponse.json({})));
      const observer = recordingObserver();
      const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' });
      expect((await client.send(get('/repos/zz-owner/zz-repo?per_page=7', { authorization: 'Bearer synthetic-zz-token' }), signal())).status).toBe(200);
      await client.send(get('/repos/zz-owner/zz-repo?per_page=7', { authorization: 'Bearer synthetic-zz-token' }), signal(), observer);
      expect(observer.attempts).toHaveLength(1);
      expect(Object.keys(observer.attempts[0] ?? {}).sort()).toEqual(['attempt', 'durationMs', 'outcome', 'status']);
      const text = JSON.stringify(observer.attempts);
      for (const s of ['zz-owner', 'zz-repo', 'per_page', 'synthetic-zz-token', 'example.com']) expect(text).not.toContain(s);
    });
  });

  it('validates maxRetries', () => {
    expect(() => createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: -1 })).toThrow(RangeError);
    expect(() => createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxRetries: 1.5 })).toThrow(RangeError);
  });
  describe('response size cap', () => {
    const chunkedBody = (chunks: number, size: number): ReadableStream<Uint8Array> => {
      let sent = 0;
      return new ReadableStream({
        pull(c) {
          if (sent++ >= chunks) c.close();
          else c.enqueue(new Uint8Array(size).fill(97));
        },
      });
    };

    it('fails non-retryably, with one fetch, when a chunked body without Content-Length exceeds the cap', async () => {
      let calls = 0;
      server.use(
        http.get(`${BASE}/big`, () => {
          calls++;
          return new HttpResponse(chunkedBody(100, 1024), { status: 200 });
        }),
      );
      const clock = recordingClock();
      const client = createFetchHttpClient({ clock, userAgent: 'ua', maxResponseBytes: 10_000, maxRetries: 2 });
      const err = await failure(client.send(get('/big'), signal()));
      expect(err.kind).toBe('InvalidResponse');
      expect(err).not.toHaveProperty('retryable', true);
      expect(calls).toBe(1);
      expect(clock.sleeps).toEqual([]);
    });

    it('reports an oversized body to the observer as response_too_large, not network_error', async () => {
      server.use(http.get(`${BASE}/big-observed`, () => new HttpResponse(chunkedBody(100, 1024), { status: 200 })));
      const observer = recordingObserver();
      const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxResponseBytes: 10_000, maxRetries: 2 });
      expect((await failure(client.send(get('/big-observed'), signal(), observer))).kind).toBe('InvalidResponse');
      expect(observer.attempts.map((a) => [a.attempt, a.outcome])).toEqual([[1, 'response_too_large']]);
    });

    it('rejects early when Content-Length exceeds the cap', async () => {
      let calls = 0;
      server.use(
        http.get(`${BASE}/declared`, () => {
          calls++;
          return new HttpResponse('x'.repeat(2000), { status: 200, headers: { 'content-length': '2000' } });
        }),
      );
      const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxResponseBytes: 1000 });
      expect((await failure(client.send(get('/declared'), signal()))).kind).toBe('InvalidResponse');
      expect(calls).toBe(1);
    });

    it('returns a body under the cap unchanged, and one exactly at the cap', async () => {
      server.use(http.get(`${BASE}/ok`, () => new HttpResponse('héllo wörld', { status: 200 })));
      const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxResponseBytes: 13 });
      expect((await client.send(get('/ok'), signal())).bodyText).toBe('héllo wörld');
    });

    it('applies a generous default cap and validates the option', async () => {
      server.use(http.get(`${BASE}/ok`, () => HttpResponse.text('a'.repeat(1_000_000))));
      const client = createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua' });
      expect((await client.send(get('/ok'), signal())).bodyText).toHaveLength(1_000_000);
      expect(() => createFetchHttpClient({ clock: recordingClock(), userAgent: 'ua', maxResponseBytes: 0 })).toThrow(RangeError);
    });
  });
});
