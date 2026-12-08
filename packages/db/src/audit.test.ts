// P1.5-d audit log storage: append-only triggers, the two guarded exceptions, retention and anonymisation.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  anonymiseAuditAccounts,
  finishAuditEvent,
  insertAuditEvent,
  listAuditEvents,
  pruneAuditEvents,
  pruneAuditIpRaw,
  type AuditEventInsert,
} from './audit.js';
import { openDatabase, runMigrations, type DatabaseHandle } from './database.js';
import { EXPORT_EXCLUDED_TABLES } from './export.js';
import { deleteEverything } from './wipe.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function fresh(): { handle: DatabaseHandle; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'odw-audit-'));
  const path = join(dir, 'odw.db');
  const handle = openDatabase(path);
  runMigrations(handle.db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => handle.close());
  return { handle, path };
}

function row(over: Partial<AuditEventInsert> = {}): AuditEventInsert {
  return {
    id: 'ev1',
    ts: '2026-06-01T00:00:00.000Z',
    actorKind: 'owner',
    actorId: 'user-1',
    action: 'account.export',
    targetKind: null,
    targetId: null,
    outcome: 'started',
    finishedAt: null,
    requestId: 'req-1',
    ipHash: 'abc',
    userAgentClass: 'browser',
    detailJson: null,
    rawIp: null,
    ...over,
  };
}

