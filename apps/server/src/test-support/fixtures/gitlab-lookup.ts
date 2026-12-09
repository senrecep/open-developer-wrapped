// Fake gitlab.com client for the public lookup's GitLab lane: `GET /api/v4/users?username=`, `GET /users/:id/events`
// (page-number pagination), `GET /users/:id` and `GET /oauth/token/info`. No network. Fixture accounts are `octocat`
// (a user) only; any other username is unknown unless a test says otherwise.
import type { HttpClient, HttpRequest, HttpResponse } from '@odw/provider-sdk';

export const GITLAB_OCTOCAT_ID = '583231';

export type GitlabAnswer = Partial<HttpResponse> | Error | Promise<Partial<HttpResponse>>;

export interface GitlabRoutes {
  /** `GET /api/v4/users?username=` (lower-cased username). */
  users(username: string): GitlabAnswer;
  /** `GET /api/v4/users/:id/events` for one page. */
  events(page: number, url: URL): GitlabAnswer;
  /** `GET /api/v4/users/:id`. */
  byId(id: string): GitlabAnswer;
  /** `GET /oauth/token/info`. */
  tokenInfo(): GitlabAnswer;
}

export interface FakeGitlabHttp extends HttpClient {
  sent: HttpRequest[];
  /** `METHOD path?query` of every request, in order. */
  paths(): string[];
  /** Replaces some routes for every later request. */
  route(over: Partial<GitlabRoutes>): void;
}

export const gitlabEvent = (created_at: string, more: Record<string, unknown> = {}) => ({ created_at, action_name: 'commented on', target_type: 'Note', project_id: 7, ...more });
export const gitlabPush = (created_at: string, commit_count: number, project_id = 7) =>
  gitlabEvent(created_at, { action_name: 'pushed to', target_type: null, project_id, push_data: { commit_count } });

export function fakeGitlabHttp(): FakeGitlabHttp {
  const sent: HttpRequest[] = [];
  const routes: GitlabRoutes = {
    users: (u) => ({ bodyText: JSON.stringify(u === 'octocat' ? [{ id: Number(GITLAB_OCTOCAT_ID), username: 'octocat', state: 'active' }] : []) }),
    events: () => ({ bodyText: JSON.stringify([gitlabPush('2026-03-02T10:00:00Z', 3), gitlabEvent('2026-03-03T10:00:00Z')]), headers: { 'x-next-page': '' } }),
    byId: () => ({ status: 404, bodyText: '{}' }),
    tokenInfo: () => ({ bodyText: JSON.stringify({ scope: ['read_user', 'openid', 'profile'] }) }),
  };
  return {
    sent,
    paths: () => sent.map((r) => `${r.method} ${r.url.pathname}${r.url.search}`),
    route(over) {
      Object.assign(routes, over);
    },
    async send(req) {
      sent.push(req);
      const p = req.url.pathname;
      let a: GitlabAnswer;
      if (p === '/oauth/token/info') a = routes.tokenInfo();
      else if (p === '/api/v4/users') a = routes.users(req.url.searchParams.get('username') ?? '');
      else if (/^\/api\/v4\/users\/\d+\/events$/.test(p)) a = routes.events(Number(req.url.searchParams.get('page')), req.url);
      else if (/^\/api\/v4\/users\/\d+$/.test(p)) a = routes.byId(p.split('/').pop() as string);
      else a = { status: 404, bodyText: '{}' };
      const out = await a;
      if (out instanceof Error) throw out;
      return { status: 200, headers: {}, bodyText: '[]', ...out };
    },
  };
}
