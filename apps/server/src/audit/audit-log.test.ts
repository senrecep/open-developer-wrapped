// The audit log module (plan §11): request context, user-agent classes, the detail allow-list, fail-closed `begin`,
// the opt-in raw address and the route middleware. Real SQLite (migrated temp database), no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseHandle } from '@odw/db';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../logger.js';
import { blockAuditInserts } from '../test-support/audit.js';
import { AUDIT_ACTIONS, AUDIT_DETAIL_ALLOW_LIST, auditDetailJson, auditTargetId } from './actions.js';
import { AuditUnavailableError, auditRoute, createAuditLog, hmacAuditKeys, outcomeForStatus, type AuditLogDeps } from './audit-log.js';
import { classifyUserAgent, currentAuditContext, runWithAuditContext, setAuditActor } from './context.js';

const dirs: string[] = [];
const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function database(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'odw-audit-'));
  dirs.push(dir);
  const handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
  handles.push(handle);
  return handle;
}

function auditOn(handle: DatabaseHandle, extra: Partial<AuditLogDeps> = {}) {
  const logs: string[] = [];
  const logger = createLogger({ level: 'debug', destination: { write: (s: string) => void logs.push(s) } });
  return { audit: createAuditLog({ sqlite: handle.sqlite, logger, ...extra }), logs };
}

const rows = (handle: DatabaseHandle, table = 'audit_events') => handle.sqlite.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;

