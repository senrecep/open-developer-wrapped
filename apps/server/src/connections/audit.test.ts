// Audited connection actions (plan §11): connection add and remove rows, and fail-closed behaviour when the audit row
// cannot be written — the connection routes answer 503, the OAuth callback redirects with audit_unavailable, and a dead
// refresh token leaves the connection as it is (a retryable failure). The provider is the MSW fake.
import { user } from '@odw/db';
import { asConnectionId, type ConnectionId } from '@odw/domain';
import { isProviderFailure } from '@odw/provider-sdk';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createKeyring, generateKeyMaterial, MasterKey } from '../secrets/index.js';
import { auditRows, blockAuditInserts } from '../test-support/audit.js';
import { createFakeHub, FAKE_PROVIDER_ID, fakeToken, METHOD, type FakeHub } from '../test-support/fixtures/provider.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

function harness(): { h: P2Harness; hub: FakeHub } {
  const h = createP2Harness({ keyring: createKeyring(new MasterKey(generateKeyMaterial(), 'env', null)) });
  harnesses.push(h);
  const hub = createFakeHub();
  server.use(...hub.handlers);
  return { h, hub };
}

const ownerId = (h: P2Harness) => (h.handle.db.select({ id: user.id }).from(user).get() as { id: string }).id;
const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

