// End-to-end tests of the provider-connection API: the real connections module, credential store and SDK HTTP stack
// over a fake provider whose hosts are answered by MSW. Nothing leaves the process.
import { createHash } from 'node:crypto';
import { developersRepo, getConnectionOptIns, identityAlias, openDatabase, providerCredential, user } from '@odw/db';
import { asConnectionId, toInstantUtc, type CapabilityMap, type ResolvedCapabilities } from '@odw/domain';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { purgeCredentials } from '../cli/run.js';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { finishRun } from '../test-support/fake-engine.js';
import { API_BASE, AUTH_BASE, createFakeHub, FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FAKE_PROVIDER_ID, fakeToken, METHOD, type FakeHub } from '../test-support/fixtures/provider.js';
import { createP2Harness, type P2Harness, type P2HarnessOptions } from '../test-support/p2-harness.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

interface Ctx {
  h: P2Harness;
  hub: FakeHub;
  cookie: string;
}

async function setup(o: Partial<Pick<P2HarnessOptions, 'client' | 'optInPending' | 'extraInstances'>> = {}): Promise<Ctx> {
  const keyring = createKeyring(new MasterKey(generateKeyMaterial(), 'env', null));
  const h = createP2Harness({ keyring, ...o });
  harnesses.push(h);
  const hub = createFakeHub();
  server.use(...hub.handlers);
  const cookie = await h.signIn();
  return { h, hub, cookie };
}

const OCTOCAT = { id: 583231, login: 'octocat' };
const CLASSIC_SCOPES = 'repo, read:user, user:email';

interface ConnectionJson {
  id: string;
  provider: string;
  login: string;
  instanceBaseUrl: string;
  instanceLabel: string;
  label: string | null;
  authMethodId: string;
  status: string;
  writeCapable: boolean;
  scopes: string[];
  tokenExpiresAt: string | null;
  lastRun: { runId: string; outcome: string | null } | null;
  activeRun: { runId: string } | null;
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Connects a fine-grained token for `account` and returns the connection. */
async function connectFineGrained(c: Ctx, account = OCTOCAT, extra: Record<string, unknown> = {}): Promise<{ conn: ConnectionJson; token: string }> {
  const token = fakeToken.fineGrained();
  c.hub.grant(token, account);
  const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token, ...extra }, c.cookie);
  expect(res.status).toBe(201);
  return { conn: (await json<{ connection: ConnectionJson }>(res)).connection, token };
}

/** Runs the device flow to completion and returns the connection. */
async function connectDevice(c: Ctx): Promise<ConnectionJson> {
  const start = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie);
  expect(start.status).toBe(200);
  const { flowId, intervalSec } = await json<{ flowId: string; intervalSec: number }>(start);
  c.hub.devicePolls.push('complete');
  c.h.clock.advance(intervalSec * 1000);
  const poll = await c.h.post('/api/connections/device/poll', { flowId }, c.cookie);
  const body = await json<{ status: string; connection: ConnectionJson }>(poll);
  expect(body.status).toBe('complete');
  return body.connection;
}

function credentialRows(h: P2Harness) {
  return h.handle.db.select().from(providerCredential).all();
}

describe('GET /api/providers', () => {
  it('lists the auth methods with what this server can run', async () => {
    const c = await setup();
    const res = await c.h.get('/api/providers', c.cookie);
    expect(res.status).toBe(200);
    const { providers } = await json<{ providers: Array<{ id: string; authMethods: Array<Record<string, unknown>> }> }>(res);
    expect(providers).toHaveLength(1);
    const methods = providers[0]?.authMethods ?? [];
    expect(methods.map((m) => m['id'])).toEqual([METHOD.app, METHOD.fineGrained, METHOD.classic, METHOD.userToken]);
    expect(methods[0]).toMatchObject({ kind: 'oauth', flows: ['web', 'device'], access: 'read_only', available: true });
    expect(methods[1]).toMatchObject({
      kind: 'token',
      access: 'read_only',
      coverage: 'single_owner',
      requiredScopes: [],
      createUrl: 'https://github.com/settings/personal-access-tokens/new',
      available: true,
    });
    expect(methods[2]).toMatchObject({
      kind: 'token',
      access: 'read_write',
      coverage: 'all_accessible',
      requiredScopes: ['repo', 'read:user', 'user:email'],
      createUrl: 'https://github.com/settings/tokens/new',
    });
    expect(methods[1]).toMatchObject({ tokenLabel: 'Fine-grained token', extraFields: [], expiry: 'mandatory' });
    expect(methods[3]).toMatchObject({ kind: 'token', tokenLabel: 'API token', extraFields: ['username'], expiry: 'mandatory', available: true });
    expect(methods[0]).not.toHaveProperty('extraFields');
    expect(JSON.stringify(providers)).not.toContain(FAKE_CLIENT_SECRET);
  });

  it('marks OAuth unavailable without a client id, and device-only without a client secret', async () => {
    const none = await setup({ client: { id: false, secret: false } });
    const a = await json<{ providers: Array<{ authMethods: Array<Record<string, unknown>> }> }>(await none.h.get('/api/providers', none.cookie));
    expect(a.providers[0]?.authMethods[0]).toMatchObject({ flows: [], available: false });
    expect(a.providers[0]?.authMethods[1]).toMatchObject({ available: true });

    const idOnly = await setup({ client: { id: true, secret: false } });
    const b = await json<{ providers: Array<{ authMethods: Array<Record<string, unknown>> }> }>(await idOnly.h.get('/api/providers', idOnly.cookie));
    expect(b.providers[0]?.authMethods[0]).toMatchObject({ flows: ['device'], available: true });
  });
});

