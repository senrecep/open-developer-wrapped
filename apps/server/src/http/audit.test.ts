// The audit log over HTTP (plan §11): sign-in, sign-out, admin creation and settings rows, the fail-closed 503 when the
// row cannot be written (the action does not run), and the owner-only GET /api/owner/audit. Connection actions are
// covered in connections/audit.test.ts. Nothing leaves the process.
import { user } from '@odw/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditRows, blockAuditInserts } from '../test-support/audit.js';
import { ADMIN, createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { seedDataset } from '../test-support/seed.js';

const harnesses: P2Harness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()?.close();
});

function harness(): { h: P2Harness } {
  const h = createP2Harness();
  harnesses.push(h);
  return { h };
}

const ownerId = (h: P2Harness) => (h.handle.db.select({ id: user.id }).from(user).get() as { id: string }).id;
const rowsOf = (h: P2Harness, action: string) => auditRows(h.handle).filter((r) => r['action'] === action);

describe('audited actions', () => {
  it('records admin creation, sign-in (actor filled from the response), failed sign-in and sign-out', async () => {
    const { h } = harness();
    const cookie = await h.signIn();
    const id = ownerId(h);
    expect(rowsOf(h, 'admin.create')).toEqual([
      expect.objectContaining({ outcome: 'ok', actor_kind: 'anonymous', target_kind: 'user', target_id: id, detail_json: '{"via":"setup"}' }),
    ]);
    const [login] = rowsOf(h, 'auth.login');
    expect(login).toMatchObject({ outcome: 'ok', actor_kind: 'owner', actor_id: id, detail_json: '{"method":"password"}', user_agent_class: 'unknown' });
    expect(String(login?.['ip_hash'])).toMatch(/^[0-9a-f]{32}$/);
    expect(login?.['request_id']).toMatch(/^[0-9a-f-]{36}$/);

    const wrong = await h.post('/api/auth/sign-in/email', { email: ADMIN.email, password: 'not the password at all' }, undefined, { 'user-agent': 'curl/8.5.0' });
    expect(wrong.status).toBe(401);
    expect(rowsOf(h, 'auth.login')[1]).toMatchObject({ outcome: 'denied', actor_kind: 'anonymous', actor_id: null, user_agent_class: 'cli' });

    expect((await h.post('/api/auth/sign-out', {}, cookie)).status).toBe(200);
    expect(rowsOf(h, 'auth.logout')).toEqual([expect.objectContaining({ outcome: 'ok', actor_kind: 'owner', actor_id: id })]);
    // No row carries the password or the email.
    const all = JSON.stringify(auditRows(h.handle));
    expect(all).not.toContain(ADMIN.password);
    expect(all).not.toContain(ADMIN.email);
  });

  it('writes no row for an anonymous caller: sign-out without a session and setup with a wrong token', async () => {
    const { h } = harness();
    const before = auditRows(h.handle).length;
    for (let i = 0; i < 5; i++) expect((await h.post('/api/auth/sign-out', {})).status).toBeLessThan(500);
    const wrong = await h.post('/api/setup/admin', { setupToken: 'not-the-setup-token', ...ADMIN });
    expect(wrong.status).toBe(401);
    expect(auditRows(h.handle)).toHaveLength(before);
    // A signed-in sign-out is still recorded.
    const cookie = await h.signIn();
    expect((await h.post('/api/auth/sign-out', {}, cookie)).status).toBe(200);
    expect(rowsOf(h, 'auth.logout')).toEqual([expect.objectContaining({ outcome: 'ok', actor_kind: 'owner' })]);
  });

  it('records settings changes and refused ones as denied', async () => {
    const { h } = harness();
    const cookie = await h.signIn();
    expect((await h.post('/api/setup/key/confirm-backup', {}, cookie)).status).toBe(200);
    expect((await h.post('/api/setup/complete', { timezone: 'Not/AZone' }, cookie)).status).toBe(400);
    expect(rowsOf(h, 'settings.change').map((r) => [r['detail_json'], r['outcome']])).toEqual([
      ['{"setting":"key_backup"}', 'ok'],
      ['{"setting":"timezone"}', 'denied'],
    ]);
  });

  it('records publish, unpublish, export and "Delete everything", which keeps the rows under tombstones', async () => {
    const { h } = harness();
    h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
    seedDataset(h.handle);
    const cookie = await h.signIn();
    const id = ownerId(h);
    const created = await h.post('/api/wrapped', { year: 2026 }, cookie);
    expect(created.status).toBe(201);
    const reportId = ((await created.json()) as { id: string }).id;
    const options = { revealPrivateOrdinals: [], hidePublicNames: false, revealPrivateOrgs: false, roundCounts: true, activity: 'auto', initials: false, hideProviders: false };
    expect((await h.send('PUT', `/api/publications/${reportId}`, { options }, cookie)).status).toBeLessThan(300);
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    const exported = await h.post('/api/account/export', { password: ADMIN.password }, cookie);
    expect(exported.status).toBe(200);
    await exported.text();
    for (const action of ['share.publish', 'share.unpublish']) {
      expect(rowsOf(h, action), action).toEqual([
        expect.objectContaining({ outcome: 'ok', actor_kind: 'owner', actor_id: id, target_kind: 'report', target_id: reportId }),
      ]);
    }
    expect(rowsOf(h, 'account.export')).toEqual([expect.objectContaining({ outcome: 'ok', actor_kind: 'owner', actor_id: id })]);

    const wiped = await h.post('/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING' }, cookie);
    expect(wiped.status).toBeLessThan(300);
    expect(rowsOf(h, 'account.delete_everything')).toEqual([
      expect.objectContaining({ outcome: 'ok', actor_kind: 'owner', actor_id: null, actor_tombstone: expect.stringMatching(/^[0-9a-f]{32}$/) }),
    ]);
    // Every earlier row survives the wipe, and none names the deleted account any more.
    expect(rowsOf(h, 'share.publish')).toHaveLength(1);
    expect(JSON.stringify(auditRows(h.handle))).not.toContain(id);
  });
});

