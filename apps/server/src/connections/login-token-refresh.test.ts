// F2: refresh of an expiring GitLab or Bitbucket sign-in access token before an own-token read. MSW only (no live
// network): one exchange per account under concurrency (in process and across two database handles), the rotated
// tokens stored sealed, a refused grant -> sign_in_again with the dead tokens cleared, a server failure -> unavailable
// with the tokens kept, and no token or client secret in the logs.
import { Writable } from 'node:stream';
import { openDatabase, type DatabaseHandle } from '@odw/db';
import { LOOKUP_PROVIDER as BB } from '@odw/provider-bitbucket';
import { LOOKUP_PROVIDER as GH } from '@odw/provider-github';
import { LOOKUP_PROVIDER as GL } from '@odw/provider-gitlab';
import { createFetchHttpClient } from '@odw/provider-sdk';
import { delay, http as mswHttp, HttpResponse as MswResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../logger.js';
import { LOGIN_PROVIDER_IDS, loginTokenRefreshClients } from '../providers.js';
import { createKeyring, generateKeyMaterial, MasterKey, openOAuthToken, parseOAuthTokenEnvelope, sealOAuthToken, type Keyring } from '../secrets/index.js';
import { tempDatabase } from '../test-support/seed.js';
import { systemClock } from './clock.js';
import { createLoginTokenSource, REFRESH_MIN_VALIDITY_MS, type LoginTokenRefreshClient, type LoginTokenSource } from './login-tokens.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const GITLAB_ID = LOGIN_PROVIDER_IDS[1];
const NOW = new Date('2026-03-01T12:00:00.000Z');
const HOUR = 3_600_000;
const SECRET = { gitlab: 'gl-client-secret-example', bitbucket: 'bb-client-secret-example' };
const BB_JOB_MS = 90_000;

interface Seed {
  provider: string;
  access: string;
  refresh: string | null;
  accessExpiresAt: number | null;
  refreshExpiresAt?: number | null;
}

interface TokenRequest {
  body: URLSearchParams;
  authorization: string | null;
}

interface Ctx {
  db: DatabaseHandle;
  keyring: Keyring;
  clients: Record<string, LoginTokenRefreshClient>;
  logs: string[];
  requests: TokenRequest[];
  source(o?: { db?: DatabaseHandle; owner?: string }): LoginTokenSource;
  seed(userId: string, s: Seed): string;
  row(accountRowId: string): { accessToken: string | null; refreshToken: string | null; accessExpiresAt: number | null; refreshExpiresAt: number | null };
  open(accountRowId: string): { access: string | null; refresh: string | null };
}

async function setup(): Promise<Ctx> {
  const db = tempDatabase();
  cleanups.push(() => db.dispose());
  const keyring = createKeyring(new MasterKey(generateKeyMaterial(), 'env', null));
  const clients = await loginTokenRefreshClients({
    loginProviders: [{ id: GITLAB_ID, clientId: 'gl-client-id', clientSecret: SECRET.gitlab }],
    bitbucket: { clientId: 'bb-client-id', clientSecret: SECRET.bitbucket },
    bitbucketJobMs: BB_JOB_MS,
  });
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: new Writable({ write: (chunk: Buffer, _e, cb) => (logs.push(chunk.toString()), cb()) }) });
  let seq = 0;
  const ctx: Ctx = {
    db,
    keyring,
    clients,
    logs,
    requests: [],
    source: (o = {}) =>
      createLoginTokenSource({
        sqlite: (o.db ?? db).sqlite,
        keyring,
        now: () => NOW,
        http: createFetchHttpClient({ clock: systemClock, userAgent: 'odw-test', maxRetries: 0, timeoutMs: 5_000 }),
        clients,
        logger,
        lockPollMs: 5,
        ...(o.owner !== undefined ? { lockOwner: o.owner } : {}),
      }),
    seed(userId, s) {
      const id = `acct-${++seq}`;
      db.sqlite
        .prepare('INSERT OR IGNORE INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
        .run(userId, 'octocat', `${userId}@example.com`, NOW.getTime(), NOW.getTime(), 'user');
      db.sqlite
        .prepare(
          'INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          id,
          `${1000 + seq}`,
          s.provider,
          userId,
          sealOAuthToken(keyring, 'access_token', s.access),
          s.refresh === null ? null : sealOAuthToken(keyring, 'refresh_token', s.refresh),
          s.accessExpiresAt,
          s.refreshExpiresAt ?? null,
          NOW.getTime() - HOUR,
          NOW.getTime() - HOUR,
        );
      return id;
    },
    row: (id) =>
      db.sqlite
        .prepare(
          'SELECT access_token AS accessToken, refresh_token AS refreshToken, access_token_expires_at AS accessExpiresAt, refresh_token_expires_at AS refreshExpiresAt FROM account WHERE id = ?',
        )
        .get(id) as ReturnType<Ctx['row']>,
    open(id) {
      const r = ctx.row(id);
      return {
        access: r.accessToken === null ? null : openOAuthToken(keyring, 'access_token', r.accessToken),
        refresh: r.refreshToken === null ? null : openOAuthToken(keyring, 'refresh_token', r.refreshToken),
      };
    },
  };
  return ctx;
}

