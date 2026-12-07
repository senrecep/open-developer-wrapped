// Secret-leak tests (report §11.6): no token, refresh token, device code, client secret, PKCE verifier or email
// reaches the logs, and no credential reaches an API response body, across every connection flow and its failures.
import { Writable } from 'node:stream';
import { developersRepo, identityAlias } from '@odw/db';
import { ProviderFailure } from '@odw/provider-sdk';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, createRedactingLogger } from '../logger.js';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { API_BASE, createFakeHub, FAKE_CLIENT_SECRET, FAKE_PROVIDER_ID, fakeToken, METHOD } from '../test-support/fixtures/provider.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

function expectAbsent(haystack: string, secrets: readonly string[], what: string): void {
  for (const s of secrets) {
    expect(s.length).toBeGreaterThan(0);
    expect(haystack.includes(s), `${what} contains a secret (${s.slice(0, 4)}…)`).toBe(false);
  }
}

describe('logger redaction of nested secrets', () => {
  it('never writes credentials or emails logged at any depth, in any position', () => {
    const lines: string[] = [];
    const pinoLogger = createLogger({ level: 'debug', destination: new Writable({ write: (chunk: Buffer, _e, cb) => (lines.push(chunk.toString()), cb()) }) });
    const sdk = createRedactingLogger(pinoLogger).child({ module: 'test', connectionId: 'c1' });
    const access = fakeToken.access();
    const refresh = fakeToken.refresh();
    const pat = fakeToken.fineGrained();
    const deviceCode = fakeToken.deviceCode();
    const email = 'octocat@example.com';

    sdk.error(
      {
        err: { request: { headers: { authorization: `Bearer ${access}` } }, response: { body: `{"access_token":"${access}"}` } },
        a: { b: { c: { token: pat, d: { e: { refresh_token: refresh } } } } },
        context: { flow: { poll: { device_code: deviceCode, form: `client_secret=${FAKE_CLIENT_SECRET}&refresh_token=${refresh}` } } },
        user: { profile: { contact: { primary: email } } },
        list: [[{ deep: [{ value: `token ${pat}` }] }]],
      },
      `refresh failed for ${email} with ${refresh}`,
    );
    sdk.warn({ providerError: { kind: 'InvalidResponse', detail: `body: ${access}` } }, 'provider error');
    pinoLogger.error(new Error(`exchange failed: client_secret=${FAKE_CLIENT_SECRET} code ${deviceCode}`));
    pinoLogger.warn({ err: new ProviderFailure({ kind: 'InvalidResponse', detail: `unexpected ${access}` }) }, 'provider failure');
    pinoLogger.child({ token: pat, nested: { headers: new Headers({ authorization: `Basic ${refresh}`, cookie: `session=${access}` }) } }).info('child');
    pinoLogger.info({ map: new Map([['refresh', refresh]]), set: new Set([access]), buf: Buffer.from(pat) }, 'collections %s', access);

    const out = lines.join('');
    expect(lines.length).toBe(6);
    expectAbsent(out, [access, refresh, pat, deviceCode, FAKE_CLIENT_SECRET], 'log output');
    expect(out).not.toMatch(EMAIL_RE);
  });
});

