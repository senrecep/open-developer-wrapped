// Fake Bitbucket Cloud client for the own-token lane and the sign-in profile read (P4): `GET /2.0/user` (by the
// Bearer token), `GET /2.0/repositories?role=member`, and per repository `pullrequests` (filtered by the `state`
// params sent) and `commits`. No network. Fixture accounts: `example-user` in workspace `example-workspace`; tokens
// map to accounts, and an unknown token answers 401.
import type { HttpClient, HttpRequest, HttpResponse } from '@odw/provider-sdk';

export const BB_EXAMPLE_UUID = '{0f0e0d0c-0b0a-4908-8706-050403020100}';
export const BB_OTHER_UUID = '{11111111-2222-4333-8444-555555555555}';
export const BB_SCOPES_HEADER = 'pullrequest, repository, account';

export interface FakeBitbucketAccount {
  uuid: string;
  nickname: string;
  /** The `x-oauth-scopes` header Bitbucket answers with; null leaves it out. */
  scopes: string | null;
}

export type BitbucketAnswer = Partial<HttpResponse> | Error | Promise<Partial<HttpResponse>>;

export interface FakeBitbucketHttp extends HttpClient {
  sent: HttpRequest[];
  paths(): string[];
  /** The account behind `token`. */
  account(token: string, a: FakeBitbucketAccount): void;
  /** Repositories (`example-workspace/<name>`) the token's user is a member of, newest update first. */
  repos(names: readonly string[]): void;
  /** An answer for every later request it returns non-null for (429, 5xx, a held promise); null: answer normally. */
  override(a: ((req: HttpRequest) => BitbucketAnswer | null) | null): void;
}

const json = (v: unknown) => JSON.stringify(v);

export function fakeBitbucketHttp(): FakeBitbucketHttp {
  const sent: HttpRequest[] = [];
  const accounts = new Map<string, FakeBitbucketAccount>();
  let repos: readonly string[] = ['alpha', 'beta'];
  let over: ((req: HttpRequest) => BitbucketAnswer | null) | null = null;
  const answer = (req: HttpRequest): BitbucketAnswer => {
    const forced = over?.(req) ?? null;
    if (forced !== null) return forced;
    const token = /^Bearer (.+)$/.exec(req.headers['authorization'] ?? '')?.[1];
    const who = token === undefined ? undefined : accounts.get(token);
    if (who === undefined) return { status: 401, bodyText: '{}' };
    const p = req.url.pathname;
    if (p === '/2.0/user') {
      return {
        headers: who.scopes === null ? {} : { 'x-oauth-scopes': who.scopes },
        bodyText: json({ uuid: who.uuid, nickname: who.nickname, display_name: 'Example User', links: { html: { href: `https://bitbucket.org/${encodeURIComponent(who.uuid)}/` } } }),
      };
    }
    if (p === '/2.0/repositories') return { bodyText: json({ values: repos.map((n) => ({ full_name: `example-workspace/${n}`, updated_on: '2026-05-01T00:00:00Z' })) }) };
    const m = /^\/2\.0\/repositories\/example-workspace\/([^/]+)\/(pullrequests|commits)$/.exec(p);
    if (m === null) return { status: 404, bodyText: '{}' };
    if (m[2] === 'pullrequests') {
      // One pull request in each state per repository; Bitbucket lists only the states asked for (OPEN by default).
      const states = req.url.searchParams.getAll('state');
      const asked = states.length === 0 ? ['OPEN'] : states;
      const values = ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'].filter((s) => asked.includes(s)).map((state, i) => ({ id: i + 1, state, created_on: '2026-03-02T10:00:00Z', author: { uuid: who.uuid } }));
      return { bodyText: json({ values }) };
    }
    return {
      bodyText: json({
        values: [
          { hash: 'a1', date: '2026-03-03T10:00:00Z', author: { raw: 'x', user: { uuid: who.uuid } } },
          { hash: 'a2', date: '2026-03-02T10:00:00Z', author: { raw: 'x', user: { uuid: who.uuid } } },
          { hash: 'a3', date: '2026-03-01T10:00:00Z', author: { raw: 'x', user: null } },
          { hash: 'a4', date: '2025-10-01T10:00:00Z', author: { raw: 'x', user: { uuid: who.uuid } } },
        ],
      }),
    };
  };
  return {
    sent,
    paths: () => sent.map((r) => `${r.method} ${r.url.pathname}`),
    account(token, a) {
      accounts.set(token, a);
    },
    repos(names) {
      repos = names;
    },
    override(a) {
      over = a;
    },
    async send(req) {
      sent.push(req);
      const a = await answer(req);
      if (a instanceof Error) throw a;
      return { status: 200, headers: {}, bodyText: '{}', ...a };
    },
  };
}