describe('audit request context', () => {
  it('carries one request id and the actor through async calls, and is absent outside a request', async () => {
    expect(currentAuditContext()).toBeUndefined();
    await runWithAuditContext({ ip: '198.51.100.7', userAgentClass: 'browser' }, async () => {
      const first = currentAuditContext();
      expect(first).toMatchObject({ ip: '198.51.100.7', userAgentClass: 'browser', actor: null });
      await new Promise((r) => setTimeout(r, 1));
      setAuditActor({ id: 'owner-1', role: 'owner' });
      expect(currentAuditContext()).toMatchObject({ requestId: first?.requestId, actor: { kind: 'owner', id: 'owner-1' } });
    });
    const ids = new Set(['a', 'b'].map(() => runWithAuditContext({ ip: undefined, userAgentClass: 'unknown' }, () => currentAuditContext()?.requestId)));
    expect(ids.size).toBe(2);
    setAuditActor({ id: 'nobody', role: 'owner' });
    expect(currentAuditContext()).toBeUndefined();
  });

  it('classifies user agents coarsely, bots before browsers', () => {
    expect(classifyUserAgent(undefined)).toBe('unknown');
    expect(classifyUserAgent('   ')).toBe('unknown');
    expect(classifyUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe('browser');
    expect(classifyUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBe('bot');
    expect(classifyUserAgent('Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0 Safari/537.36')).toBe('bot');
    expect(classifyUserAgent('curl/8.5.0')).toBe('cli');
    expect(classifyUserAgent('python-requests/2.32')).toBe('cli');
    expect(classifyUserAgent('SomethingElse/1.0')).toBe('unknown');
  });
});

describe('audit detail allow-list', () => {
  it('keeps only listed keys with valid values, so tokens and emails never reach a row', () => {
    const secretish = {
      token: 'ghp_0123456789abcdefABCDEF0123456789abcd',
      access_token: 'secret-access',
      refresh_token: 'secret-refresh',
      code: 'oauth-code',
      password: 'correct horse battery staple',
      email: 'octocat@example.com',
      cookie: 'better-auth.session_token=abc',
    };
    for (const action of AUDIT_ACTIONS) {
      const json = auditDetailJson(action, secretish) ?? '';
      for (const v of Object.values(secretish)) expect(json, action).not.toContain(v);
      for (const k of Object.keys(secretish)) expect(Object.keys(AUDIT_DETAIL_ALLOW_LIST[action]), action).not.toContain(k);
    }
    expect(auditDetailJson('connection.add', { provider: 'example-host', authMethodId: 'fine-grained-pat', token: 'x' })).toBe(
      '{"provider":"example-host","authMethodId":"fine-grained-pat"}',
    );
    // A value that is not a slug (an email, a token-like string with dots) is dropped, not truncated.
    expect(auditDetailJson('connection.add', { provider: 'octocat@example.com', authMethodId: 'a'.repeat(33) })).toBeNull();
    expect(auditDetailJson('auth.login', { method: 'password', email: 'octocat@example.com' })).toBe('{"method":"password"}');
    expect(auditDetailJson('auth.login', { method: 'magic' })).toBeNull();
    expect(auditDetailJson('settings.change', { setting: 'password', newPassword: 'hunter2hunter2' })).toBe('{"setting":"password"}');
    expect(auditDetailJson('account.export', undefined)).toBeNull();
  });

  it('accepts only id-shaped target ids', () => {
    expect(auditTargetId('01JABCDEF0123456789ABCDEFG')).toBe('01JABCDEF0123456789ABCDEFG');
    expect(auditTargetId('octocat@example.com')).toBeNull();
    expect(auditTargetId('x'.repeat(65))).toBeNull();
    expect(auditTargetId(undefined)).toBeNull();
  });
});

describe('audit log', () => {
  it('writes a started row, then finalises it; outside a request the actor is system', () => {
    const h = database();
    const { audit } = auditOn(h, { now: () => new Date('2026-03-01T10:00:00.000Z') });
    const entry = audit.begin({ action: 'admin.create', target: { kind: 'user' }, detail: { via: 'cli' } });
    expect(rows(h)).toEqual([expect.objectContaining({ id: entry.id, outcome: 'started', actor_kind: 'system', actor_id: null, ip_hash: null, finished_at: null })]);
    entry.finish('ok', { targetId: 'user-1' });
    expect(rows(h)[0]).toMatchObject({ outcome: 'ok', target_id: 'user-1', finished_at: '2026-03-01T10:00:00.000Z', detail_json: '{"via":"cli"}' });
  });

  it('records the request context: request id, keyed address hash, user-agent class, actor', () => {
    const h = database();
    const keys = hmacAuditKeys(Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    const { audit } = auditOn(h, { keys });
    const requestId = runWithAuditContext({ ip: '198.51.100.7', userAgentClass: 'browser' }, () => {
      setAuditActor({ id: 'owner-1', role: 'owner' });
      audit.begin({ action: 'auth.logout' }).finish('ok');
      return currentAuditContext()?.requestId;
    });
    const row = rows(h)[0];
    expect(row).toMatchObject({ actor_kind: 'owner', actor_id: 'owner-1', request_id: requestId, user_agent_class: 'browser', ip_hash: keys.ipHash('198.51.100.7') });
    expect(String(row?.['ip_hash'])).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(rows(h))).not.toContain('198.51.100.7');
    // The same key gives the same hash (comparable across restarts); another key does not.
    expect(hmacAuditKeys(Buffer.alloc(32, 1), Buffer.alloc(32, 2)).ipHash('198.51.100.7')).toBe(row?.['ip_hash']);
    expect(hmacAuditKeys(Buffer.alloc(32, 3), Buffer.alloc(32, 2)).ipHash('198.51.100.7')).not.toBe(row?.['ip_hash']);
  });

  it('stores no raw address by default (ODW_AUDIT_RAW_IP off), and exactly one when it is on', () => {
    const off = database();
    runWithAuditContext({ ip: '198.51.100.7', userAgentClass: 'cli' }, () => auditOn(off).audit.begin({ action: 'auth.login', detail: { method: 'password' } }));
    expect(rows(off)).toHaveLength(1);
    expect(rows(off, 'audit_ip_raw')).toEqual([]);

    const on = database();
    const entryId = runWithAuditContext({ ip: '198.51.100.7', userAgentClass: 'cli' }, () =>
      auditOn(on, { rawIp: true }).audit.begin({ action: 'auth.login', detail: { method: 'password' } }).id,
    );
    expect(rows(on, 'audit_ip_raw')).toEqual([expect.objectContaining({ event_id: entryId, ip: '198.51.100.7' })]);
  });

  it('fails closed: begin throws AuditUnavailableError and logs when the row cannot be written', () => {
    const h = database();
    const { audit, logs } = auditOn(h);
    const unblock = blockAuditInserts(h);
    expect(() => audit.begin({ action: 'account.export' })).toThrow(AuditUnavailableError);
    expect(rows(h)).toEqual([]);
    expect(logs.join('')).toContain('audit.unavailable');
    unblock();
    expect(() => audit.begin({ action: 'account.export' })).not.toThrow();
  });

  it('finish never throws: a missing or already final row is logged, not raised', () => {
    const h = database();
    const { audit, logs } = auditOn(h);
    const entry = audit.begin({ action: 'auth.logout' });
    entry.finish('ok');
    expect(() => entry.finish('error')).not.toThrow();
    expect(rows(h)[0]).toMatchObject({ outcome: 'ok' });
    expect(logs.join('')).toContain('audit.finish_missed');
  });

  it('maps statuses to outcomes', () => {
    expect([200, 201, 204, 302, 400, 401, 403, 409, 500, 503].map(outcomeForStatus)).toEqual(['ok', 'ok', 'ok', 'ok', 'denied', 'denied', 'denied', 'denied', 'error', 'error']);
  });
});

describe('auditRoute middleware', () => {
  function app(h: DatabaseHandle, handler: () => Response | Promise<Response>) {
    const { audit } = auditOn(h);
    let ran = 0;
    const a = new Hono();
    a.onError((_err, c) => c.json({ error: 'internal' }, 500));
    a.post('/x', auditRoute(audit, { action: 'settings.change', detail: { setting: 'timezone' } }), async () => {
      ran += 1;
      return handler();
    });
    return { a, ran: () => ran };
  }

  it('does not run the handler and answers 503 audit_unavailable with Retry-After when the row cannot be written', async () => {
    const h = database();
    const { a, ran } = app(h, () => new Response(null, { status: 204 }));
    const unblock = blockAuditInserts(h);
    const res = await a.request('/x', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(await res.json()).toEqual({ error: 'audit_unavailable' });
    expect(ran()).toBe(0);
    unblock();
    expect((await a.request('/x', { method: 'POST' })).status).toBe(204);
    expect(ran()).toBe(1);
    expect(rows(h)).toEqual([expect.objectContaining({ action: 'settings.change', outcome: 'ok' })]);
  });

  it('records denied for a 4xx and error when the handler throws', async () => {
    const h = database();
    let mode: 'deny' | 'throw' = 'deny';
    const { a } = app(h, () => {
      if (mode === 'throw') throw new Error('boom');
      return new Response(null, { status: 409 });
    });
    expect((await a.request('/x', { method: 'POST' })).status).toBe(409);
    mode = 'throw';
    expect((await a.request('/x', { method: 'POST' })).status).toBe(500);
    expect(rows(h).map((r) => r['outcome'])).toEqual(['denied', 'error']);
  });
});