describe('connection flows', () => {
  it('leave no credential in logs or response bodies, including on failures', async () => {
    const h = createP2Harness({ keyring: createKeyring(new MasterKey(generateKeyMaterial(), 'env', null)) });
    harnesses.push(h);
    const hub = createFakeHub();
    server.use(...hub.handlers);
    const cookie = await h.signIn();
    // Sign-in answers with the signed-in account itself (its login email); every body after it is a connection flow.
    const afterSignIn = h.bodies.length;
    const pasted: string[] = [];
    const locations: string[] = [];

    // Token connect: success, refused, failed, and an engine error whose message names the token.
    const fg = fakeToken.fineGrained();
    pasted.push(fg);
    hub.grant(fg, { id: 1, login: 'octocat' });
    h.engine.failRequestSync = new Error(`queue rejected ${fg}`);
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: fg }, cookie)).status).toBe(201);
    h.engine.failRequestSync = undefined;
    // Connecting the same account again asks first (409, no token in the body), then renews its credential in place.
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: fg }, cookie)).status).toBe(409);
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: fg, confirm: 'replace' }, cookie)).status).toBe(201);
    const classic = fakeToken.classic();
    pasted.push(classic);
    hub.grant(classic, { id: 2, login: 'hubot', scopes: 'repo, read:user, user:email' });
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: classic }, cookie)).status).toBe(422);
    expect(
      (await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.classic, token: classic, acknowledgeWriteScope: true }, cookie)).status,
    ).toBe(201);
    const unknown = fakeToken.fineGrained();
    pasted.push(unknown);
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: unknown }, cookie)).status).toBe(422);
    const down = fakeToken.fineGrained();
    pasted.push(down);
    hub.grant(down, { id: 3, login: 'mona', status: 500 });
    expect((await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: down }, cookie)).status).toBe(502);

    // Device flow to completion.
    const start = await h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, cookie);
    const { flowId } = (await start.json()) as { flowId: string };
    hub.devicePolls.push('slow_down', 'complete');
    h.clock.advance(5000);
    await h.post('/api/connections/device/poll', { flowId }, cookie);
    h.clock.advance(10_000);
    const done = (await (await h.post('/api/connections/device/poll', { flowId }, cookie)).json()) as { connection: { id: string } };

    // Web flow: a failed exchange, then a success (client secret and PKCE verifier sent to the provider).
    hub.oauthAccount = { id: 4, login: 'monalisa' };
    for (const code of ['not-issued', 'code-ok']) {
      const s = await h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start`, cookie);
      locations.push(s.headers.get('location') ?? '');
      const state = new URL(s.headers.get('location') ?? '').searchParams.get('state') ?? '';
      if (code === 'code-ok') hub.webCodes.add(code);
      const cb = await h.get(`/api/connections/oauth/callback?code=${code}&state=${state}`, cookie);
      locations.push(cb.headers.get('location') ?? '');
    }
    const verifier = hub.lastExchange?.get('code_verifier') ?? '';

    // Refresh (rotation), then a refused refresh.
    h.clock.advance(8 * 3600_000);
    const deviceConn = h.connections.get(done.connection.id as never);
    if (deviceConn === undefined) throw new Error('device connection missing');
    const handle = await h.credentials.forConnection(deviceConn.id, AbortSignal.timeout(5000));
    await handle.get(AbortSignal.timeout(5000));
    hub.refreshFails = true;
    await expect(handle.refresh(AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ProviderFailure);

    // Every view the UI reads.
    // The alias list is the one view whose job is to show the developer's own emails; every other body must not.
    // A confirmed email alias makes sure there is an email for the other views to leak.
    h.handle.db
      .insert(identityAlias)
      .values({ id: 'alias-leak-mail', developerId: developersRepo.ensurePrimary(h.handle.db), kind: 'email', emailNorm: 'dev@example.com', status: 'confirmed', source: 'manual' })
      .run();
    const aliasBodies: string[] = [];
    for (const path of ['/api/providers', '/api/connections', '/api/dashboard', '/api/sync', '/api/identity/aliases', `/api/connections/${deviceConn.id}/coverage`]) {
      const before = h.bodies.length;
      expect((await h.get(path, cookie)).status).toBe(200);
      if (path === '/api/identity/aliases') aliasBodies.push(...h.bodies.splice(before));
    }

    // Disconnects: an unreachable revocation endpoint, then a successful revocation.
    // The transport retries network errors, so the outage lasts until switched off (undefined falls through to the hub).
    let revokeDown = true;
    server.use(http.delete(`${API_BASE}/applications/:clientId/grant`, () => (revokeDown ? HttpResponse.error() : undefined)));
    const conns = h.connections.list().filter((c) => c.authMethodId === METHOD.app);
    expect(conns).toHaveLength(2);
    // The device connection's credentials were deleted by the refused refresh, so the web-flow connection is the one
    // with a grant to revoke; it is reconnected after the failed attempt to revoke it once more.
    const [first, second] = conns;
    expect(await (await h.del(`/api/connections/${second?.id}?data=keep`, cookie)).json()).toEqual({ revoke: 'failed', dataDeleted: false, instanceBaseUrl: API_BASE });
    revokeDown = false;
    // Nothing was stored to revoke with: not "the provider does not support revocation" (SC-3).
    expect(await (await h.del(`/api/connections/${first?.id}?data=delete`, cookie)).json()).toEqual({ revoke: 'no_credentials', dataDeleted: true, instanceBaseUrl: API_BASE });
    hub.oauthAccount = { id: 4, login: 'monalisa' };
    {
      const s = await h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start`, cookie);
      const state = new URL(s.headers.get('location') ?? '').searchParams.get('state') ?? '';
      hub.webCodes.add('code-again');
      await h.get(`/api/connections/oauth/callback?code=code-again&state=${state}`, cookie);
    }
    expect(h.connections.get(second?.id as never)?.status).toBe('active');
    expect(await (await h.del(`/api/connections/${second?.id}?data=delete`, cookie)).json()).toEqual({ revoke: 'revoked', dataDeleted: true, instanceBaseUrl: API_BASE });

    const secrets = [...pasted, ...hub.issued, hub.deviceCode, FAKE_CLIENT_SECRET, verifier];
    expect(hub.issued.length).toBeGreaterThanOrEqual(6);
    const logs = h.logs.join('');
    expectAbsent(logs, secrets, 'logs');
    expect(logs).not.toMatch(EMAIL_RE);
    expect(logs).toContain('connection.initial_sync_failed');
    expect(logs).toContain('connection.revoke_failed');
    expect(logs).toContain('credential.needs_reauth');

    const bodies = h.bodies.join('\n');
    expect(h.bodies.length).toBeGreaterThan(15);
    expectAbsent(bodies, secrets, 'response bodies');
    // EC14 (narrowed): no connection-flow or dashboard body carries an email; only the alias list may show them.
    const flowBodies = h.bodies.slice(afterSignIn);
    expect(flowBodies.length).toBeGreaterThan(15);
    expect(flowBodies.join('\n')).not.toMatch(EMAIL_RE);
    expect(aliasBodies).toHaveLength(1);
    expect(aliasBodies.join('\n')).toMatch(EMAIL_RE);
    expectAbsent(aliasBodies.join('\n'), secrets, 'alias list body');
    expectAbsent(locations.join('\n'), [...pasted, ...hub.issued, hub.deviceCode, FAKE_CLIENT_SECRET, verifier], 'redirect locations');
  });
});