const count = (h: DatabaseHandle, table: string) =>
  (h.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('audit_events append-only triggers', () => {
  it('rejects a plain DELETE, even of a single old row', () => {
    const { handle } = fresh();
    insertAuditEvent(handle.sqlite, row());
    expect(() => handle.sqlite.prepare('DELETE FROM audit_events').run()).toThrow(/append-only/);
    expect(() => handle.sqlite.prepare("DELETE FROM audit_events WHERE id = 'ev1'").run()).toThrow(/append-only/);
    expect(count(handle, 'audit_events')).toBe(1);
  });

  it('rejects UPDATE of any column other than outcome/finished_at, and any UPDATE of a final row', () => {
    const { handle } = fresh();
    insertAuditEvent(handle.sqlite, row());
    const s = handle.sqlite;
    for (const stmt of [
      "UPDATE audit_events SET action = 'auth.login'",
      "UPDATE audit_events SET ts = '2026-06-02T00:00:00.000Z'",
      "UPDATE audit_events SET actor_id = 'someone-else'",
      'UPDATE audit_events SET actor_id = NULL',
      "UPDATE audit_events SET actor_kind = 'system'",
      "UPDATE audit_events SET ip_hash = 'x'",
      "UPDATE audit_events SET detail_json = '{}'",
      "UPDATE audit_events SET request_id = 'r2'",
      "UPDATE audit_events SET actor_tombstone = 't'",
      // a started row may only move to a final outcome, with finished_at
      "UPDATE audit_events SET outcome = 'ok'",
      "UPDATE audit_events SET outcome = 'ok', finished_at = '2026-06-01T00:00:01.000Z', action = 'x'",
    ]) {
      expect(() => s.prepare(stmt).run(), stmt).toThrow(/append-only/);
    }
    expect(finishAuditEvent(s, 'ev1', { outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z' })).toBe(true);
    // final now: no further change, not even back to started or to another outcome
    expect(() => s.prepare("UPDATE audit_events SET outcome = 'error'").run()).toThrow(/append-only/);
    expect(() => s.prepare("UPDATE audit_events SET outcome = 'started', finished_at = NULL").run()).toThrow(/append-only/);
    expect(finishAuditEvent(s, 'ev1', { outcome: 'error', finishedAt: '2026-06-01T00:00:02.000Z' })).toBe(false);
    expect(listAuditEvents(s, { limit: 10 })[0]).toMatchObject({ outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z' });
  });

  it('rejects INSERT OR REPLACE over an existing row', () => {
    const { handle } = fresh();
    insertAuditEvent(handle.sqlite, row());
    expect(() =>
      handle.sqlite
        .prepare(
          "INSERT OR REPLACE INTO audit_events (id, ts, actor_kind, action, outcome, user_agent_class) VALUES ('ev1', '2026-06-01T00:00:00.000Z', 'system', 'x', 'ok', 'unknown')",
        )
        .run(),
    ).toThrow(/append-only/);
    expect(listAuditEvents(handle.sqlite, { limit: 10 })[0]?.action).toBe('account.export');
  });

  it('finishing fills an unknown actor (anonymous → owner/user) and target once, nothing else', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'login', actorKind: 'anonymous', actorId: null, action: 'auth.login' }));
    expect(
      finishAuditEvent(s, 'login', { outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z', actor: { kind: 'user', id: 'u9' }, targetId: 't1' }),
    ).toBe(true);
    expect(listAuditEvents(s, { limit: 1 })[0]).toMatchObject({ actorKind: 'user', actorId: 'u9', targetId: 't1' });
    // A known actor is never replaced.
    insertAuditEvent(s, row({ id: 'known', ts: '2026-06-01T00:00:05.000Z' }));
    expect(() =>
      s.prepare("UPDATE audit_events SET outcome = 'ok', finished_at = '2026-06-01T00:00:06.000Z', actor_id = 'other' WHERE id = 'known'").run(),
    ).toThrow(/append-only/);
    // A system row cannot become an owner row.
    insertAuditEvent(s, row({ id: 'sys', ts: '2026-06-01T00:00:07.000Z', actorKind: 'system', actorId: null }));
    expect(() =>
      s.prepare("UPDATE audit_events SET outcome = 'ok', finished_at = '2026-06-01T00:00:08.000Z', actor_kind = 'owner' WHERE id = 'sys'").run(),
    ).toThrow(/append-only/);
  });

  it('finishing never fills actor_id on a system row (only an anonymous actor becomes known)', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'sys', actorKind: 'system', actorId: null }));
    expect(finishAuditEvent(s, 'sys', { outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z', actor: { kind: 'owner', id: 'u1' } })).toBe(true);
    expect(listAuditEvents(s, { limit: 1 })[0]).toMatchObject({ actorKind: 'system', actorId: null });
    insertAuditEvent(s, row({ id: 'sys2', ts: '2026-06-01T00:00:02.000Z', actorKind: 'system', actorId: null }));
    expect(() =>
      s.prepare("UPDATE audit_events SET outcome = 'ok', finished_at = 'x', actor_id = 'u1' WHERE id = 'sys2'").run(),
    ).toThrow(/append-only/);
  });

  it('a connection without the guard function cannot update or delete audit rows at all (fails closed)', () => {
    const { handle, path } = fresh();
    insertAuditEvent(handle.sqlite, row());
    const raw = new Database(path);
    cleanups.push(() => raw.close());
    expect(() => raw.prepare("DELETE FROM audit_events WHERE ts < '9999'").run()).toThrow(/no such function/);
    expect(() => raw.prepare('UPDATE audit_events SET actor_id = NULL').run()).toThrow(/no such function/);
    expect(count(handle, 'audit_events')).toBe(1);
  });
});

describe('audit retention', () => {
  it('pruneAuditEvents deletes only rows older than the cutoff; the guard is cleared afterwards', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'old', ts: '2025-05-01T00:00:00.000Z' }));
    insertAuditEvent(s, row({ id: 'new', ts: '2026-05-01T00:00:00.000Z' }));
    expect(pruneAuditEvents(s, '2025-06-01T00:00:00.000Z')).toBe(1);
    expect(listAuditEvents(s, { limit: 10 }).map((r) => r.id)).toEqual(['new']);
    // The retention exception does not outlive the call.
    expect(() => s.prepare('DELETE FROM audit_events').run()).toThrow(/append-only/);
  });

  it('pruneAuditIpRaw drops raw addresses older than the cutoff', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'a', ts: '2026-04-01T00:00:00.000Z', rawIp: '192.0.2.1' }));
    insertAuditEvent(s, row({ id: 'b', ts: '2026-05-20T00:00:00.000Z', rawIp: '192.0.2.2' }));
    insertAuditEvent(s, row({ id: 'c', ts: '2026-05-21T00:00:00.000Z' }));
    expect(count(handle, 'audit_ip_raw')).toBe(2);
    expect(pruneAuditIpRaw(s, '2026-05-01T00:00:00.000Z')).toBe(1);
    expect(s.prepare('SELECT event_id AS id FROM audit_ip_raw').all()).toEqual([{ id: 'b' }]);
  });
});

