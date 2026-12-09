// Own-token report lane for Bitbucket Cloud: the scope check before anything is read (a missing x-oauth-scopes header
// refuses too), pull requests asked for in all four states, commits read newest first back to the margin, the
// repository cap and the request ceiling ending in `partial` (N of M repositories), 429 with and without Retry-After
// (Bitbucket's plain-text 429) keeping nothing, the token only in the Authorization header, and the one UUID form.
// Fake clients and MSW only; no network.
import { randomBytes } from 'node:crypto';
import { createFetchHttpClient, type HttpClient, type HttpRequest, type HttpResponse } from '@odw/provider-sdk';
import { createFakeClock } from '@odw/provider-sdk/testkit';
import { http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_PULL_REQUEST_STATES,
  canonicalAccountUuid,
  displayLogin,
  fetchLoginById,
  fetchOwnActivity,
  fetchSignInProfile,
  LOOKUP_REPO_CAP,
  LOOKUP_REQUEST_CEILING,
  OWN_TOKEN_SCOPES,
  SIGN_IN_ENDPOINTS,
  type OwnActivityRequest,
  type OwnActivityResult,
} from './lookup.js';

const TOKEN = ['synthetic', randomBytes(12).toString('hex')].join('-');
const NOW = new Date('2026-06-15T10:00:00.000Z');
const ME = '{0f0e0d0c-0b0a-4908-8706-050403020100}';
const OTHER = '{11111111-2222-4333-8444-555555555555}';
const SCOPES = 'pullrequest, repository, account';

type Answer = Partial<HttpResponse> | Error;
interface Routes {
  user?: () => Answer;
  repos?: (url: URL) => Answer;
  pulls?: (repo: string, url: URL) => Answer;
  commits?: (repo: string, url: URL) => Answer;
}

const userBody = (uuid = ME, nickname: string | null = 'Example-User') =>
  JSON.stringify({ uuid: uuid.toUpperCase(), nickname, display_name: 'Example User', links: { html: { href: 'https://bitbucket.org/%7Bx%7D/' } } });
const repo = (name: string, updated_on = '2026-05-01T00:00:00Z') => ({ full_name: `example-workspace/${name}`, updated_on });
const commit = (date: string, uuid: string | null = ME) => ({ hash: randomBytes(4).toString('hex'), date, author: { raw: 'x', user: uuid === null ? null : { uuid } } });
const pull = (created_on: string, state = 'MERGED', uuid = ME) => ({ id: 1, state, created_on, author: { uuid } });

function fake(routes: Routes = {}): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(req) {
      sent.push(req);
      const u = req.url;
      let a: Answer;
      let m: RegExpExecArray | null;
      if (u.pathname === '/2.0/user') a = routes.user?.() ?? { headers: { 'x-oauth-scopes': SCOPES }, bodyText: userBody() };
      else if (u.pathname === '/2.0/repositories') a = routes.repos?.(u) ?? { bodyText: JSON.stringify({ values: [repo('alpha')] }) };
      else if ((m = /^\/2\.0\/repositories\/example-workspace\/([^/]+)\/pullrequests$/.exec(u.pathname)) !== null)
        a = routes.pulls?.(m[1]!, u) ?? { bodyText: JSON.stringify({ values: [] }) };
      else if ((m = /^\/2\.0\/repositories\/example-workspace\/([^/]+)\/commits$/.exec(u.pathname)) !== null)
        a = routes.commits?.(m[1]!, u) ?? { bodyText: JSON.stringify({ values: [] }) };
      else a = { status: 404, bodyText: '{}' };
      if (a instanceof Error) throw a;
      return { status: 200, headers: {}, bodyText: '{}', ...a };
    },
  };
}

const run = (http: HttpClient, over: Partial<OwnActivityRequest> = {}): Promise<OwnActivityResult> =>
  fetchOwnActivity({ http, token: TOKEN, allowedScopes: OWN_TOKEN_SCOPES, year: 2026, now: NOW, signal: new AbortController().signal, ...over });

function ok(r: OwnActivityResult) {
  if (r.kind !== 'ok') throw new Error(`expected ok, got ${r.kind}`);
  return r;
}

