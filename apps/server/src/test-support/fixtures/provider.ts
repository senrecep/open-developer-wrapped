// Synthetic GitHub-like provider data for the server tests: ids, a manifest that mirrors the real provider's auth
// methods, and MSW handlers answering for its API and OAuth hosts (the adapter is in ../fake-provider.ts). Everything
// is fake: octocat-style logins, runtime-built tokens, a made-up OAuth client. Nothing here reaches a real network.
import { randomBytes } from 'node:crypto';
import type { CapabilityKey, CapabilityState } from '@odw/domain';
import type { ProviderManifest } from '@odw/provider-sdk';
import { http, HttpResponse, type HttpHandler } from 'msw';

export const FAKE_PROVIDER_ID = 'github';
export const API_BASE = 'https://api.github.com';
export const AUTH_BASE = 'https://github.com';
export const METHOD = { app: 'github_app_user', fineGrained: 'fine_grained_pat', classic: 'classic_pat_full', userToken: 'user_api_token' } as const;
export const FAKE_CLIENT_ID = 'Iv1.0000fakeclient';
/** Built at runtime so no secret-shaped literal sits in the source. */
export const FAKE_CLIENT_SECRET = ['cs', randomBytes(20).toString('hex')].join('_');

const hex = () => randomBytes(18).toString('hex');
/** Fresh token-shaped values (built at runtime, unique per call). */
export const fakeToken = {
  fineGrained: () => ['github', 'pat', hex()].join('_'),
  classic: () => ['gh', 'p_'].join('') + hex(),
  access: () => ['gh', 'u_'].join('') + hex(),
  refresh: () => ['gh', 'r_'].join('') + hex(),
  deviceCode: () => ['dc', hex()].join('_'),
};

const native = (label: string): CapabilityState => ({ support: 'native', display: { label } });
const CAPABILITIES: Record<CapabilityKey, CapabilityState> = {
  repositories: native('Repositories'),
  branches: native('Branches'),
  commits: native('Commits'),
  commitStats: native('Commit stats'),
  prStats: native('PR stats'),
  pullRequests: native('Pull requests'),
  reviews: native('Reviews'),
  reviewComments: native('Review comments'),
  languages: native('Languages'),
  contributionCalendar: native('Calendar'),
  commitVerification: native('Verification'),
};

export const fakeManifest: ProviderManifest = {
  id: FAKE_PROVIDER_ID,
  displayName: 'Fake Hub',
  contractVersion: '^1.0.0',
  adapterVersion: '0.0.1',
  instanceKinds: ['cloud'],
  defaultBaseUrl: API_BASE,
  authOrigin: AUTH_BASE,
  apiVersions: { pinned: '2022-11-28' },
  branding: { iconSvg: '<svg/>', color: '#000000', docsUrl: 'https://docs.example.com' },
  authMethods: [
    {
      id: METHOD.app,
      kind: 'oauth',
      flows: ['web', 'device'],
      pkce: 'supported',
      needsClientSecret: false,
      scopes: [],
      refresh: 'rotating',
      access: 'read_only',
      coverage: 'installations',
    },
    {
      id: METHOD.fineGrained,
      kind: 'token',
      tokenLabel: 'Fine-grained token',
      expiry: 'mandatory',
      requiredScopes: [],
      createUrl: 'https://github.com/settings/personal-access-tokens/new',
      access: 'read_only',
      coverage: 'single_owner',
    },
    {
      id: METHOD.classic,
      kind: 'token',
      tokenLabel: 'Classic token',
      expiry: 'optional',
      requiredScopes: ['repo', 'read:user', 'user:email'],
      createUrl: 'https://github.com/settings/tokens/new',
      access: 'read_write',
      coverage: 'all_accessible',
    },
    {
      // A token sent as Basic auth together with an account name (the generic `extraFields` path).
      id: METHOD.userToken,
      kind: 'token',
      tokenLabel: 'API token',
      extraFields: ['username'],
      expiry: 'mandatory',
      requiredScopes: [],
      createUrl: 'https://docs.example.com/api-tokens',
      access: 'read_only',
      coverage: 'all_accessible',
    },
  ],
  staticCapabilities: CAPABILITIES,
  allowedRoutes: [
    { category: 'read', method: 'GET', pathPattern: '/user' },
    { category: 'token', method: 'POST', pathPattern: '/login/device/code', origin: 'auth' },
    { category: 'token', method: 'POST', pathPattern: '/login/oauth/access_token', origin: 'auth' },
    { category: 'revoke', method: 'DELETE', pathPattern: '/applications/{client_id}/grant' },
  ],
  rateBuckets: [{ bucket: 'rest', capacity: 5000, windowMs: 3_600_000, keyedBy: 'user', accounting: 'headers' }],
  stability: {},
};

