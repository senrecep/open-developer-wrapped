// `/api/auth/*` is an allow-list : only the five Better Auth routes the web app calls reach the handler; every
// other endpoint, method or path spelling answers 404. Before this, a stolen fresh session could enroll its own
// passkey (generate-register-options + verify-registration) and keep signing in after every session was revoked.
// Enrollment now goes through /api/account/passkeys/*, which requires the password (routes/account-security.test.ts).
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_ALLOWED_ROUTES, createAuth } from '../auth.js';
import { startServer, type RunningServer } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { cookieJar, createLifecycleHarness, httpSend, setupAdminOverHttp, tempDir, type LifecycleHarness } from '../test-support/lifecycle.js';
import { createTestWiring } from '../test-support/wiring.js';

const NOT_FOUND = { error: 'not_found' };
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');

/** Minimal CBOR encoder (unsigned/negative ints, byte and text strings, maps) for a WebAuthn attestation object. */
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24
      ? Buffer.from([(major << 5) | n])
      : n < 256
        ? Buffer.from([(major << 5) | 24, n])
        : Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('unsupported CBOR value');
}

const rowCount = (h: LifecycleHarness, table: 'passkey' | 'verification') =>
  (h.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

let harness: LifecycleHarness | undefined;
afterEach(() => {
  harness?.close();
  harness = undefined;
});
const makeHarness = () => (harness = createLifecycleHarness());

describe('passkey enrollment from a stolen session', () => {
  it('cannot enroll an attacker passkey, so revoking every session ends the attacker access', async () => {
    const h = makeHarness();
    const stolen = await h.signIn();

    const opt = await h.request('/api/auth/passkey/generate-register-options', { headers: { cookie: stolen } });
    expect(opt.status).toBe(404);
    expect(await opt.json()).toEqual(NOT_FOUND);
    const cookie = `${stolen}; ${cookieJar(opt)}`;

    // A well-formed self-attested registration, as the attacker would send it.
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const cose = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))],
    ]);
    const credId = Buffer.from('attacker-credential-id-0001');
    const rpHash = createHash('sha256').update(new URL(h.origin).hostname).digest();
    const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, cbor(cose)]);
    const attestation = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]));
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: b64u(Buffer.alloc(32, 7)), origin: h.origin }));
    const reg = await h.post(
      '/api/auth/passkey/verify-registration',
      {
        response: {
          id: b64u(credId),
          rawId: b64u(credId),
          type: 'public-key',
          clientExtensionResults: {},
          response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ['internal'] },
        },
        name: 'attacker',
      },
      cookie,
    );
    expect(reg.status).toBe(404);
    expect(await reg.json()).toEqual(NOT_FOUND);
    expect(rowCount(h, 'passkey')).toBe(0);

    // The victim revokes every session (Better Auth's revoke-sessions route is not exposed; the effect is the same).
    h.handle.sqlite.prepare('DELETE FROM session').run();
    expect((await h.get('/api/dashboard', stolen)).status).toBe(401);

    // The attacker's passkey sign-in fails: no credential was stored.
    const ao = await h.request('/api/auth/passkey/generate-authenticate-options');
    expect(ao.status).toBe(200);
    const { challenge } = (await ao.json()) as { challenge: string };
    const clientData2 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: h.origin }));
    const authData2 = Buffer.concat([rpHash, Buffer.from([0x05]), Buffer.from([0, 0, 0, 1])]);
    const signature = createSign('SHA256')
      .update(Buffer.concat([authData2, createHash('sha256').update(clientData2).digest()]))
      .sign(privateKey);
    const auth = await h.post(
      '/api/auth/passkey/verify-authentication',
      {
        response: {
          id: b64u(credId),
          rawId: b64u(credId),
          type: 'public-key',
          clientExtensionResults: {},
          response: { clientDataJSON: b64u(clientData2), authenticatorData: b64u(authData2), signature: b64u(signature), userHandle: null },
        },
      },
      cookieJar(ao),
    );
    expect(auth.status).not.toBe(200);
    await auth.text();
    const after = cookieJar(auth);
    expect((await h.get('/api/dashboard', after === '' ? undefined : after)).status).toBe(401);
  });
});

