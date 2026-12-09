import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enqueueJob, insertAuditEvent, openDatabase } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, createRedactingLogger } from '../logger.js';
import { tempDatabase } from '../test-support/seed.js';
import { createMaintenance, DEFAULT_MAINTENANCE_CRON, type Maintenance } from './maintenance.js';
import { MaintenanceLock } from './maintenance-lock.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup(o: { backupDir?: string | null; sizeWarnMb?: number; retentionDays?: number; cron?: string } = {}) {
  const db = tempDatabase();
  const dir = join(db.sqlite.name, '..');
  let clock = new Date('2026-07-01T03:30:00.000Z');
  const lines: string[] = [];
  const logger = createRedactingLogger(createLogger({ level: 'debug', destination: { write: (s: string) => void lines.push(s) } }));
  const lock = new MaintenanceLock();
  const m: Maintenance = createMaintenance({
    cron: o.cron ?? DEFAULT_MAINTENANCE_CRON,
    timezone: 'UTC',
    handle: db,
    backupDir: o.backupDir === undefined ? join(dir, 'backups') : o.backupDir,
    retentionDays: o.retentionDays ?? 7,
    sizeWarnMb: o.sizeWarnMb ?? 2048,
    lock,
    logger,
    now: () => clock,
  });
  cleanups.push(() => {
    m.stop();
    db.dispose();
  });
  return {
    db,
    dir,
    m,
    lock,
    lines,
    events: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
    advanceDays(n: number) {
      clock = new Date(clock.getTime() + n * 86_400_000);
    },
  };
}

