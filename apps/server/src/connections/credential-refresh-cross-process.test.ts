// Split roles: the web and worker processes each hold their own credential source over one database file. A provider
// that rotates refresh tokens invalidates the old one on use, so two processes refreshing the same connection at once
// must not both spend it: the database lock serializes them and the second one uses what the first stored.
// Two real database handles on one file, the MSW fake provider, no network.
import { openDatabase, type DatabaseHandle } from '@odw/db';
import { asConnectionId, type ConnectionId } from '@odw/domain';
import type { Clock } from '@odw/provider-sdk';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createKeyring, generateKeyMaterial, MasterKey, type Keyring } from '../secrets/index.js';
import { createFakeHub, FAKE_PROVIDER_ID, METHOD, type FakeHub } from '../test-support/fixtures/provider.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { createCredentialSource, type ConnectionCredentials } from './credential-source.js';
import { dbConnectionStore, dbCredentialRowStore } from './db-stores.js';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const signal = () => new AbortController().signal;

interface Ctx {
  h: P2Harness;
  hub: FakeHub;
  keyring: Keyring;
  id: ConnectionId;
  second: DatabaseHandle;
}

async function setup(): Promise<Ctx> {
  const keyring = createKeyring(new MasterKey(generateKeyMaterial(), 'env', null));
  const h = createP2Harness({ keyring });
  cleanups.push(() => h.close());
  const hub = createFakeHub();
  server.use(...hub.handlers);
  const cookie = await h.signIn();
  const start = await h.post('/api/connections/device/start', { provider: FAKE_PROVIDER_ID, authMethodId: METHOD.app }, cookie);
  const { flowId } = (await start.json()) as { flowId: string };
  hub.devicePolls.push('complete');
  h.clock.advance(5000);
  const poll = await h.post('/api/connections/device/poll', { flowId }, cookie);
  const id = asConnectionId(((await poll.json()) as { connection: { id: string } }).connection.id);
  // The second process: its own connection to the same database file.
  const second = openDatabase(h.handle.sqlite.name);
  cleanups.push(() => second.close());
  return { h, hub, keyring, id, second };
}

/** Wall-clock polling (so the other process's provider call can progress) over the harness's fixed time. */
function pollingClock(h: P2Harness): Clock {
  return {
    now: () => h.clock.now(),
    sleep: (_ms, s) =>
      new Promise<void>((resolve, reject) => {
        if (s.aborted) return reject(s.reason);
        setTimeout(resolve, 5);
      }),
  };
}

function processSource(c: Ctx, handle: DatabaseHandle, owner: string, crossProcess: boolean): ConnectionCredentials {
  return createCredentialSource({
    keyring: c.keyring,
    rows: dbCredentialRowStore(handle.db),
    connections: dbConnectionStore(handle.db),
    authFor: (conn, s) => c.h.factory.authFor(conn, s),
    clock: pollingClock(c.h),
    logger: c.h.logger.child({ module: 'credentials', process: owner }),
    ...(crossProcess ? { crossProcess: { sqlite: handle.sqlite, owner } } : {}),
  });
}

const refreshTokenOf = (c: ReturnType<ConnectionCredentials['read']>) => (c?.kind === 'oauth' ? c.tokens.refreshToken?.reveal() : undefined);

function stored(c: Ctx) {
  const conn = c.h.connections.get(c.id);
  if (conn === undefined) throw new Error('connection missing');
  return c.h.credentials.read(conn);
}

describe('credential refresh across processes', () => {
  it('two processes refreshing one connection at once spend the refresh token once and keep the rotated one', async () => {
    const c = await setup();
    const original = refreshTokenOf(stored(c));
    const web = processSource(c, c.h.handle, 'web:test', true);
    const worker = processSource(c, c.second, 'worker:test', true);

    const [a, b] = await Promise.all([
      (await web.forConnection(c.id, signal())).refresh(signal()),
      (await worker.forConnection(c.id, signal())).refresh(signal()),
    ]);

    // One exchange at the provider; the other process used the rotated pair the first one stored.
    expect(c.hub.counts.refresh).toBe(1);
    const now = stored(c);
    const rotated = refreshTokenOf(now);
    expect(rotated).toBeDefined();
    expect(rotated).not.toBe(original);
    expect(c.hub.validRefresh.has(rotated ?? '')).toBe(true);
    expect(refreshTokenOf(a)).toBe(rotated);
    expect(refreshTokenOf(b)).toBe(rotated);
    expect(c.h.connections.get(c.id)?.status).not.toBe('needs_reauth');
    // Both lock rows are gone again.
    expect(c.h.handle.sqlite.prepare(`SELECT count(*) AS n FROM maintenance_lock WHERE name LIKE 'credential_refresh:%'`).get()).toEqual({ n: 0 });
    // A later refresh from either process works with the kept token.
    await (await worker.forConnection(c.id, signal())).refresh(signal());
    expect(c.hub.counts.refresh).toBe(2);
  });
});
