import { afterEach, describe, expect, it } from 'vitest';
import { DISABLED_AUTH_PATHS } from '../auth.js';
import { ADMIN, createLifecycleHarness, type LifecycleHarness } from '../test-support/lifecycle.js';
import { LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS } from './login-throttle.js';
import { REAUTH_BODY_MAX_BYTES } from './reauth.js';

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
const exportWith = (h: LifecycleHarness, cookie: string, body: unknown, headers?: Record<string, string>) => h.post('/api/account/export', body, cookie, headers);

describe('re-authentication', () => {
  it('accepts the admin password', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const res = await exportWith(h, cookie, { password: ADMIN.password });
    expect(res.status).toBe(200);
    await res.text();
    const events = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e['event'] === 'auth.reauth');
    expect(events).toEqual([expect.objectContaining({ outcome: 'ok' })]);
  });

  it('refuses a wrong password with 401 reauth_failed', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const res = await exportWith(h, cookie, { password: WRONG });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'reauth_failed' });
  });

  it('requires a session', async () => {
    const { h } = setup();
    await h.signIn();
    const res = await exportWith(h, '', { password: ADMIN.password });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('refuses a malformed body with 400 invalid_body', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const bad: unknown[] = [{}, [], { password: '' }, { password: 'x'.repeat(129) }, { password: 42 }, 'null', '{"password":'];
    for (const body of bad) {
      const res = await exportWith(h, cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_body' });
    }
    const big = await exportWith(h, cookie, { password: ADMIN.password, pad: 'x'.repeat(REAUTH_BODY_MAX_BYTES) });
    expect(big.status).toBe(400);
    expect(await big.json()).toEqual({ error: 'invalid_body' });
    const empty = await h.post('/api/account/export', undefined, cookie, { 'content-type': 'application/json' });
    expect(empty.status).toBe(400);
    // A non-JSON content type is refused app-wide before the route (report §11.7 CSRF row).
    const form = await h.post('/api/account/export', `password=${encodeURIComponent(ADMIN.password)}`, cookie, { 'content-type': 'application/x-www-form-urlencoded' });
    expect(form.status).toBe(415);
  });

  it('locks the client out after 5 failures with 429 and Retry-After, then recovers after the window', async () => {
    const { h, advance } = setup();
    const cookie = await h.signIn();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await exportWith(h, cookie, { password: WRONG })).status).toBe(401);
    const locked = await exportWith(h, cookie, { password: ADMIN.password });
    expect(locked.status).toBe(429);
    expect(await locked.json()).toEqual({ error: 'too_many_attempts' });
    const retryAfter = Number(locked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(LOGIN_WINDOW_MS / 1000);
    advance(LOGIN_WINDOW_MS + 1000);
    const ok = await exportWith(h, cookie, { password: ADMIN.password });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('shares the lockout with sign-in in both directions', async () => {
    const a = setup();
    const cookieA = await a.h.signIn();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await a.h.signInExisting(WRONG)).status).toBe(401);
    expect((await exportWith(a.h, cookieA, { password: ADMIN.password })).status).toBe(429);

    const b = setup();
    const cookieB = await b.h.signIn();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await exportWith(b.h, cookieB, { password: WRONG })).status).toBe(401);
    const signIn = await b.h.signInExisting();
    expect(signIn.status).toBe(429);
    expect(Number(signIn.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('keeps every Better Auth password-checking endpoint switched off, so a session cannot guess the password outside the lockout', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    const probes: Array<{ path: string; body: (password: string) => Record<string, unknown> }> = [
      { path: '/api/auth/change-password', body: (currentPassword) => ({ currentPassword, newPassword: 'attacker chosen password 1', revokeOtherSessions: true }) },
      { path: '/api/auth/verify-password', body: (password) => ({ password }) },
      { path: '/api/auth/delete-user', body: (password) => ({ password }) },
    ];
    expect(DISABLED_AUTH_PATHS).toEqual(expect.arrayContaining(probes.map((p) => p.path.replace('/api/auth', ''))));
    // More guesses than the lockout allows: none may answer 400 vs 200 (an oracle) or count as a sign-in attempt.
    for (const probe of probes) {
      for (const password of [...Array<string>(LOGIN_MAX_FAILURES + 2).fill(WRONG), ADMIN.password]) {
        const res = await h.post(probe.path, probe.body(password), cookie);
        expect(res.status).toBe(404);
        await res.text();
      }
    }
    // The password is unchanged and the session and user still work.
    const signIn = await h.signInExisting();
    expect(signIn.status).toBe(200);
    await signIn.text();
    const ok = await exportWith(h, cookie, { password: ADMIN.password });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('refuses with 401 when the user has no password account', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    h.handle.sqlite.prepare("DELETE FROM account WHERE provider_id = 'credential'").run();
    const res = await exportWith(h, cookie, { password: ADMIN.password });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'reauth_failed' });
  });

  it('logs the outcome only: never the password, the email or the name', async () => {
    const { h } = setup();
    const cookie = await h.signIn();
    await exportWith(h, cookie, { password: WRONG });
    await (await exportWith(h, cookie, { password: ADMIN.password })).text();
    const all = h.logs.join('\n');
    for (const secret of [ADMIN.password, WRONG, ADMIN.email, ADMIN.name]) expect(all).not.toContain(secret);
    const outcomes = h.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e['event'] === 'auth.reauth')
      .map((e) => e['outcome']);
    expect(outcomes).toEqual(['failed', 'ok']);
  });
});
