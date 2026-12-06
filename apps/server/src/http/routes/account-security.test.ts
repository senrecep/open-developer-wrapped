// `/api/account` security routes: password change, sign out other sessions, passkey enrollment and removal. Every
// change needs the current password in the request (shared sign-in throttle) or a single-use, session-bound step-up
// token minted by that check; a stolen session alone changes nothing.
import { afterEach, describe, expect, it } from 'vitest';
import { AuthCallError } from '../../auth.js';
import { ADMIN, cookieJar, createLifecycleHarness, type LifecycleHarness } from '../../test-support/lifecycle.js';
import { SoftAuthenticator } from '../../test-support/webauthn.js';
import { LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS } from '../login-throttle.js';
import { STEP_UP_TTL_MS, stepUpTokenHash } from '../step-up.js';

const harnesses: LifecycleHarness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

function setup() {
  let t = 1_800_000_000_000;
  const h = createLifecycleHarness({ clock: () => t });
  harnesses.push(h);
  return { h, advance: (ms: number) => (t += ms) };
}

const WRONG = 'not the right password at all';
const NEW_PASSWORD = 'a-brand-new-passphrase-for-tests';
const RP_ID = 'localhost';

interface OptionsBody {
  options: { challenge: string; rp: { id: string } };
  stepUpToken: string;
  expiresInSeconds: number;
}

const count = (h: LifecycleHarness, table: 'passkey' | 'session' | 'verification' | 'step_up_token') =>
  (h.handle.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

async function secondSession(h: LifecycleHarness, password = ADMIN.password): Promise<string> {
  const res = await h.signInExisting(password);
  expect(res.status).toBe(200);
  return cookieJar(res);
}

async function options(h: LifecycleHarness, cookie: string, password = ADMIN.password): Promise<OptionsBody> {
  const res = await h.post('/api/account/passkeys/options', { password }, cookie);
  expect(res.status).toBe(200);
  return (await res.json()) as OptionsBody;
}

async function enroll(h: LifecycleHarness, cookie: string, name = 'Laptop'): Promise<{ id: string; authenticator: SoftAuthenticator }> {
  const authenticator = new SoftAuthenticator();
  const o = await options(h, cookie);
  const res = await h.post(
    '/api/account/passkeys',
    { stepUpToken: o.stepUpToken, name, response: authenticator.register(o.options.challenge, h.origin, o.options.rp.id) },
    cookie,
  );
  expect(res.status).toBe(201);
  const { passkey } = (await res.json()) as { passkey: { id: string; name: string } };
  expect(passkey.name).toBe(name);
  return { id: passkey.id, authenticator };
}

async function passkeySignIn(h: LifecycleHarness, authenticator: SoftAuthenticator): Promise<Response> {
  const ao = await h.request('/api/auth/passkey/generate-authenticate-options');
  expect(ao.status).toBe(200);
  const { challenge } = (await ao.json()) as { challenge: string };
  return h.post('/api/auth/passkey/verify-authentication', { response: authenticator.assert(challenge, h.origin, RP_ID) }, cookieJar(ao));
}

describe('a stolen session without the password changes nothing', () => {
  it('cannot change the password, enroll or delete a passkey, or revoke sessions', async () => {
    const { h } = setup();
    const owner = await h.signIn();
    const { id } = await enroll(h, owner);
    const stolen = await secondSession(h);
    const before = { passkeys: count(h, 'passkey'), sessions: count(h, 'session') };

    const attempts: Array<[string, unknown]> = [
      ['/api/account/password', { newPassword: NEW_PASSWORD }],
      ['/api/account/password', { currentPassword: '', newPassword: NEW_PASSWORD }],
      ['/api/account/passkeys/options', {}],
      ['/api/account/passkeys', { name: 'attacker', response: new SoftAuthenticator().register('AAAA', h.origin, RP_ID) }],
      ['/api/account/passkeys', { stepUpToken: 'forged-token', name: 'attacker', response: new SoftAuthenticator().register('AAAA', h.origin, RP_ID) }],
      ['/api/account/passkeys/delete', { id }],
      ['/api/account/sessions/revoke-others', {}],
    ];
    for (const [path, body] of attempts) {
      const res = await h.post(path, body, stolen);
      expect([400, 403], `${path} ${JSON.stringify(body).slice(0, 60)}`).toContain(res.status);
      await res.text();
    }
    // Wrong passwords are refused too (and counted: see the shared throttle tests).
    for (const [path, body] of [
      ['/api/account/password', { currentPassword: WRONG, newPassword: NEW_PASSWORD }],
      ['/api/account/passkeys/options', { password: WRONG }],
      ['/api/account/passkeys/delete', { id, password: WRONG }],
      ['/api/account/sessions/revoke-others', { password: WRONG }],
    ] as const) {
      const res = await h.post(path, body, stolen);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: 'reauth_failed' });
    }

    expect({ passkeys: count(h, 'passkey'), sessions: count(h, 'session') }).toEqual(before);
    expect((await h.get('/api/me', owner)).status).toBe(200);
    expect((await h.get('/api/me', stolen)).status).toBe(200);
    expect((await h.signInExisting(NEW_PASSWORD)).status).toBe(401);
  });

  it('requires a session, the Origin check and a JSON body on every new route', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const writes = ['/api/account/password', '/api/account/passkeys/options', '/api/account/passkeys', '/api/account/passkeys/delete', '/api/account/sessions/revoke-others'];
    for (const path of writes) {
      const noSession = await h.post(path, { password: ADMIN.password });
      expect(noSession.status, path).toBe(401);
      expect(await noSession.json()).toEqual({ error: 'unauthorized' });
      const crossSite = await h.post(path, { password: ADMIN.password }, cookie, { origin: 'https://attacker.example' });
      expect(crossSite.status, path).toBe(403);
      await crossSite.text();
      const form = await h.post(path, `password=${encodeURIComponent(ADMIN.password)}`, cookie, { 'content-type': 'application/x-www-form-urlencoded' });
      expect(form.status, path).toBe(415);
      await form.text();
    }
    expect((await h.get('/api/account/security')).status).toBe(401);
    // A password never travels in a query string: the write routes answer GET with 404.
    const get = await h.get(`/api/account/password?currentPassword=${encodeURIComponent(ADMIN.password)}`, cookie);
    expect(get.status).toBe(404);
    await get.text();
  });
});