// ---------------------------------------------------------------------------------------------------------------
// the fake hosts (MSW)
// ---------------------------------------------------------------------------------------------------------------

export interface FakeAccount {
  id: number;
  login: string;
  /** The x-oauth-scopes header (classic tokens only); absent for fine-grained and app tokens. */
  scopes?: string;
  /** Answer /user with this status instead of 200. */
  status?: number;
}

export type DevicePollScript = 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied' | 'complete';

export interface FakeHub {
  readonly handlers: HttpHandler[];
  /** Makes `token` a valid bearer token for `account`. */
  grant(token: string, account: FakeAccount): void;
  /** Makes `username:token` valid Basic credentials for `account`. */
  grantBasic(username: string, token: string, account: FakeAccount): void;
  /** Requests per endpoint. */
  readonly counts: { user: number; deviceCode: number; devicePoll: number; refresh: number; exchange: number; revoke: number };
  /** The account behind OAuth (device and web) tokens. */
  oauthAccount: FakeAccount;
  /** Answers of the next device polls, in order; 'authorization_pending' once empty. */
  devicePolls: DevicePollScript[];
  /** The device code the device endpoint issues (never sent to the browser). */
  readonly deviceCode: string;
  /** Interval announced by slow_down. */
  slowDownIntervalSec: number;
  /** Authorization codes the web exchange accepts (single use). */
  readonly webCodes: Set<string>;
  /** Form of the last web code exchange. */
  lastExchange: URLSearchParams | undefined;
  /** Refresh answers `refreshErrorCode` while true. */
  refreshFails: boolean;
  /** OAuth error code of a failing refresh. Default bad_refresh_token (a dead grant); invalid_client is a config error. */
  refreshErrorCode: string;
  /** Status of the grant revocation endpoint. */
  revokeStatus: number;
  /** Every access and refresh token issued so far. */
  readonly issued: string[];
  /** Refresh tokens that are currently valid. */
  readonly validRefresh: Set<string>;
  /** Issues a token pair for the OAuth account (as a device or web flow would). */
  issueTokens(): { accessToken: string; refreshToken: string };
}

const ACCESS_TTL_SEC = 8 * 3600;
const REFRESH_TTL_SEC = 184 * 24 * 3600;