describe('audit anonymisation', () => {
  it('replaces one account id with a tombstone on actor and user-target rows, keeps other accounts', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'a', actorId: 'u1' }));
    insertAuditEvent(s, row({ id: 'b', ts: '2026-06-01T00:00:01.000Z', actorId: 'u2', targetKind: 'user', targetId: 'u1' }));
    insertAuditEvent(s, row({ id: 'c', ts: '2026-06-01T00:00:02.000Z', actorId: 'u2', targetKind: 'connection', targetId: 'u1' }));
    const n = anonymiseAuditAccounts(s, 'u1', (id) => `tomb-${id.length}`);
    expect(n).toBe(2);
    const byId = Object.fromEntries(listAuditEvents(s, { limit: 10 }).map((r) => [r.id, r]));
    expect(byId.a).toMatchObject({ actorId: null, actorTombstone: 'tomb-2' });
    expect(byId.b).toMatchObject({ actorId: 'u2', targetId: null, targetTombstone: 'tomb-2' });
    expect(byId.c).toMatchObject({ targetId: 'u1', targetTombstone: null });
    // The anonymise exception does not outlive the call.
    expect(() => s.prepare("UPDATE audit_events SET actor_id = NULL, actor_tombstone = 'x' WHERE id = 'c'").run()).toThrow(/append-only/);
  });

  it('a started row anonymised mid-action can still be finalised, and its tombstone is never refilled', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'wipe', action: 'account.delete_everything', actorId: 'u1' }));
    anonymiseAuditAccounts(s, null, () => 'tomb');
    expect(finishAuditEvent(s, 'wipe', { outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z', actor: { kind: 'owner', id: 'u1' } })).toBe(true);
    expect(listAuditEvents(s, { limit: 1 })[0]).toMatchObject({ outcome: 'ok', actorId: null, actorTombstone: 'tomb' });
  });

  it('a started row whose user target was anonymised mid-action keeps the target tombstoned when finalised', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 't', actorId: 'u2', targetKind: 'user', targetId: 'u1' }));
    anonymiseAuditAccounts(s, 'u1', () => 'tomb-t');
    expect(finishAuditEvent(s, 't', { outcome: 'ok', finishedAt: '2026-06-01T00:00:01.000Z', targetId: 'u1' })).toBe(true);
    expect(listAuditEvents(s, { limit: 1 })[0]).toMatchObject({ outcome: 'ok', targetId: null, targetTombstone: 'tomb-t' });
    // The trigger itself refuses to refill a tombstoned target, even from a hand-written UPDATE.
    insertAuditEvent(s, row({ id: 't2', ts: '2026-06-01T00:00:02.000Z', actorId: 'u2', targetKind: 'user', targetId: 'u3' }));
    anonymiseAuditAccounts(s, 'u3', () => 'tomb-t2');
    expect(() =>
      s
        .prepare("UPDATE audit_events SET outcome = 'ok', finished_at = 'x', target_id = 'u3' WHERE id = 't2'")
        .run(),
    ).toThrow(/append-only/);
  });

  it('"Delete everything" keeps audit rows with tombstones and empties audit_ip_raw', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    insertAuditEvent(s, row({ id: 'a', actorId: 'u1', rawIp: '192.0.2.1' }));
    deleteEverything(handle, { auditTombstone: (id) => `t:${id.length}` });
    expect(count(handle, 'audit_ip_raw')).toBe(0);
    const rows = listAuditEvents(s, { limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: null, actorTombstone: 't:2', action: 'account.export' });
    expect(JSON.stringify(rows)).not.toContain('u1');
  });

  it('both audit tables are excluded from the data export', () => {
    expect(EXPORT_EXCLUDED_TABLES).toEqual(expect.arrayContaining(['audit_events', 'audit_ip_raw']));
  });
});

describe('listAuditEvents', () => {
  it('filters by action, outcome and time and pages by (ts, id) newest first', () => {
    const { handle } = fresh();
    const s = handle.sqlite;
    for (let i = 0; i < 5; i++) {
      insertAuditEvent(
        s,
        row({ id: `e${i}`, ts: `2026-06-0${i + 1}T00:00:00.000Z`, action: i % 2 === 0 ? 'auth.login' : 'auth.logout', outcome: i === 4 ? 'started' : 'ok', finishedAt: i === 4 ? null : `2026-06-0${i + 1}T00:00:01.000Z` }),
      );
    }
    expect(listAuditEvents(s, { limit: 10, action: 'auth.login' }).map((r) => r.id)).toEqual(['e4', 'e2', 'e0']);
    expect(listAuditEvents(s, { limit: 10, outcome: 'started' }).map((r) => r.id)).toEqual(['e4']);
    expect(listAuditEvents(s, { limit: 10, from: '2026-06-02T00:00:00.000Z', to: '2026-06-04T00:00:00.000Z' }).map((r) => r.id)).toEqual(['e2', 'e1']);
    const page1 = listAuditEvents(s, { limit: 2 });
    expect(page1.map((r) => r.id)).toEqual(['e4', 'e3']);
    const last = page1[1] as { ts: string; id: string };
    expect(listAuditEvents(s, { limit: 2, before: { ts: last.ts, id: last.id } }).map((r) => r.id)).toEqual(['e2', 'e1']);
  });
});
