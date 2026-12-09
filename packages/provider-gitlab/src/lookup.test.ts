// Public lookup fetcher for gitlab.com: anonymous cold reads (no Authorization header at all), the account resolved and
// the block checked before any event is read, page-number pagination that an empty page does not end, page and time
// budgets that end in `partial`, 429 with and without Retry-After, the event retention ("no data", never zero), the
// own-token scope check, and every failure mapped to a result kind. Fake clients and MSW only; no network.
import { randomBytes } from 'node:crypto';
import { createFetchHttpClient, type HttpClient, type HttpRequest, type HttpResponse } from '@odw/provider-sdk';
import { createFakeClock } from '@odw/provider-sdk/testkit';
import { http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalLogin,
  fetchLoginById,
  fetchPublicEvents,
  LOOKUP_MAX_PAGES,
  lookupRange,
  OWN_TOKEN_SCOPES,
  publicProfileUrl,
  type PublicEventsRequest,
  type PublicEventsResult,
} from './lookup.js';

const TOKEN = ['synthetic', randomBytes(12).toString('hex')].join('-');
const NOW = new Date('2026-06-15T10:00:00.000Z');
const USER_ID = 1001;

type Answer = Partial<HttpResponse> | Error;
interface Routes {
  users?: () => Answer;
  events?: (page: number, url: URL) => Answer;
  tokenInfo?: () => Answer;
  byId?: () => Answer;
}

function fake(routes: Routes = {}): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(req) {
      sent.push(req);
      const u = req.url;
      let a: Answer;
      if (u.pathname === '/oauth/token/info') a = routes.tokenInfo?.() ?? { bodyText: JSON.stringify({ scope: ['read_user', 'openid', 'profile'] }) };
      else if (u.pathname === '/api/v4/users') a = routes.users?.() ?? { bodyText: JSON.stringify([{ id: USER_ID, username: 'octocat', state: 'active' }]) };
      else if (/^\/api\/v4\/users\/\d+\/events$/.test(u.pathname)) a = routes.events?.(Number(u.searchParams.get('page')), u) ?? { bodyText: '[]', headers: { 'x-next-page': '' } };
      else if (/^\/api\/v4\/users\/\d+$/.test(u.pathname)) a = routes.byId?.() ?? { status: 404, bodyText: '{}' };
      else a = { status: 404, bodyText: '{}' };
      if (a instanceof Error) throw a;
      return { status: 200, headers: {}, bodyText: '[]', ...a };
    },
  };
}

const ev = (created_at: string, more: Record<string, unknown> = {}) => ({ created_at, action_name: 'commented on', target_type: 'Note', project_id: 7, ...more });
const push = (created_at: string, commit_count: number, project_id = 7) => ev(created_at, { action_name: 'pushed to', target_type: null, project_id, push_data: { commit_count } });

const run = (http: HttpClient, over: Partial<PublicEventsRequest> = {}): Promise<PublicEventsResult> =>
  fetchPublicEvents({ http, token: null, login: 'octocat', year: 2026, now: NOW, signal: new AbortController().signal, ...over });

function ok(r: PublicEventsResult) {
  if (r.kind !== 'ok') throw new Error(`expected ok, got ${r.kind}`);
  return r;
}

describe('canonicalLogin and the range', () => {
  it('accepts GitLab usernames up to 39 characters and lower-cases them', () => {
    expect(canonicalLogin('Octocat')).toBe('octocat');
    expect(canonicalLogin('example_user.name-1')).toBe('example_user.name-1');
    expect(canonicalLogin('_example')).toBe('_example');
    expect(canonicalLogin('a'.repeat(39))).toBe('a'.repeat(39));
    for (const bad of ['', 'a'.repeat(40), '-lead', 'trail-', 'trail.', 'name.git', 'name.atom', 'a..b', 'has space', 'a/b', '../x', 'é']) {
      expect(canonicalLogin(bad), bad).toBeNull();
    }
    expect(publicProfileUrl('Octocat')).toBe('https://gitlab.com/octocat');
  });

  it('ends the current year now, starts after the retention, and marks a year past it as no data', () => {
    expect(lookupRange(2026, NOW)).toEqual({ from: '2026-01-01T00:00:00.000Z', to: NOW.toISOString(), coverageStart: null, noData: false });
    expect(lookupRange(2024, NOW)).toEqual({ from: '2024-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z', coverageStart: null, noData: false });
    // 2023 straddles the retention edge (2023-06-15 + 1 day).
    expect(lookupRange(2023, NOW)).toEqual({ from: '2023-06-16T00:00:00.000Z', to: '2024-01-01T00:00:00.000Z', coverageStart: '2023-06-16', noData: false });
    expect(lookupRange(2022, NOW).noData).toBe(true);
    expect(lookupRange(2012, NOW).noData).toBe(true);
  });
});

