import { describe, expect, it } from 'vitest';
import { isAbortError } from './abort.js';
import type { Cursor, Page } from './dto.js';
import { isProviderFailure, ProviderFailure, type ProviderError } from './errors.js';
import type { HttpClient, HttpRequest, HttpResponse } from './infra.js';
import { nextLinkUrl, paginateConnection, paginateLink, paginateNextField, withCostCap, type ConnectionPage } from './pagination.js';
import { createFakeClock } from './testkit/clock.js';

const BASE = 'https://api.example.com';
const signal = () => new AbortController().signal;

function fakeHttp(routes: Record<string, HttpResponse>): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(req) {
      sent.push(req);
      const r = routes[req.url.href];
      if (r === undefined) throw new Error(`no route for ${req.url.href}`);
      return r;
    },
  };
}

const json = (body: unknown, headers: Record<string, string> = {}, status = 200): HttpResponse => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  bodyText: JSON.stringify(body),
});

const first = (path: string): HttpRequest => ({ method: 'GET', url: new URL(path, BASE), headers: { accept: 'application/json', authorization: 'Bearer synthetic' } });
const parseItems = (r: HttpResponse): number[] => JSON.parse(r.bodyText) as number[];

async function collect<T>(pages: AsyncIterable<Page<T>>): Promise<Page<T>[]> {
  const out: Page<T>[] = [];
  for await (const p of pages) out.push(p);
  return out;
}

async function failureOf(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    if (isProviderFailure(e)) return e.error;
    throw e;
  }
  throw new Error('expected a ProviderFailure');
}

describe('nextLinkUrl', () => {
  const base = new URL(`${BASE}/items?page=1`);
  it.each<[string | undefined, string | undefined]>([
    [undefined, undefined],
    ['', undefined],
    [`<${BASE}/items?page=2>; rel="next", <${BASE}/items?page=5>; rel="last"`, `${BASE}/items?page=2`],
    [`<${BASE}/items?page=5>; rel="last", <${BASE}/items?page=2>; rel="next"`, `${BASE}/items?page=2`],
    ['</items?page=3>; rel=next', `${BASE}/items?page=3`],
    ['<?page=4>; type="text/html"; REL="prev next"', `${BASE}/items?page=4`],
    [`<${BASE}/items?page=1>; rel="prev"`, undefined],
    [`<${BASE}/items?a=1,2>; rel="next"`, `${BASE}/items?a=1,2`],
  ])('%j -> %j', (header, expected) => {
    expect(nextLinkUrl(header, base)?.href).toBe(expected);
  });

  it('rejects an unparsable target', () => {
    expect(() => nextLinkUrl('<https://[bad>; rel="next"', base)).toThrow(ProviderFailure);
  });
});

