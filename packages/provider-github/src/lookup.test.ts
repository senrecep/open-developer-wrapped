// Public lookup fetcher: one bounded GraphQL request, the login passed only as a variable, private repositories dropped,
// every failure mapped to a result kind (never a thrown provider error), and the token only in the request header.
import { randomBytes } from 'node:crypto';
import { createFetchHttpClient, type HttpClient, type HttpRequest, type HttpResponse } from '@odw/provider-sdk';
import { createFakeClock } from '@odw/provider-sdk/testkit';
import { http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalLogin, fetchLoginById, fetchPublicContributions, grantedScopes, lookupRange, OWN_TOKEN_SCOPES, publicProfileUrl } from './lookup.js';

const TOKEN = ['synthetic', randomBytes(12).toString('hex')].join('-');
const NOW = new Date('2026-06-15T10:00:00.000Z');

function fake(res: Partial<HttpResponse> | Error): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(req) {
      sent.push(req);
      if (res instanceof Error) throw res;
      return { status: 200, headers: {}, bodyText: '{}', ...res };
    },
  };
}

function userBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      rateLimit: { limit: 5000, remaining: 4900, resetAt: '2026-06-15T11:00:00Z' },
      repositoryOwner: {
        __typename: 'User',
        databaseId: 583231,
        login: 'octocat',
        contributionsCollection: {
          hasAnyRestrictedContributions: true,
          restrictedContributionsCount: 7,
          totalCommitContributions: 120,
          totalIssueContributions: 4,
          totalPullRequestContributions: 9,
          totalPullRequestReviewContributions: 3,
          totalRepositoriesWithContributedCommits: 30,
          contributionCalendar: {
            totalContributions: 143,
            weeks: [
              { contributionDays: [{ date: '2025-12-31', contributionCount: 5 }, { date: '2026-01-01', contributionCount: 2 }] },
              { contributionDays: [{ date: '2026-06-15', contributionCount: 1 }, { date: '2026-06-16', contributionCount: 0 }] },
            ],
          },
          commitContributionsByRepository: [
            { repository: { nameWithOwner: 'example-org/secret', isPrivate: true, primaryLanguage: { name: 'Go' } }, contributions: { totalCount: 90 } },
            { repository: { nameWithOwner: 'octocat/hello-world', isPrivate: false, primaryLanguage: { name: 'TypeScript' } }, contributions: { totalCount: 20 } },
            { repository: { nameWithOwner: 'example-org/docs', isPrivate: false, primaryLanguage: null }, contributions: { totalCount: 10 } },
          ],
        },
        ...over,
      },
    },
  });
}

const run = (http: HttpClient, login = 'octocat', year = 2026) =>
  fetchPublicContributions({ http, token: TOKEN, login, year, now: NOW, signal: new AbortController().signal });

describe('canonicalLogin', () => {
  it('accepts valid logins case-insensitively and lower-cases them', () => {
    expect(canonicalLogin('OctoCat')).toBe('octocat');
    expect(canonicalLogin('a')).toBe('a');
    expect(canonicalLogin('example-org')).toBe('example-org');
    expect(canonicalLogin('a'.repeat(39))).toBe('a'.repeat(39));
  });

  it('rejects anything else', () => {
    for (const bad of ['', '-octocat', 'octocat-', 'a'.repeat(40), 'octo_cat', 'octo cat', '../x', 'octocat\n', 'ö', '%2e']) {
      expect(canonicalLogin(bad), bad).toBeNull();
    }
  });

  it('builds the profile URL only from a valid login', () => {
    expect(publicProfileUrl('OctoCat')).toBe('https://github.com/octocat');
    expect(() => publicProfileUrl('a/b')).toThrow(TypeError);
  });
});