describe('shared throttle with sign-in', () => {
  it('counts sign-in and account-route failures together: 401 x 5, then 429 everywhere', async () => {
    const { h, advance } = setup();
    const cookie = await h.signIn();
    const failures = [
      () => h.signInExisting(WRONG),
      () => h.post('/api/account/password', { currentPassword: WRONG, newPassword: NEW_PASSWORD }, cookie),
      () => h.post('/api/account/passkeys/options', { password: WRONG }, cookie),
      () => h.signInExisting(WRONG),
      () => h.post('/api/account/sessions/revoke-others', { password: WRONG }, cookie),
    ];
    expect(failures).toHaveLength(LOGIN_MAX_FAILURES);
    for (const fail of failures) {
      const res = await fail();
      expect(res.status).toBe(401);
      await res.text();
    }

    const signIn = await h.signInExisting();
    expect(signIn.status).toBe(429);
    const signInBody = (await signIn.json()) as unknown;
    const signInRetry = Number(signIn.headers.get('retry-after'));
    expect(signInRetry).toBeGreaterThan(0);
    for (const res of [
      await h.post('/api/account/password', { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }, cookie),
      await h.post('/api/account/passkeys/options', { password: ADMIN.password }, cookie),
      await h.post('/api/account/passkeys/delete', { id: 'x', password: ADMIN.password }, cookie),
      await h.post('/api/account/sessions/revoke-others', { password: ADMIN.password }, cookie),
    ]) {
      expect(res.status).toBe(429);
      // The same lockout response as sign-in: body and Retry-After.
      expect(await res.json()).toEqual(signInBody);
      expect(Number(res.headers.get('retry-after'))).toBe(signInRetry);
    }
    expect(signInBody).toEqual({ error: 'too_many_attempts' });
    expect((await h.signInExisting(NEW_PASSWORD)).status).toBe(429);

    advance(LOGIN_WINDOW_MS + 1000);
    expect((await h.signInExisting()).status).toBe(200);
  });

  it('locks sign-in after five wrong passwords sent to the account routes alone', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      const res = await h.post('/api/account/password', { currentPassword: `${WRONG} ${i}`, newPassword: NEW_PASSWORD }, cookie);
      expect(res.status).toBe(401);
      await res.text();
    }
    const signIn = await h.signInExisting();
    expect(signIn.status).toBe(429);
    expect(await signIn.json()).toEqual({ error: 'too_many_attempts' });
  });

  it('does not count a refused new password: it is checked before the current password', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    for (let i = 0; i < LOGIN_MAX_FAILURES + 2; i++) {
      const res = await h.post('/api/account/password', { currentPassword: WRONG, newPassword: 'short' }, cookie);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'validation', fields: ['newPassword'] });
    }
    const tooLong = await h.post('/api/account/password', { currentPassword: WRONG, newPassword: 'x'.repeat(129) }, cookie);
    expect(tooLong.status).toBe(400);
    await tooLong.text();
    const same = await h.post('/api/account/password', { currentPassword: ADMIN.password, newPassword: ADMIN.password }, cookie);
    expect(same.status).toBe(400);
    expect(await same.json()).toEqual({ error: 'password_unchanged' });
    expect((await h.signInExisting()).status).toBe(200);
  });
});

