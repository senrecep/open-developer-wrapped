import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_FOLDER,
  bundledMigrationCount,
  credentials,
  developer,
  openDatabase,
  providerAccount,
  providerConnection,
  runMigrations,
  settings,
  setupState,
  syncCheckpoint,
  syncJob,
  user,
  users,
  type DatabaseHandle,
  type EncryptedCredential,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-test-'));
  handle = openDatabase(join(dir, 'nested', 'odw.db'));
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedConnection(id: string, externalAccountId = `ext-${id}`): void {
  const { db } = handle;
  db.insert(developer).values({ id: `dev-${id}`, displayName: 'Dev' }).onConflictDoNothing().run();
  db.insert(providerAccount)
    .values({
      id: `acc-${id}`,
      developerId: `dev-${id}`,
      provider: 'test-provider',
      instanceBaseUrl: 'https://api.example.test',
      externalAccountId,
      username: 'octo',
    })
    .run();
  db.insert(providerConnection)
    .values({
      id,
      developerId: `dev-${id}`,
      providerAccountId: `acc-${id}`,
      provider: 'test-provider',
      instanceBaseUrl: 'https://api.example.test',
      externalAccountId,
      credentialScopeKey: 'default',
      authKind: 'pat',
      authMethodId: 'pat',
    })
    .run();
}

function cred(connectionId: string, field: EncryptedCredential['field'], keyId: string): EncryptedCredential {
  return {
    connectionId,
    field,
    provider: 'test-provider',
    keyId,
    nonce: 'AAAAAAAAAAAAAAAA',
    ciphertext: `dummy-ct-${field}-${keyId}`,
    aadContext: `${connectionId}|test-provider|${field}|${keyId}`,
    expiresAt: null,
    refreshExpiresAt: null,
  };
}

describe('migrations', () => {
  it('apply on a fresh file and are idempotent', () => {
    const tables = handle.sqlite
      .prepare(`select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name`)
      .all()
      .map((r) => (r as { name: string }).name);
    for (const t of [
      'user',
      'session',
      'account',
      'verification',
      'passkey',
      'rate_limit',
      'app_settings',
      'developer',
      'provider_connection',
      'provider_credential',
      'repo_seen_sha',
      'sync_job',
      'sync_checkpoint',
      'sync_run',
      'sync_issue',
      'review',
      'commit_observation',
      '__drizzle_migrations',
    ]) {
      expect(tables).toContain(t);
    }
    expect(() => runMigrations(handle.db)).not.toThrow();
    const applied = handle.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
    expect(applied.n).toBe(bundledMigrationCount());
  });

  it('resolves the migrations folder next to the package', () => {
    expect(MIGRATIONS_FOLDER.replaceAll('\\', '/')).toMatch(/packages\/db\/migrations$/);
  });

  it('creates repo_seen_sha with the rev3/rev4 walk columns', () => {
    const cols = handle.sqlite
      .prepare(`select name from pragma_table_info('repo_seen_sha')`)
      .all()
      .map((r) => (r as { name: string }).name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'committer_date',
        'closed',
        'old_run',
        'is_boundary',
        'reachable',
        'on_default_branch',
        'seen_run_id',
        'parents_json',
      ]),
    );
  });

  it('provider_credential has no plaintext column', () => {
    const cols = handle.sqlite
      .prepare(`select name from pragma_table_info('provider_credential')`)
      .all()
      .map((r) => (r as { name: string }).name)
      .sort();
    expect(cols).toEqual(
      [
        'aad_context',
        'ciphertext',
        'connection_id',
        'created_at',
        'expires_at',
        'field',
        'format_version',
        'key_id',
        'nonce',
        'provider',
        'refresh_expires_at',
        'updated_at',
      ].sort(),
    );
  });
});