describe('POST /api/connections/token', () => {
  it('connects a fine-grained token: read-only, encrypted at rest, initial sync queued', async () => {
    const c = await setup();
    const { conn, token } = await connectFineGrained(c);
    expect(conn).toMatchObject({
      provider: FAKE_PROVIDER_ID,
      login: 'octocat',
      authMethodId: METHOD.fineGrained,
      status: 'active',
      writeCapable: false,
      scopes: [],
    });
    expect(c.h.engine.calls.requestSync).toEqual([{ connectionId: conn.id, trigger: 'initial' }]);
    expect(conn.activeRun?.runId).toBe('run-1');

    const rows = credentialRows(c.h);
    expect(rows.map((r) => r.field)).toEqual(['api_token']);
    expect(JSON.stringify(rows)).not.toContain(token);
    const stored = c.h.connections.get(asConnectionId(conn.id));
    expect(stored?.credentialScopeKey).toBe('fg:octocat');
    const creds = stored !== undefined ? c.h.credentials.read(stored) : undefined;
    expect(creds?.kind === 'token' ? creds.token.reveal() : undefined).toBe(token);

    const list = await json<{ connections: ConnectionJson[] }>(await c.h.get('/api/connections', c.cookie));
    expect(list.connections.map((x) => x.id)).toEqual([conn.id]);
    const dash = await json<{ state: string; header: { providers: Array<{ connectionId: string }> }; kpis: unknown[] }>(await c.h.get('/api/dashboard', c.cookie));
    // Connected but nothing synced yet: the dashboard lists the connection and has no data to show.
    expect(dash.state).toBe('empty');
    expect(dash.header.providers.map((p) => p.connectionId)).toEqual([conn.id]);
    expect(dash.kpis).toHaveLength(9); // the nine dashboard readings (R11: connections code does not import @odw/reports)
  });

  it('records the connected account as a confirmed identity alias', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const { aliases } = await json<{ aliases: Array<Record<string, unknown>> }>(await c.h.get('/api/identity/aliases', c.cookie));
    expect(aliases).toEqual([expect.objectContaining({ kind: 'provider_account', value: 'octocat', status: 'confirmed', connectionId: conn.id })]);
  });

  it('refuses a classic token on the fine-grained method', async () => {
    const c = await setup();
    const token = fakeToken.classic();
    c.hub.grant(token, { ...OCTOCAT, scopes: CLASSIC_SCOPES });
    const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token }, c.cookie);
    expect(res.status).toBe(422);
    expect(await json(res)).toEqual({ error: 'forbidden_scope_present' });
    expect(c.h.connections.list()).toEqual([]);
    expect(credentialRows(c.h)).toEqual([]);
    expect(c.h.engine.calls.requestSync).toEqual([]);
  });

  it('requires the write-scope acknowledgement for a classic token before calling the provider', async () => {
    const c = await setup();
    const token = fakeToken.classic();
    c.hub.grant(token, { ...OCTOCAT, scopes: CLASSIC_SCOPES });
    const body = { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.classic, token };
    for (const ack of [undefined, false]) {
      const res = await c.h.post('/api/connections/token', ack === undefined ? body : { ...body, acknowledgeWriteScope: ack }, c.cookie);
      expect(res.status).toBe(422);
      expect(await json(res)).toEqual({ error: 'write_scope_not_acknowledged' });
    }
    expect(c.hub.counts.user).toBe(0);

    const ok = await c.h.post('/api/connections/token', { ...body, acknowledgeWriteScope: true }, c.cookie);
    expect(ok.status).toBe(201);
    const { connection } = await json<{ connection: ConnectionJson }>(ok);
    expect(connection).toMatchObject({ writeCapable: true, scopes: ['repo', 'read:user', 'user:email'], authMethodId: METHOD.classic });
    expect(c.h.connections.get(asConnectionId(connection.id))?.credentialScopeKey).toBe('classic');
  });

  it('maps failed connection checks to 422 codes and provider errors to 502', async () => {
    const c = await setup();
    const attempt = async (authMethodId: string, account: Parameters<FakeHub['grant']>[1] | undefined) => {
      const token = authMethodId === METHOD.classic ? fakeToken.classic() : fakeToken.fineGrained();
      if (account !== undefined) c.hub.grant(token, account);
      const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId, token, acknowledgeWriteScope: true }, c.cookie);
      return { status: res.status, body: await json(res) };
    };
    expect(await attempt(METHOD.classic, { ...OCTOCAT, scopes: 'read:user' })).toEqual({ status: 422, body: { error: 'missing_scope' } });
    expect(await attempt(METHOD.fineGrained, undefined)).toEqual({ status: 422, body: { error: 'auth_expired' } });
    expect(await attempt(METHOD.fineGrained, { ...OCTOCAT, status: 403 })).toEqual({ status: 422, body: { error: 'pending_approval' } });
    expect(await attempt(METHOD.fineGrained, { ...OCTOCAT, status: 500 })).toEqual({ status: 502, body: { error: 'provider_unavailable' } });
    expect(await attempt(METHOD.fineGrained, { ...OCTOCAT, status: 503 })).toEqual({ status: 502, body: { error: 'provider_unavailable' } });
    expect(c.h.connections.list()).toEqual([]);
    expect(credentialRows(c.h)).toEqual([]);
  });

  it('answers 502 when the provider cannot be reached', async () => {
    const c = await setup();
    server.use(http.get(`${API_BASE}/user`, () => HttpResponse.error()));
    const token = fakeToken.fineGrained();
    const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token }, c.cookie);
    expect(res.status).toBe(502);
    expect(await json(res)).toEqual({ error: 'provider_unavailable' });
  });

  it('renews the credential of a live connection in place when the same account connects again (SC-1)', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const before = c.h.engine.calls.requestSync.length;
    // A new token for the same account, before the old one expires (docs/bitbucket-setup.md "create a new token and
    // reconnect"): first a 409 naming the live connection, which keeps its credential; confirmed, the same connection
    // with the new credential and its history kept.
    const first = fakeToken.fineGrained();
    c.hub.grant(first, OCTOCAT);
    const asked = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: first }, c.cookie);
    expect(asked.status).toBe(409);
    expect(await json(asked)).toEqual({ error: 'would_replace', connectionId: conn.id, label: null, login: 'octocat', resourceOwner: null });
    expect(credentialRows(c.h)).toHaveLength(1);
    expect(c.h.engine.calls.requestSync.length).toBe(before);
    const { conn: again, token: newToken } = await connectFineGrained(c, OCTOCAT, { confirm: 'replace' });
    expect(again.id).toBe(conn.id);
    expect(again.status).toBe('active');
    expect(c.h.connections.list()).toHaveLength(1);
    expect(credentialRows(c.h).map((r) => r.field)).toEqual(['api_token']);
    const stored = c.h.connections.get(asConnectionId(conn.id));
    const creds = stored !== undefined ? c.h.credentials.read(stored) : undefined;
    expect(creds?.kind === 'token' ? creds.token.reveal() : undefined).toBe(newToken);
    expect(c.h.engine.calls.requestSync.slice(before)).toEqual([expect.objectContaining({ connectionId: conn.id })]);
    expect(c.h.logs.join('\n')).toContain('connection.reconnected');
    // A different account is a separate connection.
    await connectFineGrained(c, { id: 1, login: 'hubot' });
    expect(c.h.connections.list()).toHaveLength(2);
  });

  it('re-authorizes a connection whose credentials were purged, keeping the connection and its data', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    expect(purgeCredentials(c.h.handle).deleted).toBeGreaterThan(0);
    expect(c.h.connections.list().map((x) => x.status)).toEqual(['needs_reauth']);
    const before = c.h.engine.calls.requestSync.length;

    const { conn: again } = await connectFineGrained(c);
    expect(again.id).toBe(conn.id);
    expect(again.status).toBe('active');
    expect(c.h.connections.list()).toHaveLength(1);
    expect(c.h.handle.db.select().from(providerCredential).all().length).toBeGreaterThan(0);
    expect(c.h.engine.calls.requestSync.slice(before)).toEqual([expect.objectContaining({ connectionId: conn.id })]);
  });

  it('re-authorizes a connection disconnected with its data kept', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const del = await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    expect(del.status).toBe(200);
    expect(c.h.connections.list().map((x) => x.status)).toEqual(['disabled']);

    const { conn: again } = await connectFineGrained(c);
    expect(again.id).toBe(conn.id);
    expect(again.status).toBe('active');
    expect(c.h.connections.list().map((x) => x.status)).toEqual(['active']);
  });

  it('rejects invalid bodies and unknown providers or methods with 400', async () => {
    const c = await setup();
    const token = fakeToken.fineGrained();
    const bodies: unknown[] = [
      {},
      { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained },
      { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: '   ' },
      { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: 'x'.repeat(4097) },
      { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token, acknowledgeWriteScope: 'yes' },
      { provider: 'nope', authMethodId: METHOD.fineGrained, token },
      { provider: '../etc', authMethodId: METHOD.fineGrained, token },
      { provider: FAKE_PROVIDER_ID, authMethodId: 'unknown_method', token },
      { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app, token },
      [token],
    ];
    for (const body of bodies) {
      const res = await c.h.post('/api/connections/token', body, c.cookie);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(await json(res)).toEqual({ error: 'invalid_body' });
    }
    const malformed = await c.h.request('/api/connections/token', {
      method: 'POST',
      headers: { origin: c.h.origin, cookie: c.cookie, 'content-type': 'application/json' },
      body: '{"token":',
    });
    expect(malformed.status).toBe(400);
    const form = await c.h.request('/api/connections/token', {
      method: 'POST',
      headers: { origin: c.h.origin, cookie: c.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${token}`,
    });
    expect(form.status).toBe(415);
    expect(c.hub.counts.user).toBe(0);
  });

  it('keeps the connection when the initial sync cannot be queued', async () => {
    const c = await setup();
    c.h.engine.failRequestSync = new Error('engine stopped');
    const { conn } = await connectFineGrained(c);
    expect(conn.activeRun).toBeNull();
    expect(c.h.connections.list()).toHaveLength(1);
    expect(c.h.logs.join('\n')).toContain('connection.initial_sync_failed');
  });
});

describe('token methods with extra fields', () => {
  const USERNAME = 'octocat@example.com';

  async function connectUserToken(c: Ctx, body: Record<string, unknown>) {
    const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.userToken, ...body }, c.cookie);
    return { status: res.status, body: await json(res) };
  }

  it('requires each listed extra field before calling the provider', async () => {
    const c = await setup();
    const token = fakeToken.fineGrained();
    c.hub.grantBasic(USERNAME, token, OCTOCAT);
    expect(await connectUserToken(c, { token })).toEqual({ status: 400, body: { error: 'missing_field' } });
    expect(await connectUserToken(c, { token, username: '   ' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(c.hub.counts.user).toBe(0);
    expect(c.h.connections.list()).toEqual([]);
  });

  it('refuses extra fields the method does not list', async () => {
    const c = await setup();
    const token = fakeToken.fineGrained();
    c.hub.grant(token, OCTOCAT);
    const attempt = async (extra: Record<string, unknown>) => {
      const res = await c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token, ...extra }, c.cookie);
      return { status: res.status, body: await json(res) };
    };
    expect(await attempt({ username: USERNAME })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await attempt({ email: 'octocat@example.com' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await connectUserToken(c, { token, username: USERNAME, email: 'octocat@example.com' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await attempt({ email: 'not-an-email' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(c.h.connections.list()).toEqual([]);
  });

  it('passes the trimmed username to validate() and keeps it, and the token, out of logs and responses', async () => {
    const c = await setup();
    const token = fakeToken.fineGrained();
    // The hub only accepts Basic credentials built from this exact username and token.
    c.hub.grantBasic(USERNAME, token, OCTOCAT);
    const res = await connectUserToken(c, { token, username: `  ${USERNAME} ` });
    expect(res.status).toBe(201);
    const conn = (res.body as unknown as { connection: ConnectionJson }).connection;
    expect(conn).toMatchObject({ provider: FAKE_PROVIDER_ID, login: 'octocat', authMethodId: METHOD.userToken, status: 'active' });

    const stored = c.h.connections.get(asConnectionId(conn.id));
    expect(stored?.credentialScopeKey).toBe('user-token');
    const creds = stored !== undefined ? c.h.credentials.read(stored) : undefined;
    expect(creds?.kind === 'token' ? creds.username : undefined).toBe(USERNAME);
    const rows = credentialRows(c.h);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(rows)).not.toContain(USERNAME);

    // A wrong username is refused by the provider, proving the field reaches the credentials.
    const other = await connectUserToken(c, { token, username: 'someone@example.com' });
    expect(other.status).toBe(422);

    const list = await c.h.get('/api/connections', c.cookie);
    const everything = [JSON.stringify(c.h.logs), ...c.h.bodies, await list.text()].join('\n');
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(USERNAME);
  });
});

describe('opt-ins', () => {
  /** Stored capabilities where commit stats are an opt-in costing 2 requests per commit at 800 requests an hour. */
  const OPT_IN_CAPS: ResolvedCapabilities = {
    manifestVersion: '1',
    resolvedAt: toInstantUtc(Date.parse('2026-01-01T00:00:00.000Z')),
    // Only the keys these tests read; the service reads states by key.
    states: {
      commits: { support: 'native', display: { label: 'Commits' } },
      commitStats: {
        support: 'partial',
        costHint: 'expensive',
        display: { label: 'Commit stats' },
        optIn: { requestsPerItem: 2, requestsPerHour: 800, skipMergeCommits: true },
      },
    } as Partial<CapabilityMap> as CapabilityMap,
    semantics: { commitDateKind: 'author', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'bytes' },
  };

  function storeCapabilities(c: Ctx, id: string, caps: ResolvedCapabilities | null): void {
    c.h.handle.sqlite
      .prepare('UPDATE provider_connection SET capabilities_json = ? WHERE id = ?')
      .run(caps === null ? null : JSON.stringify(caps), id);
  }

  const optInPath = (id: string, capability = '') => `/api/connections/${id}/opt-ins${capability === '' ? '' : `/${capability}`}`;

  it('reports stored capabilities on GET /api/connections (null before discovery)', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const before = await json<{ connections: Array<{ capabilities: unknown }> }>(await c.h.get('/api/connections', c.cookie));
    expect(before.connections[0]?.capabilities).toBeNull();
    storeCapabilities(c, conn.id, OPT_IN_CAPS);
    const after = await json<{ connections: Array<{ capabilities: ResolvedCapabilities }> }>(await c.h.get('/api/connections', c.cookie));
    expect(after.connections[0]?.capabilities).toEqual(OPT_IN_CAPS);
  });

  it('lists only the capabilities that declare an opt-in, with the time estimate', async () => {
    const pending = new Map<string, number>([['commitStats', 1234]]);
    const c = await setup({ optInPending: (_id, capability) => pending.get(capability) ?? 0 });
    const { conn } = await connectFineGrained(c);
    expect(await json(await c.h.get(optInPath(conn.id), c.cookie))).toEqual({ optIns: [] });

    storeCapabilities(c, conn.id, OPT_IN_CAPS);
    const res = await c.h.get(optInPath(conn.id), c.cookie);
    expect(res.status).toBe(200);
    // ceil(1234 * 2 / 800 * 10) / 10 = ceil(30.85) / 10 = 3.1
    expect(await json(res)).toEqual({
      optIns: [{ capability: 'commitStats', enabled: false, pendingItems: 1234, requestsPerItem: 2, requestsPerHour: 800, estimatedHours: 3.1 }],
    });

    pending.set('commitStats', 0);
    const none = await json<{ optIns: Array<{ estimatedHours: number }> }>(await c.h.get(optInPath(conn.id), c.cookie));
    expect(none.optIns[0]?.estimatedHours).toBe(0);
  });

  it('turns an opt-in on (queuing a sync) and off (not), persisting the flag', async () => {
    const c = await setup({ optInPending: () => 400 });
    const { conn } = await connectFineGrained(c);
    storeCapabilities(c, conn.id, OPT_IN_CAPS);
    const syncsBefore = c.h.engine.calls.requestSync.length;

    const on = await c.h.send('PUT', optInPath(conn.id, 'commitStats'), { enabled: true }, c.cookie);
    expect(on.status).toBe(200);
    expect(await json(on)).toEqual({ capability: 'commitStats', enabled: true, pendingItems: 400, requestsPerItem: 2, requestsPerHour: 800, estimatedHours: 1 });
    expect(getConnectionOptIns(c.h.handle.db, asConnectionId(conn.id))).toEqual({ commitStats: true });
    expect(c.h.engine.calls.requestSync.slice(syncsBefore)).toEqual([{ connectionId: conn.id, trigger: 'manual' }]);
    const listed = await json<{ optIns: Array<{ enabled: boolean }> }>(await c.h.get(optInPath(conn.id), c.cookie));
    expect(listed.optIns.map((x) => x.enabled)).toEqual([true]);

    const off = await c.h.send('PUT', optInPath(conn.id, 'commitStats'), { enabled: false }, c.cookie);
    expect(off.status).toBe(200);
    expect(await json(off)).toMatchObject({ capability: 'commitStats', enabled: false });
    expect(getConnectionOptIns(c.h.handle.db, asConnectionId(conn.id))).toEqual({ commitStats: false });
    expect(c.h.engine.calls.requestSync.slice(syncsBefore)).toHaveLength(1);
    expect(c.h.logs.some((l) => l.includes('connection.opt_in_changed'))).toBe(true);
  });

  it('answers 404 for an unknown connection or a capability without an opt-in, and 400 for a bad body', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    storeCapabilities(c, conn.id, OPT_IN_CAPS);
    const put = async (id: string, capability: string, body: unknown) => {
      const res = await c.h.send('PUT', optInPath(id, capability), body, c.cookie);
      return { status: res.status, body: await json(res) };
    };
    expect(await put('nope', 'commitStats', { enabled: true })).toEqual({ status: 404, body: { error: 'not_found' } });
    const missing = await c.h.get(optInPath('nope'), c.cookie);
    expect({ status: missing.status, body: await json(missing) }).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await put(conn.id, 'pullRequests', { enabled: true })).toEqual({ status: 404, body: { error: 'not_opt_in' } });
    expect(await put(conn.id, 'constructor', { enabled: true })).toEqual({ status: 404, body: { error: 'not_opt_in' } });
    expect(await put(conn.id, 'commitStats', { enabled: 'yes' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await put(conn.id, 'commitStats', {})).toEqual({ status: 400, body: { error: 'invalid_body' } });

    storeCapabilities(c, conn.id, null);
    expect(await put(conn.id, 'commitStats', { enabled: true })).toEqual({ status: 404, body: { error: 'not_opt_in' } });
    expect(getConnectionOptIns(c.h.handle.db, asConnectionId(conn.id))).toEqual({});
    expect(c.h.engine.calls.requestSync.filter((x) => x.trigger === 'manual')).toEqual([]);
  });

  it('refuses a cross-origin toggle', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    storeCapabilities(c, conn.id, OPT_IN_CAPS);
    const res = await c.h.send('PUT', optInPath(conn.id, 'commitStats'), { enabled: true }, c.cookie, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(getConnectionOptIns(c.h.handle.db, asConnectionId(conn.id))).toEqual({});
  });
});

describe('device flow', () => {
  it('starts, honours the interval and slow_down, and completes once', async () => {
    const c = await setup();
    const start = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie);
    expect(start.status).toBe(200);
    const started = await json<{ flowId: string; userCode: string; verificationUri: string; expiresAt: string; intervalSec: number }>(start);
    expect(started).toMatchObject({ userCode: 'WDJB-MJHT', verificationUri: `${AUTH_BASE}/login/device`, intervalSec: 5 });
    expect(started.expiresAt).toBe(new Date(c.h.clock.now().getTime() + 900_000).toISOString());
    expect(Object.keys(started).sort()).toEqual(['expiresAt', 'flowId', 'intervalSec', 'userCode', 'verificationUri']);
    const poll = () => c.h.post('/api/connections/device/poll', { flowId: started.flowId }, c.cookie).then((r) => json<{ status: string; connection?: ConnectionJson }>(r));

    // Too early: answered locally.
    expect(await poll()).toEqual({ status: 'pending' });
    expect(c.hub.counts.devicePoll).toBe(0);

    c.h.clock.advance(5000);
    expect(await poll()).toEqual({ status: 'pending' });
    expect(c.hub.counts.devicePoll).toBe(1);

    c.hub.devicePolls.push('slow_down', 'complete');
    c.h.clock.advance(5000);
    expect(await poll()).toEqual({ status: 'slow_down' });
    expect(c.hub.counts.devicePoll).toBe(2);
    // The interval is now 10 s: 5 s later is still too early.
    c.h.clock.advance(5000);
    expect(await poll()).toEqual({ status: 'pending' });
    expect(c.hub.counts.devicePoll).toBe(2);

    c.h.clock.advance(5000);
    const done = await poll();
    expect(done.status).toBe('complete');
    expect(done.connection).toMatchObject({ login: 'octocat', authMethodId: METHOD.app, writeCapable: false, status: 'active' });
    expect(done.connection?.tokenExpiresAt).toBe(new Date(c.h.clock.now().getTime() + 8 * 3600_000).toISOString());
    const stored = c.h.connections.get(asConnectionId(done.connection?.id ?? ''));
    expect(stored?.credentialScopeKey).toBe(`app:${FAKE_CLIENT_ID}`);
    expect(credentialRows(c.h).map((r) => r.field).sort()).toEqual(['access_token', 'refresh_token']);
    expect(c.h.engine.calls.requestSync).toEqual([{ connectionId: stored?.id, trigger: 'initial' }]);

    // The flow is single use.
    c.h.clock.advance(60_000);
    expect(await poll()).toEqual({ status: 'expired' });
    expect(c.hub.counts.devicePoll).toBe(3);
    // The device code never reached the browser.
    expect(c.h.bodies.join('\n')).not.toContain(c.hub.deviceCode);
  });

  it('reports denied and expired authorizations and drops the flow', async () => {
    const c = await setup();
    for (const outcome of ['access_denied', 'expired_token'] as const) {
      const start = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie);
      const { flowId } = await json<{ flowId: string }>(start);
      c.hub.devicePolls.push(outcome);
      c.h.clock.advance(5000);
      const first = await json(await c.h.post('/api/connections/device/poll', { flowId }, c.cookie));
      expect(first).toEqual({ status: outcome === 'access_denied' ? 'denied' : 'expired' });
      c.h.clock.advance(5000);
      expect(await json(await c.h.post('/api/connections/device/poll', { flowId }, c.cookie))).toEqual({ status: 'expired' });
    }
    expect(c.h.connections.list()).toEqual([]);
  });

  it('expires a flow after its lifetime without asking the provider', async () => {
    const c = await setup();
    const { flowId } = await json<{ flowId: string }>(
      await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie),
    );
    c.h.clock.advance(900_000);
    expect(await json(await c.h.post('/api/connections/device/poll', { flowId }, c.cookie))).toEqual({ status: 'expired' });
    expect(c.hub.counts.devicePoll).toBe(0);
  });

  it('answers expired for an unknown flow and 400 for a bad body', async () => {
    const c = await setup();
    expect(await json(await c.h.post('/api/connections/device/poll', { flowId: 'unknown' }, c.cookie))).toEqual({ status: 'expired' });
    const bad = await c.h.post('/api/connections/device/poll', { flowId: 42 }, c.cookie);
    expect(bad.status).toBe(400);
    const badStart = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID }, c.cookie);
    expect(badStart.status).toBe(400);
    const tokenMethod = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained }, c.cookie);
    expect(tokenMethod.status).toBe(400);
  });

  it('is unavailable without an OAuth client id', async () => {
    const c = await setup({ client: { id: false, secret: false } });
    const res = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie);
    expect(res.status).toBe(422);
    expect(await json(res)).toEqual({ error: 'method_unavailable' });
    expect(c.hub.counts.deviceCode).toBe(0);
  });

  it('maps a provider failure while starting to 502', async () => {
    const c = await setup();
    server.use(http.post(`${AUTH_BASE}/login/device/code`, () => HttpResponse.json({ message: 'down' }, { status: 500 })));
    const res = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, c.cookie);
    expect(res.status).toBe(502);
    expect(await json(res)).toEqual({ error: 'provider_unavailable' });
  });
});

describe('web flow', () => {
  async function start(c: Ctx): Promise<URL> {
    const res = await c.h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}`, c.cookie);
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location') ?? '');
  }
  const callback = (c: Ctx, q: Record<string, string>) => c.h.get(`/api/connections/oauth/callback?${new URLSearchParams(q).toString()}`, c.cookie);

  it('redirects to the provider with state and an S256 PKCE challenge, then connects on the callback', async () => {
    const c = await setup();
    const url = await start(c);
    expect(url.origin).toBe(AUTH_BASE);
    expect(url.pathname).toBe('/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(FAKE_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(`${c.h.origin}/api/connections/oauth/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state') ?? '';
    const challenge = url.searchParams.get('code_challenge') ?? '';
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    c.hub.webCodes.add('code-1');
    const res = await callback(c, { code: 'code-1', state });
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    expect(loc).toMatch(/^\/connections\?connected=/);
    const id = new URLSearchParams(loc.split('?')[1]).get('connected') ?? '';
    expect(c.h.connections.get(asConnectionId(id))).toMatchObject({ login: 'octocat', authMethodId: METHOD.app });

    const form = c.hub.lastExchange;
    const verifier = form?.get('code_verifier') ?? '';
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    expect(form?.get('redirect_uri')).toBe(`${c.h.origin}/api/connections/oauth/callback`);

    // The state is single use.
    const replay = await callback(c, { code: 'code-1', state });
    expect(replay.headers.get('location')).toBe('/connections?error=invalid_state');
  });

  it('maps a denied authorization, a missing or bad code and an unknown state to error redirects', async () => {
    const c = await setup();
    const loc = async (q: Record<string, string>) => (await callback(c, q)).headers.get('location');
    const s1 = (await start(c)).searchParams.get('state') ?? '';
    expect(await loc({ error: 'access_denied', state: s1 })).toBe('/connections?error=access_denied');
    const s2 = (await start(c)).searchParams.get('state') ?? '';
    expect(await loc({ error: 'server_error', state: s2 })).toBe('/connections?error=oauth_failed');
    const s3 = (await start(c)).searchParams.get('state') ?? '';
    expect(await loc({ state: s3 })).toBe('/connections?error=oauth_failed');
    const s4 = (await start(c)).searchParams.get('state') ?? '';
    expect(await loc({ code: 'not-issued', state: s4 })).toBe('/connections?error=oauth_failed');
    expect(await loc({ code: 'x' })).toBe('/connections?error=invalid_state');
    expect(await loc({ code: 'x', state: 'forged' })).toBe('/connections?error=invalid_state');
    expect(c.h.connections.list()).toEqual([]);
  });

  it('expires the state after ten minutes', async () => {
    const c = await setup();
    const state = (await start(c)).searchParams.get('state') ?? '';
    c.hub.webCodes.add('code-2');
    c.h.clock.advance(10 * 60_000);
    expect((await callback(c, { code: 'code-2', state })).headers.get('location')).toBe('/connections?error=invalid_state');
    expect(c.hub.counts.exchange).toBe(0);
  });

  it('redirects with method_unavailable when the client secret is not configured', async () => {
    const c = await setup({ client: { id: true, secret: false } });
    const res = await c.h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}`, c.cookie);
    expect(res.headers.get('location')).toBe('/connections?error=method_unavailable');
    const unknown = await c.h.get('/api/connections/oauth/nope/start', c.cookie);
    expect(unknown.headers.get('location')).toBe('/connections?error=invalid_body');
  });
});

describe('DELETE /api/connections/:id', () => {
  it('keep: disables the connection, deletes its credentials, cancels its jobs', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const res = await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ revoke: 'not_supported', dataDeleted: false, instanceBaseUrl: API_BASE });
    expect(c.h.connections.get(asConnectionId(conn.id))?.status).toBe('disabled');
    expect(credentialRows(c.h)).toEqual([]);
    expect(c.h.engine.calls.cancelConnection).toEqual([conn.id]);

    const sync = await c.h.post(`/api/connections/${conn.id}/sync`, undefined, c.cookie);
    expect(sync.status).toBe(409);
    expect(await json(sync)).toEqual({ error: 'connection_disabled' });
  });

  it('delete: reports walCheckpoint pending (and warns without the connection id) when another reader blocks the checkpoint', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const reader = openDatabase(c.h.handle.sqlite.name, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM provider_connection').get();
    try {
      const res = await c.h.del(`/api/connections/${conn.id}?data=delete`, c.cookie);
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ revoke: 'not_supported', dataDeleted: true, instanceBaseUrl: API_BASE, walCheckpoint: 'pending' });
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    expect(c.h.connections.list()).toEqual([]);
    const warning = c.h.logs.find((l) => l.includes('db.wal_checkpoint_pending'));
    expect(warning).toContain('"reason":"disconnect"');
    expect(warning).toContain('"busy":1');
    expect(warning).not.toContain(conn.id);
  });

  it('delete: removes the connection and its data', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const res = await c.h.del(`/api/connections/${conn.id}?data=delete`, c.cookie);
    expect(await json(res)).toEqual({ revoke: 'not_supported', dataDeleted: true, instanceBaseUrl: API_BASE });
    expect(c.h.connections.list()).toEqual([]);
    expect((await c.h.get(`/api/connections/${conn.id}/coverage`, c.cookie)).status).toBe(404);
    const { aliases } = await json<{ aliases: unknown[] }>(await c.h.get('/api/identity/aliases', c.cookie));
    expect(aliases).toEqual([]);
  });

  it('revokes an OAuth grant at the provider, and reports a failed revocation', async () => {
    const c = await setup();
    const conn = await connectDevice(c);
    const res = await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    expect(await json(res)).toEqual({ revoke: 'revoked', dataDeleted: false, instanceBaseUrl: API_BASE });
    expect(c.hub.counts.revoke).toBe(1);

    const c2 = await setup();
    const conn2 = await connectDevice(c2);
    c2.hub.revokeStatus = 500;
    const res2 = await c2.h.del(`/api/connections/${conn2.id}?data=delete`, c2.cookie);
    expect(await json(res2)).toEqual({ revoke: 'failed', dataDeleted: true, instanceBaseUrl: API_BASE });
    expect(c2.h.connections.list()).toEqual([]);
  });

  it('refreshes an expired access token before revoking the grant with it', async () => {
    const c = await setup();
    const conn = await connectDevice(c);
    const original = c.hub.issued[0];
    // Past the 8 h access-token lifetime: the stored token can no longer identify the grant.
    c.h.clock.advance(9 * 3600_000);
    const sent: unknown[] = [];
    server.use(
      http.delete(`${API_BASE}/applications/:clientId/grant`, async ({ request }) => {
        sent.push(((await request.clone().json()) as { access_token?: unknown }).access_token);
        return undefined;
      }),
    );
    const res = await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    expect(await json(res)).toEqual({ revoke: 'revoked', dataDeleted: false, instanceBaseUrl: API_BASE });
    expect(c.hub.counts.refresh).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toBe(original);
    expect(sent[0]).toBe(c.hub.issued[2]);
    expect(credentialRows(c.h)).toEqual([]);
  });

  it('still disconnects when the revocation endpoint cannot be reached', async () => {
    const c = await setup();
    const conn = await connectDevice(c);
    server.use(http.delete(`${API_BASE}/applications/:clientId/grant`, () => HttpResponse.error()));
    const res = await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    expect(await json(res)).toEqual({ revoke: 'failed', dataDeleted: false, instanceBaseUrl: API_BASE });
    expect(credentialRows(c.h)).toEqual([]);
  });

  it('requires ?data=keep|delete and a known id', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    for (const q of ['', '?data=', '?data=all', '?data=keep_data']) {
      const res = await c.h.del(`/api/connections/${conn.id}${q}`, c.cookie);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ error: 'invalid_body' });
    }
    expect(c.h.connections.list()).toHaveLength(1);
    const unknown = await c.h.del('/api/connections/00000000-0000-4000-8000-000000000000?data=keep', c.cookie);
    expect(unknown.status).toBe(404);
    expect(await json(unknown)).toEqual({ error: 'connection_not_found' });
  });
});

describe('sync and coverage', () => {
  it('queues manual syncs, deduplicating against the open run', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const first = await c.h.post(`/api/connections/${conn.id}/sync`, undefined, c.cookie);
    expect(first.status).toBe(202);
    expect(await json(first)).toEqual({ runId: 'run-1', deduped: true });

    finishRun(c.h.engine, 'run-1', 'ok', c.h.clock.now());
    const second = await c.h.post(`/api/connections/${conn.id}/sync`, undefined, c.cookie);
    expect(await json(second)).toEqual({ runId: 'run-2', deduped: false });
    expect(c.h.engine.calls.requestSync.at(-1)).toEqual({ connectionId: conn.id, trigger: 'manual' });

    const { connections } = await json<{ connections: ConnectionJson[] }>(await c.h.get('/api/connections', c.cookie));
    expect(connections[0]?.lastRun).toMatchObject({ runId: 'run-1', outcome: 'ok' });
    expect(connections[0]?.activeRun).toMatchObject({ runId: 'run-2' });

    expect((await c.h.post('/api/connections/unknown-id/sync', undefined, c.cookie)).status).toBe(404);
  });

  it('serves the sync view, filtered by connection, and 404 for an unknown connection', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    await connectFineGrained(c, { id: 2, login: 'hubot' });
    const all = await json<{ runs: Array<{ connectionId: string }> }>(await c.h.get('/api/sync', c.cookie));
    expect(all.runs).toHaveLength(2);
    const one = await json<{ runs: Array<{ connectionId: string }>; jobs: unknown[] }>(await c.h.get(`/api/sync?connectionId=${conn.id}`, c.cookie));
    expect(one.runs.map((r) => r.connectionId)).toEqual([conn.id]);
    expect(one.jobs).toEqual([]);
    const missing = await c.h.get('/api/sync?connectionId=unknown-id', c.cookie);
    expect(missing.status).toBe(404);
    expect(await json(missing)).toEqual({ error: 'connection_not_found' });
  });

  it('cancels a run once', async () => {
    const c = await setup();
    await connectFineGrained(c);
    expect(await json(await c.h.post('/api/sync/runs/run-1/cancel', undefined, c.cookie))).toEqual({ cancelled: true });
    expect(await json(await c.h.post('/api/sync/runs/run-1/cancel', undefined, c.cookie))).toEqual({ cancelled: false });
    expect(await json(await c.h.post(`/api/sync/runs/${'r'.repeat(129)}/cancel`, undefined, c.cookie))).toEqual({ cancelled: false });
    expect(c.h.engine.calls.cancelRun).toEqual(['run-1', 'run-1']);
  });

  it('serves the coverage report', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const res = await c.h.get(`/api/connections/${conn.id}/coverage`, c.cookie);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ connectionId: conn.id, unreachable: [], restricted: [] });
  });
});

describe('identity review', () => {
  function suggest(h: P2Harness, id: string, gitName: string): void {
    const developerId = developersRepo.ensurePrimary(h.handle.db);
    h.handle.db.insert(identityAlias).values({ id, developerId, kind: 'git_name', gitName, status: 'suggested', source: 'observed_in_commits' }).run();
  }

  it('confirms, rejects and confirms all suggested aliases', async () => {
    const c = await setup();
    suggest(c.h, 'alias-a', 'Octo Cat');
    suggest(c.h, 'alias-b', 'octo');
    suggest(c.h, 'alias-c', 'The Octocat');
    const statusOf = async () =>
      Object.fromEntries(
        (await json<{ aliases: Array<{ id: string; status: string }> }>(await c.h.get('/api/identity/aliases', c.cookie))).aliases.map((a) => [a.id, a.status]),
      );
    expect(await statusOf()).toEqual({ 'alias-a': 'suggested', 'alias-b': 'suggested', 'alias-c': 'suggested' });

    const zero = { attributed: 0, unattributed: 0, promoted: 0, statsJobsEnqueued: 0 };
    expect(await json(await c.h.post('/api/identity/aliases/alias-a/confirm', undefined, c.cookie))).toEqual({
      alias: expect.objectContaining({ id: 'alias-a', status: 'confirmed', evidenceCount: 0 }),
      reattribution: zero,
    });
    expect(await json(await c.h.post('/api/identity/aliases/alias-b/reject', undefined, c.cookie))).toEqual({
      alias: expect.objectContaining({ id: 'alias-b', status: 'rejected' }),
      reattribution: zero,
    });
    expect(await statusOf()).toEqual({ 'alias-a': 'confirmed', 'alias-b': 'rejected', 'alias-c': 'suggested' });

    expect(await json(await c.h.post('/api/identity/aliases/confirm-all', undefined, c.cookie))).toEqual({
      confirmed: 1,
      aliases: expect.any(Array),
      reattribution: zero,
    });
    expect(await statusOf()).toEqual({ 'alias-a': 'confirmed', 'alias-b': 'rejected', 'alias-c': 'confirmed' });

    const unknown = await c.h.post('/api/identity/aliases/nope/confirm', undefined, c.cookie);
    expect(unknown.status).toBe(404);
    expect(await json(unknown)).toEqual({ error: 'not_found' });
    expect(c.h.engine.calls.reattribute).toHaveLength(3);
  });
});

describe('several connections of one provider (P8-A31)', () => {
  const GHES = 'https://ghe.example.test';
  const HUBOT = { id: 108, login: 'hubot' };

  /** Answers GET {GHES}/user for the tokens granted here (the GHES host is never the fake hub's). */
  function ghesHost() {
    const grants = new Map<string, { id: number; login: string }>();
    const seen: string[] = [];
    server.use(
      http.get(`${GHES}/user`, ({ request }) => {
        seen.push(new URL(request.url).host);
        const account = grants.get((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
        if (account === undefined) return HttpResponse.json({ message: 'Bad credentials' }, { status: 401 });
        return HttpResponse.json({ id: account.id, login: account.login, email: `${account.login}@example.com` });
      }),
    );
    return { grant: (token: string, account: { id: number; login: string }) => void grants.set(token, account), seen };
  }

  const connectAt = (c: Ctx, body: Record<string, unknown>) => c.h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, ...body }, c.cookie);

  it('lists every configured instance, primary first, with only token methods on an extra one', async () => {
    const c = await setup({ extraInstances: [GHES] });
    const { providers } = await json<{ providers: Array<{ authMethods: Array<{ id: string }>; instances: Array<{ baseUrl: string; label: string; primary: boolean; authMethods: Array<{ id: string; kind: string }> }> }> }>(
      await c.h.get('/api/providers', c.cookie),
    );
    const instances = providers[0]?.instances ?? [];
    expect(instances.map((i) => [i.baseUrl, i.label, i.primary])).toEqual([
      [API_BASE, new URL(AUTH_BASE).host, true],
      [GHES, new URL(GHES).host, false],
    ]);
    expect(instances[0]?.authMethods.map((m) => m.id)).toEqual(providers[0]?.authMethods.map((m) => m.id));
    expect(instances[1]?.authMethods.map((m) => m.id)).toEqual([METHOD.fineGrained, METHOD.classic, METHOD.userToken]);
    expect(instances[1]?.authMethods.every((m) => m.kind === 'token')).toBe(true);
  });

  it('lists the single primary instance when no extra instance is configured', async () => {
    const c = await setup();
    const { providers } = await json<{ providers: Array<{ instances: Array<{ baseUrl: string; primary: boolean }> }> }>(await c.h.get('/api/providers', c.cookie));
    expect(providers[0]?.instances.map((i) => [i.baseUrl, i.primary])).toEqual([[API_BASE, true]]);
  });

  it('adds a second account of the same instance as its own connection with its own credential', async () => {
    const c = await setup();
    const first = await connectFineGrained(c);
    const second = await connectFineGrained(c, HUBOT);
    expect(second.conn.id).not.toBe(first.conn.id);
    expect([first.conn, second.conn].map((x) => [x.login, x.instanceBaseUrl, x.instanceLabel, x.label])).toEqual([
      ['octocat', API_BASE, new URL(AUTH_BASE).host, null],
      ['hubot', API_BASE, new URL(AUTH_BASE).host, null],
    ]);
    const { connections } = await json<{ connections: ConnectionJson[] }>(await c.h.get('/api/connections', c.cookie));
    expect(connections.map((x) => x.login).sort()).toEqual(['hubot', 'octocat']);
    expect(credentialRows(c.h)).toHaveLength(2);
    expect(c.h.engine.calls.requestSync.map((r) => r.connectionId).sort()).toEqual([first.conn.id, second.conn.id].sort());
    expect(c.h.bodies.join('\n')).not.toContain(first.token);
    expect(c.h.bodies.join('\n')).not.toContain(second.token);
  });

  it('connects a token to an extra instance against that host only, apart from the same account id on the primary', async () => {
    const c = await setup({ extraInstances: [GHES] });
    const ghes = ghesHost();
    const cloud = await connectFineGrained(c);
    const token = fakeToken.fineGrained();
    ghes.grant(token, OCTOCAT);
    const before = c.hub.counts.user;
    const res = await connectAt(c, { token, instanceBaseUrl: `${GHES}/` });
    expect(res.status).toBe(201);
    const conn = (await json<{ connection: ConnectionJson }>(res)).connection;
    expect(conn).toMatchObject({ login: 'octocat', instanceBaseUrl: GHES, instanceLabel: new URL(GHES).host, label: null });
    expect(conn.id).not.toBe(cloud.conn.id);
    // The token went to the GHES host only.
    expect(ghes.seen.length).toBeGreaterThan(0);
    expect(new Set(ghes.seen)).toEqual(new Set([new URL(GHES).host]));
    expect(c.hub.counts.user).toBe(before);
    // One account id on two instances: two connections, two confirmed aliases, never merged.
    const aliases = c.h.handle.db.select().from(identityAlias).all().filter((a) => a.kind === 'provider_account');
    expect(aliases.map((a) => a.instanceBaseUrl).sort()).toEqual([API_BASE, GHES]);
    expect(c.h.connections.list().map((x) => x.instanceBaseUrl).sort()).toEqual([API_BASE, GHES]);
  });

  it('refuses an instance this server does not serve before sending anything (unknown_instance)', async () => {
    const c = await setup({ extraInstances: [GHES] });
    const token = fakeToken.fineGrained();
    c.hub.grant(token, OCTOCAT);
    for (const instanceBaseUrl of ['https://elsewhere.example.test', 'not a url', `${GHES}/api/v3`]) {
      const res = await connectAt(c, { token, instanceBaseUrl });
      expect(res.status, instanceBaseUrl).toBe(400);
      expect(await json(res)).toEqual({ error: 'unknown_instance' });
    }
    expect((await connectAt(c, { token, instanceBaseUrl: '' })).status).toBe(400);
    expect(c.hub.counts.user).toBe(0);
    expect(c.h.connections.list()).toEqual([]);
    expect(c.h.logs.join('\n')).not.toContain('elsewhere.example.test');
  });

  it('runs OAuth on the primary instance only: device and web start on an extra one are method_unavailable', async () => {
    const c = await setup({ extraInstances: [GHES] });
    const device = await c.h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app, instanceBaseUrl: GHES }, c.cookie);
    expect(device.status).toBe(422);
    expect(await json(device)).toEqual({ error: 'method_unavailable' });
    const web = await c.h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}&instanceBaseUrl=${encodeURIComponent(GHES)}`, c.cookie);
    expect(web.headers.get('location')).toBe('/connections?error=method_unavailable');
    const unknown = await c.h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}&instanceBaseUrl=${encodeURIComponent('https://elsewhere.example.test')}`, c.cookie);
    expect(unknown.headers.get('location')).toBe('/connections?error=unknown_instance');
    expect(c.hub.counts.deviceCode).toBe(0);
    // Naming the primary instance explicitly is the same as naming none.
    const primary = await c.h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}&instanceBaseUrl=${encodeURIComponent(API_BASE)}`, c.cookie);
    expect(new URL(primary.headers.get('location') ?? '').origin).toBe(AUTH_BASE);
  });
});