describe('step-up token', () => {
  it('is single-use', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const authenticator = new SoftAuthenticator();
    const o = await options(h, cookie);
    expect(o.expiresInSeconds).toBe(STEP_UP_TTL_MS / 1000);
    const response = authenticator.register(o.options.challenge, h.origin, RP_ID);
    const first = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response }, cookie);
    expect(first.status).toBe(201);
    await first.text();
    const again = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual({ error: 'step_up_required' });
    expect(count(h, 'passkey')).toBe(1);
  });

  it('expires after five minutes', async () => {
    const { h, advance } = setup();
    const cookie = await h.signIn();
    const o = await options(h, cookie);
    advance(STEP_UP_TTL_MS);
    const res = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'step_up_required' });
    expect(count(h, 'passkey')).toBe(0);
  });

  it('is bound to the session that minted it, and a try from another session burns it', async () => {
    const { h } = setup();
    const owner = await h.signIn();
    const other = await secondSession(h);
    const o = await options(h, owner);
    const response = new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID);
    const elsewhere = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response }, other);
    expect(elsewhere.status).toBe(403);
    await elsewhere.text();
    const burned = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response }, owner);
    expect(burned.status).toBe(403);
    await burned.text();
    expect(count(h, 'passkey')).toBe(0);
  });

  it('does not survive a password change', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const o = await options(h, cookie);
    const changed = await h.post('/api/account/password', { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }, cookie);
    expect(changed.status).toBe(200);
    expect(count(h, 'step_up_token')).toBe(0);
    const fresh = cookieJar(changed);
    const res = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, fresh);
    expect(res.status).toBe(403);
    await res.text();
  });

  it('does not survive "sign out other sessions", not even the caller\'s own token', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const other = await secondSession(h);
    const mine = await options(h, cookie);
    await options(h, other);
    expect(count(h, 'step_up_token')).toBe(2);
    const revoked = await h.post('/api/account/sessions/revoke-others', { password: ADMIN.password }, cookie);
    expect(revoked.status).toBe(200);
    await revoked.text();
    expect(count(h, 'step_up_token')).toBe(0);
    const res = await h.post('/api/account/passkeys', { stepUpToken: mine.stepUpToken, response: new SoftAuthenticator().register(mine.options.challenge, h.origin, RP_ID) }, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'step_up_required' });
  });

  it('is stored hashed in the database, never as the token itself', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const o = await options(h, cookie);
    const stored = h.handle.sqlite.prepare('SELECT * FROM step_up_token').all() as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.['token_hash']).toBe(stepUpTokenHash(o.stepUpToken));
    expect(JSON.stringify(stored)).not.toContain(o.stepUpToken);
  });

  it('survives a server restart: minted before, redeemed once after, then refused', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const o = await options(h, cookie);
    const response = new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID);
    h.restart();
    const res = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, name: 'After restart', response }, cookie);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { passkey: { name: string } }).passkey.name).toBe('After restart');
    expect(count(h, 'passkey')).toBe(1);
    h.restart();
    const replay = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    expect(replay.status).toBe(403);
    expect(await replay.json()).toEqual({ error: 'step_up_required' });
    expect(count(h, 'passkey')).toBe(1);
  });

  it('after a restart, still expires after five minutes and stays bound to its session', async () => {
    const { h, advance } = setup();
    const owner = await h.signIn();
    const other = await secondSession(h);
    const expiring = await options(h, owner);
    const bound = await options(h, owner);
    h.restart();
    const elsewhere = await h.post('/api/account/passkeys', { stepUpToken: bound.stepUpToken, response: new SoftAuthenticator().register(bound.options.challenge, h.origin, RP_ID) }, other);
    expect(elsewhere.status).toBe(403);
    await elsewhere.text();
    advance(STEP_UP_TTL_MS);
    const late = await h.post('/api/account/passkeys', { stepUpToken: expiring.stepUpToken, response: new SoftAuthenticator().register(expiring.options.challenge, h.origin, RP_ID) }, owner);
    expect(late.status).toBe(403);
    await late.text();
    expect(count(h, 'passkey')).toBe(0);
    expect(count(h, 'step_up_token')).toBe(0);
  });
});