describe('/api/auth allow-list', () => {
  it('answers 404 not_found for every Better Auth endpoint and method outside the allow-list', async () => {
    const h = makeHarness();
    const cookie = await h.signIn();
    // The live endpoint table of this configuration, so endpoints added by a Better Auth upgrade are covered.
    const { endpointPaths } = createAuth({ db: h.handle.db, publicOrigin: h.origin, secret: 'test-session-secret-with-enough-length-0123', logger: h.logger });
    expect(endpointPaths.length).toBeGreaterThan(20);
    for (const r of AUTH_ALLOWED_ROUTES) expect(endpointPaths).toContain(r.path);
    for (const p of ['/passkey/generate-register-options', '/passkey/verify-registration', '/update-user', '/revoke-sessions']) {
      expect(endpointPaths).toContain(p);
    }

    const blocked: string[] = [];
    for (const template of endpointPaths) {
      const path = template.replace(/:[A-Za-z]+/g, 'x');
      for (const method of ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'PATCH']) {
        if (AUTH_ALLOWED_ROUTES.some((r) => r.method === method && r.path === path)) continue;
        const init: RequestInit = { method, headers: { origin: h.origin, cookie, 'content-type': 'application/json' } };
        if (method !== 'GET' && method !== 'HEAD') init.body = '{}';
        const res = await h.request(`/api/auth${path}`, init);
        if (res.status !== 404) blocked.push(`${method} ${path} -> ${res.status}`);
        else if (method !== 'HEAD' && JSON.stringify(await res.json()) !== JSON.stringify(NOT_FOUND)) blocked.push(`${method} ${path} body`);
      }
    }
    expect(blocked).toEqual([]);
    expect(rowCount(h, 'passkey')).toBe(0);
    // The session survived every probe (no revoke, sign-out-by-GET, update or delete reached Better Auth).
    expect((await h.get('/api/dashboard', cookie)).status).toBe(200);
  });

  it('serves the five allowed routes', async () => {
    const h = makeHarness();
    const cookie = await h.signIn();
    const session = await h.get('/api/auth/get-session', cookie);
    expect(session.status).toBe(200);
    expect(((await session.json()) as { user: { email: string } }).user.email).toBe('admin@example.com');
    const options = await h.request('/api/auth/passkey/generate-authenticate-options');
    expect(options.status).toBe(200);
    expect(await options.json()).toHaveProperty('challenge');
    const verify = await h.post('/api/auth/passkey/verify-authentication', { response: {} }, cookieJar(options));
    expect([400, 401]).toContain(verify.status);
    await verify.text();
    const out = await h.post('/api/auth/sign-out', {}, cookie);
    expect(out.status).toBe(200);
    await out.text();
    expect((await h.get('/api/dashboard', cookie)).status).toBe(401);
    expect((await h.signInExisting()).status).toBe(200);
  });

  const REGISTER = 'passkey/generate-register-options';
  const BLOCKED_VARIANTS = [
    `/api/auth/${REGISTER}`,
    `/api/auth/${REGISTER}/`,
    `/api/auth//${REGISTER}`,
    `/api/auth/./${REGISTER}`,
    `/api/auth/passkey/GENERATE-REGISTER-OPTIONS`,
    `/api/AUTH/${REGISTER}`,
    `/api/auth/passkey%2Fgenerate-register-options`,
    `/api/auth/passkey/generate-register-option%73`,
    `/api/auth/${REGISTER};x=1`,
    `/api/auth/${REGISTER}%00`,
    `/api/auth/${REGISTER}?x=1`,
    `/api/auth/get-session/../${REGISTER}`,
    `/api/auth/get-session/%2e%2e/${REGISTER}`,
    `/api/auth/get-session%2F..%2F${REGISTER}`,
  ];

  it.each(BLOCKED_VARIANTS)('refuses the path variant %s', async (variant) => {
    const h = makeHarness();
    const cookie = await h.signIn();
    const before = rowCount(h, 'verification');
    const res = await h.request(variant, { headers: { cookie } });
    expect(res.status).toBe(404);
    await res.text();
    expect(rowCount(h, 'verification')).toBe(before);
  });

  it('refuses the path variants over a real socket, where the request target is not pre-normalized', async () => {
    const tmp = tempDir('odw-allow-list-');
    const dataDir = join(tmp.dir, 'data');
    const { config, secrets } = loadConfig(
      { ODW_DATA_DIR: dataDir, APP_ENCRYPTION_KEY_FILE: join(tmp.dir, 'secrets', 'odw.key'), ODW_WEB_DIST: join(tmp.dir, 'web') },
      tmp.dir,
    );
    config.port = 0;
    const server: RunningServer = await startServer(config, secrets, createLogger({ level: 'silent' }), createTestWiring());
    try {
      const cookie = await setupAdminOverHttp(server.port, dataDir);
      const statuses: string[] = [];
      for (const variant of BLOCKED_VARIANTS) {
        const res = await httpSend(server.port, 'GET', variant, { cookie });
        if (res.status !== 404 || res.text.includes('challenge')) statuses.push(`${variant} -> ${res.status}`);
      }
      expect(statuses).toEqual([]);
      // A dot-segment spelling of the sign-in path is the sign-in path: it is throttled like the plain one.
      const wrong: number[] = [];
      for (let i = 0; i < 7; i++) {
        wrong.push((await httpSend(server.port, 'POST', '/api/auth/./sign-in/email', { body: { email: 'admin@example.com', password: `wrong ${i}` } })).status);
      }
      expect(wrong.slice(0, 5).every((s) => s === 401)).toBe(true);
      expect(wrong.slice(5)).toEqual([429, 429]);
    } finally {
      await server.close();
      tmp.remove();
    }
  });

  it.each(['/api/auth/sign-in/email/', '/api/auth//sign-in/email', '/api/auth/sign-in/EMAIL', '/api/auth/sign-in/e%6dail', '/api/auth/sign-in%2Femail', '/api/auth/sign-in/email;'])(
    'refuses the sign-in variant %s without reaching the sign-in handler',
    async (variant) => {
      const h = makeHarness();
      await h.signIn();
      const res = await h.post(variant, { email: 'admin@example.com', password: 'wrong password value' });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
    },
  );
});

// docs/security.md "Known limitations": "Sign out other sessions" (/api/account/sessions/revoke-others) keeps the
// caller's session; a new SESSION_SECRET stays the documented way to end every session at once, the caller's included.
describe('session secret rotation', () => {
  it('a new session secret invalidates every existing sign-in cookie', async () => {
    const h = makeHarness();
    const cookie = await h.signIn();
    const make = (secret: string) => createAuth({ db: h.handle.db, publicOrigin: h.origin, secret, logger: h.logger });
    const headers = new Headers({ cookie });
    expect(await make('test-session-secret-with-enough-length-0123').getSession(headers)).not.toBeNull();
    expect(await make('rotated-session-secret-with-enough-length-9876').getSession(headers)).toBeNull();
  });
});
