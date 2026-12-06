// GitLab OAuth (authorization code + PKCE, rotating refresh tokens) through the server against a self-managed instance:
// the authorize redirect goes to the instance's /oauth/authorize with the read-only scopes and an S256 challenge, the
// callback's code is exchanged at the instance's /oauth/token (answered by the MSW world, which checks the client,
// the code, the redirect URI and the PKCE verifier), the tokens are stored encrypted with the real keyring, a sync near
// expiry rotates the refresh token, and a refresh the instance refuses (invalid_grant) puts the connection in
// needs_reauth. The real keyring-backed credential source is wired in, which is why this lives under connections/
// (rule R11). Synthetic client, code and tokens only; nothing reaches a real host.
import { asConnectionId, type ConnectionId } from '@odw/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { GL_ROOT, GL_VIEWER, METHOD_IDS, PROVIDER_IDS, gitlabPersonaWorld, gitlabWorld, type GlOAuthConfig, type GlWorldServer } from '../sync-e2e/fixtures/index.js';
import { createE2eHarness, type E2eHarness } from '../sync-e2e/harness.js';
import { createCredentialSource, type ConnectionCredentials } from './credential-source.js';
import { dbCredentialRowStore } from './db-stores.js';
import { OAUTH_CALLBACK_PATH } from './service.js';

const PROVIDER_ID = PROVIDER_IDS.gitlab;
const ORIGIN = 'http://localhost:3000';
const EXPIRES_IN_S = 7200;

/** The synthetic OAuth application, assembled at runtime so no credential-shaped literal sits in the source. */
function oauthApp(): GlOAuthConfig {
  return {
    clientId: ['synthetic', 'oauth', 'app'].join('-'),
    clientSecret: ['synthetic', 'client', 'secret', 'value'].join('-'),
    code: ['synthetic', 'authorization', 'code'].join('-'),
    redirectUri: `${ORIGIN}${OAUTH_CALLBACK_PATH}`,
    expiresIn: EXPIRES_IN_S,
  };
}

interface Connected {
  h: E2eHarness;
  world: GlWorldServer;
  cookie: string;
  id: ConnectionId;
  source: ConnectionCredentials;
  authorize: URL;
}

let open: E2eHarness | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

/** Starts the web flow, follows the authorize redirect as the browser would and lands on the callback. */
async function connectWithOAuth(): Promise<Connected> {
  const app = oauthApp();
  const world = gitlabWorld(gitlabPersonaWorld('ee'), { oauth: app });
  let source: ConnectionCredentials | undefined;
  const h = await createE2eHarness({
    providers: [{ providerId: PROVIDER_ID }],
    clients: { [PROVIDER_ID]: { clientId: app.clientId, clientSecret: app.clientSecret, baseUrl: GL_ROOT } },
    handlers: [world.handler],
    credentials: (w) =>
      (source = createCredentialSource({
        keyring: createKeyring(new MasterKey(generateKeyMaterial(), 'env', null)),
        rows: dbCredentialRowStore(w.db),
        connections: w.connections,
        authFor: w.authFor,
        clock: w.clock,
        logger: w.logger,
      })),
  });
  open = h;
  if (source === undefined) throw new Error('the credential source was not built');
  const cookie = await h.signIn();
  const { id, authorize } = await authorizeAndReturn(h, cookie);
  return { h, world, cookie, id, source, authorize };
}

/** One web flow on a signed-in harness: start, follow the authorize redirect, land on the callback. */
async function authorizeAndReturn(h: E2eHarness, cookie: string): Promise<{ id: ConnectionId; authorize: URL }> {
  const app = oauthApp();
  const started = await h.get(`/api/connections/oauth/${PROVIDER_ID}/start?authMethodId=${METHOD_IDS.gitlabOauth}`, cookie);
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get('location') ?? '');
  const state = authorize.searchParams.get('state') ?? '';
  expect(state).not.toBe('');

  const back = await h.get(`${OAUTH_CALLBACK_PATH}?code=${encodeURIComponent(app.code)}&state=${encodeURIComponent(state)}`, cookie);
  expect(back.status).toBe(302);
  const landed = new URL(back.headers.get('location') ?? '', ORIGIN);
  expect(landed.searchParams.get('error'), landed.toString()).toBeNull();
  const id = landed.searchParams.get('connected');
  if (id === null) throw new Error(`no connection in ${landed.toString()}`);
  await h.engine.settled();
  return { id: asConnectionId(id), authorize };
}

const oauthState = (world: GlWorldServer) => {
  if (world.oauth === undefined) throw new Error('the world has no OAuth application');
  return world.oauth;
};