describe('maintenance job', () => {
  it('writes a dated backup and logs only the file name and size', () => {
    const t = setup();
    const r = t.m.run();
    expect(r).toMatchObject({ skipped: false, backup: { file: 'odw-2026-07-01.db' }, sizeWarning: false });
    const file = join(t.dir, 'backups', 'odw-2026-07-01.db');
    expect(r.backup?.bytes).toBe(statSync(file).size);
    const created = t.events().find((e) => e['event'] === 'backup.created');
    expect(created).toMatchObject({ file: 'odw-2026-07-01.db', bytes: r.backup?.bytes });
    expect(JSON.stringify(created)).not.toContain(t.dir);
    expect(t.lock.isHeld()).toBe(false);
  });

  it('keeps the newest retention-days backups across runs on a fake clock', () => {
    const t = setup({ retentionDays: 7 });
    for (let day = 0; day < 10; day++) {
      t.m.run();
      t.advanceDays(1);
    }
    const files = readdirSync(join(t.dir, 'backups')).sort();
    expect(files).toEqual(['odw-2026-07-04.db', 'odw-2026-07-05.db', 'odw-2026-07-06.db', 'odw-2026-07-07.db', 'odw-2026-07-08.db', 'odw-2026-07-09.db', 'odw-2026-07-10.db']);
    expect(t.events().filter((e) => e['event'] === 'backup.pruned')).toHaveLength(3);
  });

  it('prunes finished sync jobs older than 14 days and keeps the rest', () => {
    const t = setup({ backupDir: null });
    const at = (iso: string, key: string, state: string) => {
      const { id } = enqueueJob(t.db.db, { type: 't', dedupeKey: key, connectionId: null, runId: null, runAfter: iso, now: iso });
      t.db.sqlite.prepare('UPDATE sync_job SET state = ?, finished_at = ?, updated_at = ? WHERE id = ?').run(state, state === 'queued' ? null : iso, iso, id);
    };
    at('2026-06-01T00:00:00.000Z', 'old-ok', 'succeeded');
    at('2026-06-10T00:00:00.000Z', 'old-failed', 'failed');
    at('2026-06-20T00:00:00.000Z', 'recent', 'succeeded');
    at('2026-06-01T00:00:00.000Z', 'open', 'queued');
    const r = t.m.run();
    expect(r.backup).toBeNull();
    expect(r.prunedSyncJobs).toBe(2);
    expect((t.db.sqlite.prepare('SELECT dedupe_key AS k FROM sync_job').all() as Array<{ k: string }>).map((x) => x.k).sort()).toEqual(['open', 'recent']);
    expect(readdirSync(t.dir)).not.toContain('backups');
  });

  it('prunes expired passkey challenge rows and keeps unexpired ones (millisecond expiry)', () => {
    const t = setup({ backupDir: null });
    const nowMs = new Date('2026-07-01T03:30:00.000Z').getTime();
    const insert = t.db.sqlite.prepare('INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('v-expired', 'challenge-1', '{"type":"authentication"}', nowMs - 1, nowMs - 300_001, nowMs - 300_001);
    insert.run('v-long-expired', 'challenge-2', '{"type":"registration"}', nowMs - 86_400_000, nowMs - 86_700_000, nowMs - 86_700_000);
    insert.run('v-live', 'challenge-3', '{"type":"registration"}', nowMs + 1, nowMs - 299_999, nowMs - 299_999);
    const r = t.m.run();
    expect(r.prunedVerifications).toBe(2);
    expect((t.db.sqlite.prepare('SELECT id FROM verification').all() as Array<{ id: string }>).map((x) => x.id)).toEqual(['v-live']);
    expect(t.events().find((e) => e['event'] === 'maintenance.verifications_pruned')).toMatchObject({ count: 2 });
    expect(t.events().find((e) => e['event'] === 'maintenance.completed')).toMatchObject({ prunedVerifications: 2 });
    // A second run finds nothing to delete and logs no prune event for it.
    t.lines.length = 0;
    expect(t.m.run().prunedVerifications).toBe(0);
    expect(t.events().some((e) => e['event'] === 'maintenance.verifications_pruned')).toBe(false);
  });

  it('prunes step-up tokens expired at the run and keeps live ones (millisecond expiry)', () => {
    const t = setup({ backupDir: null });
    const nowMs = new Date('2026-07-01T03:30:00.000Z').getTime();
    t.db.sqlite.prepare("INSERT INTO user (id, name, email) VALUES ('u1', 'Admin', 'admin@example.test')").run();
    t.db.sqlite
      .prepare("INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES ('s1', ?, 'session-token-1', ?, 'u1')")
      .run(nowMs + 86_400_000, nowMs);
    const insert = t.db.sqlite.prepare("INSERT INTO step_up_token (token_hash, session_id, purpose, data, expires_at) VALUES (?, 's1', 'passkey-register', 'challenge', ?)");
    insert.run('a'.repeat(64), nowMs);
    insert.run('b'.repeat(64), nowMs - 86_400_000);
    insert.run('c'.repeat(64), nowMs + 1);
    const r = t.m.run();
    expect(r.prunedStepUpTokens).toBe(2);
    expect((t.db.sqlite.prepare('SELECT token_hash AS h FROM step_up_token').all() as Array<{ h: string }>).map((x) => x.h)).toEqual(['c'.repeat(64)]);
    expect(t.events().find((e) => e['event'] === 'maintenance.step_up_tokens_pruned')).toMatchObject({ count: 2 });
    expect(t.events().find((e) => e['event'] === 'maintenance.completed')).toMatchObject({ prunedStepUps: 2 });
    t.lines.length = 0;
    expect(t.m.run().prunedStepUpTokens).toBe(0);
    expect(t.events().some((e) => e['event'] === 'maintenance.step_up_tokens_pruned')).toBe(false);
  });

  it('warns when the database exceeds ODW_DB_SIZE_WARN_MB and stays quiet at 0', () => {
    const t = setup({ backupDir: null, sizeWarnMb: 1 });
    const insert = t.db.sqlite.prepare('INSERT INTO developer (id, display_name) VALUES (?, ?)');
    const filler = 'x'.repeat(2000);
    for (let i = 0; i < 1000; i++) insert.run(`dev-${i}`, filler);
    const r = t.m.run();
    expect(r.sizeWarning).toBe(true);
    expect(t.events().find((e) => e['event'] === 'db.size_warning')).toMatchObject({ bytes: r.dbBytes, thresholdMb: 1 });

    const quiet = setup({ backupDir: null, sizeWarnMb: 0 });
    expect(quiet.m.run().sizeWarning).toBe(false);
    expect(quiet.events().some((e) => e['event'] === 'db.size_warning')).toBe(false);
  });

  it('skips the run while a wipe holds the lock', () => {
    const t = setup();
    const release = t.lock.tryAcquire('wipe');
    expect(release).not.toBeNull();
    expect(t.m.run()).toMatchObject({ skipped: true, backup: null });
    expect(t.events().find((e) => e['event'] === 'maintenance.skipped')).toMatchObject({ reason: 'wipe' });
    expect(t.lock.holder()).toBe('wipe');
    release?.();
    expect(t.m.run().skipped).toBe(false);
  });

  it('logs a failed backup, continues with the other steps and releases the lock', () => {
    const t = setup();
    const blocker = join(t.dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const failing = setup({ backupDir: join(blocker, 'backups') });
    const r = failing.m.run();
    expect(r.backup).toBeNull();
    expect(failing.events().some((e) => e['event'] === 'backup.failed')).toBe(true);
    expect(failing.events().some((e) => e['event'] === 'maintenance.completed')).toBe(true);
    expect(failing.lock.isHeld()).toBe(false);
  });

  it('plans the next run from the cron expression and stops', () => {
    const t = setup({ cron: '30 3 * * *' });
    const next = t.m.nextRun();
    expect(next?.getUTCHours()).toBe(3);
    expect(next?.getUTCMinutes()).toBe(30);
    t.m.stop();
    expect(t.m.nextRun()).toBeNull();
  });
});

describe('MaintenanceLock', () => {
  it('admits one holder at a time and release is idempotent', () => {
    const lock = new MaintenanceLock();
    const a = lock.tryAcquire('maintenance');
    expect(a).not.toBeNull();
    expect(lock.tryAcquire('wipe')).toBeNull();
    a?.();
    a?.();
    const b = lock.tryAcquire('wipe');
    expect(lock.holder()).toBe('wipe');
    a?.();
    expect(lock.holder()).toBe('wipe');
    b?.();
    expect(lock.isHeld()).toBe(false);
  });
});

describe('maintenance WAL checkpoint', () => {
  it('reports pending while a reader blocks it and finishes the checkpoint on the next run', () => {
    const t = setup({ backupDir: null });
    t.db.sqlite.exec('CREATE TABLE wal_probe (body TEXT)');
    t.db.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const reader = openDatabase(t.db.sqlite.name, { readonly: true });
    reader.sqlite.exec('BEGIN');
    reader.sqlite.prepare('SELECT count(*) AS n FROM wal_probe').get();
    try {
      t.db.sqlite.prepare('INSERT INTO wal_probe (body) VALUES (?)').run('x'.repeat(10_000));
      expect(t.m.run().walCheckpoint).toBe('pending');
      expect(t.events().some((e) => e.event === 'db.wal_checkpoint_pending' && e.reason === 'maintenance' && e.busy === 1)).toBe(true);
    } finally {
      reader.sqlite.exec('COMMIT');
      reader.close();
    }
    expect(t.m.run().walCheckpoint).toBe('done');
    const wal = `${t.db.sqlite.name}-wal`;
    expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0);
  });
});

describe('maintenance audit retention', () => {
  const audit = (sqlite: Parameters<typeof insertAuditEvent>[0], id: string, ts: string, rawIp: string | null = null) =>
    insertAuditEvent(sqlite, {
      id,
      ts,
      actorKind: 'system',
      actorId: null,
      action: 'credential.needs_reauth',
      targetKind: null,
      targetId: null,
      outcome: 'ok',
      finishedAt: ts,
      requestId: null,
      ipHash: null,
      userAgentClass: 'unknown',
      detailJson: null,
      rawIp,
    });
  const ids = (sqlite: Parameters<typeof insertAuditEvent>[0], table: string, col: string) =>
    (sqlite.prepare(`SELECT ${col} AS id FROM ${table} ORDER BY ${col}`).all() as Array<{ id: string }>).map((r) => r.id);

  it('deletes audit rows older than 12 months and raw addresses older than 30 days, keeps the rest', () => {
    const t = setup({ backupDir: null }); // now = 2026-07-01T03:30:00.000Z
    audit(t.db.sqlite, 'a-13mo', '2025-06-01T00:00:00.000Z', '192.0.2.1');
    audit(t.db.sqlite, 'b-12mo-minus-1s', '2025-07-01T03:29:59.000Z');
    audit(t.db.sqlite, 'c-11mo', '2025-08-01T00:00:00.000Z', '192.0.2.2');
    audit(t.db.sqlite, 'd-31d', '2026-05-31T00:00:00.000Z', '192.0.2.3');
    audit(t.db.sqlite, 'e-29d', '2026-06-02T00:00:00.000Z', '192.0.2.4');
    const r = t.m.run();
    expect(r).toMatchObject({ prunedAuditEvents: 2, prunedAuditIps: 3 });
    expect(ids(t.db.sqlite, 'audit_events', 'id')).toEqual(['c-11mo', 'd-31d', 'e-29d']);
    expect(ids(t.db.sqlite, 'audit_ip_raw', 'event_id')).toEqual(['e-29d']);
    expect(t.events().find((e) => e['event'] === 'maintenance.completed')).toMatchObject({ prunedAuditEvents: 2, prunedAuditIps: 3 });
    expect(JSON.stringify(t.lines)).not.toContain('192.0.2.');
  });

  it('prunes nothing while another process holds the database maintenance lock (split roles)', () => {
    const t = setup({ backupDir: null });
    audit(t.db.sqlite, 'old', '2024-01-01T00:00:00.000Z', '192.0.2.9');
    const now = () => new Date('2026-07-01T03:30:00.000Z');
    const otherProcess = new MaintenanceLock({ sqlite: t.db.sqlite, owner: 'web-1', now });
    const held = otherProcess.tryAcquire('wipe');
    expect(held).not.toBeNull();
    const worker = createMaintenance({
      cron: DEFAULT_MAINTENANCE_CRON,
      timezone: 'UTC',
      handle: t.db,
      backupDir: null,
      retentionDays: 7,
      sizeWarnMb: 0,
      lock: new MaintenanceLock({ sqlite: t.db.sqlite, owner: 'worker-1', now }),
      logger: createRedactingLogger(createLogger({ level: 'silent', destination: { write: () => undefined } })),
      now,
    });
    cleanups.push(() => worker.stop());
    expect(worker.run().skipped).toBe(true);
    expect(ids(t.db.sqlite, 'audit_events', 'id')).toEqual(['old']);
    held?.();
    expect(worker.run()).toMatchObject({ skipped: false, prunedAuditEvents: 1, prunedAuditIps: 1 });
  });
});
