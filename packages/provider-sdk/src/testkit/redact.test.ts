import { describe, expect, it } from 'vitest';
import type { FixtureExchange } from './exchange.js';
import { createRedactionContext, redactExchange } from './redact.js';

// Token-shaped strings are assembled at runtime so no secret-looking literal lives in the repository.
const PAT = 'gh' + 'p_' + 'x'.repeat(36);
const OAUTH = 'gh' + 'o_' + 'y'.repeat(36);
const FINE_GRAINED = 'git' + 'hub_pat_' + 'z'.repeat(30);
const GL_PAT = 'glp' + 'at-' + 'w'.repeat(20);
const ATL = 'ATA' + 'TT' + 'v'.repeat(24);

// Synthetic "original" identities that redaction must remove.
const LOGIN = 'orig-login-a';
const OTHER_LOGIN = 'orig-login-b';
const REPO = 'secret-project';
const EMAIL = 'person.a@corp-mail.test';
const PERSON = 'Original Person';
const NODE_ID = 'MDQ6VXNlcjU4MzIzMQ==';

function userExchange(): FixtureExchange {
  return {
    request: { method: 'GET', url: `https://api.example.com/repos/${LOGIN}/${REPO}?access_token=${PAT}&per_page=2` },
    response: {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        Authorization: `token ${PAT}`,
        'set-cookie': 'session=abc',
        cookie: 'a=b',
        'x-github-request-id': 'AAAA:BBBB',
        'x-request-id': 'req-1',
        'cf-ray': 'ray-1',
        link: `<https://api.example.com/repos/${LOGIN}/${REPO}/commits?page=2&author=${LOGIN}>; rel="next"`,
        'x-ratelimit-remaining': '4999',
        'x-note': `contact ${EMAIL}`,
      },
      body: {
        id: 583231,
        node_id: NODE_ID,
        name: REPO,
        full_name: `${LOGIN}/${REPO}`,
        description: 'internal tool for the payroll team',
        html_url: `https://web.corp-host.test/${LOGIN}/${REPO}#readme`,
        url: `https://api.example.com/repos/${LOGIN}/${REPO}`,
        owner: {
          login: LOGIN,
          id: 1001,
          name: PERSON,
          email: EMAIL,
          avatar_url: `https://avatars.corp-host.test/u/1001?v=4`,
        },
        private: true,
        stargazers_count: 7,
        default_branch: 'main',
        sha: 'a'.repeat(40),
        token_echo: `leaked ${OAUTH} ${FINE_GRAINED} ${GL_PAT} ${ATL}`,
      },
    },
  };
}