describe('change password', () => {
  it('sets the new password, signs out every other session and keeps the caller signed in on a new session', async () => {
    const { h } = setup();
    const caller = await h.signIn();
    const other = await secondSession(h);
    const res = await h.post('/api/account/password', { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }, caller);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const renewed = cookieJar(res);
    expect(renewed).toContain('odw.session_token=');

    expect((await h.get('/api/me', other)).status).toBe(401);
    // Better Auth replaces the caller's session too; the response carries the new cookie.
    expect((await h.get('/api/me', caller)).status).toBe(401);
    expect((await h.get('/api/me', renewed)).status).toBe(200);
    expect(count(h, 'session')).toBe(1);

    expect((await h.signInExisting(ADMIN.password)).status).toBe(401);
    expect((await h.signInExisting(NEW_PASSWORD)).status).toBe(200);
  });
});

describe('sign out other sessions', () => {
  it('ends every other session and keeps the current one', async () => {
    const { h } = setup();
    const caller = await h.signIn();
    const a = await secondSession(h);
    const b = await secondSession(h);
    const before = await h.get('/api/account/security', caller);
    expect(((await before.json()) as { otherSessions: number }).otherSessions).toBe(2);

    const res = await h.post('/api/account/sessions/revoke-others', { password: ADMIN.password }, caller);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: 2 });
    expect((await h.get('/api/me', a)).status).toBe(401);
    expect((await h.get('/api/me', b)).status).toBe(401);
    expect((await h.get('/api/me', caller)).status).toBe(200);
    const after = await h.get('/api/account/security', caller);
    expect(((await after.json()) as { otherSessions: number }).otherSessions).toBe(0);
  });
});