describe('paginateLink', () => {
  const routes = {
    [`${BASE}/items?page=1`]: json([1, 2], { link: `<${BASE}/items?page=2>; rel="next"`, date: 'Mon, 01 Jun 2026 00:00:00 GMT' }),
    [`${BASE}/items?page=2`]: json([3, 4], { link: `</items?page=3>; rel="next", <${BASE}/items?page=1>; rel="first"` }),
    [`${BASE}/items?page=3`]: json([5]),
  };

  it('walks every page, exposing absolute next cursors and the server date', async () => {
    const http = fakeHttp(routes);
    const pages = await collect(paginateLink({ http, first: first('/items?page=1'), signal: signal(), parse: parseItems }));
    expect(pages).toEqual([
      { items: [1, 2], next: `${BASE}/items?page=2`, serverDate: '2026-06-01T00:00:00.000Z' },
      { items: [3, 4], next: `${BASE}/items?page=3` },
      { items: [5] },
    ]);
    expect(http.sent.map((r) => r.headers)).toEqual(Array(3).fill({ accept: 'application/json', authorization: 'Bearer synthetic' }));
    expect(http.sent.every((r) => r.method === 'GET' && r.body === undefined)).toBe(true);
  });

  it('resumes from a cursor, reusing method and headers of the first request', async () => {
    const http = fakeHttp(routes);
    const pages = await collect(
      paginateLink({ http, first: first('/items?page=1'), signal: signal(), parse: parseItems, cursor: `${BASE}/items?page=2` as Cursor }),
    );
    expect(pages.flatMap((p) => p.items)).toEqual([3, 4, 5]);
    expect(http.sent.map((r) => r.url.href)).toEqual([`${BASE}/items?page=2`, `${BASE}/items?page=3`]);
  });

  it('rejects an invalid cursor', async () => {
    const err = await failureOf(collect(paginateLink({ http: fakeHttp(routes), first: first('/items?page=1'), signal: signal(), parse: parseItems, cursor: 'not a url' as Cursor })));
    expect(err).toEqual({ kind: 'InvalidResponse', detail: 'invalid pagination cursor' });
  });

  it('detects a pagination loop', async () => {
    const http = fakeHttp({
      [`${BASE}/a`]: json([1], { link: `<${BASE}/b>; rel="next"` }),
      [`${BASE}/b`]: json([2], { link: `<${BASE}/a>; rel="next"` }),
    });
    const seen: number[] = [];
    const err = await failureOf(
      (async () => {
        for await (const p of paginateLink({ http, first: first('/a'), signal: signal(), parse: parseItems })) seen.push(...p.items);
      })(),
    );
    expect(err.kind).toBe('InvalidResponse');
    expect(seen).toEqual([1]);
  });

  it('turns a non-2xx response into a classified ProviderFailure', async () => {
    const http = fakeHttp({
      [`${BASE}/a`]: json([1], { link: `<${BASE}/b>; rel="next"` }),
      [`${BASE}/b`]: { status: 429, headers: { 'retry-after': 'Mon, 01 Jun 2026 00:00:10 GMT' }, bodyText: '' },
    });
    const clock = createFakeClock();
    const err = await failureOf(collect(paginateLink({ http, first: first('/a'), signal: signal(), parse: parseItems, clock })));
    expect(err).toEqual({ kind: 'RateLimited', scope: 'unknown', retryAfterMs: 10_000 });

    const custom = await failureOf(
      collect(
        paginateLink({
          http: fakeHttp({ [`${BASE}/a`]: { status: 403, headers: {}, bodyText: '' } }),
          first: first('/a'),
          signal: signal(),
          parse: parseItems,
          classify: () => ({ kind: 'Forbidden', cause: 'missing_scope' }),
        }),
      ),
    );
    expect(custom).toEqual({ kind: 'Forbidden', cause: 'missing_scope' });
  });

  it('propagates parse failures', async () => {
    const http = fakeHttp({ [`${BASE}/a`]: json({}) });
    const parse = (): number[] => {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'invalid DTO: x' });
    };
    expect(await failureOf(collect(paginateLink({ http, first: first('/a'), signal: signal(), parse })))).toEqual({
      kind: 'InvalidResponse',
      detail: 'invalid DTO: x',
    });
  });

  it('stops before the next request once aborted', async () => {
    const http = fakeHttp(routes);
    const ac = new AbortController();
    const it = paginateLink({ http, first: first('/items?page=1'), signal: ac.signal, parse: parseItems })[Symbol.asyncIterator]();
    expect((await it.next()).value?.items).toEqual([1, 2]);
    ac.abort();
    await expect(it.next()).rejects.toSatisfy(isAbortError);
    expect(http.sent).toHaveLength(1);
  });

  it('never sends when already aborted', async () => {
    const http = fakeHttp(routes);
    const ac = new AbortController();
    ac.abort();
    await expect(collect(paginateLink({ http, first: first('/items?page=1'), signal: ac.signal, parse: parseItems }))).rejects.toSatisfy(isAbortError);
    expect(http.sent).toHaveLength(0);
  });
});

describe('paginateNextField', () => {
  const parse = (r: HttpResponse) => JSON.parse(r.bodyText) as { items: number[]; next: string | null };

  it('follows absolute and relative next URLs', async () => {
    const http = fakeHttp({
      [`${BASE}/v/list`]: json({ items: [1], next: `${BASE}/v/list?page=2` }),
      [`${BASE}/v/list?page=2`]: json({ items: [2], next: 'list?page=3' }),
      [`${BASE}/v/list?page=3`]: json({ items: [], next: null }),
    });
    const pages = await collect(paginateNextField({ http, first: first('/v/list'), signal: signal(), parse }));
    expect(pages).toEqual([
      { items: [1], next: `${BASE}/v/list?page=2` },
      { items: [2], next: `${BASE}/v/list?page=3` },
      { items: [] },
    ]);
  });

  it('rejects an unparsable next URL and a self-loop', async () => {
    const bad = fakeHttp({ [`${BASE}/a`]: json({ items: [1], next: 'https://[bad' }) });
    expect(await failureOf(collect(paginateNextField({ http: bad, first: first('/a'), signal: signal(), parse })))).toEqual({
      kind: 'InvalidResponse',
      detail: 'invalid next page URL',
    });
    const loop = fakeHttp({ [`${BASE}/a`]: json({ items: [1], next: '/a' }) });
    expect((await failureOf(collect(paginateNextField({ http: loop, first: first('/a'), signal: signal(), parse })))).kind).toBe('InvalidResponse');
  });
});