describe('fail-closed audit: no row, no action', () => {
  it('a sign-out whose session read fails answers 503 audit_unavailable and does not end the session unrecorded', async () => {
    const { h } = harness();
    const cookie = await h.signIn();
    const before = rowsOf(h, 'auth.logout').length;
    const spy = vi.spyOn(h.auth, 'getSession').mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }));
    const res = await h.post('/api/auth/sign-out', {}, cookie);
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"error":"audit_unavailable"}');
    expect(res.headers.get('retry-after')).toBe('2');
    expect(rowsOf(h, 'auth.logout')).toHaveLength(before);
    // The session survived: an owner route still answers with the same cookie.
    expect((await h.get('/api/me', cookie)).status).toBe(200);
  });

  it('answers 503 audit_unavailable on every audited route and changes nothing', async () => {
    const { h } = harness();
    const cookie = await h.signIn();
    const before = auditRows(h.handle).length;
    const unblock = blockAuditInserts(h.handle);
    const routes: Array<[string, string, unknown]> = [
      ['POST', '/api/auth/sign-in/email', { email: ADMIN.email, password: ADMIN.password }],
      ['POST', '/api/auth/sign-out', {}],
      ['POST', '/api/setup/key/confirm-backup', {}],
      ['POST', '/api/setup/complete', { timezone: 'Europe/Berlin' }],
      ['POST', '/api/account/password', { currentPassword: ADMIN.password, newPassword: 'a brand new correct horse battery' }],
      ['POST', '/api/account/sessions/revoke-others', { password: ADMIN.password }],
      ['POST', '/api/account/passkeys', {}],
      ['POST', '/api/account/passkeys/delete', { id: 'x', password: ADMIN.password }],
      ['POST', '/api/account/export', { password: ADMIN.password }],
      ['POST', '/api/account/delete-everything', { password: ADMIN.password, confirm: 'DELETE EVERYTHING' }],
      ['PUT', '/api/connections/probe-id/opt-ins/probe-capability', {}],
      ['PUT', '/api/repos/settings', {}],
      ['POST', '/api/repos/groups', {}],
      ['DELETE', '/api/repos/groups/probe-id', {}],
      ['PATCH', '/api/repos/probe-id', {}],
      ['PUT', '/api/publications/probe-report', {}],
      ['DELETE', '/api/publications/probe-report', {}],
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
    // Nothing happened: the session, the password and the account all remain.
    expect((await h.get('/api/me', cookie)).status).toBe(200);
    expect((await h.post('/api/auth/sign-in/email', { email: ADMIN.email, password: ADMIN.password })).status).toBe(200);
  });

  it('refuses admin creation through setup when the row cannot be written', async () => {
    const { h } = harness();
    const unblock = blockAuditInserts(h.handle);
    await expect(h.signIn()).rejects.toThrow('admin setup failed: 503');
    expect(h.handle.db.select().from(user).all()).toEqual([]);
    unblock();
    await h.signIn();
    expect(h.handle.db.select().from(user).all()).toHaveLength(1);
  });

});

