// MSW fakes of the two OAuth sign-in providers (P1.5-e tests): token endpoint and profile endpoints only. No request
// leaves the process. Profiles use the octocat fixture identity.
import { http, HttpResponse } from 'msw';

export const GITHUB_ID = 'github';
export const GITLAB_ID = 'gitlab';

export interface FakeOAuthIdentity {
  /** Provider numeric account id. */
  id: number;
  login: string;
  /** Public email the provider reports (may equal the owner's). */
  email: string | null;
  accessToken: string;
  refreshToken?: string;
  /** GitLab answers an ID token with the `openid` scope. */
  idToken?: string;
}

export interface FakeOAuthState {
  identity: FakeOAuthIdentity;
  /** Form bodies the token endpoints received (to assert PKCE). */
  tokenRequests: URLSearchParams[];
}

export function oauthProviderHandlers(state: FakeOAuthState) {
  const tokens = async (request: Request) => {
    state.tokenRequests.push(new URLSearchParams(await request.text()));
    const i = state.identity;
    return HttpResponse.json({
      access_token: i.accessToken,
      token_type: 'bearer',
      scope: 'read:user',
      ...(i.refreshToken !== undefined ? { refresh_token: i.refreshToken, expires_in: 7200 } : {}),
      ...(i.idToken !== undefined ? { id_token: i.idToken } : {}),
    });
  };
  const authorized = (request: Request) => request.headers.get('authorization') === `Bearer ${state.identity.accessToken}`;
  return [
    http.post('https://github.com/login/oauth/access_token', ({ request }) => tokens(request)),
    http.get('https://api.github.com/user', ({ request }) => {
      if (!authorized(request)) return new HttpResponse(null, { status: 401 });
      const i = state.identity;
      return HttpResponse.json({ id: i.id, login: i.login, name: '', email: i.email, avatar_url: 'https://example.com/a.png' });
    }),
    // read:user grants no access to the email list.
    http.get('https://api.github.com/user/emails', () => new HttpResponse(null, { status: 404 })),
    http.post('https://gitlab.com/oauth/token', ({ request }) => tokens(request)),
    http.get('https://gitlab.com/api/v4/user', ({ request }) => {
      if (!authorized(request)) return new HttpResponse(null, { status: 401 });
      const i = state.identity;
      return HttpResponse.json({ id: i.id, username: i.login, name: i.login, email: i.email, state: 'active', locked: false, avatar_url: 'https://example.com/a.png' });
    }),
  ];
}