describe('paginateConnection', () => {
  const pagesByCursor: Record<string, ConnectionPage<string>> = {
    '': { items: ['a', 'b'], hasNextPage: true, endCursor: 'c1', serverDate: '2026-06-01T00:00:00.000Z' as Page<string>['serverDate'] & string },
    c1: { items: ['c'], hasNextPage: true, endCursor: 'c2', partial: { reason: 'timeout', affected: ['x'] } },
    c2: { items: ['d'], hasNextPage: false, endCursor: null },
  };
  const fetcher = () => {
    const calls: Array<string | null> = [];
    return {
      calls,
      fetchPage: async (after: string | null) => {
        calls.push(after);
        const p = pagesByCursor[after ?? ''];
        if (p === undefined) throw new Error('unknown cursor');
        return p;
      },
    };
  };

  it('walks by endCursor and carries partial and serverDate', async () => {
    const f = fetcher();
    const pages = await collect(paginateConnection({ fetchPage: f.fetchPage, signal: signal() }));
    expect(pages).toEqual([
      { items: ['a', 'b'], next: 'c1', serverDate: '2026-06-01T00:00:00.000Z' },
      { items: ['c'], next: 'c2', partial: { reason: 'timeout', affected: ['x'] } },
      { items: ['d'] },
    ]);
    expect(f.calls).toEqual([null, 'c1', 'c2']);
  });

  it('resumes from a cursor', async () => {
    const f = fetcher();
    const pages = await collect(paginateConnection({ fetchPage: f.fetchPage, signal: signal(), cursor: 'c1' as Cursor }));
    expect(pages.flatMap((p) => p.items)).toEqual(['c', 'd']);
    expect(f.calls).toEqual(['c1', 'c2']);
  });

  it.each<[string, ConnectionPage<string>[]]>([
    ['missing endCursor', [{ items: [], hasNextPage: true, endCursor: null }]],
    ['empty endCursor', [{ items: [], hasNextPage: true, endCursor: '' }]],
    [
      'repeated endCursor',
      [
        { items: [], hasNextPage: true, endCursor: 'x' },
        { items: [], hasNextPage: true, endCursor: 'x' },
      ],
    ],
  ])('rejects a %s', async (_name, seq) => {
    let i = 0;
    const fetchPage = async () => seq[Math.min(i++, seq.length - 1)] as ConnectionPage<string>;
    expect((await failureOf(collect(paginateConnection({ fetchPage, signal: signal() })))).kind).toBe('InvalidResponse');
  });

  it('rejects an endCursor equal to the resume cursor', async () => {
    const fetchPage = async () => ({ items: ['z'], hasNextPage: true, endCursor: 'same' });
    expect((await failureOf(collect(paginateConnection({ fetchPage, signal: signal(), cursor: 'same' as Cursor })))).kind).toBe('InvalidResponse');
  });

  it('stops once aborted', async () => {
    const f = fetcher();
    const ac = new AbortController();
    const it = paginateConnection({ fetchPage: f.fetchPage, signal: ac.signal })[Symbol.asyncIterator]();
    await it.next();
    ac.abort();
    await expect(it.next()).rejects.toSatisfy(isAbortError);
    expect(f.calls).toEqual([null]);
  });
});

describe('withCostCap', () => {
  it('stops after maxPages, keeps the resume cursor and closes the source', async () => {
    const f = { calls: 0, closed: false };
    async function* source(): AsyncGenerator<Page<number>> {
      try {
        for (let i = 1; i <= 5; i++) {
          f.calls++;
          yield { items: [i], next: `c${i}` as Cursor };
        }
      } finally {
        f.closed = true;
      }
    }
    const pages = await collect(withCostCap(source(), { maxPages: 2 }));
    expect(pages).toEqual([
      { items: [1], next: 'c1' },
      { items: [2], next: 'c2' },
    ]);
    expect(f.calls).toBe(2);
    expect(f.closed).toBe(true);
  });

  it('passes a shorter walk through', async () => {
    async function* source(): AsyncGenerator<Page<number>> {
      yield { items: [1] };
    }
    expect(await collect(withCostCap(source(), { maxPages: 3 }))).toEqual([{ items: [1] }]);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects maxPages %s eagerly', (maxPages) => {
    async function* source(): AsyncGenerator<Page<number>> {
      yield { items: [] };
    }
    expect(() => withCostCap(source(), { maxPages })).toThrow(RangeError);
  });
});