export function createFakeHub(): FakeHub {
  const grants = new Map<string, FakeAccount>();
  const hub: FakeHub = {
    handlers: [],
    grant: (token, account) => void grants.set(token, account),
    grantBasic: (username, token, account) => void grants.set(`basic:${Buffer.from(`${username}:${token}`).toString('base64')}`, account),
    counts: { user: 0, deviceCode: 0, devicePoll: 0, refresh: 0, exchange: 0, revoke: 0 },
    oauthAccount: { id: 583231, login: 'octocat' },
    devicePolls: [],
    deviceCode: fakeToken.deviceCode(),
    slowDownIntervalSec: 10,
    webCodes: new Set(),
    lastExchange: undefined,
    refreshFails: false,
    refreshErrorCode: 'bad_refresh_token',
    revokeStatus: 204,
    issued: [],
    validRefresh: new Set(),
    issueTokens() {
      const accessToken = fakeToken.access();
      const refreshToken = fakeToken.refresh();
      grants.set(accessToken, hub.oauthAccount);
      hub.validRefresh.add(refreshToken);
      hub.issued.push(accessToken, refreshToken);
      return { accessToken, refreshToken };
    },
  };

  const tokenResponse = () => {
    const t = hub.issueTokens();
    return HttpResponse.json({
      access_token: t.accessToken,
      refresh_token: t.refreshToken,
      expires_in: ACCESS_TTL_SEC,
      refresh_token_expires_in: REFRESH_TTL_SEC,
      token_type: 'bearer',
      scope: '',
    });
  };
  const oauthError = (error: string, extra: Record<string, unknown> = {}) => HttpResponse.json({ error, ...extra });

  hub.handlers.push(
    http.get(`${API_BASE}/user`, ({ request }) => {
      hub.counts.user++;
      const header = request.headers.get('authorization') ?? '';
      const m = /^Bearer (.+)$/.exec(header);
      const b = /^Basic (.+)$/.exec(header);
      const account = m?.[1] !== undefined ? grants.get(m[1]) : b?.[1] !== undefined ? grants.get(`basic:${b[1]}`) : undefined;
      if (account === undefined) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
      if (account.status !== undefined && account.status !== 200) return HttpResponse.json({ message: 'nope' }, { status: account.status });
      const headers: Record<string, string> = account.scopes !== undefined ? { 'x-oauth-scopes': account.scopes } : {};
      return HttpResponse.json({ id: account.id, login: account.login, email: `${account.login}@example.com` }, { headers });
    }),

    http.post(`${AUTH_BASE}/login/device/code`, async ({ request }) => {
      hub.counts.deviceCode++;
      const form = new URLSearchParams(await request.text());
      if (form.get('client_id') !== FAKE_CLIENT_ID) return oauthError('incorrect_client_credentials');
      return HttpResponse.json({
        device_code: hub.deviceCode,
        user_code: 'WDJB-MJHT',
        verification_uri: `${AUTH_BASE}/login/device`,
        expires_in: 900,
        interval: 5,
      });
    }),

    http.post(`${AUTH_BASE}/login/oauth/access_token`, async ({ request }) => {
      const form = new URLSearchParams(await request.text());
      if (form.get('client_id') !== FAKE_CLIENT_ID) return oauthError('incorrect_client_credentials');
      const grantType = form.get('grant_type');
      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        hub.counts.devicePoll++;
        if (form.get('device_code') !== hub.deviceCode) return oauthError('incorrect_device_code');
        const next = hub.devicePolls.shift() ?? 'authorization_pending';
        if (next === 'complete') return tokenResponse();
        return oauthError(next, next === 'slow_down' ? { interval: hub.slowDownIntervalSec } : {});
      }
      if (form.get('client_secret') !== FAKE_CLIENT_SECRET) return oauthError('incorrect_client_credentials');
      if (grantType === 'refresh_token') {
        hub.counts.refresh++;
        const rt = form.get('refresh_token') ?? '';
        if (hub.refreshFails) return oauthError(hub.refreshErrorCode);
        if (!hub.validRefresh.has(rt)) return oauthError('bad_refresh_token');
        hub.validRefresh.delete(rt);
        return tokenResponse();
      }
      hub.counts.exchange++;
      hub.lastExchange = form;
      const code = form.get('code') ?? '';
      if (!hub.webCodes.delete(code)) return oauthError('bad_verification_code');
      return tokenResponse();
    }),

    http.delete(`${API_BASE}/applications/:clientId/grant`, async ({ request, params }) => {
      hub.counts.revoke++;
      const basic = `Basic ${Buffer.from(`${FAKE_CLIENT_ID}:${FAKE_CLIENT_SECRET}`).toString('base64')}`;
      if (params['clientId'] !== FAKE_CLIENT_ID || request.headers.get('authorization') !== basic) {
        return HttpResponse.json({ message: 'Not Found' }, { status: 404 });
      }
      const body = (await request.json()) as { access_token?: unknown };
      if (hub.revokeStatus === 204 && typeof body.access_token === 'string') grants.delete(body.access_token);
      return new HttpResponse(null, { status: hub.revokeStatus });
    }),
  );
  return hub;
}