/** Every value stored in the database, as text (the at-rest check). */
function databaseText(h: E2eHarness): string {
  const tables = h.handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return tables
    .map((t) => JSON.stringify(h.handle.sqlite.prepare(`SELECT * FROM "${t.name}"`).all(), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)))
    .join('\n');
}

function status(h: E2eHarness, id: ConnectionId): string | undefined {
  return h.connections.get(id)?.status;
}

describe('GitLab OAuth against a self-managed instance', () => {
  it('redirects to the instance authorize page with the read-only scopes and an S256 challenge', async () => {
    const { authorize } = await connectWithOAuth();
    const app = oauthApp();
    expect(authorize.origin).toBe(GL_ROOT);
    expect(authorize.pathname).toBe('/oauth/authorize');
    const q = authorize.searchParams;
    expect(q.get('client_id')).toBe(app.clientId);
    expect(q.get('redirect_uri')).toBe(app.redirectUri);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe('read_api read_user');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The secret is for the token endpoint only.
    expect(authorize.toString()).not.toContain(app.clientSecret);
  });

  it('exchanges the code at the instance with the PKCE verifier and connects the viewer', async () => {
    const { h, world, id, source } = await connectWithOAuth();
    const oauth = oauthState(world);
    expect(oauth.exchanges).toEqual([{ grant: 'authorization_code', status: 200, codeVerifier: true, clientAuth: 'body' }]);
    const conn = h.connections.get(id);
    expect(conn).toMatchObject({ provider: PROVIDER_ID, authMethodId: METHOD_IDS.gitlabOauth, status: 'active' });
    const row = h.handle.sqlite.prepare('SELECT instance_base_url AS base FROM provider_connection WHERE id = ?').get(id) as { base: string } | undefined;
    expect(row?.base).toBe(GL_ROOT);
    // The initial sync ran on the issued access token, as a Bearer token, and only read.
    expect(world.violations).toEqual([]);
    expect(h.unmatched).toEqual([]);
    const api = world.calls.filter((c) => c.path.startsWith('/api/v4/'));
    expect(api.length).toBeGreaterThan(0);
    for (const c of api) {
      expect(c.method).toBe('GET');
      expect(c.auth).toBe('bearer');
      expect(c.status, c.path).not.toBe(401);
    }
    const res = await h.get('/api/connections', await h.signIn());
    const listed = (await res.json()) as { connections: Array<{ id: string; login: string }> };
    expect(listed.connections.find((c) => c.id === id)?.login).toBe(GL_VIEWER.username);
    // Stored encrypted: the source decrypts what the instance issued, the database never holds it in the clear.
    const creds = conn === undefined ? undefined : source.read(conn);
    expect(creds?.kind).toBe('oauth');
    if (creds?.kind !== 'oauth') throw new Error('expected OAuth credentials');
    expect(creds.tokens.accessToken.reveal()).toBe(oauth.issuedAccess[0]);
    expect(creds.tokens.refreshToken?.reveal()).toBe(oauth.issuedRefresh[0]);
    const text = databaseText(h);
    for (const secret of [...oauth.issuedAccess, ...oauth.issuedRefresh, oauthApp().clientSecret]) expect(text.includes(secret)).toBe(false);
  });

  it('refreshes near expiry: the refresh token rotates and the new access token is used', async () => {
    const { h, world, cookie, id, source } = await connectWithOAuth();
    const oauth = oauthState(world);
    const before = world.calls.length;
    // One minute before expiry: inside the refresh skew, so the next sync refreshes first.
    h.clock.advance((EXPIRES_IN_S - 60) * 1000);
    const sync = await h.post(`/api/connections/${id}/sync`, {}, cookie);
    expect(sync.status).toBe(202);
    await h.engine.settled();

    expect(oauth.exchanges.map((e) => [e.grant, e.status])).toEqual([
      ['authorization_code', 200],
      ['refresh_token', 200],
    ]);
    expect(oauth.issuedRefresh).toHaveLength(2);
    const [oldRefresh, newRefresh] = oauth.issuedRefresh;
    expect(newRefresh).not.toBe(oldRefresh);
    // Rotation: only the new refresh token is accepted now, and only it is stored.
    expect(oauth.refresh).toBe(newRefresh);
    const conn = h.connections.get(id);
    const creds = conn === undefined ? undefined : source.read(conn);
    if (creds?.kind !== 'oauth') throw new Error('expected OAuth credentials');
    expect(creds.tokens.refreshToken?.reveal()).toBe(newRefresh);
    expect(creds.tokens.accessToken.reveal()).toBe(oauth.issuedAccess[1]);
    // The sync after the refresh read with the new token: nothing was refused.
    const after = world.calls.slice(before).filter((c) => c.path.startsWith('/api/v4/'));
    expect(after.length).toBeGreaterThan(0);
    for (const c of after) expect(c.status, c.path).not.toBe(401);
    expect(status(h, id)).toBe('active');
    const text = databaseText(h);
    for (const secret of [...oauth.issuedAccess, ...oauth.issuedRefresh]) expect(text.includes(secret)).toBe(false);
    for (const secret of [...oauth.issuedAccess, ...oauth.issuedRefresh]) expect(h.logs.filter((l) => l.includes(secret))).toEqual([]);
  });

  it('marks the connection needs_reauth when the instance refuses the refresh (invalid_grant)', async () => {
    const { h, world, cookie, id } = await connectWithOAuth();
    const oauth = oauthState(world);
    oauth.failRefresh = true;
    const before = world.calls.length;
    h.clock.advance((EXPIRES_IN_S + 60) * 1000);
    const sync = await h.post(`/api/connections/${id}/sync`, {}, cookie);
    expect(sync.status).toBe(202);
    await h.engine.settled();

    expect(oauth.exchanges.at(-1)).toMatchObject({ grant: 'refresh_token', status: 400 });
    expect(status(h, id)).toBe('needs_reauth');
    // The expired access token was not sent: no API request followed the refused refresh.
    expect(world.calls.slice(before).filter((c) => c.path.startsWith('/api/v4/'))).toEqual([]);
    expect(h.logs.some((l) => l.includes('credential.needs_reauth'))).toBe(true);
    for (const secret of [...oauth.issuedAccess, ...oauth.issuedRefresh, oauthApp().clientSecret]) {
      expect(h.logs.filter((l) => l.includes(secret))).toEqual([]);
    }
  });
  it('sends no refresh token, client secret or revoke anywhere once the configured instance no longer matches the connection', async () => {
    const { h, world, cookie, id } = await connectWithOAuth();
    const oauth = oauthState(world);
    // The connection was created against another instance than the one the server is configured for now (an
    // ODW_GITLAB_BASE_URL change): the configured instance never issued its tokens.
    const old = new URL(GL_ROOT);
    old.hostname = `previous-${old.hostname}`;
    h.handle.sqlite.prepare('UPDATE provider_connection SET instance_base_url = ? WHERE id = ?').run(old.origin, id);
    const exchangesBefore = oauth.exchanges.length;
    const callsBefore = world.calls.length;
    const storedBefore = h.handle.sqlite.prepare('SELECT connection_id FROM provider_credential WHERE connection_id = ?').all(id).length;
    expect(storedBefore).toBeGreaterThan(0);
    // Past expiry: a sync would refresh first if it could build the connection's auth strategy.
    h.clock.advance((EXPIRES_IN_S + 60) * 1000);
    const sync = await h.post(`/api/connections/${id}/sync`, {}, cookie);
    expect(sync.status).toBe(202);
    await h.engine.settled();

    expect(oauth.exchanges).toHaveLength(exchangesBefore);
    expect(world.calls.slice(callsBefore)).toEqual([]);
    expect(status(h, id)).toBe('needs_reauth');
    expect(h.logs.some((l) => l.includes('connection.instance_changed'))).toBe(true);

    // The connection list still answers and shows the state.
    const listed = await h.get('/api/connections', cookie);
    expect(listed.status).toBe(200);
    const views = ((await listed.json()) as { connections: Array<{ id: string; status: string }> }).connections;
    expect(views.find((c) => c.id === id)?.status).toBe('needs_reauth');

    const res = await h.send('DELETE', `/api/connections/${id}?data=keep`, {}, cookie);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { revoke: string }).revoke).toBe('failed');
    expect(world.calls.slice(callsBefore)).toEqual([]);
    expect(h.unmatched).toEqual([]);
    const credentialRows = (connectionId: ConnectionId) => h.handle.sqlite.prepare('SELECT connection_id FROM provider_credential WHERE connection_id = ?').all(connectionId);
    expect(credentialRows(id)).toEqual([]);

    // Reconnecting creates a new, working connection on the configured instance.
    const again = await authorizeAndReturn(h, cookie);
    expect(again.id).not.toBe(id);
    expect(status(h, again.id)).toBe('active');
    const row = h.handle.sqlite.prepare('SELECT instance_base_url AS base FROM provider_connection WHERE id = ?').get(again.id) as { base: string } | undefined;
    expect(row?.base).toBe(GL_ROOT);
    expect(credentialRows(again.id)).toHaveLength(storedBefore);
    expect(oauth.exchanges.slice(exchangesBefore).map((e) => [e.grant, e.status])).toEqual([['authorization_code', 200]]);
    expect(world.violations).toEqual([]);
    expect(h.unmatched).toEqual([]);
    for (const secret of [...oauth.issuedAccess, ...oauth.issuedRefresh, oauthApp().clientSecret]) {
      expect(h.logs.filter((l) => l.includes(secret))).toEqual([]);
    }
  });
});