describe('fetchPublicEvents', () => {
  it('sends no Authorization header on a cold lookup and counts the events of the range (approximate figures)', async () => {
    const http = fake({
      events: () => ({
        bodyText: JSON.stringify([
          push('2026-01-02T09:00:00Z', 3),
          push('2026-01-02T10:00:00Z', 0, 8), // a bulk push: no commit count (why commits are approximate)
          ev('2026-02-01T00:00:00Z', { action_name: 'opened', target_type: 'MergeRequest' }),
          ev('2026-02-02T00:00:00Z', { action_name: 'approved', target_type: 'MergeRequest' }),
          ev('2026-02-03T00:00:00Z', { action_name: 'opened', target_type: 'Issue' }),
          ev('2026-02-03T01:00:00Z'),
          ev('2025-12-31T23:59:59Z'), // outside the range: ignored even if GitLab returns it
          ev('2026-06-15T10:00:01Z'),
        ]),
        headers: { 'x-next-page': '' },
      }),
    });
    const r = ok(await run(http));
    expect(r).toMatchObject({ externalId: String(USER_ID), login: 'octocat' });
    expect(r.aggregate.calendar).toEqual([
      { date: '2026-01-02', count: 2 },
      { date: '2026-02-01', count: 1 },
      { date: '2026-02-02', count: 1 },
      { date: '2026-02-03', count: 2 },
    ]);
    expect(r.aggregate.totals).toEqual({ events: 6, commits: 3, pullRequests: 1, reviews: 1, issues: 1, projectsWithPushes: 1 });
    expect(r.aggregate.coverage).toEqual({ coverageStart: null, noData: false, partial: false });
    for (const s of http.sent) {
      expect(s.method).toBe('GET');
      expect(s.headers['authorization']).toBeUndefined();
      expect(s.headers['private-token']).toBeUndefined();
      expect(s.body).toBeUndefined();
    }
    expect(http.sent.map((s) => s.url.pathname)).toEqual(['/api/v4/users', `/api/v4/users/${USER_ID}/events`]);
    expect(http.sent[0]!.url.searchParams.get('username')).toBe('octocat');
    const q = http.sent[1]!.url.searchParams;
    expect(Object.fromEntries(q)).toEqual({ after: '2025-12-31', before: '2026-06-16', sort: 'asc', per_page: '100', page: '1' });
  });

  it('does not stop at an empty page: follows x-next-page until it is empty', async () => {
    const pages: Record<number, { body: unknown[]; next: string }> = {
      1: { body: [push('2026-01-05T00:00:00Z', 1)], next: '2' },
      2: { body: [], next: '3' },
      3: { body: [push('2026-03-05T00:00:00Z', 2)], next: '' },
    };
    const http = fake({ events: (p) => ({ bodyText: JSON.stringify(pages[p]!.body), headers: { 'x-next-page': pages[p]!.next } }) });
    const r = ok(await run(http));
    expect(r.aggregate.totals.commits).toBe(3);
    expect(r.aggregate.coverage.partial).toBe(false);
    expect(http.sent.filter((s) => s.url.pathname.endsWith('/events')).map((s) => s.url.searchParams.get('page'))).toEqual(['1', '2', '3']);
  });

  it('without x-next-page takes only the page number of a same-endpoint Link rel="next", never the link itself', async () => {
    const link = (page: number, host = 'gitlab.com', path = `/api/v4/users/${USER_ID}/events`) =>
      `<https://${host}${path}?page=${page}&per_page=100&evil=1>; rel="next", <https://${host}${path}?page=1>; rel="first"`;
    const http = fake({
      events: (p) => (p === 1 ? { bodyText: '[]', headers: { link: link(2) } } : { bodyText: JSON.stringify([push('2026-02-01T00:00:00Z', 4)]) }),
    });
    expect(ok(await run(http)).aggregate.totals.commits).toBe(4);
    const second = http.sent.at(-1)!.url;
    expect(second.searchParams.get('page')).toBe('2');
    expect(second.searchParams.get('evil')).toBeNull();
    // A link to another host or path ends the read (nothing is followed there) as cut short.
    for (const bad of [link(2, 'example.com'), link(2, 'gitlab.com', '/api/v4/projects/1/events'), '<not a url>; rel="next"']) {
      const h = fake({ events: (p) => (p === 1 ? { bodyText: '[]', headers: { link: bad } } : { bodyText: '[]' }) });
      expect(ok(await run(h)).aggregate.coverage.partial).toBe(true);
      expect(h.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(1);
      expect(h.sent.every((s) => s.url.host === 'gitlab.com')).toBe(true);
    }
  });

  it('stops at the page budget and labels the result partial', async () => {
    const http = fake({ events: (p) => ({ bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers: { 'x-next-page': String(p + 1) } }) });
    const r = ok(await run(http));
    expect(r.aggregate.coverage.partial).toBe(true);
    expect(r.aggregate.totals.commits).toBe(LOOKUP_MAX_PAGES);
    expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(LOOKUP_MAX_PAGES);
    const small = ok(await run(fake({ events: (p) => ({ bodyText: '[]', headers: { 'x-next-page': String(p + 1) } }) }), { maxPages: 2 }));
    expect(small.aggregate.coverage.partial).toBe(true);
  });

  it('stops at the time budget and labels the result partial', async () => {
    let t = 0;
    const http = fake({
      events: (p) => {
        t += 5_000;
        return { bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers: { 'x-next-page': String(p + 1) } };
      },
    });
    const r = ok(await run(http, { clock: () => t, timeBudgetMs: 12_000 }));
    expect(r.aggregate.coverage.partial).toBe(true);
    expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(3);
  });

  it('answers unavailable, never an empty report, when the budget runs out before any event page is read', async () => {
    // The budget covers the account lookup (and the own-token scope check): a slow /users or token-info leaves no
    // time for events, and an all-zero "partial" report would read as "at least 0 events".
    for (const token of [null, TOKEN]) {
      let t = 0;
      const slow = (a: Answer) => () => {
        t += 13_000;
        return a;
      };
      const http = fake({
        users: slow({ bodyText: JSON.stringify([{ id: USER_ID, username: 'octocat', state: 'active' }]) }),
        events: () => ({ bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]) }),
      });
      const over: Partial<PublicEventsRequest> = { clock: () => t, timeBudgetMs: 12_000, ...(token === null ? {} : { token, allowedScopes: OWN_TOKEN_SCOPES }) };
      expect(await run(http, over)).toEqual({ kind: 'unavailable' });
      expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(0);
    }
    // Spent during the scope check: the account is not even resolved.
    let t = 0;
    const http = fake({
      tokenInfo: () => {
        t += 13_000;
        return { bodyText: JSON.stringify({ scope: ['read_user'] }) };
      },
    });
    expect(await run(http, { token: TOKEN, allowedScopes: OWN_TOKEN_SCOPES, clock: () => t, timeBudgetMs: 12_000 })).toEqual({ kind: 'unavailable' });
    expect(http.sent.map((s) => s.url.pathname)).toEqual(['/oauth/token/info']);
  });

  it('bounds the account lookup by the time budget: a /users answer that hangs ends the lookup as unavailable', async () => {
    const base = fake();
    const http: HttpClient & { sent: HttpRequest[] } = {
      sent: base.sent,
      send(req, signal) {
        if (req.url.pathname !== '/api/v4/users') return base.send(req, signal);
        base.sent.push(req);
        return new Promise<HttpResponse>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason as Error);
          signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        });
      },
    };
    const t0 = Date.now();
    expect(await run(http, { timeBudgetMs: 200 })).toEqual({ kind: 'unavailable' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(0);
  });

  it('bounds an in-flight page by the time budget: a page that hangs ends the read as partial (or unavailable when nothing was read)', async () => {
    // A page that answers only when its signal aborts, as a stalled connection would.
    const hanging = (firstPageHangs: boolean): HttpClient => {
      const base = fake({ events: (p) => ({ bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers: { 'x-next-page': String(p + 1) } }) });
      return {
        send(req, signal) {
          const page = Number(req.url.searchParams.get('page'));
          if (req.url.pathname.endsWith('/events') && (firstPageHangs || page >= 2)) {
            return new Promise<HttpResponse>((_resolve, reject) => {
              if (signal?.aborted) reject(signal.reason as Error);
              signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
            });
          }
          return base.send(req, signal);
        },
      };
    };
    const t0 = Date.now();
    const r = ok(await run(hanging(false), { timeBudgetMs: 200 }));
    expect(r.aggregate.coverage.partial).toBe(true);
    expect(r.aggregate.totals.commits).toBe(1);
    expect(await run(hanging(true), { timeBudgetMs: 200 })).toEqual({ kind: 'unavailable' });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('ends the feed at an empty or absent next page, and treats a malformed one as cut short', async () => {
    for (const headers of [{ 'x-next-page': '' }, { 'x-next-page': '  ' }, {}] as Array<Record<string, string>>) {
      const http = fake({ events: () => ({ bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers }) });
      expect(ok(await run(http)).aggregate.coverage.partial).toBe(false);
    }
    for (const bad of ['two', '-1', '2.5', '1234567']) {
      const http = fake({ events: () => ({ bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers: { 'x-next-page': bad } }) });
      const r = ok(await run(http));
      expect(r.aggregate.coverage.partial).toBe(true);
      expect(r.aggregate.totals.commits).toBe(1);
      expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(1);
    }
  });

  it('treats a next page that does not move forward as cut short (no loop)', async () => {
    const http = fake({ events: () => ({ bodyText: '[]', headers: { 'x-next-page': '1' } }) });
    expect(ok(await run(http)).aggregate.coverage.partial).toBe(true);
    expect(http.sent.filter((s) => s.url.pathname.endsWith('/events'))).toHaveLength(1);
  });

  it('maps 429 with Retry-After, with only RateLimit-Reset, and with neither; also mid-feed (nothing partial kept)', async () => {
    const reset = String(Math.floor(NOW.getTime() / 1000) + 90);
    expect(await run(fake({ users: () => ({ status: 429, headers: { 'retry-after': '42' } }) }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 42 });
    expect(await run(fake({ users: () => ({ status: 429, headers: { 'ratelimit-reset': reset } }) }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 90 });
    expect(await run(fake({ users: () => ({ status: 429 }) }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 60 });
    expect(await run(fake({ users: () => ({ status: 429, headers: { 'retry-after': '999999' } }) }))).toMatchObject({ retryAfterSeconds: 3600 });
    const mid = fake({ events: (p) => (p === 1 ? { bodyText: JSON.stringify([push('2026-01-05T00:00:00Z', 1)]), headers: { 'x-next-page': '2' } } : { status: 429, headers: { 'retry-after': '7' } }) });
    expect(await run(mid)).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 7 });
  });

  it('reads the RateLimit budget headers', async () => {
    const r = ok(await run(fake({ users: () => ({ bodyText: JSON.stringify([{ id: USER_ID, username: 'octocat' }]), headers: { 'ratelimit-limit': '500', 'ratelimit-remaining': '120', 'ratelimit-reset': '1781520000' } }) })));
    expect(r.budget).toEqual({ limit: 500, remaining: 120, resetAt: new Date(1781520000 * 1000).toISOString() });
  });

  it('answers no data for a year past the event retention without reading any event', async () => {
    const http = fake({ events: () => ({ bodyText: JSON.stringify([push('2022-03-01T00:00:00Z', 9)]) }) });
    const r = ok(await run(http, { year: 2022 }));
    expect(r.aggregate.coverage).toEqual({ coverageStart: null, noData: true, partial: false });
    expect(r.aggregate.calendar).toEqual([]);
    expect(http.sent.map((s) => s.url.pathname)).toEqual(['/api/v4/users']);
    // The straddling year starts at the retention edge.
    const straddle = fake();
    const s = ok(await run(straddle, { year: 2023 }));
    expect(s.aggregate.coverage.coverageStart).toBe('2023-06-16');
    expect(straddle.sent.at(-1)!.url.searchParams.get('after')).toBe('2023-06-15');
    expect(straddle.sent.at(-1)!.url.searchParams.get('before')).toBe('2024-01-01');
  });

  it('checks the block after resolving the account and before reading any event', async () => {
    const seen: string[] = [];
    const http = fake();
    const r = await run(http, { isBlocked: (id) => (seen.push(id), true) });
    expect(r).toEqual({ kind: 'blocked', externalId: String(USER_ID), login: 'octocat', budget: null });
    expect(seen).toEqual([String(USER_ID)]);
    expect(http.sent.map((s) => s.url.pathname)).toEqual(['/api/v4/users']);
  });

  it('maps unknown users, groups, inactive users and failures', async () => {
    expect(await run(fake({ users: () => ({ bodyText: '[]' }) }))).toEqual({ kind: 'not_found', budget: null });
    expect(await run(fake({ users: () => ({ bodyText: JSON.stringify([{ id: 5, username: 'someone-else' }]) }) }))).toMatchObject({ kind: 'not_found' });
    expect(await run(fake({ users: () => ({ bodyText: JSON.stringify([{ id: 5, username: 'octocat', state: 'blocked' }]) }) }))).toMatchObject({ kind: 'not_found' });
    expect(await run(fake({ events: () => ({ status: 404, bodyText: '{}' }) }))).toMatchObject({ kind: 'not_found' });
    expect(await run(fake({ users: () => ({ status: 500 }) }))).toEqual({ kind: 'unavailable' });
    expect(await run(fake({ users: () => ({ status: 401 }) }))).toEqual({ kind: 'unavailable' });
    expect(await run(fake({ users: () => ({ bodyText: 'not json' }) }))).toEqual({ kind: 'unavailable' });
    expect(await run(fake({ events: () => ({ bodyText: '{"message":"x"}' }) }))).toEqual({ kind: 'unavailable' });
    expect(await run(fake({ users: () => new Error('network') }))).toEqual({ kind: 'unavailable' });
    expect(await run(fake({ events: () => ({ status: 502 }) }))).toEqual({ kind: 'unavailable' });
  });

  it('refuses a non-canonical login, a year out of range, and a token without allowed scopes', async () => {
    await expect(run(fake(), { login: 'Octocat' })).rejects.toThrow(TypeError);
    await expect(run(fake(), { year: 2011 })).rejects.toThrow(RangeError);
    await expect(run(fake(), { year: 2027 })).rejects.toThrow(RangeError);
    await expect(run(fake(), { token: TOKEN })).rejects.toThrow(TypeError);
  });

  describe('with the user own sign-in token', () => {
    const own = (http: HttpClient) => run(http, { token: TOKEN, allowedScopes: OWN_TOKEN_SCOPES });

    it('reads the token scopes first and sends the token only as a Bearer header', async () => {
      const http = fake();
      expect((await own(http)).kind).toBe('ok');
      expect(http.sent[0]!.url.href).toBe('https://gitlab.com/oauth/token/info');
      for (const s of http.sent) {
        expect(s.headers['authorization']).toBe(`Bearer ${TOKEN}`);
        expect(s.url.href).not.toContain(TOKEN);
      }
    });

    it('refuses a token with any other scope (read_api, api) before reading anything else', async () => {
      for (const scope of [['read_user', 'read_api'], ['api'], 'read_user openid profile read_repository']) {
        const http = fake({ tokenInfo: () => ({ bodyText: JSON.stringify({ scope }) }) });
        expect(await own(http)).toEqual({ kind: 'unauthorized', reason: 'scoped' });
        expect(http.sent).toHaveLength(1);
      }
      expect((await own(fake({ tokenInfo: () => ({ bodyText: JSON.stringify({ scopes: 'read_user' }) }) }))).kind).toBe('ok');
    });

    it('maps a refused, rate-limited or unreadable token check', async () => {
      expect(await own(fake({ tokenInfo: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized', reason: 'refused' });
      expect(await own(fake({ tokenInfo: () => ({ status: 429, headers: { 'retry-after': '5' } }) }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 5 });
      expect(await own(fake({ tokenInfo: () => ({ bodyText: '{}' }) }))).toEqual({ kind: 'unavailable' });
      expect(await own(fake({ users: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized', reason: 'refused' });
    });
  });

  describe('through the real transport (MSW)', () => {
    const server = setupServer(
      mswHttp.get('https://gitlab.com/api/v4/users', ({ request }) => {
        if (request.headers.has('authorization')) return MswResponse.json({ message: 'unexpected token' }, { status: 400 });
        return MswResponse.json([{ id: USER_ID, username: 'Octocat', state: 'active' }]);
      }),
      mswHttp.get(`https://gitlab.com/api/v4/users/${USER_ID}/events`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get('page'));
        if (page === 1) return MswResponse.json([], { headers: { 'X-Next-Page': '2' } });
        if (page === 2) return MswResponse.json([push('2026-04-01T12:00:00Z', 5)], { headers: { 'X-Next-Page': '' } });
        return MswResponse.json({ message: 'unexpected page' }, { status: 400 });
      }),
      mswHttp.all('*', () => MswResponse.error()),
    );
    beforeAll(() => server.listen());
    afterAll(() => server.close());
    const transport = createFetchHttpClient({ clock: createFakeClock(), userAgent: 'odw-test', maxRetries: 0 });

    it('follows an empty first page to the next one and counts the pushed commits', async () => {
      const r = ok(await run(transport));
      expect(r.aggregate.totals.commits).toBe(5);
      expect(r.aggregate.calendar).toEqual([{ date: '2026-04-01', count: 1 }]);
    });
  });
});

describe('fetchLoginById', () => {
  const byId = (http: HttpClient, externalId = String(USER_ID)) => fetchLoginById({ http, token: TOKEN, externalId, now: NOW, signal: new AbortController().signal });

  it('sends one GET /users/:id with the token only as a Bearer header and returns the canonical username', async () => {
    const http = fake({ byId: () => ({ bodyText: JSON.stringify({ id: USER_ID, username: 'Octocat-Renamed', state: 'active' }) }) });
    expect(await byId(http)).toEqual({ kind: 'ok', login: 'octocat-renamed' });
    expect(http.sent).toHaveLength(1);
    expect(http.sent[0]!.url.href).toBe(`https://gitlab.com/api/v4/users/${USER_ID}`);
    expect(http.sent[0]!.headers['authorization']).toBe(`Bearer ${TOKEN}`);
  });

  it('maps another id, an inactive user, an unstorable username, 404, 401, 429 and failures', async () => {
    expect(await byId(fake({ byId: () => ({ bodyText: JSON.stringify({ id: 5, username: 'someone' }) }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ byId: () => ({ bodyText: JSON.stringify({ id: USER_ID, username: 'octocat', state: 'blocked' }) }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ byId: () => ({ bodyText: JSON.stringify({ id: USER_ID, username: 'a'.repeat(40) }) }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake())).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ byId: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized' });
    expect(await byId(fake({ byId: () => ({ status: 429 }) }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
    expect(await byId(fake({ byId: () => ({ status: 503 }) }))).toEqual({ kind: 'unavailable' });
    expect(await byId(fake({ byId: () => new Error('network') }))).toEqual({ kind: 'unavailable' });
    await expect(byId(fake(), 'abc')).rejects.toThrow(TypeError);
  });
});