/** A token endpoint that records each request and answers with `answer` (after `waitMs`, so callers overlap). */
function tokenEndpoint(c: Ctx, provider: string, answer: (req: TokenRequest, n: number) => Response | Promise<Response>, waitMs = 50): void {
  server.use(
    mswHttp.post(c.clients[provider]!.tokenUrl, async ({ request }) => {
      const req = { body: new URLSearchParams(await request.text()), authorization: request.headers.get('authorization') };
      c.requests.push(req);
      await delay(waitMs);
      return answer(req, c.requests.length);
    }),
  );
}

const granted = (n: number, extra: Record<string, unknown> = {}) =>
  MswResponse.json({ access_token: `gl-access-new-${n}`, refresh_token: `gl-refresh-new-${n}`, token_type: 'Bearer', expires_in: 7200, ...extra });

function expectNoSecretsLogged(c: Ctx, values: readonly string[]): void {
  const all = c.logs.join('\n');
  for (const v of [...values, SECRET.gitlab, SECRET.bitbucket]) expect(all).not.toContain(v);
}

describe('own-token refresh (F2)', () => {
  it('refreshes an expired GitLab token once for concurrent callers and stores the rotated tokens sealed', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, (_r, n) => granted(n, { scope: 'read_user openid profile' }));
    const source = c.source();

    const results = await Promise.all(Array.from({ length: 6 }, () => source.get('user-a', GL.provider)));

    expect(c.requests).toHaveLength(1);
    expect(results).toEqual(Array.from({ length: 6 }, () => ({ kind: 'ok', token: 'gl-access-new-1' })));
    // The grant and the client in the form body (GitLab), the spent refresh token in plaintext only on the wire.
    expect(c.requests[0]!.body.get('grant_type')).toBe('refresh_token');
    expect(c.requests[0]!.body.get('refresh_token')).toBe('gl-refresh-old');
    expect(c.requests[0]!.body.get('client_id')).toBe('gl-client-id');
    expect(c.requests[0]!.authorization).toBeNull();
    // Stored sealed (ODW envelopes, never the plaintext), opening to the new pair; the expiry moved forward.
    const row = c.row(id);
    expect(parseOAuthTokenEnvelope(row.accessToken!)).not.toBeNull();
    expect(parseOAuthTokenEnvelope(row.refreshToken!)).not.toBeNull();
    expect(row.accessToken).not.toContain('gl-access-new-1');
    expect(row.refreshToken).not.toContain('gl-refresh-new-1');
    expect(c.open(id)).toEqual({ access: 'gl-access-new-1', refresh: 'gl-refresh-new-1' });
    expect(row.accessExpiresAt).toBe(NOW.getTime() + 7200 * 1000);
    // The next read uses the stored token without another exchange.
    expect(await source.get('user-a', GL.provider)).toEqual({ kind: 'ok', token: 'gl-access-new-1' });
    expect(c.requests).toHaveLength(1);
    expectNoSecretsLogged(c, ['gl-access-old', 'gl-refresh-old', 'gl-access-new-1', 'gl-refresh-new-1']);
    expect(c.logs.join('\n')).toContain('oauth_token.refreshed');
  });

  it('refreshes once across two processes sharing the database (lock row), the waiter using the stored token', async () => {
    const c = await setup();
    c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() + 10_000 });
    tokenEndpoint(c, GL.provider, (_r, n) => granted(n), 150);
    const second = openDatabase(c.db.sqlite.name);
    cleanups.push(() => second.close());

    const [a, b] = await Promise.all([c.source({ owner: 'web' }).get('user-a', GL.provider), c.source({ db: second, owner: 'worker' }).get('user-a', GL.provider)]);

    expect(c.requests).toHaveLength(1);
    expect(a).toEqual({ kind: 'ok', token: 'gl-access-new-1' });
    expect(b).toEqual({ kind: 'ok', token: 'gl-access-new-1' });
    expect(c.db.sqlite.prepare("SELECT count(*) AS n FROM maintenance_lock WHERE name LIKE 'oauth_token_refresh:%'").get()).toEqual({ n: 0 });
  });

  it('does not refresh a token valid beyond the window, nor one without a recorded expiry (GitHub)', async () => {
    const c = await setup();
    c.seed('user-a', { provider: GL.provider, access: 'gl-access-live', refresh: 'gl-refresh-live', accessExpiresAt: NOW.getTime() + REFRESH_MIN_VALIDITY_MS + 1000 });
    c.seed('user-a', { provider: GH.provider, access: 'gh-access', refresh: null, accessExpiresAt: null });
    tokenEndpoint(c, GL.provider, (_r, n) => granted(n));
    const source = c.source();

    expect(await source.get('user-a', GL.provider)).toEqual({ kind: 'ok', token: 'gl-access-live' });
    expect(await source.get('user-a', GH.provider)).toEqual({ kind: 'ok', token: 'gh-access' });
    expect(await source.get('user-b', GL.provider)).toEqual({ kind: 'sign_in_again' });
    expect(c.requests).toHaveLength(0);
  });

  it('a refused grant (invalid_grant) is sign_in_again and clears the dead tokens; nothing is retried', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, () => MswResponse.json({ error: 'invalid_grant', error_description: 'The provided authorization grant is invalid' }, { status: 400 }));
    const source = c.source();

    const results = await Promise.all([source.get('user-a', GL.provider), source.get('user-a', GL.provider)]);

    expect(results).toEqual([{ kind: 'sign_in_again' }, { kind: 'sign_in_again' }]);
    expect(c.requests).toHaveLength(1);
    expect(c.row(id)).toEqual({ accessToken: null, refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null });
    expect(await source.get('user-a', GL.provider)).toEqual({ kind: 'sign_in_again' });
    expect(c.requests).toHaveLength(1);
    expectNoSecretsLogged(c, ['gl-access-old', 'gl-refresh-old']);
    expect(c.logs.join('\n')).toContain('oauth_token.refresh_refused');
  });

  it.each([
    ['a server error', () => MswResponse.json({ message: 'unavailable' }, { status: 503 })],
    ['a refused client (invalid_client)', () => MswResponse.json({ error: 'invalid_client' }, { status: 401 })],
    ['a rate limit', () => new MswResponse('slow down', { status: 429 })],
    ['a body without an access token', () => MswResponse.json({ token_type: 'Bearer' })],
    ['a network error', () => MswResponse.error()],
  ])('%s is unavailable and keeps the stored tokens', async (_name, answer) => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    const before = c.row(id);
    tokenEndpoint(c, GL.provider, answer);

    expect(await c.source().get('user-a', GL.provider)).toEqual({ kind: 'unavailable' });
    expect(c.row(id)).toEqual(before);
    expectNoSecretsLogged(c, ['gl-access-old', 'gl-refresh-old']);
  });

  it('an expired refresh token, or an expired access token without one, is sign_in_again without a request', async () => {
    const c = await setup();
    const id = c.seed('user-a', {
      provider: GL.provider,
      access: 'gl-access-old',
      refresh: 'gl-refresh-old',
      accessExpiresAt: NOW.getTime() - 1000,
      refreshExpiresAt: NOW.getTime() - 1000,
    });
    c.seed('user-b', { provider: GL.provider, access: 'gl-access-b', refresh: null, accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, (_r, n) => granted(n));
    const source = c.source();

    expect(await source.get('user-a', GL.provider)).toEqual({ kind: 'sign_in_again' });
    expect(await source.get('user-b', GL.provider)).toEqual({ kind: 'sign_in_again' });
    expect(c.requests).toHaveLength(0);
    expect(c.row(id).accessToken).toBeNull();
  });

  it('keeps the spent refresh token when the provider does not rotate it', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, () => MswResponse.json({ access_token: 'gl-access-new', token_type: 'Bearer', expires_in: '7200' }));

    expect(await c.source().get('user-a', GL.provider)).toEqual({ kind: 'ok', token: 'gl-access-new' });
    expect(c.open(id)).toEqual({ access: 'gl-access-new', refresh: 'gl-refresh-old' });
  });

  it('stores the refresh after a key rotation re-sealed the same tokens during the exchange', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, (_r, n) => {
      // The rotation job's re-seal: other ciphertext, the same plaintext.
      c.db.sqlite
        .prepare('UPDATE account SET access_token = ?, refresh_token = ? WHERE id = ?')
        .run(sealOAuthToken(c.keyring, 'access_token', 'gl-access-old'), sealOAuthToken(c.keyring, 'refresh_token', 'gl-refresh-old'), id);
      return granted(n);
    });

    expect(await c.source().get('user-a', GL.provider)).toEqual({ kind: 'ok', token: 'gl-access-new-1' });
    expect(c.open(id)).toEqual({ access: 'gl-access-new-1', refresh: 'gl-refresh-new-1' });
  });

  it('a sign-in during the exchange wins: its tokens stay and are handed out', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: GL.provider, access: 'gl-access-old', refresh: 'gl-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, GL.provider, (_r, n) => {
      c.db.sqlite
        .prepare('UPDATE account SET access_token = ?, refresh_token = ?, access_token_expires_at = ? WHERE id = ?')
        .run(sealOAuthToken(c.keyring, 'access_token', 'gl-access-signin'), sealOAuthToken(c.keyring, 'refresh_token', 'gl-refresh-signin'), NOW.getTime() + 2 * HOUR, id);
      return granted(n);
    });

    expect(await c.source().get('user-a', GL.provider)).toEqual({ kind: 'ok', token: 'gl-access-signin' });
    expect(c.open(id)).toEqual({ access: 'gl-access-signin', refresh: 'gl-refresh-signin' });
  });

  it('refreshes a Bitbucket token with HTTP Basic client authentication, a job-long validity window and the scope check', async () => {
    const c = await setup();
    // Valid for two more minutes: shorter than one report job, so it is refreshed first.
    const id = c.seed('user-a', { provider: BB.provider, access: 'bb-access-old', refresh: 'bb-refresh-old', accessExpiresAt: NOW.getTime() + 120_000 });
    tokenEndpoint(c, BB.provider, () =>
      MswResponse.json({ access_token: 'bb-access-new', refresh_token: 'bb-refresh-new', token_type: 'bearer', expires_in: 7200, scopes: 'account repository pullrequest' }),
    );

    expect(await c.source().get('user-a', BB.provider)).toEqual({ kind: 'ok', token: 'bb-access-new' });
    expect(c.requests).toHaveLength(1);
    expect(c.requests[0]!.authorization).toBe(`Basic ${Buffer.from(`bb-client-id:${SECRET.bitbucket}`).toString('base64')}`);
    expect(c.requests[0]!.body.get('client_secret')).toBeNull();
    expect(c.requests[0]!.body.get('refresh_token')).toBe('bb-refresh-old');
    expect(c.open(id)).toEqual({ access: 'bb-access-new', refresh: 'bb-refresh-new' });
    expectNoSecretsLogged(c, ['bb-access-old', 'bb-refresh-old', 'bb-access-new', 'bb-refresh-new']);
  });

  it('a refreshed Bitbucket token with a scope beyond the sign-in is refused and never stored', async () => {
    const c = await setup();
    const id = c.seed('user-a', { provider: BB.provider, access: 'bb-access-old', refresh: 'bb-refresh-old', accessExpiresAt: NOW.getTime() - 1000 });
    tokenEndpoint(c, BB.provider, () =>
      MswResponse.json({ access_token: 'bb-access-wide', refresh_token: 'bb-refresh-wide', expires_in: 7200, scopes: 'account repository repository:write pullrequest' }),
    );

    expect(await c.source().get('user-a', BB.provider)).toEqual({ kind: 'sign_in_again' });
    expect(c.row(id).accessToken).toBeNull();
    expect(c.row(id).refreshToken).toBeNull();
    expectNoSecretsLogged(c, ['bb-access-wide', 'bb-refresh-wide']);
  });
});