describe('fetchPublicContributions', () => {
  it('sends one POST with the login as a variable and the token only in the authorization header', async () => {
    const http = fake({ bodyText: userBody() });
    await run(http);
    expect(http.sent).toHaveLength(1);
    const req = http.sent[0] as HttpRequest;
    expect(req.method).toBe('POST');
    expect(req.url.href).toBe('https://api.github.com/graphql');
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(req.body ?? '') as { query: string; variables: Record<string, string> };
    expect(body.variables).toEqual({ login: 'octocat', from: '2026-01-01T00:00:00.000Z', to: NOW.toISOString() });
    expect(body.query).not.toContain('octocat');
    expect(body.query).not.toContain('viewer');
  });

  it('maps a user to the aggregate: in-range calendar, provider totals, public repositories only', async () => {
    const r = await run(fake({ bodyText: userBody() }));
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.externalId).toBe('583231');
    expect(r.budget).toEqual({ limit: 5000, remaining: 4900, resetAt: '2026-06-15T11:00:00.000Z' });
    expect(r.aggregate.calendar).toEqual([
      { date: '2026-01-01', count: 2 },
      { date: '2026-06-15', count: 1 },
    ]);
    expect(r.aggregate.totals).toEqual({ contributions: 143, commits: 120, pullRequests: 9, reviews: 3, issues: 4, restricted: 7, repositoriesWithCommits: 30 });
    expect(r.aggregate.topRepositories).toEqual([
      { nameWithOwner: 'octocat/hello-world', commits: 20, language: 'TypeScript' },
      { nameWithOwner: 'example-org/docs', commits: 10, language: null },
    ]);
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(r.aggregate.repositoriesTruncated).toBe(true);
  });

  it('reads a past year up to the end of that year', async () => {
    expect(lookupRange(2024, NOW)).toEqual({ from: '2024-01-01T00:00:00.000Z', to: '2025-01-01T00:00:00.000Z' });
  });

  it('maps no account, an organization, a refused token, rate limits and failures', async () => {
    expect((await run(fake({ bodyText: JSON.stringify({ data: { repositoryOwner: null }, errors: [{ type: 'NOT_FOUND' }] }) }))).kind).toBe('not_found');
    expect((await run(fake({ bodyText: JSON.stringify({ data: { repositoryOwner: { __typename: 'Organization' } } }) }))).kind).toBe('organization');
    expect(await run(fake({ status: 401, bodyText: '{}' }))).toEqual({ kind: 'unauthorized', reason: 'refused' });
    expect(await run(fake({ status: 403, headers: { 'retry-after': '120' } }))).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 120 });
    expect(await run(fake({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW.getTime() / 1000 + 30) } }))).toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 30,
    });
    expect((await run(fake({ status: 429 }))).kind).toBe('rate_limited');
    expect((await run(fake({ bodyText: JSON.stringify({ data: null, errors: [{ type: 'RATE_LIMITED' }] }) }))).kind).toBe('rate_limited');
    expect((await run(fake({ status: 502 }))).kind).toBe('unavailable');
    expect((await run(fake({ status: 403 }))).kind).toBe('unavailable');
    expect((await run(fake({ status: 302, headers: { location: 'https://example.test' } }))).kind).toBe('unavailable');
    expect((await run(fake({ bodyText: 'not json' }))).kind).toBe('unavailable');
    expect((await run(fake({ bodyText: JSON.stringify({ data: { repositoryOwner: null }, errors: [{ type: 'INTERNAL' }] }) }))).kind).toBe('unavailable');
    expect((await run(fake(new Error('network down')))).kind).toBe('unavailable');
    // A response for another account is not trusted.
    expect((await run(fake({ bodyText: userBody({ login: 'someone-else' }) }))).kind).toBe('unavailable');
  });

  it('refuses a non-canonical login or a year out of range before sending anything', async () => {
    const http = fake({ bodyText: userBody() });
    await expect(run(http, 'OctoCat')).rejects.toThrow(TypeError);
    await expect(run(http, 'octocat', 2007)).rejects.toThrow(RangeError);
    await expect(run(http, 'octocat', 2027)).rejects.toThrow(RangeError);
    expect(http.sent).toHaveLength(0);
  });

  it('rethrows when the caller aborts', async () => {
    const ctl = new AbortController();
    const http: HttpClient = {
      send: async () => {
        ctl.abort();
        throw new Error('aborted');
      },
    };
    await expect(fetchPublicContributions({ http, token: TOKEN, login: 'octocat', year: 2026, now: NOW, signal: ctl.signal })).rejects.toThrow();
  });
});