describe('GET /api/owner/audit', () => {
  async function seeded() {
    const { h } = harness();
    const cookie = await h.signIn();
    for (let i = 0; i < 3; i += 1) await h.post('/api/auth/sign-in/email', { email: ADMIN.email, password: `wrong password number ${i}` });
    return { h, cookie };
  }

  it('lists newest first, filters by action and outcome, and pages with an opaque cursor', async () => {
    const { h, cookie } = await seeded();
    const all = (await (await h.get('/api/owner/audit', cookie)).json()) as { events: Array<Record<string, unknown>>; nextCursor: string | null };
    // admin.create, auth.login ok, three denied sign-ins.
    expect(all.events.map((e) => [e['action'], e['outcome']])).toEqual([
      ['auth.login', 'denied'],
      ['auth.login', 'denied'],
      ['auth.login', 'denied'],
      ['auth.login', 'ok'],
      ['admin.create', 'ok'],
    ]);
    expect(all.nextCursor).toBeNull();
    expect(all.events[3]).toMatchObject({ actor: { kind: 'owner', id: ownerId(h), tombstone: null }, detail: { method: 'password' }, userAgentClass: 'unknown' });
    expect(Object.keys(all.events[0] ?? {}).sort()).toEqual(['action', 'actor', 'detail', 'finishedAt', 'id', 'ipHash', 'outcome', 'requestId', 'target', 'ts', 'userAgentClass']);

    const denied = (await (await h.get('/api/owner/audit?action=auth.login&outcome=denied&limit=2', cookie)).json()) as { events: Array<{ id: string }>; nextCursor: string };
    expect(denied.events).toHaveLength(2);
    expect(denied.nextCursor).toEqual(expect.any(String));
    const next = (await (await h.get(`/api/owner/audit?action=auth.login&outcome=denied&limit=2&cursor=${denied.nextCursor}`, cookie)).json()) as {
      events: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(next.events).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect(new Set([...denied.events, ...next.events].map((e) => e.id)).size).toBe(3);

    const created = (await (await h.get('/api/owner/audit?action=admin.create', cookie)).json()) as { events: Array<{ ts: string }> };
    const ts = created.events[0]?.ts ?? '';
    const from = (await (await h.get(`/api/owner/audit?from=${encodeURIComponent(ts)}&to=${encodeURIComponent(ts)}`, cookie)).json()) as { events: unknown[] };
    expect(from.events).toEqual([]);
    const future = (await (await h.get('/api/owner/audit?from=2999-01-01T00:00:00Z', cookie)).json()) as { events: unknown[] };
    expect(future.events).toEqual([]);
  });

  it('rejects unknown filters and malformed values with 400', async () => {
    const { h, cookie } = await seeded();
    for (const q of ['limit=0', 'limit=201', 'limit=abc', 'action=auth.nope', 'outcome=started2', 'from=yesterday', 'to=2026-13-01T00:00:00Z', 'cursor=bm9wZQ']) {
      const res = await h.get(`/api/owner/audit?${q}`, cookie);
      expect(res.status, q).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('validation');
    }
  });

  it('is owner-only: 401 without a session', async () => {
    const { h } = await seeded();
    const res = await h.get('/api/owner/audit');
    expect(res.status).toBe(401);
  });
});
