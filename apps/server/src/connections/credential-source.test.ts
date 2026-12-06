// The stored-credential source: encryption at rest, lazy single-flight refresh, and needs_reauth on dead refresh
// tokens. Provider hosts are the MSW fake; refresh requests are counted there.
import { providerCredential } from '@odw/db';
import { asConnectionId, type ConnectionId } from '@odw/domain';
import { isProviderFailure } from '@odw/provider-sdk';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { API_BASE, AUTH_BASE, createFakeHub, FAKE_PROVIDER_ID, fakeToken, METHOD, type FakeHub } from '../test-support/fixtures/provider.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { REFRESH_SKEW_MS } from './credential-source.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

const ACCESS_TTL_MS = 8 * 3600_000;
const signal = () => new AbortController().signal;

interface Ctx {
  h: P2Harness;
  hub: FakeHub;
  cookie: string;
  id: ConnectionId;
}

async function setup(kind: 'oauth' | 'token' = 'oauth'): Promise<Ctx> {
  const h = createP2Harness({ keyring: createKeyring(new MasterKey(generateKeyMaterial(), 'env', null)) });
  harnesses.push(h);
  const hub = createFakeHub();
  server.use(...hub.handlers);
  const cookie = await h.signIn();
  let id: string;
  if (kind === 'token') {
    const token = fakeToken.fineGrained();
    hub.grant(token, { id: 1, login: 'octocat' });
    const res = await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token }, cookie);
    id = ((await res.json()) as { connection: { id: string } }).connection.id;
  } else {
    const start = await h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, cookie);
    const { flowId } = (await start.json()) as { flowId: string };
    hub.devicePolls.push('complete');
    h.clock.advance(5000);
    const poll = await h.post('/api/connections/device/poll', { flowId }, cookie);
    id = ((await poll.json()) as { connection: { id: string } }).connection.id;
  }
  return { h, hub, cookie, id: asConnectionId(id) };
}

const accessTokenOf = (c: Awaited<ReturnType<P2Harness['credentials']['read']>>) => (c?.kind === 'oauth' ? c.tokens.accessToken.reveal() : undefined);
const refreshTokenOf = (c: Awaited<ReturnType<P2Harness['credentials']['read']>>) => (c?.kind === 'oauth' ? c.tokens.refreshToken?.reveal() : undefined);

function stored(c: Ctx) {
  const conn = c.h.connections.get(c.id);
  if (conn === undefined) throw new Error('connection missing');
  return c.h.credentials.read(conn);
}

async function authFailure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (isProviderFailure(err)) return err.error.kind;
    throw err;
  }
  throw new Error('expected a failure');
}