describe('token scopes', () => {
  it('reads the x-oauth-scopes header: absent or empty means none', () => {
    const res = (headers: Record<string, string>): HttpResponse => ({ status: 200, headers, bodyText: '' });
    expect(grantedScopes(res({}))).toEqual([]);
    expect(grantedScopes(res({ 'x-oauth-scopes': '' }))).toEqual([]);
    expect(grantedScopes(res({ 'x-oauth-scopes': ' , ' }))).toEqual([]);
    expect(grantedScopes(res({ 'x-oauth-scopes': 'repo, read:org' }))).toEqual(['repo', 'read:org']);
  });

  it('discards the answer of a token with scopes, whatever the status', async () => {
    expect(await run(fake({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: userBody() }))).toEqual({ kind: 'unauthorized', reason: 'scoped' });
    expect(await run(fake({ status: 429, headers: { 'x-oauth-scopes': 'repo' } }))).toEqual({ kind: 'unauthorized', reason: 'scoped' });
  });

  it('accepts exactly the own-token scope when asked, and still refuses any wider scope', async () => {
    const own = (http: HttpClient) =>
      fetchPublicContributions({ http, token: TOKEN, login: 'octocat', year: 2026, now: NOW, signal: new AbortController().signal, allowedScopes: OWN_TOKEN_SCOPES });
    const ok = await own(fake({ headers: { 'x-oauth-scopes': 'read:user' }, bodyText: userBody() }));
    expect(ok.kind).toBe('ok');
    // The private-repository filter still applies to an own token.
    expect(ok.kind === 'ok' && ok.aggregate.topRepositories.map((r) => r.nameWithOwner)).not.toContain('example-org/secret');
    expect(await own(fake({ headers: { 'x-oauth-scopes': 'read:user, repo' }, bodyText: userBody() }))).toEqual({ kind: 'unauthorized', reason: 'scoped' });
    expect(await own(fake({ headers: { 'x-oauth-scopes': 'user' }, bodyText: userBody() }))).toEqual({ kind: 'unauthorized', reason: 'scoped' });
  });

  describe('through the real transport (MSW)', () => {
    let scopes: string | null = null;
    const server = setupServer(
      mswHttp.post('https://api.github.com/graphql', () =>
        MswResponse.text(userBody(), { headers: { 'content-type': 'application/json', ...(scopes === null ? {} : { 'X-OAuth-Scopes': scopes }) } }),
      ),
      mswHttp.all('*', () => MswResponse.error()),
    );
    beforeAll(() => server.listen());
    afterAll(() => server.close());
    const transport = createFetchHttpClient({ clock: createFakeClock(), userAgent: 'odw-test', maxRetries: 0 });

    it('refuses a scoped token and accepts an absent or empty header', async () => {
      scopes = 'repo, read:org';
      expect(await run(transport)).toEqual({ kind: 'unauthorized', reason: 'scoped' });
      scopes = '';
      expect((await run(transport)).kind).toBe('ok');
      scopes = null;
      expect((await run(transport)).kind).toBe('ok');
    });
  });
});

describe('fetchLoginById', () => {
  const byId = (http: HttpClient, externalId = '583231') => fetchLoginById({ http, token: TOKEN, externalId, now: NOW, signal: new AbortController().signal, allowedScopes: OWN_TOKEN_SCOPES });

  it('sends one GET by numeric id with the token only in the authorization header and returns the canonical login', async () => {
    const http = fake({ status: 200, headers: { 'x-oauth-scopes': 'read:user' }, bodyText: JSON.stringify({ login: 'Octocat-Renamed', id: 583231, type: 'User' }) });
    expect(await byId(http)).toEqual({ kind: 'ok', login: 'octocat-renamed' });
    expect(http.sent).toHaveLength(1);
    expect(http.sent[0]!.method).toBe('GET');
    expect(String(http.sent[0]!.url)).toBe('https://api.github.com/user/583231');
    expect(http.sent[0]!.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(http.sent[0]!.body).toBeUndefined();
  });

  it('maps another id, an organization, 404, a wider scope, 401, rate limits and failures', async () => {
    expect(await byId(fake({ status: 200, bodyText: JSON.stringify({ login: 'someone', id: 1, type: 'User' }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ status: 200, bodyText: JSON.stringify({ login: 'example-org', id: 583231, type: 'Organization' }) }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ status: 404, bodyText: '{}' }))).toEqual({ kind: 'not_found' });
    expect(await byId(fake({ status: 200, headers: { 'x-oauth-scopes': 'read:user, repo' }, bodyText: JSON.stringify({ login: 'octocat', id: 583231, type: 'User' }) }))).toEqual({ kind: 'unauthorized' });
    expect(await byId(fake({ status: 401, bodyText: '{}' }))).toEqual({ kind: 'unauthorized' });
    expect(await byId(fake({ status: 429, headers: { 'retry-after': '30' }, bodyText: '{}' }))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 30 });
    expect(await byId(fake({ status: 502, bodyText: '' }))).toEqual({ kind: 'unavailable' });
    expect(await byId(fake({ status: 200, bodyText: 'not json' }))).toEqual({ kind: 'unavailable' });
    expect(await byId(fake(new Error('reset')))).toEqual({ kind: 'unavailable' });
    await expect(byId(fake({ status: 200, bodyText: '{}' }), '12 OR 1')).rejects.toThrow(TypeError);
  });
});