describe('redactExchange', () => {
  it('replaces identities, ids, urls, free text and tokens', () => {
    const ctx = createRedactionContext();
    const out = redactExchange(userExchange(), ctx);
    const body = out.response.body as Record<string, unknown>;
    const owner = body['owner'] as Record<string, unknown>;

    expect(body['id']).toBe(10001);
    expect(owner['id']).toBe(10002);
    expect(body['node_id']).toBe('NODE_1');
    expect(body['name']).toBe('repo-1');
    expect(body['full_name']).toBe('octocat-1/repo-1');
    expect(owner['login']).toBe('octocat-1');
    expect(owner['name']).toBe('User 1');
    expect(owner['email']).toBe('user1@example.invalid');
    expect(owner['avatar_url']).toBe('https://avatars.example.com/u/1');
    expect(body['description']).toBe('lorem ipsum dolor sit amet');
    expect(body['html_url']).toBe('https://example.com/octocat-1/repo-1');
    expect(body['url']).toBe('https://api.example.com/repos/octocat-1/repo-1');
    expect(body['private']).toBe(true);
    expect(body['stargazers_count']).toBe(7);
    expect(body['default_branch']).toBe('main');
    expect(body['sha']).toBe('a'.repeat(40));
    expect(body['token_echo']).toBe('leaked [REDACTED] [REDACTED] [REDACTED] [REDACTED]');

    expect(out.request.method).toBe('GET');
    const reqUrl = new URL(out.request.url);
    expect(reqUrl.origin).toBe('https://api.example.com');
    expect(reqUrl.pathname).toBe('/repos/octocat-1/repo-1');
    expect(reqUrl.searchParams.get('access_token')).toBe('[REDACTED]');
    expect(reqUrl.searchParams.get('per_page')).toBe('2');
  });

  it('drops credential and request-id headers, lowercases names and scrubs Link and other values', () => {
    const out = redactExchange(userExchange(), createRedactionContext());
    expect(out.response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      link: '<https://api.example.com/repos/octocat-1/repo-1/commits?page=2&author=octocat-1>; rel="next"',
      'x-ratelimit-remaining': '4999',
      'x-note': 'contact user1@example.invalid',
    });
  });

  it('leaves no original identity or token anywhere in the output', () => {
    const out = JSON.stringify(redactExchange(userExchange(), createRedactionContext()));
    for (const original of [PAT, OAUTH, FINE_GRAINED, GL_PAT, ATL, LOGIN, REPO, EMAIL, PERSON, NODE_ID, 'corp-host', '583231', 'payroll']) {
      expect(out).not.toContain(original);
    }
  });

  it('is consistent across exchanges of one context and independent across contexts', () => {
    const ctx = createRedactionContext();
    redactExchange(userExchange(), ctx);
    const second = redactExchange(
      {
        request: { method: 'GET', url: `https://api.example.com/users/${OTHER_LOGIN}` },
        response: {
          status: 200,
          body: [
            { login: OTHER_LOGIN, id: 2002 },
            { login: LOGIN.toUpperCase(), id: 1001 },
          ],
        },
      },
      ctx,
    );
    expect(second.request.url).toBe('https://api.example.com/users/octocat-2');
    expect(second.response.body).toEqual([
      { login: 'octocat-2', id: 10003 },
      { login: 'octocat-1', id: 10002 },
    ]);
    expect(ctx.logins.size).toBe(2);

    const fresh = redactExchange(
      { request: { method: 'GET', url: 'https://api.example.com/user' }, response: { status: 200, body: { login: OTHER_LOGIN } } },
      createRedactionContext(),
    );
    expect(fresh.response.body).toEqual({ login: 'octocat-1' });
  });

  it('keeps example.com and example.invalid emails', () => {
    const out = redactExchange(
      {
        request: { method: 'GET', url: 'https://api.example.com/user' },
        response: { status: 200, body: { email: 'octocat@example.com', other: 'user9@example.invalid' } },
      },
      createRedactionContext(),
    );
    expect(out.response.body).toEqual({ email: 'octocat@example.com', other: 'user9@example.invalid' });
  });

  it('redacts commit messages by length class, keeping the conventional type and trailer keys', () => {
    const message = [
      'feat(core)!: add the billing export for a big customer',
      'This body explains the internal reasoning in some detail.',
      `Co-authored-by: ${PERSON} <${EMAIL}>\nReviewed-by: someone internal`,
    ].join('\n\n');
    const out = redactExchange(
      {
        request: { method: 'GET', url: 'https://api.example.com/commits' },
        response: {
          status: 200,
          body: [
            { commit: { message } },
            { commit: { message: 'fix typo' } },
            { commit: { message: 'x'.repeat(80) } },
            { commit: { message: '' } },
          ],
        },
      },
      createRedactionContext(),
    );
    const messages = (out.response.body as Array<{ commit: { message: string } }>).map((c) => c.commit.message);
    expect(messages[0]).toBe(
      'feat!: lorem ipsum dolor sit amet\n\nlorem ipsum dolor sit amet\n\nCo-authored-by: Redacted <user1@example.invalid>\nReviewed-by: redacted',
    );
    expect(messages[1]).toBe('lorem ipsum');
    expect(messages[2]?.startsWith('lorem ipsum dolor sit amet consectetur')).toBe(true);
    expect(messages[3]).toBe('');
  });

  it('only renames person names inside person objects', () => {
    const out = redactExchange(
      {
        request: { method: 'GET', url: 'https://api.example.com/branches' },
        response: {
          status: 200,
          body: {
            branch: { name: 'release-1' },
            label: { name: 'bug' },
            author: { name: PERSON, email: EMAIL },
            committer: { name: PERSON, username: OTHER_LOGIN },
          },
        },
      },
      createRedactionContext(),
    );
    expect(out.response.body).toEqual({
      branch: { name: 'release-1' },
      label: { name: 'bug' },
      author: { name: 'User 1', email: 'user1@example.invalid' },
      committer: { name: 'User 1', username: 'octocat-1' },
    });
  });

  it('redacts GraphQL variables and keeps the document id', () => {
    const ctx = createRedactionContext();
    const out = redactExchange(
      {
        request: {
          method: 'POST',
          url: 'https://api.example.com/graphql',
          graphql: { documentId: 'RepoCommits', variables: { owner: LOGIN, name: REPO, first: 50, after: null } },
        },
        response: {
          status: 200,
          body: { data: { repository: { nameWithOwner: `${LOGIN}/${REPO}`, id: NODE_ID, databaseId: 583231 } } },
        },
      },
      ctx,
    );
    expect(out.request.graphql).toEqual({ documentId: 'RepoCommits', variables: { owner: 'octocat-1', name: 'repo-1', first: 50, after: null } });
    expect(out.response.body).toEqual({ data: { repository: { nameWithOwner: 'octocat-1/repo-1', id: 'NODE_1', databaseId: 10001 } } });

    const noVars = redactExchange(
      { request: { method: 'POST', url: 'https://api.example.com/graphql', graphql: { documentId: 'Viewer' } }, response: { status: 200 } },
      ctx,
    );
    expect(noVars.request).toEqual({ method: 'POST', url: 'https://api.example.com/graphql', graphql: { documentId: 'Viewer' } });
    expect(noVars.response).toEqual({ status: 200 });
  });

  it('scrubs raw request and response text, and strips URL credentials and fragments', () => {
    const ctx = createRedactionContext();
    redactExchange(userExchange(), ctx);
    const out = redactExchange(
      {
        request: {
          method: 'POST',
          url: `https://${LOGIN}:pw@api.example.com/login/oauth/access_token#frag`,
          bodyText: `client_id=abc&code=${OAUTH}&login=${LOGIN}`,
        },
        response: { status: 200, headers: { 'content-type': 'text/plain' }, bodyText: `owner ${LOGIN}/${REPO} mailed ${EMAIL}` },
      },
      ctx,
    );
    expect(out.request.url).toBe('https://api.example.com/login/oauth/access_token');
    expect(out.request.bodyText).toBe('client_id=abc&code=[REDACTED]&login=octocat-1');
    expect(out.response.bodyText).toBe('owner octocat-1/repo-1 mailed user1@example.invalid');
  });

  it('maps numeric path segments of known ids and email path segments', () => {
    const ctx = createRedactionContext();
    redactExchange(userExchange(), ctx);
    const out = redactExchange(
      {
        request: { method: 'GET', url: `https://api.example.com/repositories/583231/commits/${encodeURIComponent(EMAIL)}` },
        response: { status: 404 },
      },
      ctx,
    );
    expect(out.request.url).toBe(`https://api.example.com/repositories/10001/commits/${encodeURIComponent('user1@example.invalid')}`);
  });

  it('does not mutate its input', () => {
    const ex = userExchange();
    const before = JSON.stringify(ex);
    redactExchange(ex, createRedactionContext());
    expect(JSON.stringify(ex)).toBe(before);
  });
});