async function connectToken(h: P2Harness, hub: FakeHub, cookie: string): Promise<{ status: number; id: string | undefined }> {
  const token = fakeToken.fineGrained();
  hub.grant(token, { id: 583231, login: 'octocat' });
  const res = await h.post('/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token }, cookie);
  const body = (await res.json()) as { connection?: { id: string } };
  return { status: res.status, id: body.connection?.id };
}

const rowsOf = (h: P2Harness, action: string) => auditRows(h.handle).filter((r) => r['action'] === action);

describe('audited connection actions', () => {
  it('records connection add and remove with the owner as actor and the connection as target', async () => {
    const { h, hub } = harness();
    const cookie = await h.signIn();
    const { status, id } = await connectToken(h, hub, cookie);
    expect(status).toBe(201);
    expect(rowsOf(h, 'connection.add')).toEqual([
      expect.objectContaining({
        outcome: 'ok',
        actor_kind: 'owner',
        actor_id: ownerId(h),
        target_kind: 'connection',
        target_id: id,
        detail_json: `{"provider":"${FAKE_PROVIDER_ID}","authMethodId":"${METHOD.fineGrained}"}`,
      }),
    ]);
    expect((await h.del(`/api/connections/${id}?data=delete`, cookie)).status).toBe(200);
    expect(rowsOf(h, 'connection.remove')).toEqual([expect.objectContaining({ outcome: 'ok', target_id: id, detail_json: '{"mode":"delete_data"}' })]);
    expect(JSON.stringify(auditRows(h.handle))).not.toMatch(/github_pat_|ghp_/);
  });

});

describe('fail-closed audit on connections', () => {
  it('answers 503 audit_unavailable on the connection routes and changes nothing', async () => {
    const { h, hub } = harness();
    const cookie = await h.signIn();
    const { id } = await connectToken(h, hub, cookie);
    const before = auditRows(h.handle).length;
    const second = fakeToken.fineGrained();
    hub.grant(second, { id: 1, login: 'example-org-bot' });
    const unblock = blockAuditInserts(h.handle);
    const routes: Array<[string, string, unknown]> = [
      ['PUT', `/api/connections/${id}/opt-ins/probe`, { enabled: true }],
      ['POST', '/api/connections/token', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.fineGrained, token: second }],
      ['DELETE', `/api/connections/${id}?data=delete`, undefined],
    ];
    const failures: string[] = [];
    for (const [method, path, body] of routes) {
      const res = await h.send(method, path, body, cookie);
      const text = await res.text();
      if (res.status !== 503 || text !== '{"error":"audit_unavailable"}' || res.headers.get('retry-after') !== '2') failures.push(`${method} ${path} -> ${res.status} ${text}`);
      if (res.headers.getSetCookie().length > 0) failures.push(`${method} ${path} set a cookie`);
    }
    expect(failures).toEqual([]);
    unblock();
    expect(auditRows(h.handle)).toHaveLength(before);
    // Nothing happened: the connection is still there and still active, and no second one was stored.
    expect(h.connections.get(asConnectionId(id ?? ''))?.status).toBe('active');
    expect(h.connections.list()).toHaveLength(1);
  });

  it('redirects the OAuth callback with error=audit_unavailable and stores no connection', async () => {
    const { h, hub } = harness();
    const cookie = await h.signIn();
    const start = await h.get(`/api/connections/oauth/${FAKE_PROVIDER_ID}/start?authMethodId=${METHOD.app}`, cookie);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    hub.webCodes.add('code-1');
    const unblock = blockAuditInserts(h.handle);
    const res = await h.get(`/api/connections/oauth/callback?${new URLSearchParams({ code: 'code-1', state }).toString()}`, cookie);
    unblock();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/connections?error=audit_unavailable');
    expect(h.connections.list()).toEqual([]);
  });

  it('leaves the connection as it is when needs_reauth cannot be recorded (a retryable failure instead)', async () => {
    const { h, hub } = harness();
    const cookie = await h.signIn();
    const startRes = await h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, cookie);
    const { flowId } = (await startRes.json()) as { flowId: string };
    hub.devicePolls.push('complete');
    h.clock.advance(5000);
    const poll = await h.post('/api/connections/device/poll', { flowId }, cookie);
    const id: ConnectionId = asConnectionId(((await poll.json()) as { connection: { id: string } }).connection.id);
    hub.refreshFails = true;
    h.clock.advance(8 * 3600_000);
    const signal = new AbortController().signal;
    const kindOf = async (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (err: unknown) => (isProviderFailure(err) ? err.error.kind : 'other'),
      );

    const unblock = blockAuditInserts(h.handle);
    const handle = await h.credentials.forConnection(id, signal);
    expect(await kindOf(handle.get(signal))).toBe('Transient');
    expect(h.connections.get(id)?.status).toBe('active');
    unblock();

    const again = await h.credentials.forConnection(id, signal);
    expect(await kindOf(again.get(signal))).toBe('AuthExpired');
    expect(h.connections.get(id)?.status).toBe('needs_reauth');
    expect(rowsOf(h, 'credential.needs_reauth')).toEqual([
      expect.objectContaining({ outcome: 'ok', actor_kind: 'system', target_kind: 'connection', target_id: id, detail_json: '{"reason":"refresh_revoked"}' }),
    ]);
  });

  it('answers a retryable failure, not an exception, when the audit row finds the database busy', async () => {
    const { h, hub } = harness();
    const cookie = await h.signIn();
    const startRes = await h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, cookie);
    const { flowId } = (await startRes.json()) as { flowId: string };
    hub.devicePolls.push('complete');
    h.clock.advance(5000);
    const poll = await h.post('/api/connections/device/poll', { flowId }, cookie);
    const id: ConnectionId = asConnectionId(((await poll.json()) as { connection: { id: string } }).connection.id);
    hub.refreshFails = true;
    h.clock.advance(8 * 3600_000);
    const signal = new AbortController().signal;

    const busy = vi.spyOn(h.audit, 'begin').mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    const handle = await h.credentials.forConnection(id, signal);
    const err = await handle.get(signal).then(
      () => undefined,
      (e: unknown) => e,
    );
    busy.mockRestore();
    expect(isProviderFailure(err) && err.error).toMatchObject({ kind: 'Transient', retryable: true });
    expect(h.connections.get(id)?.status).toBe('active');
    expect(rowsOf(h, 'credential.needs_reauth')).toEqual([]);
  });
});