describe('PATCH /api/connections/:id', () => {
  const rename = (c: Ctx, id: string, body: unknown, headers: Record<string, string> = {}) => c.h.send('PATCH', `/api/connections/${id}`, body, c.cookie, headers);

  it('names a connection (trimmed), keeps the name on reconnect and clears it with null', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const res = await rename(c, conn.id, { label: '  Work account  ' });
    expect(res.status).toBe(200);
    expect((await json<{ connection: ConnectionJson }>(res)).connection).toMatchObject({ id: conn.id, label: 'Work account', login: 'octocat' });
    const listed = await json<{ connections: ConnectionJson[] }>(await c.h.get('/api/connections', c.cookie));
    expect(listed.connections[0]?.label).toBe('Work account');
    // Connecting the same account again renews the credential in place and keeps the name.
    await connectFineGrained(c, OCTOCAT, { confirm: 'replace' });
    expect(c.h.connections.get(asConnectionId(conn.id))?.label).toBe('Work account');
    const cleared = await rename(c, conn.id, { label: null });
    expect((await json<{ connection: ConnectionJson }>(cleared)).connection.label).toBeNull();
    // The log line says a connection was renamed, never the name.
    const lines = c.h.logs.filter((l) => l.includes('connection.renamed'));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).not.toContain('Work account');
  });

  it('refuses names that are blank, too long or hold control characters, and unknown fields', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    for (const body of [{}, { label: '' }, { label: '   ' }, { label: 'x'.repeat(65) }, { label: 'a\nb' }, { label: 'a\u0000b' }, { label: 'a b' }, { label: 7 }, { label: 'ok', extra: true }]) {
      const res = await rename(c, conn.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await json(res)).toEqual({ error: 'invalid_body' });
    }
    expect((await rename(c, conn.id, { label: 'x'.repeat(64) })).status).toBe(200);
    expect(c.h.connections.get(asConnectionId(conn.id))?.label).toBe('x'.repeat(64));
  });

  it('answers 404 for an unknown connection and 403 for a cross-origin rename', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    const missing = await rename(c, 'no-such-connection', { label: 'Work' });
    expect(missing.status).toBe(404);
    expect(await json(missing)).toEqual({ error: 'connection_not_found' });
    const cross = await rename(c, conn.id, { label: 'Work' }, { origin: 'https://evil.example' });
    expect(cross.status).toBe(403);
    expect(c.h.connections.get(asConnectionId(conn.id))?.label).toBeNull();
  });
});