describe('passkeys', () => {
  it('enrolls, lists, signs in with and deletes a passkey; the login status bit follows', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const status = async () => ((await (await h.get('/api/setup/status')).json()) as { passkeyAvailable: boolean }).passkeyAvailable;
    expect(await status()).toBe(false);

    const { id, authenticator } = await enroll(h, cookie, 'Work laptop');
    expect(await status()).toBe(true);
    const list = (await (await h.get('/api/account/security', cookie)).json()) as { passkeys: Array<Record<string, unknown>> };
    expect(list.passkeys).toEqual([{ id, name: 'Work laptop', createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }]);
    // No key material or credential id leaves the server.
    expect(JSON.stringify(list)).not.toMatch(/publicKey|credentialID|counter/);

    const signIn = await passkeySignIn(h, authenticator);
    expect(signIn.status).toBe(200);
    await signIn.text();
    expect((await h.get('/api/me', cookieJar(signIn))).status).toBe(200);

    const missing = await h.post('/api/account/passkeys/delete', { id: 'no-such-passkey', password: ADMIN.password }, cookie);
    expect(missing.status).toBe(404);
    await missing.text();
    const del = await h.post('/api/account/passkeys/delete', { id, password: ADMIN.password }, cookie);
    expect(del.status).toBe(200);
    await del.text();
    expect(count(h, 'passkey')).toBe(0);
    expect(await status()).toBe(false);
    const after = await passkeySignIn(h, authenticator);
    expect(after.status).not.toBe(200);
    await after.text();
  });

  it('defaults the name and refuses one longer than 64 characters', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const o = await options(h, cookie);
    const long = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, name: 'x'.repeat(65), response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ error: 'validation', fields: ['name'] });
    const res = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, name: '  ', response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { passkey: { name: string } }).passkey.name).toBe('Passkey');
  });

  it('enrolls on a session older than a day: session age neither grants nor blocks, the password does', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    h.handle.sqlite.prepare('UPDATE session SET created_at = ?').run(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await enroll(h, cookie);
    expect(count(h, 'passkey')).toBe(1);
  });

  it('a passkey survives "sign out other sessions" and keeps working for its owner', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const { authenticator } = await enroll(h, cookie);
    const res = await h.post('/api/account/sessions/revoke-others', { password: ADMIN.password }, cookie);
    expect(res.status).toBe(200);
    await res.text();
    const signIn = await passkeySignIn(h, authenticator);
    expect(signIn.status).toBe(200);
    await signIn.text();
  });

  it('"Delete everything" removes enrolled passkeys and challenge rows, and the login bit goes back to false', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const { authenticator } = await enroll(h, cookie);
    await (await h.request('/api/auth/passkey/generate-authenticate-options')).text();
    expect(count(h, 'passkey')).toBe(1);
    expect(count(h, 'verification')).toBeGreaterThan(0);
    const res = await h.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING' }, cookie);
    expect(res.status).toBe(200);
    await res.text();
    expect(count(h, 'passkey')).toBe(0);
    expect(count(h, 'verification')).toBe(0);
    expect(((await (await h.get('/api/setup/status')).json()) as { passkeyAvailable: boolean }).passkeyAvailable).toBe(false);
    const signIn = await passkeySignIn(h, authenticator);
    expect(signIn.status).not.toBe(200);
    await signIn.text();
  });
});