describe('identity helpers', () => {
  it('keys accounts by one canonical UUID form (lower case, braced)', () => {
    expect(canonicalAccountUuid(ME.toUpperCase())).toBe(ME);
    expect(canonicalAccountUuid(ME.slice(1, -1))).toBe(ME);
    expect(canonicalAccountUuid(` ${ME} `)).toBe(ME);
    for (const bad of ['', '12345', '{}', `${ME}x`, '{0f0e0d0c-0b0a-4908-8706-05040302010}', 'octocat', null, undefined]) expect(canonicalAccountUuid(bad), String(bad)).toBeNull();
  });

  it('shows a plain nickname lower-cased, else a short name from the UUID', () => {
    expect(displayLogin('Example-User', ME)).toBe('example-user');
    expect(displayLogin('has space', ME)).toBe('user-0f0e0d0c');
    expect(displayLogin(null, ME)).toBe('user-0f0e0d0c');
    expect(displayLogin('a'.repeat(40), ME)).toBe('user-0f0e0d0c');
  });

  it('signs in on bitbucket.org with the read-only permissions only', () => {
    expect(SIGN_IN_ENDPOINTS).toEqual({ authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize', tokenUrl: 'https://bitbucket.org/site/oauth2/access_token' });
    expect([...OWN_TOKEN_SCOPES].sort()).toEqual(['account', 'pullrequest', 'repository']);
  });
});

describe('fetchOwnActivity', () => {
  it('counts the user own commits and opened pull requests of the year, token only as a Bearer header', async () => {
    const http = fake({
      pulls: () => ({ bodyText: JSON.stringify({ values: [pull('2026-02-01T00:00:00Z'), pull('2026-03-01T00:00:00Z', 'OPEN'), pull('2026-03-02T00:00:00Z', 'MERGED', OTHER), pull('2025-12-31T23:00:00Z')] }) }),
      commits: () => ({
        bodyText: JSON.stringify({
          values: [commit('2026-06-01T00:00:00Z'), commit('2026-05-01T00:00:00Z', OTHER), commit('2026-01-02T00:00:00Z', ME.toUpperCase()), commit('2026-01-01T00:00:00Z', null), commit('2025-10-01T00:00:00Z')],
        }),
      }),
    });
    const r = ok(await run(http));
    expect(r.externalId).toBe(ME);
    expect(r.login).toBe('example-user');
    expect(r.profileUrl).toBe('https://bitbucket.org/%7Bx%7D/');
    expect(r.aggregate).toEqual({
      year: 2026,
      from: '2026-01-01T00:00:00.000Z',
      to: NOW.toISOString(),
      totals: { commits: 2, pullRequests: 2, repositoriesWithCommits: 1 },
      calendar: [
        { date: '2026-01-02', count: 1 },
        { date: '2026-06-01', count: 1 },
      ],
      repositories: [{ fullName: 'example-workspace/alpha', commits: 2 }],
      coverage: { partial: false, repositoriesRead: 1, repositoriesTotal: 1, requests: 4 },
    });
    expect(http.sent.every((s) => s.headers['authorization'] === `Bearer ${TOKEN}` && s.method === 'GET')).toBe(true);
    expect(http.sent.every((s) => !s.url.href.includes(TOKEN))).toBe(true);
    expect(http.sent[0]!.url.href).toBe('https://api.bitbucket.org/2.0/user');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('counts each commit on the UTC day of its date and in its repository: both add up to the commit total', async () => {
    const http = fake({
      repos: () => ({ bodyText: JSON.stringify({ values: [repo('alpha'), repo('beta'), repo('gamma')] }) }),
      commits: (r) => ({
        bodyText: JSON.stringify({
          values:
            r === 'alpha'
              ? [commit('2026-03-02T01:30:00+03:00'), commit('2026-03-01T12:00:00Z'), commit('2026-02-28T23:59:00Z', OTHER)]
              : r === 'beta'
                ? [commit('2026-04-10T08:00:00Z'), commit('2026-03-01T09:00:00Z'), commit('2026-01-05T09:00:00Z'), commit('2025-12-31T23:00:00Z')]
                : [commit('2026-02-01T00:00:00Z', null)],
        }),
      }),
    });
    const a = ok(await run(http)).aggregate;
    // 01:30 at +03:00 is 22:30 UTC the day before; another author, no linked account and last year are not counted.
    expect(a.calendar).toEqual([
      { date: '2026-01-05', count: 1 },
      { date: '2026-03-01', count: 3 },
      { date: '2026-04-10', count: 1 },
    ]);
    expect(a.repositories).toEqual([
      { fullName: 'example-workspace/beta', commits: 3 },
      { fullName: 'example-workspace/alpha', commits: 2 },
    ]);
    expect(a.totals).toMatchObject({ commits: 5, repositoriesWithCommits: 2 });
    expect(a.calendar.reduce((sum, d) => sum + d.count, 0)).toBe(a.totals.commits);
    expect(a.repositories.reduce((sum, r) => sum + r.commits, 0)).toBe(a.totals.commits);
    expect(a.repositories).toHaveLength(a.totals.repositoriesWithCommits);
  });

  it('asks for pull requests in all four states (OPEN, MERGED, DECLINED, SUPERSEDED), filtered by author and year', async () => {
    const http = fake({
      pulls: (_r, url) => {
        const states = url.searchParams.getAll('state');
        // Bitbucket lists only OPEN unless each state is named: answer per state as it would.
        return { bodyText: JSON.stringify({ values: states.map((s, i) => pull(`2026-0${i + 1}-10T00:00:00Z`, s)) }) };
      },
    });
    const r = ok(await run(http));
    const req = http.sent.find((s) => s.url.pathname.endsWith('/pullrequests'))!;
    expect(req.url.searchParams.getAll('state')).toEqual(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']);
    expect([...ALL_PULL_REQUEST_STATES]).toEqual(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']);
    expect(req.url.searchParams.get('q')).toBe(`author.uuid="${ME}" AND created_on>=2026-01-01T00:00:00.000Z AND created_on<${NOW.toISOString()}`);
    expect(r.aggregate.totals.pullRequests).toBe(4);
  });

  it('reads commits back to the 30-day margin before the year, and no further', async () => {
    const pages: string[] = [];
    const http = fake({
      commits: (_r, url) => {
        pages.push(url.searchParams.get('page') ?? '1');
        if (url.searchParams.get('page') === null)
          return { bodyText: JSON.stringify({ values: [commit('2026-01-05T00:00:00Z'), commit('2025-12-20T00:00:00Z')], next: 'https://api.bitbucket.org/2.0/repositories/example-workspace/alpha/commits?pagelen=100&page=2' }) };
        if (url.searchParams.get('page') === '2')
          // Inside the margin: a commit whose `date` is before the year may still be authored in it, so read on.
          return { bodyText: JSON.stringify({ values: [commit('2025-12-10T00:00:00Z')], next: 'https://api.bitbucket.org/2.0/repositories/example-workspace/alpha/commits?pagelen=100&page=3' }) };
        return { bodyText: JSON.stringify({ values: [commit('2025-11-01T00:00:00Z')], next: 'https://api.bitbucket.org/2.0/repositories/example-workspace/alpha/commits?pagelen=100&page=4' }) };
      },
    });
    const r = ok(await run(http));
    expect(pages).toEqual(['1', '2', '3']);
    expect(r.aggregate.totals.commits).toBe(1);
    expect(r.aggregate.coverage.partial).toBe(false);
  });

  it('a next link off the API origin or path is never followed: the repository counts as not read in full', async () => {
    const http = fake({ commits: () => ({ bodyText: JSON.stringify({ values: [commit('2026-03-01T00:00:00Z')], next: 'https://example.com/2.0/repositories/example-workspace/alpha/commits?page=2' }) }) });
    const r = ok(await run(http));
    // What was read is kept as a lower bound; the repository is not counted as read.
    expect(r.aggregate.totals.commits).toBe(1);
    expect(r.aggregate.coverage).toMatchObject({ partial: true, repositoriesRead: 0, repositoriesTotal: 1 });
    expect(http.sent.some((s) => s.url.origin !== 'https://api.bitbucket.org')).toBe(false);
  });

  it('reads only repositories updated since the year started, at most the repository cap (partial: N of M)', async () => {
    const names = Array.from({ length: LOOKUP_REPO_CAP + 5 }, (_, i) => `r${i}`);
    const http = fake({ repos: () => ({ bodyText: JSON.stringify({ values: [...names.map((n) => repo(n)), repo('old', '2025-12-31T00:00:00Z'), repo('older', '2024-01-01T00:00:00Z')] }) }) });
    const r = ok(await run(http));
    expect(r.aggregate.coverage).toMatchObject({ partial: true, repositoriesRead: LOOKUP_REPO_CAP, repositoriesTotal: LOOKUP_REPO_CAP + 5 });
    expect(http.sent.some((s) => s.url.pathname.includes('/old/'))).toBe(false);
    const repoListing = http.sent.find((s) => s.url.pathname === '/2.0/repositories')!;
    expect(Object.fromEntries(repoListing.url.searchParams)).toEqual({ role: 'member', sort: '-updated_on', pagelen: '100' });
  });

  it('stops at the request ceiling (default 200), shared over the repositories, with a partial report', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `r${i}`);
    const http = fake({
      repos: () => ({ bodyText: JSON.stringify({ values: names.map((n) => repo(n)) }) }),
      // Every commit page is in the year and links to the next: the walk can only end at the ceiling.
      commits: (r, url) => {
        const p = Number(url.searchParams.get('page') ?? '1');
        return { bodyText: JSON.stringify({ values: [commit('2026-04-01T00:00:00Z')], next: `https://api.bitbucket.org/2.0/repositories/example-workspace/${r}/commits?pagelen=100&page=${p + 1}` }) };
      },
    });
    const r = ok(await run(http, { repoCap: 10 }));
    expect(http.sent.length).toBeLessThanOrEqual(LOOKUP_REQUEST_CEILING);
    expect(http.sent.length).toBeGreaterThan(LOOKUP_REQUEST_CEILING - 20);
    expect(r.aggregate.coverage).toMatchObject({ partial: true, repositoriesRead: 0, repositoriesTotal: 10, requests: http.sent.length });
    // The ceiling is shared: every repository had its pull requests and some commits read, none used it all up.
    for (const n of names) expect(http.sent.filter((s) => s.url.pathname.endsWith(`/${n}/commits`)).length, n).toBeGreaterThan(10);
    expect(r.aggregate.totals.commits).toBe(http.sent.filter((s) => s.url.pathname.endsWith('/commits')).length);
  });

  it('a smaller ceiling cuts the report after the repositories it read in full', async () => {
    const http = fake({ repos: () => ({ bodyText: JSON.stringify({ values: ['a', 'b', 'c', 'd'].map((n) => repo(n)) }) }) });
    // user + list + 2 per repository: 6 requests read two repositories in full.
    const r = ok(await run(http, { requestCeiling: 6 }));
    expect(r.aggregate.coverage).toEqual({ partial: true, repositoriesRead: 2, repositoriesTotal: 4, requests: 6 });
    expect(http.sent).toHaveLength(6);
  });

  it('stops at the time budget with a partial report', async () => {
    let t = 0;
    const http = fake({ repos: () => ({ bodyText: JSON.stringify({ values: ['a', 'b', 'c'].map((n) => repo(n)) }) }) });
    const send = http.send.bind(http);
    http.send = async (req, signal) => {
      t += 1000;
      return send(req, signal);
    };
    const r = ok(await run(http, { timeBudgetMs: 4500, clock: () => t }));
    expect(r.aggregate.coverage).toMatchObject({ partial: true, repositoriesRead: 1, repositoriesTotal: 3 });
  });

  it('no repository updated in the year: an empty but complete report', async () => {
    const http = fake({ repos: () => ({ bodyText: JSON.stringify({ values: [repo('old', '2025-01-01T00:00:00Z')] }) }) });
    const r = ok(await run(http));
    expect(r.aggregate.coverage).toEqual({ partial: false, repositoriesRead: 0, repositoriesTotal: 0, requests: 2 });
    expect([r.aggregate.calendar, r.aggregate.repositories]).toEqual([[], []]);
  });

  it('a repository it may not read (403/404) is skipped and the report is partial', async () => {
    const http = fake({
      repos: () => ({ bodyText: JSON.stringify({ values: [repo('a'), repo('b')] }) }),
      pulls: (r) => (r === 'a' ? { status: 403, bodyText: '{}' } : { bodyText: JSON.stringify({ values: [pull('2026-02-01T00:00:00Z')] }) }),
    });
    const r = ok(await run(http));
    expect(r.aggregate.coverage).toMatchObject({ partial: true, repositoriesRead: 1, repositoriesTotal: 2 });
    expect(r.aggregate.totals.pullRequests).toBe(1);
  });

  describe('the scope check comes first', () => {
    it('refuses a token with any permission beyond account, repository and pullrequest, reading nothing else', async () => {
      for (const scopes of ['account repository pullrequest email', 'account repository:write', 'pullrequest:write', 'webhook account']) {
        const http = fake({ user: () => ({ headers: { 'x-oauth-scopes': scopes }, bodyText: userBody() }) });
        expect(await run(http), scopes).toEqual({ kind: 'unauthorized', reason: 'scoped' });
        expect(http.sent).toHaveLength(1);
      }
    });

    it('refuses a token whose scopes Bitbucket does not report (missing or empty header)', async () => {
      for (const headers of [{}, { 'x-oauth-scopes': '' }, { 'x-oauth-scopes': ' , ' }]) {
        const http = fake({ user: () => ({ headers, bodyText: userBody() }) });
        expect(await run(http)).toEqual({ kind: 'unauthorized', reason: 'scoped' });
        expect(http.sent).toHaveLength(1);
      }
    });

    it('accepts a subset of the permissions', async () => {
      ok(await run(fake({ user: () => ({ headers: { 'x-oauth-scopes': 'account,pullrequest' }, bodyText: userBody() }) })));
    });
  });

  describe('429 and failures', () => {
    it('429 with Retry-After (seconds or a date) anywhere keeps nothing', async () => {
      expect(await run(fake({ user: () => ({ status: 429, headers: { 'retry-after': '17' } }) }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 17 });
      expect(await run(fake({ commits: () => ({ status: 429, headers: { 'retry-after': new Date(NOW.getTime() + 90_000).toUTCString() } }) }))).toEqual({
        kind: 'rate_limited',
        retryAfterSeconds: 90,
      });
      expect(await run(fake({ pulls: () => ({ status: 429, headers: { 'retry-after': '99999' } }) }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 3600 });
    });

    it('429 without Retry-After (Bitbucket plain text) waits 60 seconds', async () => {
      const plain = () => ({ status: 429, headers: { 'content-type': 'text/plain' }, bodyText: 'Rate limit for this resource has been exceeded' });
      expect(await run(fake({ repos: plain }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
      expect(await run(fake({ commits: plain }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
    });

    it('maps 401, 5xx, network errors and unparsable answers', async () => {
      expect(await run(fake({ user: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized', reason: 'refused' });
      expect(await run(fake({ commits: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized', reason: 'refused' });
      expect(await run(fake({ repos: () => ({ status: 502 }) }))).toEqual({ kind: 'unavailable' });
      expect(await run(fake({ pulls: () => new Error('socket hang up') }))).toEqual({ kind: 'unavailable' });
      expect(await run(fake({ user: () => ({ headers: { 'x-oauth-scopes': SCOPES }, bodyText: '<html>' }) }))).toEqual({ kind: 'unavailable' });
      expect(await run(fake({ user: () => ({ headers: { 'x-oauth-scopes': SCOPES }, bodyText: JSON.stringify({ uuid: 'not-a-uuid' }) }) }))).toEqual({ kind: 'unavailable' });
      expect(await run(fake({ repos: () => ({ bodyText: '{"values": 3}' }) }))).toEqual({ kind: 'unavailable' });
    });

    it('rethrows when the caller aborts', async () => {
      const ctl = new AbortController();
      const http = fake({
        user: () => {
          ctl.abort();
          return new Error('aborted');
        },
      });
      await expect(run(http, { signal: ctl.signal })).rejects.toThrow();
    });

    it('refuses a year out of range', async () => {
      await expect(run(fake(), { year: 2007 })).rejects.toThrow(RangeError);
      await expect(run(fake(), { year: 2027 })).rejects.toThrow(RangeError);
    });
  });

  describe('through the real transport (MSW)', () => {
    const seen: Request[] = [];
    const server = setupServer(
      mswHttp.get('https://api.bitbucket.org/2.0/user', ({ request }) => {
        seen.push(request);
        return MswResponse.json(JSON.parse(userBody()), { headers: { 'X-OAuth-Scopes': SCOPES } });
      }),
      mswHttp.get('https://api.bitbucket.org/2.0/repositories', () => MswResponse.json({ values: [repo('alpha')] })),
      mswHttp.get('https://api.bitbucket.org/2.0/repositories/example-workspace/alpha/pullrequests', ({ request }) => {
        const states = new URL(request.url).searchParams.getAll('state');
        return MswResponse.json({ values: states.map((s) => pull('2026-02-01T00:00:00Z', s)) });
      }),
      mswHttp.get('https://api.bitbucket.org/2.0/repositories/example-workspace/alpha/commits', () =>
        // Bitbucket's 429: plain text, no Retry-After.
        new MswResponse('Rate limit for this resource has been exceeded', { status: 429, headers: { 'content-type': 'text/plain' } }),
      ),
      mswHttp.all('*', () => MswResponse.error()),
    );
    beforeAll(() => server.listen());
    afterAll(() => server.close());
    const transport = createFetchHttpClient({ clock: createFakeClock(), userAgent: 'odw-test', maxRetries: 0 });

    it('reads the lowercase scopes header and maps the plain-text 429 to a 60 s wait', async () => {
      expect(await run(transport)).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
      expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    });
  });
});

describe('fetchSignInProfile and fetchLoginById', () => {
  const signal = new AbortController().signal;

  it('the sign-in reads only /2.0/user after the scope check and keys the account by its canonical UUID', async () => {
    const http = fake();
    expect(await fetchSignInProfile({ http, token: TOKEN, allowedScopes: OWN_TOKEN_SCOPES, now: NOW, signal })).toEqual({
      kind: 'ok',
      uuid: ME,
      login: 'example-user',
      profileUrl: 'https://bitbucket.org/%7Bx%7D/',
    });
    expect(http.sent.map((s) => s.url.pathname)).toEqual(['/2.0/user']);
    const wide = fake({ user: () => ({ headers: { 'x-oauth-scopes': `${SCOPES}, email` }, bodyText: userBody() }) });
    expect(await fetchSignInProfile({ http: wide, token: TOKEN, allowedScopes: OWN_TOKEN_SCOPES, now: NOW, signal })).toEqual({ kind: 'unauthorized', reason: 'scoped' });
  });

  it('resolves the current login of the token own UUID only', async () => {
    const byId = (http: HttpClient, externalId = ME) => fetchLoginById({ http, token: TOKEN, externalId, now: NOW, signal });
    expect(await byId(fake({ user: () => ({ headers: { 'x-oauth-scopes': SCOPES }, bodyText: userBody(ME, 'Renamed') }) }))).toEqual({ kind: 'ok', login: 'renamed' });
    expect(await byId(fake({ user: () => ({ headers: { 'x-oauth-scopes': SCOPES }, bodyText: userBody(OTHER) }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ user: () => ({ status: 401 }) }))).toEqual({ kind: 'unauthorized' });
    expect(await byId(fake({ user: () => ({ status: 429 }) }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 60 });
    expect(await byId(fake({ user: () => new Error('x') }))).toEqual({ kind: 'unavailable' });
    await expect(byId(fake(), '1234')).rejects.toThrow(TypeError);
    await expect(byId(fake(), ME.toUpperCase())).rejects.toThrow(TypeError);
  });
});