describe('credential source', () => {
  it('stores ciphertext only and reads back the same credentials', async () => {
    const c = await setup();
    const creds = stored(c);
    const access = accessTokenOf(creds) ?? '';
    const refresh = refreshTokenOf(creds) ?? '';
    expect(c.hub.issued).toEqual([access, refresh]);
    const rows = c.h.handle.db.select().from(providerCredential).all();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.ciphertext).not.toContain(access);
      expect(r.ciphertext).not.toContain(refresh);
    }
    expect(c.h.credentials.tokenExpiresAt(c.id)).toBe(new Date(c.h.clock.now().getTime() + ACCESS_TTL_MS).toISOString());
  });

  it('returns the stored token without refreshing while it is fresh', async () => {
    const c = await setup();
    const before = accessTokenOf(stored(c));
    c.h.clock.advance(ACCESS_TTL_MS - REFRESH_SKEW_MS - 60_000);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(accessTokenOf(await handle.get(signal()))).toBe(before);
    expect(c.hub.counts.refresh).toBe(0);
  });

  it('refreshes once for concurrent callers when the token is about to expire, and stores the rotated pair', async () => {
    const c = await setup();
    const old = stored(c);
    c.h.clock.advance(ACCESS_TTL_MS - REFRESH_SKEW_MS + 1000);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    const results = await Promise.all(Array.from({ length: 5 }, () => handle.get(signal())));
    expect(c.hub.counts.refresh).toBe(1);
    const fresh = new Set(results.map(accessTokenOf));
    expect(fresh.size).toBe(1);
    expect(fresh.has(accessTokenOf(old))).toBe(false);

    const now = stored(c);
    expect(accessTokenOf(now)).toBe(accessTokenOf(results[0]));
    expect(refreshTokenOf(now)).not.toBe(refreshTokenOf(old));
    expect(c.h.connections.get(c.id)?.status).toBe('active');
    expect(c.h.logs.join('\n')).toContain('credential.refreshed');
    // A later explicit refresh starts a new exchange.
    await handle.refresh(signal());
    expect(c.hub.counts.refresh).toBe(2);
  });

  it('retries a rejected access token once after a refresh (validateConnection)', async () => {
    const c = await setup();
    server.use(http.get(`${API_BASE}/user`, () => HttpResponse.json({ message: 'Bad credentials' }, { status: 401 }), { once: true }));
    const conn = c.h.connections.get(c.id);
    if (conn === undefined) throw new Error('connection missing');
    const adapter = await c.h.factory.adapterFor(conn, await c.h.credentials.forConnection(c.id, signal()), signal());
    const check = await adapter.validateConnection(signal());
    expect(check).toMatchObject({ ok: true, account: { username: 'octocat' } });
    expect(c.hub.counts.refresh).toBe(1);
  });

  it('marks the connection needs_reauth when the refresh token is refused', async () => {
    const c = await setup();
    c.hub.refreshFails = true;
    c.h.clock.advance(ACCESS_TTL_MS);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(await authFailure(handle.get(signal()))).toBe('AuthExpired');
    expect(c.hub.counts.refresh).toBe(1);
    expect(c.h.connections.get(c.id)?.status).toBe('needs_reauth');
    expect(c.h.logs.join('\n')).toContain('credential.needs_reauth');
    // The dead tokens are deleted, not carried into backups (§12.7 "Refresh revoked").
    expect(c.h.handle.db.select().from(providerCredential).all()).toHaveLength(0);
  });

  it('keeps the stored tokens when the refresh is refused for a client error, so fixing the config recovers (SC-3)', async () => {
    const c = await setup();
    const before = stored(c);
    // A rotated client secret (invalid_client) or an App misconfiguration (unauthorized_client) is not a dead grant.
    c.hub.refreshFails = true;
    c.hub.refreshErrorCode = 'invalid_client';
    c.h.clock.advance(ACCESS_TTL_MS);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(await authFailure(handle.get(signal()))).toBe('AuthExpired');
    expect(c.h.connections.get(c.id)?.status).toBe('needs_reauth');
    expect(c.h.handle.db.select().from(providerCredential).all()).toHaveLength(2);
    expect(refreshTokenOf(stored(c))).toBe(refreshTokenOf(before));
    // The operator fixes the configuration: the next refresh succeeds with the kept refresh token.
    c.hub.refreshFails = false;
    const fresh = await handle.refresh(signal());
    expect(accessTokenOf(fresh)).not.toBe(accessTokenOf(before));
    expect(c.hub.counts.refresh).toBe(2);
  });

  it('marks needs_reauth without a request when the refresh token itself has expired', async () => {
    const c = await setup();
    c.h.clock.advance(185 * 24 * 3600_000);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(await authFailure(handle.get(signal()))).toBe('AuthExpired');
    expect(c.hub.counts.refresh).toBe(0);
    expect(c.h.connections.get(c.id)?.status).toBe('needs_reauth');
    expect(c.h.handle.db.select().from(providerCredential).all()).toHaveLength(0);
  });

  it('marks needs_reauth when no credentials are stored, and refuses refresh of a token credential', async () => {
    const c = await setup('token');
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(await authFailure(handle.refresh(signal()))).toBe('AuthExpired');
    expect(c.h.connections.get(c.id)?.status).toBe('needs_reauth');
    // Not a revoked refresh (§12.7 "401"): the token credential stays stored.
    expect(c.h.handle.db.select().from(providerCredential).all().length).toBeGreaterThan(0);

    const d = await setup();
    d.h.handle.db.delete(providerCredential).run();
    const h2 = await d.h.credentials.forConnection(d.id, signal());
    expect(await authFailure(h2.get(signal()))).toBe('AuthExpired');
    expect(d.h.connections.get(d.id)?.status).toBe('needs_reauth');
  });

  it('refuses an unknown connection', async () => {
    const c = await setup();
    expect(await authFailure(c.h.credentials.forConnection(asConnectionId('00000000-0000-4000-8000-00000000abcd'), signal()))).toBe('AuthExpired');
  });

  it('keeps the shared refresh running when one caller aborts', async () => {
    const c = await setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => undefined;
    const reached = new Promise<void>((r) => (entered = r));
    // Holds the refresh exchange until released, then falls through to the fake hub's handler.
    server.use(
      http.post(`${AUTH_BASE}/login/oauth/access_token`, async () => {
        entered();
        await gate;
      }),
    );
    c.h.clock.advance(ACCESS_TTL_MS);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    const ac = new AbortController();
    const a = handle.get(ac.signal);
    const b = handle.get(signal());
    await reached;
    ac.abort(new Error('caller gone'));
    await expect(a).rejects.toThrow('caller gone');
    release();
    const creds = await b;
    expect(accessTokenOf(creds)).toBe(accessTokenOf(stored(c)));
    expect(c.hub.counts.refresh).toBe(1);
    // An already-aborted caller is refused before anything happens.
    const aborted = AbortSignal.abort(new Error('already aborted'));
    await expect(handle.get(aborted)).rejects.toThrow('already aborted');
  });

  it('keeps the old refresh token when the provider does not rotate it', async () => {
    const c = await setup();
    const old = refreshTokenOf(stored(c));
    const access = fakeToken.access();
    server.use(
      http.post(`${AUTH_BASE}/login/oauth/access_token`, () => HttpResponse.json({ access_token: access, token_type: 'bearer', expires_in: 3600 }), {
        once: true,
      }),
    );
    c.h.clock.advance(ACCESS_TTL_MS);
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect(accessTokenOf(await handle.get(signal()))).toBe(access);
    const now = stored(c);
    expect(accessTokenOf(now)).toBe(access);
    expect(refreshTokenOf(now)).toBe(old);
    expect(c.h.credentials.tokenExpiresAt(c.id)).toBe(new Date(c.h.clock.now().getTime() + 3600_000).toISOString());
  });

  it('reports a token credential without expiry as null', async () => {
    const c = await setup('token');
    expect(c.h.credentials.tokenExpiresAt(c.id)).toBeNull();
  });

  it('disconnects with revoke=failed when the stored credentials cannot be decrypted', async () => {
    const c = await setup();
    // Swap the two ciphertexts: each one now fails its authentication tag (AAD names the field).
    const rows = c.h.handle.db.select().from(providerCredential).all();
    const [a, b] = rows;
    if (a === undefined || b === undefined) throw new Error('expected two rows');
    c.h.handle.db.delete(providerCredential).run();
    c.h.handle.db.insert(providerCredential).values([
      { ...a, ciphertext: b.ciphertext, nonce: b.nonce },
      { ...b, ciphertext: a.ciphertext, nonce: a.nonce },
    ]).run();
    const res = await c.h.del(`/api/connections/${c.id}?data=keep`, c.cookie);
    expect(await res.json()).toEqual({ revoke: 'failed', dataDeleted: false, instanceBaseUrl: API_BASE });
    expect(c.hub.counts.revoke).toBe(0);
    expect(c.h.handle.db.select().from(providerCredential).all()).toEqual([]);
    expect(c.h.logs.join('\n')).toContain('connection.revoke_unreadable');
  });
});