describe('registration never accepts an authentication challenge', () => {
  it('route: a client-supplied authentication challenge cookie and a response over it are refused', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const ao = await h.request('/api/auth/passkey/generate-authenticate-options');
    const { challenge } = (await ao.json()) as { challenge: string };
    const withAuthCookie = `${cookie}; ${cookieJar(ao)}`;
    const response = new SoftAuthenticator().register(challenge, h.origin, RP_ID);

    // Without a step-up token: refused before Better Auth runs.
    const bare = await h.post('/api/account/passkeys', { response }, withAuthCookie);
    expect(bare.status).toBe(400);
    await bare.text();
    // With a valid step-up token: the server uses its own registration challenge, never the client's cookie.
    const o = await h.post('/api/account/passkeys/options', { password: ADMIN.password }, withAuthCookie);
    const { stepUpToken } = (await o.json()) as OptionsBody;
    const res = await h.post('/api/account/passkeys', { stepUpToken, response }, withAuthCookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'passkey_registration_failed' });
    expect(count(h, 'passkey')).toBe(0);
  });

  // However the client spells, encodes or repeats its own challenge cookie, Better Auth reads the server-held one: a
  // valid response over the server's registration challenge enrolls, and the client's authentication row is untouched.
  const spellings: Array<[string, boolean, (name: string, pair: string) => string]> = [
    ['space before =', false, (n, p) => p.replace(`${n}=`, `${n} =`)],
    ['tab before =', false, (n, p) => p.replace(`${n}=`, `${n}\t=`)],
    ['spaces around the name', false, (n, p) => p.replace(`${n}=`, ` ${n}  =  `)],
    ['quoted value', false, (n, p) => p.replace(`${n}=`, `${n}="`) + '"'],
    ['repeated', false, (n, p) => `${p}; ${p.replace(`${n}=`, `${n} =`)}`],
    ['a percent-encoded name', false, (n, p) => p.replace(`${n}=`, `${n.replace('-', '%2D')}=`)],
    ['an upper-case name', false, (n, p) => p.replace(`${n}=`, `${n.toUpperCase()}=`)],
    ['__Host- with a space before =', true, (n, p) => p.replace(`${n}=`, `${n} =`)],
  ];
  for (const [label, secure, spell] of spellings) {
    it(`route: a client challenge cookie spelled with ${label} cannot replace the server-held one`, async () => {
      const h = createLifecycleHarness({ secure });
      harnesses.push(h);
      const cookie = await h.signIn();
      const ao = await h.request('/api/auth/passkey/generate-authenticate-options');
      expect(ao.status).toBe(200);
      await ao.text();
      const name = secure ? '__Host-odw.better-auth-passkey' : 'odw.better-auth-passkey';
      const pair = cookieJar(ao);
      expect(pair.startsWith(`${name}=`)).toBe(true);
      const o = await options(h, cookie);
      const response = new SoftAuthenticator().register(o.options.challenge, h.origin, o.options.rp.id);
      const res = await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response }, `${spell(name, pair)}; ${cookie}`);
      expect(res.status).toBe(201);
      await res.text();
      expect(count(h, 'passkey')).toBe(1);
      const left = h.handle.sqlite.prepare("SELECT json_extract(value, '$.type') AS t FROM verification").all() as Array<{ t: string }>;
      expect(left).toEqual([{ t: 'authentication' }]);
    });
  }

  it('wrapper: Better Auth refuses a challenge cookie minted by generate-authenticate-options', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const ao = await h.request('/api/auth/passkey/generate-authenticate-options');
    const { challenge } = (await ao.json()) as { challenge: string };
    const authCookie = ao.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.startsWith('odw.better-auth-passkey='));
    expect(authCookie).toBeDefined();
    const value = (authCookie ?? '').slice('odw.better-auth-passkey='.length);
    const headers = new Headers({ cookie, origin: h.origin });
    const attempt = h.auth.account.verifyPasskeyRegistration(headers, value, new SoftAuthenticator().register(challenge, h.origin, RP_ID), 'x');
    await expect(attempt).rejects.toBeInstanceOf(AuthCallError);
    await expect(attempt).rejects.toMatchObject({ status: 400, code: 'CHALLENGE_NOT_FOUND' });
    expect(count(h, 'passkey')).toBe(0);
  });
});

describe('logs', () => {
  it('never contain a password, a step-up token, a session token or a session id', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    await secondSession(h);
    const o = await options(h, cookie);
    await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: new SoftAuthenticator().register(o.options.challenge, h.origin, RP_ID) }, cookie);
    await h.post('/api/account/passkeys', { stepUpToken: o.stepUpToken, response: {} }, cookie);
    await h.post('/api/account/password', { currentPassword: WRONG, newPassword: NEW_PASSWORD }, cookie);
    await h.post('/api/account/sessions/revoke-others', { password: WRONG }, cookie);
    const sessions = h.handle.sqlite.prepare('SELECT id, token FROM session').all() as Array<{ id: string; token: string }>;
    await h.post('/api/account/sessions/revoke-others', { password: ADMIN.password }, cookie);
    const changed = await h.post('/api/account/password', { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }, cookie);
    expect(changed.status).toBe(200);

    const text = h.logs.join('\n');
    expect(text).toContain('account.password_changed');
    expect(text).toContain('account.passkey_added');
    expect(text).toContain('account.sessions_revoked');
    for (const secret of [ADMIN.password, WRONG, NEW_PASSWORD, o.stepUpToken, ...sessions.flatMap((s) => [s.id, s.token])]) {
      expect(text).not.toContain(secret);
    }
  });
});
