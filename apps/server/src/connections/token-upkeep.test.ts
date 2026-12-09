// Maintenance upkeep of stored OAuth sign-in tokens (P1.5-e): the 90-day unused-token sweep (public users only,
// audited as `connection.token_revoked`) and re-encryption under the active key, run from the maintenance job.
import { randomBytes } from 'node:crypto';
import { streamDomainExport, type DatabaseHandle, type OdwExport } from '@odw/db';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditLog } from '../audit/audit-log.js';
import { MAINTENANCE_LAST_RUN_KEY, createMaintenance } from '../jobs/maintenance.js';
import { MaintenanceLock } from '../jobs/maintenance-lock.js';
import { createLogger, createRedactingLogger } from '../logger.js';
import { LOGIN_PROVIDER_IDS } from '../providers.js';
import { createKeyring, MasterKey, parseOAuthTokenEnvelope, sealOAuthToken } from '../secrets/index.js';
import { auditRows } from '../test-support/audit.js';
import { tempDatabase } from '../test-support/seed.js';
import { createLoginTokenReader, createOAuthTokenUpkeep } from './login-tokens.js';

const [GH] = LOGIN_PROVIDER_IDS;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-10-01T00:00:00.000Z');
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setup(o: { audit?: boolean } = {}) {
  const db = tempDatabase();
  cleanups.push(() => db.dispose());
  const oldKey = new MasterKey(randomBytes(32), 'file', null);
  const activeKey = new MasterKey(randomBytes(32), 'file', null);
  const keyring = createKeyring(activeKey, [oldKey]);
  const logger = createLogger({ level: 'silent', destination: { write: () => undefined } });
  const audit = createAuditLog({ sqlite: db.sqlite, logger, enabled: o.audit ?? true, now: () => NOW });
  const addUser = (id: string, role: 'owner' | 'user') =>
    db.sqlite
      .prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run(id, 'octocat', `${id}@example.com`, NOW.getTime(), NOW.getTime(), role);
  const addAccount = (id: string, userId: string, o2: { updatedDaysAgo: number; usedDaysAgo?: number; key?: MasterKey; provider?: string }) =>
    db.sqlite
      .prepare(
        'INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token, created_at, updated_at, token_last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
      )
      .run(
        id,
        id,
        o2.provider ?? GH,
        userId,
        sealOAuthToken(createKeyring(o2.key ?? activeKey), 'access_token', `access-${id}`),
        sealOAuthToken(createKeyring(o2.key ?? activeKey), 'refresh_token', `refresh-${id}`),
        NOW.getTime() - 200 * DAY,
        NOW.getTime() - o2.updatedDaysAgo * DAY,
        o2.usedDaysAgo === undefined ? null : NOW.getTime() - o2.usedDaysAgo * DAY,
      );
  const upkeep = createOAuthTokenUpkeep({ sqlite: db.sqlite, keyring, audit });
  const tokens = (id: string) => db.sqlite.prepare('SELECT access_token AS a, refresh_token AS r FROM account WHERE id = ?').get(id) as { a: string | null; r: string | null };
  return { db, keyring, oldKey, activeKey, addUser, addAccount, upkeep, tokens };
}

describe('unused OAuth token sweep', () => {
  it('deletes only public users’ tokens unused for 90 days, keeps the account row, and audits each one', () => {
    const t = setup();
    t.addUser('owner', 'owner');
    t.addUser('alice', 'user');
    t.addUser('bob', 'user');
    t.addAccount('owner-old', 'owner', { updatedDaysAgo: 400 });
    t.addAccount('alice-stale', 'alice', { updatedDaysAgo: 120 });
    t.addAccount('alice-used', 'alice', { updatedDaysAgo: 120, usedDaysAgo: 10, provider: 'second-provider' });
    t.addAccount('bob-fresh', 'bob', { updatedDaysAgo: 30 });
    // Last used long ago, but a sign-in rewrote the token yesterday: the fresh token is kept.
    t.addAccount('bob-resigned', 'bob', { updatedDaysAgo: 1, usedDaysAgo: 120, provider: 'second-provider' });

    expect(t.upkeep.revokeUnused(new Date(NOW.getTime() - 90 * DAY))).toBe(1);
    expect(t.tokens('alice-stale')).toEqual({ a: null, r: null });
    for (const kept of ['owner-old', 'alice-used', 'bob-fresh', 'bob-resigned']) expect(t.tokens(kept).a).not.toBeNull();
    expect(t.db.sqlite.prepare('SELECT count(*) AS n FROM account').get()).toEqual({ n: 5 });
    // A swept user has no token to read until the next sign-in stores a new one.
    expect(createLoginTokenReader({ sqlite: t.db.sqlite, keyring: t.keyring, now: () => NOW }).read('alice', GH)).toBeNull();

    const rows = auditRows(t.db).filter((r) => r['action'] === 'connection.token_revoked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', target_kind: 'user', target_id: 'alice', detail_json: JSON.stringify({ provider: GH }) });
    const text = JSON.stringify(rows);
    expect(text).not.toContain('access-alice-stale');
  });

  it('runs from the maintenance job together with rotation, and records the run for the health route', () => {
    const t = setup();
    t.addUser('alice', 'user');
    t.addAccount('alice-old-key', 'alice', { updatedDaysAgo: 5, key: t.oldKey });
    t.addAccount('alice-stale', 'alice', { updatedDaysAgo: 100, provider: 'second-provider' });
    const m = createMaintenance({
      cron: '0 0 1 1 *',
      timezone: 'UTC',
      handle: t.db,
      backupDir: null,
      retentionDays: 7,
      sizeWarnMb: 0,
      lock: new MaintenanceLock(),
      logger: createRedactingLogger(createLogger({ level: 'silent', destination: { write: () => undefined } })),
      now: () => NOW,
      oauthTokens: t.upkeep,
    });
    cleanups.push(() => m.stop());
    const before = exportTables(t.db);
    const r = m.run();
    expect(r).toMatchObject({ rotatedOAuthTokens: 1, unopenableOAuthTokens: 0, revokedOAuthTokens: 1 });
    expect(parseOAuthTokenEnvelope(t.tokens('alice-old-key').a!)?.keyId).toBe(t.activeKey.keyId);
    // Rotation does not count as use: updated_at is unchanged.
    const u = t.db.sqlite.prepare("SELECT updated_at AS u, token_last_used_at AS l FROM account WHERE id = 'alice-old-key'").get();
    expect(u).toEqual({ u: NOW.getTime() - 5 * DAY, l: null });
    const last = t.db.sqlite.prepare('SELECT value_json AS v FROM app_settings WHERE key = ?').get(MAINTENANCE_LAST_RUN_KEY) as { v: string };
    expect(JSON.parse(last.v)).toMatchObject({ at: NOW.toISOString() });
    // Flags-off parity: the run's bookkeeping row is not owner data, so the owner's export does not change.
    const after = exportTables(t.db);
    expect(after).toEqual(before);
    expect((after['app_settings'] ?? []).filter((row) => String(row['key']).startsWith('maintenance.'))).toEqual([]);
  });
});

function exportTables(handle: DatabaseHandle): OdwExport['tables'] {
  let text = '';
  streamDomainExport(handle, NOW, (chunk) => {
    text += chunk;
  });
  return (JSON.parse(text) as OdwExport).tables;
}