describe('refresh racing a disconnect (P2-SEC-1, P2-SEC-2)', () => {
  /** Holds the provider's refresh response until `release()`; `seen` resolves once the request arrived. */
  function gateRefresh() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let markSeen!: () => void;
    const seen = new Promise<void>((r) => (markSeen = r));
    server.use(
      http.post(`${AUTH_BASE}/login/oauth/access_token`, async ({ request }) => {
        const form = new URLSearchParams(await request.clone().text());
        if (form.get('grant_type') !== 'refresh_token') return undefined;
        markSeen();
        await gate;
        return undefined; // falls through to the hub, which answers with fresh tokens (or bad_refresh_token)
      }),
    );
    return { release, seen };
  }

  const rowsOf = (c: Ctx) => c.h.handle.db.select().from(providerCredential).all().filter((r) => r.connectionId === c.id).length;

  for (const [mode, query] of [
    ['keep_data', 'keep'],
    ['delete_data', 'delete'],
  ] as const) {
    for (const fails of [false, true]) {
      it(`${mode}: a refresh in flight never stores tokens or revives the connection (refresh ${fails ? 'fails' : 'succeeds'})`, async () => {
        const c = await setup();
        const { release, seen } = gateRefresh();
        expect(rowsOf(c)).toBe(2);
        // A sync job's handle starts a refresh; the job is then cancelled (as cancelConnection does).
        const handle = await c.h.credentials.forConnection(c.id, signal());
        const job = new AbortController();
        const pending = handle.refresh(job.signal).then(
          () => 'resolved',
          () => 'rejected',
        );
        await seen;
        job.abort();
        expect(await pending).toBe('rejected');
        c.hub.refreshFails = fails;
        const del = c.h.del(`/api/connections/${c.id}?data=${query}`, c.cookie);
        await new Promise((r) => setTimeout(r, 10));
        release();
        expect((await del).status).toBe(200);
        for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10));
        expect(rowsOf(c)).toBe(0);
        expect(c.h.connections.get(c.id)?.status).toBe(mode === 'keep_data' ? 'disabled' : undefined);
        expect(c.h.logs.join('\n')).not.toContain('credential.needs_reauth');
      });
    }
  }

  it('a late credential read after a keep_data disconnect keeps the connection disabled', async () => {
    const c = await setup();
    const handle = await c.h.credentials.forConnection(c.id, signal());
    expect((await c.h.del(`/api/connections/${c.id}?data=keep`, c.cookie)).status).toBe(200);
    expect(await authFailure(handle.get(signal()))).toBe('AuthExpired');
    expect(await authFailure(handle.refresh(signal()))).toBe('AuthExpired');
    expect(c.h.connections.get(c.id)?.status).toBe('disabled');
  });
});