describe('openDatabase pragmas', () => {
  it('sets WAL, foreign_keys, secure_delete and busy_timeout', () => {
    const { sqlite } = handle;
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(sqlite.pragma('secure_delete', { simple: true })).toBe(1);
    expect(sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  it('enforces foreign keys', () => {
    expect(() => credentials.upsert(handle.db, cred('missing-conn', 'api_token', 'k1'))).toThrow(/FOREIGN KEY/);
  });

  it('honours a custom busy timeout', () => {
    const other = openDatabase(join(dir, 'other.db'), { busyTimeoutMs: 1234 });
    try {
      expect(other.sqlite.pragma('busy_timeout', { simple: true })).toBe(1234);
    } finally {
      other.close();
    }
  });
});

describe('credentials repository', () => {
  it('round-trips dummy ciphertext and upserts on (connection, field)', () => {
    seedConnection('c1');
    const c = cred('c1', 'access_token', 'keyA');
    credentials.upsert(handle.db, c);
    expect(credentials.get(handle.db, 'c1', 'access_token')).toEqual(c);

    const rotated = { ...c, keyId: 'keyB', ciphertext: 'dummy-ct-rotated', aadContext: 'c1|test-provider|access_token|keyB' };
    credentials.upsert(handle.db, rotated);
    expect(credentials.get(handle.db, 'c1', 'access_token')).toEqual(rotated);
    expect(credentials.countAll(handle.db)).toBe(1);
    expect(credentials.get(handle.db, 'c1', 'refresh_token')).toBeNull();
  });

  it('counts by keyId and lists distinct keyIds sorted', () => {
    seedConnection('c1');
    seedConnection('c2');
    expect(credentials.listDistinctKeyIds(handle.db)).toEqual([]);
    expect(credentials.countAll(handle.db)).toBe(0);

    credentials.upsert(handle.db, cred('c1', 'access_token', 'kZ'));
    credentials.upsert(handle.db, cred('c1', 'refresh_token', 'kA'));
    credentials.upsert(handle.db, cred('c2', 'api_token', 'kZ'));
    credentials.upsert(handle.db, cred('c2', 'basic_username', 'kZ'));

    expect(credentials.countAll(handle.db)).toBe(4);
    expect(credentials.countByKeyId(handle.db, 'kZ')).toBe(3);
    expect(credentials.countByKeyId(handle.db, 'kA')).toBe(1);
    expect(credentials.countByKeyId(handle.db, 'nope')).toBe(0);
    expect(credentials.listDistinctKeyIds(handle.db)).toEqual(['kA', 'kZ']);
    expect(credentials.countDistinctKeyIds(handle.db)).toBe(2);
    expect(credentials.listForConnection(handle.db, 'c2')).toHaveLength(2);
  });

  it('cascades on connection delete and supports purge', () => {
    seedConnection('c1');
    seedConnection('c2');
    credentials.upsert(handle.db, cred('c1', 'access_token', 'k1'));
    credentials.upsert(handle.db, cred('c2', 'access_token', 'k1'));
    handle.sqlite.prepare('delete from provider_connection where id = ?').run('c1');
    expect(credentials.countAll(handle.db)).toBe(1);
    expect(credentials.deleteAll(handle.db)).toBe(1);
    expect(credentials.countAll(handle.db)).toBe(0);
  });

  it('rejects unknown fields and empty ciphertext', () => {
    seedConnection('c1');
    expect(() =>
      handle.sqlite
        .prepare(
          `insert into provider_credential (connection_id, field, provider, key_id, nonce, ciphertext, aad_context)
           values ('c1','password','test-provider','k','n','ct','a')`,
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() => credentials.upsert(handle.db, { ...cred('c1', 'api_token', 'k'), ciphertext: '' })).toThrow(/CHECK/);
  });
});

describe('settings and setup state', () => {
  it('get/set JSON values', () => {
    expect(settings.get(handle.db, 'x')).toBeUndefined();
    settings.set(handle.db, 'x', { a: 1, b: [true, null] });
    expect(settings.get(handle.db, 'x')).toEqual({ a: 1, b: [true, null] });
    settings.set(handle.db, 'x', 'replaced');
    expect(settings.get(handle.db, 'x')).toBe('replaced');
    expect(settings.delete(handle.db, 'x')).toBe(true);
    expect(settings.get(handle.db, 'x')).toBeUndefined();
  });

  it('tracks setup state', () => {
    expect(setupState.get(handle.db)).toEqual({
      keyBackupConfirmed: false,
      keyBackupConfirmedKeyId: null,
      setupComplete: false,
      timezone: null,
    });
    setupState.confirmKeyBackup(handle.db, 'kid-1');
    setupState.complete(handle.db, 'America/New_York');
    expect(setupState.get(handle.db)).toEqual({
      keyBackupConfirmed: true,
      keyBackupConfirmedKeyId: 'kid-1',
      setupComplete: true,
      timezone: 'America/New_York',
    });
  });
});

describe('users', () => {
  it('counts owners; a user row defaults to the least privileged role', () => {
    expect(users.countOwners(handle.db)).toBe(0);
    handle.db
      .insert(user)
      .values({ id: 'u1', name: 'Other', email: 'other@example.com', updatedAt: new Date() })
      .run();
    expect(handle.db.select({ role: user.role }).from(user).get()).toEqual({ role: 'user' });
    expect(users.countOwners(handle.db)).toBe(0);
    handle.db
      .insert(user)
      .values({ id: 'u2', name: 'Owner', email: 'you@example.com', role: 'owner', updatedAt: new Date() })
      .run();
    expect(users.countOwners(handle.db)).toBe(1);
    expect(() =>
      handle.db.insert(user).values({ id: 'u3', name: 'Old', email: 'old@example.com', role: 'admin', updatedAt: new Date() }).run(),
    ).toThrow(/CHECK constraint failed/);
    expect(users.countAll(handle.db)).toBe(2);
  });
});

describe('idempotency indexes', () => {
  it('sync_job dedupe_key is unique only while queued or running', () => {
    const base = { type: 'connection.discover', dedupeKey: 'discover:c1', runAfter: '2026-01-01T00:00:00.000Z' };
    handle.db.insert(syncJob).values({ id: 'j1', ...base }).run();
    expect(() => handle.db.insert(syncJob).values({ id: 'j2', ...base }).run()).toThrow(/UNIQUE/);
    handle.sqlite.prepare(`update sync_job set state = 'succeeded' where id = 'j1'`).run();
    expect(() => handle.db.insert(syncJob).values({ id: 'j2', ...base }).run()).not.toThrow();
    handle.sqlite.prepare(`update sync_job set state = 'running' where id = 'j2'`).run();
    expect(() => handle.db.insert(syncJob).values({ id: 'j3', ...base }).run()).toThrow(/UNIQUE/);
  });

  it('sync_checkpoint is unique for connection-level (NULL repository) streams', () => {
    seedConnection('c1');
    const base = { connectionId: 'c1', stream: 'prs', queryHash: 'h', rangeStart: '2025-01-01T00:00:00.000Z' };
    handle.db.insert(syncCheckpoint).values({ id: 'cp1', ...base }).run();
    expect(() => handle.db.insert(syncCheckpoint).values({ id: 'cp2', ...base }).run()).toThrow(/UNIQUE/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Schema invariants (verification findings F1-F9)
// ---------------------------------------------------------------------------------------------------------------

type Row = Record<string, string | number | null>;

function insertRow(table: string, row: Row): void {
  const cols = Object.keys(row);
  handle.sqlite
    .prepare(`insert into ${table} (${cols.join(', ')}) values (${cols.map((c) => `@${c}`).join(', ')})`)
    .run(row);
}

function columnsOf(table: string): string[] {
  return handle.sqlite
    .prepare(`select name from pragma_table_info(?)`)
    .all(table)
    .map((r) => (r as { name: string }).name);
}

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(64);
const T0 = '2026-01-01T00:00:00.000Z';
const SOURCE = JSON.stringify({
  provider: 'test-provider',
  connectionId: 'c1',
  instanceBaseUrl: 'https://api.example.test',
  externalId: 'x',
  endpoint: 'test:endpoint',
  fetchedAt: T0,
  syncRunId: 'run-1',
  contractVersion: '1.0.0',
  mapperVersion: 1,
});

function seedRepository(): void {
  seedConnection('c1');
  insertRow('canonical_repository', {
    id: 'cr1',
    provider: 'test-provider',
    instance_base_url: 'https://api.example.test',
    external_repository_id: 'r1',
    full_name: 'octo/r1',
    visibility: 'public',
    is_fork_status: 'available',
    is_fork: 0,
    is_archived_status: 'unavailable',
    is_archived_reason: 'provider_does_not_support',
  });
  insertRow('repository', {
    id: 'repo1',
    connection_id: 'c1',
    external_repository_id: 'r1',
    canonical_repository_id: 'cr1',
    name: 'r1',
    full_name: 'octo/r1',
    source_json: SOURCE,
  });
  insertRow('canonical_pull_request', {
    id: 'cpr1',
    provider: 'test-provider',
    instance_base_url: 'https://api.example.test',
    external_repository_id: 'r1',
    number: 1,
    state: 'open',
    created_at: T0,
    merged_at_status: 'available',
    merged_at: null,
  });
}

function pullRequestRow(overrides: Row = {}): Row {
  return {
    id: 'pr1',
    connection_id: 'c1',
    repository_id: 'repo1',
    number: 1,
    canonical_pull_request_id: 'cpr1',
    external_id: 'ext-pr-1',
    state: 'open',
    original_state: 'OPEN',
    draft_status: 'available',
    draft: 0,
    created_at: T0,
    closed_at_status: 'available',
    commit_count_status: 'available',
    commit_count: 2,
    merged_at_status: 'available',
    title_mode: 'stored',
    title_text: 'Add x',
    lines_status: 'available',
    additions: 10,
    deletions: 2,
    files_status: 'available',
    changed_files: 3,
    source_json: SOURCE,
    ...overrides,
  };
}

function commitObservationRow(overrides: Row = {}): Row {
  return {
    id: 'co1',
    connection_id: 'c1',
    repository_id: 'repo1',
    sha: SHA_A,
    author_date_status: 'available',
    author_date: T0,
    author_tz_offset_status: 'unavailable',
    author_tz_offset_reason: 'provider_does_not_support',
    committer_date_status: 'available',
    committer_date: T0,
    provider_date: T0,
    provider_date_kind: 'committer',
    parent_shas_json: '[]',
    message_mode: 'not_collected',
    message_len: 7,
    co_authors_status: 'available',
    co_authors_json: '[]',
    lines_status: 'available',
    additions: 1,
    deletions: 0,
    files_status: 'available',
    changed_files: 1,
    verification_status: 'not_collected',
    source_json: SOURCE,
    ...overrides,
  };
}

function canonicalCommitRow(overrides: Row = {}): Row {
  return {
    sha: SHA_A,
    is_merge: 0,
    activity_at: T0,
    activity_at_kind: 'committer',
    stats_lines_status: 'available',
    stats_additions: 1,
    stats_deletions: 0,
    stats_files_status: 'available',
    stats_changed_files: 1,
    ...overrides,
  };
}

describe('sync_job dedupe index: intended transition rule (F1, §8.2 vs §12.3)', () => {
  // §8.2 makes `dedupe_key` unique only while a job is queued or running. Jobs parked in waiting, retry_scheduled or
  // blocked_auth do not hold the key, so the index alone does not stop a second job with the same key. The rule for
  // the P2 enqueuer is therefore: before inserting, look for a non-terminal job with the same key and reuse it.
  // A requeue (waiting/retry_scheduled/blocked_auth -> queued) of a job whose key is already active fails.
  const base = { type: 'connection.discover', dedupe_key: 'discover:c1', run_after: T0 };

  it('lets a parked job and an active job with the same key coexist', () => {
    for (const parked of ['waiting', 'retry_scheduled', 'blocked_auth'] as const) {
      handle.sqlite.prepare('delete from sync_job').run();
      insertRow('sync_job', { id: 'j1', ...base, state: parked });
      expect(() => insertRow('sync_job', { id: 'j2', ...base, state: 'queued' })).not.toThrow();
      // Requeueing the parked job while the key is active violates the index: the enqueuer must not create j2.
      expect(() => handle.sqlite.prepare(`update sync_job set state = 'queued' where id = 'j1'`).run()).toThrow(
        /UNIQUE/,
      );
    }
  });

  it('allows the requeue when no other job holds the key', () => {
    insertRow('sync_job', { id: 'j1', ...base, state: 'waiting' });
    expect(() => handle.sqlite.prepare(`update sync_job set state = 'queued' where id = 'j1'`).run()).not.toThrow();
    expect(() => handle.sqlite.prepare(`update sync_job set state = 'running' where id = 'j1'`).run()).not.toThrow();
  });
});

describe('InstantUtc columns hold only the canonical form (F2)', () => {
  it('rejects non-canonical instants and accepts canonical ones', () => {
    for (const bad of ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.5Z', '2026-01-01T00:00:00.000+00:00', '2026-01-01']) {
      expect(() => insertRow('sync_job', { id: 'j-bad', type: 't', dedupe_key: 'k', run_after: bad }), bad).toThrow(
        /CHECK/,
      );
    }
    insertRow('sync_job', { id: 'j-ok', type: 't', dedupe_key: 'k', run_after: T0 });
    seedRepository();
    expect(() =>
      insertRow('commit_observation', commitObservationRow({ committer_date: '2026-01-01T00:00:00Z' })),
    ).toThrow(/CHECK/);
    expect(() => insertRow('canonical_commit', canonicalCommitRow({ activity_at: '2026-01-01T00:00:00Z' }))).toThrow(
      /CHECK/,
    );
  });

  it('SQL defaults produce canonical instants, so TEXT order is time order', () => {
    insertRow('sync_job', { id: 'j1', type: 't', dedupe_key: 'k', run_after: T0 });
    const row = handle.sqlite.prepare(`select created_at, updated_at from sync_job where id = 'j1'`).get() as {
      created_at: string;
      updated_at: string;
    };
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});

describe('pull_request diff stats (F3, §8.1 DiffStats)', () => {
  it('has lines and files availability columns', () => {
    expect(columnsOf('pull_request')).toEqual(
      expect.arrayContaining([
        'lines_status',
        'lines_reason',
        'additions',
        'deletions',
        'files_status',
        'files_reason',
        'changed_files',
      ]),
    );
  });

  it('stores available stats and keeps values NULL unless available', () => {
    seedRepository();
    insertRow('pull_request', pullRequestRow());
    insertRow(
      'pull_request',
      pullRequestRow({
        id: 'pr2',
        number: 2,
        lines_status: 'unavailable',
        lines_reason: 'provider_does_not_support',
        additions: null,
        deletions: null,
        files_status: 'not_collected',
        changed_files: null,
      }),
    );
    const bad: Row[] = [
      { lines_status: 'available', additions: null },
      { lines_status: 'unavailable', lines_reason: 'provider_does_not_support' },
      { files_status: 'available', changed_files: null },
      { files_status: 'not_collected' },
      { lines_status: 'bogus' },
      { additions: -1 },
    ];
    bad.forEach((o, i) => {
      expect(() => insertRow('pull_request', pullRequestRow({ id: `prb${i}`, number: 100 + i, ...o })), JSON.stringify(o)).toThrow(
        /CHECK/,
      );
    });
  });
});

describe('SourceRecord provenance (F4, §8.1)', () => {
  it.each(['repository', 'review', 'review_comment', 'language_stat', 'contribution_day', 'commit_observation', 'pull_request'])(
    '%s has a NOT NULL source_json column',
    (table) => {
      const col = handle.sqlite
        .prepare(`select "notnull" as nn from pragma_table_info(?) where name = 'source_json'`)
        .get(table) as { nn: number } | undefined;
      expect(col?.nn).toBe(1);
    },
  );

  it('rejects invalid JSON provenance', () => {
    seedRepository();
    expect(() =>
      insertRow('contribution_day', { connection_id: 'c1', date: '2026-01-01', count: 1, source_json: 'not json' }),
    ).toThrow(/CHECK/);
    insertRow('contribution_day', { connection_id: 'c1', date: '2026-01-01', count: 1, source_json: SOURCE });
    insertRow('language_stat', {
      id: 'ls1',
      repository_id: 'repo1',
      language: 'TypeScript',
      kind: 'bytes',
      as_of_date: '2026-01-01',
      value: 100,
      source_json: SOURCE,
    });
    insertRow('review', {
      id: 'rv1',
      canonical_pull_request_id: 'cpr1',
      review_key: 'n1',
      id_kind: 'native',
      state: 'approved',
      event_date_status: 'available',
      event_date: T0,
      source_json: SOURCE,
    });
    insertRow('review_comment', {
      id: 'rc1',
      canonical_pull_request_id: 'cpr1',
      comment_key: 'c1',
      id_kind: 'native',
      kind: 'inline',
      created_at: T0,
      source_json: SOURCE,
    });
  });

  it('canonical_repository keeps provider timestamps apart from the row timestamp', () => {
    expect(columnsOf('canonical_repository')).toEqual(
      expect.arrayContaining(['provider_created_at', 'provider_updated_at', 'pushed_at', 'updated_at']),
    );
  });
});

describe('canonical_commit stats are consistent with their status (F5)', () => {
  it('splits lines and files availability', () => {
    expect(columnsOf('canonical_commit')).toEqual(
      expect.arrayContaining(['stats_lines_status', 'stats_lines_reason', 'stats_files_status', 'stats_files_reason']),
    );
    expect(columnsOf('canonical_commit')).not.toContain('stats_status');
  });

  it('rejects available-with-NULL and not-available-with-values', () => {
    insertRow('canonical_commit', canonicalCommitRow());
    insertRow(
      'canonical_commit',
      canonicalCommitRow({
        sha: SHA_B,
        stats_lines_status: 'unavailable',
        stats_lines_reason: 'provider_does_not_support',
        stats_additions: null,
        stats_deletions: null,
      }),
    );
    const bad: Row[] = [
      { stats_additions: null, stats_deletions: null },
      { stats_files_status: 'available', stats_changed_files: null },
      { stats_lines_status: 'not_collected' },
      { stats_files_status: 'unavailable' },
    ];
    bad.forEach((o, i) => {
      expect(() => insertRow('canonical_commit', canonicalCommitRow({ sha: String(i).repeat(40), ...o })), JSON.stringify(o)).toThrow(
        /CHECK/,
      );
    });
  });
});

describe("sensitive text columns use the domain SensitiveText modes (F8)", () => {
  it("commit_observation.message_mode: 'stored' requires text, 'not_collected' forbids it", () => {
    seedRepository();
    insertRow('commit_observation', commitObservationRow({ id: 'ok1', message_mode: 'stored', message_text: 'feat: x' }));
    insertRow('commit_observation', commitObservationRow({ id: 'ok2', sha: SHA_B, message_mode: 'not_collected' }));
    const bad: Row[] = [
      { message_mode: 'store', message_text: 'feat: x' },
      { message_mode: 'stored', message_text: null },
      { message_mode: 'not_collected', message_text: 'feat: x' },
    ];
    bad.forEach((o, i) => {
      expect(
        () => insertRow('commit_observation', commitObservationRow({ id: `b${i}`, sha: String(i).repeat(40), ...o })),
        JSON.stringify(o),
      ).toThrow(/CHECK/);
    });
  });

  it("pull_request.title_mode: 'stored' requires text, 'not_collected' forbids it", () => {
    seedRepository();
    insertRow('pull_request', pullRequestRow({ id: 'p-ok', number: 1, title_mode: 'not_collected', title_text: null }));
    const bad: Row[] = [
      { title_mode: 'store', title_text: 'x' },
      { title_mode: 'stored', title_text: null },
      { title_mode: 'not_collected', title_text: 'x' },
    ];
    bad.forEach((o, i) => {
      expect(() => insertRow('pull_request', pullRequestRow({ id: `pb${i}`, number: 10 + i, ...o })), JSON.stringify(o)).toThrow(
        /CHECK/,
      );
    });
  });
});

describe('SHA columns accept only full lowercase hex (F9)', () => {
  const BAD_SHAS = ['A'.repeat(40), 'abc1234', 'g'.repeat(40), 'a'.repeat(41), 'a'.repeat(63)];

  function insertSha(table: string, sha: string, n: number): void {
    switch (table) {
      case 'canonical_commit':
        insertRow('canonical_commit', canonicalCommitRow({ sha }));
        break;
      case 'commit_observation':
        insertRow('commit_observation', commitObservationRow({ id: `co-${n}`, sha }));
        break;
      case 'repo_seen_sha':
        insertRow('repo_seen_sha', { repository_id: 'repo1', sha, parents_json: '[]' });
        break;
      case 'commit_attribution':
        handle.sqlite.pragma('foreign_keys = OFF');
        try {
          insertRow('commit_attribution', { developer_id: 'dev-c1', sha, attribution_path: 'email' });
        } finally {
          handle.sqlite.pragma('foreign_keys = ON');
        }
        break;
      case 'pr_commit':
        insertRow('pr_commit', { pull_request_id: 'pr1', sha });
        break;
      default:
        throw new Error(table);
    }
  }

  it.each(['canonical_commit', 'commit_observation', 'repo_seen_sha', 'commit_attribution', 'pr_commit'])(
    '%s.sha',
    (table) => {
      seedRepository();
      insertRow('pull_request', pullRequestRow());
      BAD_SHAS.forEach((sha, i) => {
        expect(() => insertSha(table, sha, i), sha).toThrow(/CHECK/);
      });
      insertSha(table, SHA_A, 100);
      insertSha(table, SHA_B, 101);
    },
  );

  it('sync_checkpoint.last_tip_sha is NULL or a full lowercase SHA', () => {
    seedConnection('c1');
    const base = { connection_id: 'c1', stream: 'prs', query_hash: 'h', range_start: T0 };
    expect(() => insertRow('sync_checkpoint', { id: 'cp0', ...base, last_tip_sha: 'ABC' })).toThrow(/CHECK/);
    insertRow('sync_checkpoint', { id: 'cp1', ...base, last_tip_sha: SHA_A });
  });
});