describe('access control', () => {
  const ROUTES: Array<{ method: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT'; path: string }> = [
    { method: 'GET', path: '/api/providers' },
    { method: 'GET', path: '/api/connections' },
    { method: 'POST', path: '/api/connections/token' },
    { method: 'POST', path: '/api/connections/device/start' },
    { method: 'POST', path: '/api/connections/device/poll' },
    { method: 'GET', path: '/api/connections/oauth/callback?code=a&state=b' },
    { method: 'GET', path: `/api/connections/oauth/${FAKE_PROVIDER_ID}/start` },
    { method: 'PATCH', path: '/api/connections/c1' },
    { method: 'DELETE', path: '/api/connections/c1?data=keep' },
    { method: 'POST', path: '/api/connections/c1/sync' },
    { method: 'GET', path: '/api/connections/c1/coverage' },
    { method: 'GET', path: '/api/connections/c1/opt-ins' },
    { method: 'PUT', path: '/api/connections/c1/opt-ins/commitStats' },
    { method: 'GET', path: '/api/sync' },
    { method: 'POST', path: '/api/sync/runs/run-1/cancel' },
    { method: 'GET', path: '/api/identity/aliases' },
    { method: 'POST', path: '/api/identity/aliases/confirm-all' },
    { method: 'POST', path: '/api/identity/aliases/a1/confirm' },
    { method: 'POST', path: '/api/identity/aliases/a1/reject' },
    { method: 'POST', path: '/api/identity/aliases' },
    { method: 'PATCH', path: '/api/repos/r1' },
    { method: 'PUT', path: '/api/repos/settings' },
    { method: 'POST', path: '/api/repos/groups' },
    { method: 'DELETE', path: '/api/repos/groups/g1' },
  ];
  /** Read routes: admin-only like the routes above (they expose connection and repository data). */
  const READ_ROUTES: Array<{ method: 'GET'; path: string }> = [
    { method: 'GET', path: '/api/dashboard' },
    { method: 'GET', path: '/api/dashboard?year=2026' },
    { method: 'GET', path: '/api/repos' },
  ];

  const withBody = (m: string) => m === 'POST' || m === 'PATCH' || m === 'PUT';
  const send = (h: P2Harness, r: { method: string; path: string }, headers: Record<string, string>) =>
    h.request(r.path, { method: r.method, headers: withBody(r.method) ? { ...headers, 'content-type': 'application/json' } : headers, ...(withBody(r.method) ? { body: '{}' } : {}) });

  it('answers 401 without a session', async () => {
    const c = await setup();
    for (const r of [...ROUTES, ...READ_ROUTES]) {
      const res = await send(c.h, r, { origin: c.h.origin });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
      expect(await json(res)).toEqual({ error: 'unauthorized' });
    }
    expect(c.hub.counts).toEqual({ user: 0, deviceCode: 0, devicePoll: 0, refresh: 0, exchange: 0, revoke: 0 });
  });

  it('answers 403 for a cross-origin or origin-less write', async () => {
    const c = await setup();
    for (const r of ROUTES.filter((x) => x.method !== 'GET')) {
      for (const headers of [{ origin: 'https://evil.example', cookie: c.cookie }, { cookie: c.cookie }]) {
        const res = await send(c.h, r, headers);
        expect(res.status, `${r.method} ${r.path}`).toBe(403);
      }
    }
    expect(c.h.engine.calls.cancelRun).toEqual([]);
  });

  it('answers 403 for a signed-in user who is not the admin', async () => {
    const c = await setup();
    c.h.handle.db.update(user).set({ role: 'member' }).run();
    for (const r of ROUTES) {
      const res = await send(c.h, r, { origin: c.h.origin, cookie: c.cookie });
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
      expect(await json(res)).toEqual({ error: 'forbidden' });
    }
    for (const r of READ_ROUTES) {
      const res = await send(c.h, r, { origin: c.h.origin, cookie: c.cookie });
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
      expect(await json(res)).toEqual({ error: 'forbidden' });
    }
    expect(c.h.engine.calls.reattribute).toEqual([]);
  });
});

describe('request log', () => {
  it('records the route template, never the connection id or query values', async () => {
    const c = await setup();
    const { conn } = await connectFineGrained(c);
    await c.h.get(`/api/connections/${conn.id}/coverage`, c.cookie);
    await c.h.del(`/api/connections/${conn.id}?data=keep`, c.cookie);
    const requestLines = c.h.logs.filter((l) => l.includes('"req"'));
    expect(requestLines.some((l) => l.includes('/api/connections/:id/coverage'))).toBe(true);
    expect(requestLines.some((l) => l.includes('"route":"/api/connections/:id"'))).toBe(true);
    for (const l of requestLines) {
      expect(l).not.toContain(conn.id);
      expect(l).not.toContain('data=keep');
    }
  });
});
