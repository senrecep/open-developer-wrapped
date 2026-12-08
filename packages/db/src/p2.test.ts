import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asConnectionId, type InstantUtc } from '@odw/domain';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AliasNotFoundError,
  DuplicateConnectionError,
  MIGRATIONS_FOLDER,
  aliasesRepo,
  bundledMigrationCount,
  analyticsSettings,
  canonicalCommit,
  canonicalPullRequest,
  canonicalRepository,
  commitAttribution,
  commitObservation,
  connectionsRepo,
  contributionDay,
  coverageItem,
  coverageRestricted,
  createGovernorStore,
  credentials,
  developer,
  developersRepo,
  disconnectConnection,
  enqueueJob,
  identityAlias,
  languageStat,
  newId,
  openDatabase,
  owner,
  prCommit,
  providerAccount,
  providerConnection,
  pullRequest,
  repoSeenSha,
  repository,
  repositoryGroup,
  repositoryGroupMember,
  review,
  reviewComment,
  runMigrations,
  settings,
  SETTING_KEYS,
  syncCheckpoint,
  syncIssue,
  syncJob,
  syncRun,
  user,
  type DatabaseHandle,
  type DbExecutor,
  type NewConnection,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-p2-'));
  dbPath = join(dir, 'odw.db');
  handle = openDatabase(dbPath);
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const INSTANCE = 'https://api.example.test';

function newConn(id: string, externalAccountId: string, login: string, scope = 'default'): NewConnection {
  return {
    id: asConnectionId(id),
    provider: 'test-provider',
    instanceBaseUrl: INSTANCE,
    authMethodId: 'test_pat',
    externalAccountId,
    login,
    credentialScopeKey: scope,
    scopes: ['repo:read'],
    writeCapable: false,
  };
}

const sha = (n: number): string => n.toString(16).padStart(40, '0');

describe('migration 0001', () => {
  it('upgrades a P1 database in place, keeping rows and defaulting the new columns', () => {
    const p1Folder = join(dir, 'p1-migrations');
    mkdirSync(join(p1Folder, 'meta'), { recursive: true });
    copyFileSync(join(MIGRATIONS_FOLDER, '0000_init.sql'), join(p1Folder, '0000_init.sql'));
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    journal.entries = journal.entries.filter((e) => e.tag === '0000_init');
    writeFileSync(join(p1Folder, 'meta', '_journal.json'), JSON.stringify(journal));

    const p1 = openDatabase(join(dir, 'p1.db'));
    try {
      runMigrations(p1.db, p1Folder);
      const cols = p1.sqlite.prepare(`select name from pragma_table_info('provider_connection')`).all() as { name: string }[];
      expect(cols.map((c) => c.name)).not.toContain('login');
      p1.sqlite.exec(`
        insert into developer (id, display_name) values ('dev1', 'Dev');
        insert into provider_account (id, developer_id, provider, instance_base_url, external_account_id, username)
          values ('acc1', 'dev1', 'test-provider', '${INSTANCE}', '101', 'octocat');
        insert into provider_connection (id, developer_id, provider_account_id, provider, instance_base_url,
          external_account_id, credential_scope_key, auth_kind, auth_method_id)
          values ('c1', 'dev1', 'acc1', 'test-provider', '${INSTANCE}', '101', 'default', 'pat', 'pat');
        insert into identity_alias (id, developer_id, kind, email_norm, status, source)
          values ('al1', 'dev1', 'email', 'octocat@example.com', 'confirmed', 'manual');
      `);

      runMigrations(p1.db);
      const applied = p1.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
      expect(applied.n).toBe(bundledMigrationCount());
      const conn = connectionsRepo.get(p1.db, asConnectionId('c1'));
      expect(conn).toMatchObject({ login: '', scopes: [], writeCapable: false, status: 'active' });
      const alias = p1.db.select().from(identityAlias).where(eq(identityAlias.id, 'al1')).get();
      expect(alias?.connectionId).toBeNull();
      expect(p1.sqlite.pragma('foreign_key_check')).toEqual([]);
      for (const t of ['coverage_item', 'coverage_restricted', 'rate_bucket_state']) {
        expect(p1.sqlite.prepare(`select count(*) as n from ${t}`).get()).toEqual({ n: 0 });
      }
    } finally {
      p1.close();
    }
  });

  it('nulls identity_alias.connection_id when the connection row goes away', () => {
    const c = connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    handle.sqlite.prepare('delete from provider_connection where id = ?').run(c.id);
    const aliases = handle.db.select().from(identityAlias).all();
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.connectionId).toBeNull();
  });

  it('rejects malformed coverage rows', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    const base = { connectionId: 'c1', fullName: 'octo/x', source: 'membership', status: 'reachable', lastCheckedAt: '2026-01-01T00:00:00.000Z' };
    expect(() => handle.db.insert(coverageItem).values({ ...base, source: 'elsewhere' }).run()).toThrow();
    expect(() => handle.db.insert(coverageItem).values({ ...base, reason: 'because' }).run()).toThrow();
    expect(() => handle.db.insert(coverageItem).values({ ...base, lastCheckedAt: '2026-01-01' }).run()).toThrow();
    expect(() => handle.db.insert(coverageRestricted).values({ connectionId: 'c1', year: 2026, count: -1 }).run()).toThrow();
    handle.db.insert(coverageItem).values(base).run();
  });
});

describe('enqueueJob', () => {
  const at = '2026-03-01T00:00:00.000Z';

  it('inserts once and reuses the job in every non-terminal state', () => {
    const first = enqueueJob(handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: at });
    expect(first).toEqual({ id: first.id, reused: false, state: 'queued' });
    for (const state of ['queued', 'running', 'waiting', 'retry_scheduled', 'blocked_auth'] as const) {
      handle.db.update(syncJob).set({ state }).where(eq(syncJob.id, first.id)).run();
      const again = enqueueJob(handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: at });
      expect(again).toEqual({ id: first.id, reused: true, state });
    }
    expect(handle.db.select().from(syncJob).all()).toHaveLength(1);
  });

  it('requeues a blocked_auth job only when asked and resets its attempt counter', () => {
    const first = enqueueJob(handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: at });
    handle.db.update(syncJob).set({ state: 'blocked_auth', attempt: 3 }).where(eq(syncJob.id, first.id)).run();
    const later = '2026-03-02T00:00:00.000Z';
    const r = enqueueJob(handle.db, {
      type: 't',
      dedupeKey: 'k',
      connectionId: null,
      runId: null,
      runAfter: later,
      requeueBlocked: true,
    });
    expect(r).toEqual({ id: first.id, reused: true, state: 'queued' });
    const row = handle.db.select().from(syncJob).where(eq(syncJob.id, first.id)).get();
    expect(row).toMatchObject({ state: 'queued', attempt: 0, runAfter: later });
  });

  it('does not shorten a waiting job even with requeueBlocked', () => {
    const first = enqueueJob(handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: at });
    handle.db.update(syncJob).set({ state: 'waiting', runAfter: '2026-04-01T00:00:00.000Z' }).where(eq(syncJob.id, first.id)).run();
    enqueueJob(handle.db, { type: 't', dedupeKey: 'k', connectionId: null, runId: null, runAfter: at, requeueBlocked: true });
    expect(handle.db.select().from(syncJob).get()).toMatchObject({ state: 'waiting', runAfter: '2026-04-01T00:00:00.000Z' });
  });

  it('inserts a fresh job after the previous one became terminal', () => {
    for (const state of ['succeeded', 'partial', 'failed', 'cancelled'] as const) {
      const j = enqueueJob(handle.db, { type: 't', dedupeKey: `k-${state}`, connectionId: null, runId: null, runAfter: at, payload: { a: 1 } });
      handle.db.update(syncJob).set({ state }).where(eq(syncJob.id, j.id)).run();
      const k = enqueueJob(handle.db, { type: 't', dedupeKey: `k-${state}`, connectionId: null, runId: null, runAfter: at });
      expect(k.reused).toBe(false);
      expect(k.id).not.toBe(j.id);
    }
  });
});

describe('newId', () => {
  it('is a 26-character Crockford ULID ordered by time', () => {
    const a = newId(1_000);
    const b = newId(2_000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 200 }, () => newId(5))).size).toBe(200);
  });
});

describe('credentials expiry normalisation', () => {
  it('stores offsets as canonical UTC and rejects unparsable values', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    const base = {
      connectionId: 'c1',
      field: 'access_token' as const,
      provider: 'test-provider',
      keyId: 'k1',
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: 'dummy',
      aadContext: 'c1|test-provider|access_token|k1',
    };
    credentials.upsert(handle.db, { ...base, expiresAt: '2026-01-01T00:00:00+03:00', refreshExpiresAt: '2026-06-01T12:00:00Z' });
    expect(credentials.get(handle.db, 'c1', 'access_token')).toMatchObject({
      expiresAt: '2025-12-31T21:00:00.000Z',
      refreshExpiresAt: '2026-06-01T12:00:00.000Z',
    });
    expect(() => credentials.upsert(handle.db, { ...base, expiresAt: 'tomorrow', refreshExpiresAt: null })).toThrow(RangeError);
    expect(() => credentials.upsert(handle.db, { ...base, expiresAt: null, refreshExpiresAt: '2026-01-01T00:00:00' })).toThrow(
      /refreshExpiresAt/,
    );
    expect(credentials.get(handle.db, 'c1', 'access_token')?.expiresAt).toBe('2025-12-31T21:00:00.000Z');
  });
});

describe('developersRepo.ensurePrimary', () => {
  it('never links a user row that is not the owner', () => {
    handle.db.insert(user).values({ id: 'u0', name: 'Not Owner', email: 'user@example.com' }).run();
    const id = developersRepo.ensurePrimary(handle.db);
    expect(handle.db.select().from(developer).all()).toEqual([expect.objectContaining({ id, userId: null, displayName: 'Developer' })]);
  });

  it('creates one developer linked to the owner with the configured timezone and then reuses it', () => {
    handle.db.insert(user).values({ id: 'u1', name: 'Admin Person', email: 'admin@example.com', role: 'owner' }).run();
    settings.set(handle.db, SETTING_KEYS.timezone, 'Europe/Berlin');
    const id = developersRepo.ensurePrimary(handle.db);
    expect(developersRepo.ensurePrimary(handle.db)).toBe(id);
    expect(handle.db.select().from(developer).all()).toEqual([
      expect.objectContaining({ id, userId: 'u1', displayName: 'Admin Person', timezone: 'Europe/Berlin' }),
    ]);
  });

  it('works without a user and ignores an invalid timezone', () => {
    settings.set(handle.db, SETTING_KEYS.timezone, '+03:00');
    const id = developersRepo.ensurePrimary(handle.db);
    expect(handle.db.select().from(developer).where(eq(developer.id, id)).get()).toMatchObject({
      userId: null,
      displayName: 'Developer',
      timezone: null,
    });
  });
});

describe('connectionsRepo', () => {
  it('creates a connection, its provider account and a confirmed account alias', () => {
    const c = connectionsRepo.create(handle.db, { ...newConn('c1', '101', 'octocat'), scopes: ['a', 'b'], writeCapable: true });
    expect(c).toMatchObject({
      id: 'c1',
      provider: 'test-provider',
      instanceBaseUrl: INSTANCE,
      authMethodId: 'test_pat',
      externalAccountId: '101',
      login: 'octocat',
      credentialScopeKey: 'default',
      status: 'active',
      scopes: ['a', 'b'],
      writeCapable: true,
    });
    expect(c.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(handle.db.select().from(providerAccount).all()).toEqual([expect.objectContaining({ username: 'octocat', externalAccountId: '101' })]);
    expect(aliasesRepo.list(handle.db)).toEqual([
      expect.objectContaining({ kind: 'provider_account', value: 'octocat', status: 'confirmed', source: 'connected_account', connectionId: 'c1' }),
    ]);
    expect(connectionsRepo.get(handle.db, asConnectionId('c1'))).toEqual(c);
    expect(connectionsRepo.get(handle.db, asConnectionId('missing'))).toBeUndefined();
  });

  it('rejects a duplicate natural key and shares the account between credential scopes', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    expect(() => connectionsRepo.create(handle.db, newConn('c2', '101', 'octocat'))).toThrow(DuplicateConnectionError);
    connectionsRepo.create(handle.db, newConn('c3', '101', 'octocat-renamed', 'org:example'));
    expect(connectionsRepo.list(handle.db).map((c) => c.id)).toEqual(['c1', 'c3']);
    expect(handle.db.select().from(providerAccount).all()).toEqual([expect.objectContaining({ username: 'octocat-renamed' })]);
    // The alias keeps the connection that first sourced it.
    expect(aliasesRepo.list(handle.db)).toEqual([expect.objectContaining({ connectionId: 'c1', value: 'octocat-renamed' })]);
  });

  it('updates status and validation results', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    connectionsRepo.setStatus(handle.db, asConnectionId('c1'), 'needs_reauth');
    connectionsRepo.updateValidation(handle.db, asConnectionId('c1'), { scopes: ['x'], writeCapable: true, login: 'octo2' });
    expect(connectionsRepo.get(handle.db, asConnectionId('c1'))).toMatchObject({
      status: 'needs_reauth',
      scopes: ['x'],
      writeCapable: true,
      login: 'octo2',
    });
    expect(handle.db.select().from(providerAccount).get()?.username).toBe('octo2');
  });

  it('tolerates a corrupt scopes_json value', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    handle.sqlite.prepare(`update provider_connection set scopes_json = 'nope'`).run();
    expect(connectionsRepo.get(handle.db, asConnectionId('c1'))?.scopes).toEqual([]);
  });
});

describe('aliasesRepo', () => {
  it('lists every alias kind and changes status', () => {
    connectionsRepo.create(handle.db, newConn('c1', '101', 'octocat'));
    const developerId = developersRepo.ensurePrimary(handle.db);
    handle.db
      .insert(identityAlias)
      .values([
        { id: 'e1', developerId, kind: 'email', emailNorm: 'octocat@example.com', status: 'suggested', source: 'provider_email_api', connectionId: 'c1' },
        { id: 'e2', developerId, kind: 'email', emailNorm: '101+octocat@users.example.com', status: 'suggested', source: 'provider_email_api' },
        { id: 'g1', developerId, kind: 'git_name', gitName: 'The Octocat', status: 'suggested', source: 'observed_in_commits' },
      ])
      .run();
    const values = aliasesRepo.list(handle.db).map((a) => [a.id, a.value, a.status]);
    expect(values).toEqual(
      expect.arrayContaining([
        ['e1', 'octocat@example.com', 'suggested'],
        ['e2', '101+octocat@users.example.com', 'suggested'],
        ['g1', 'The Octocat', 'suggested'],
      ]),
    );
    aliasesRepo.setStatus(handle.db, 'g1', 'rejected');
    expect(aliasesRepo.confirmAllSuggested(handle.db)).toBe(2);
    expect(aliasesRepo.confirmAllSuggested(handle.db)).toBe(0);
    const byId = new Map(aliasesRepo.list(handle.db).map((a) => [a.id, a.status]));
    expect(byId.get('e1')).toBe('confirmed');
    expect(byId.get('g1')).toBe('rejected');
    expect(handle.db.select().from(identityAlias).where(eq(identityAlias.id, 'g1')).get()?.confirmedAt).toBeNull();
    expect(handle.db.select().from(identityAlias).where(eq(identityAlias.id, 'e1')).get()?.confirmedAt).not.toBeNull();
    expect(() => aliasesRepo.setStatus(handle.db, 'missing', 'confirmed')).toThrow(AliasNotFoundError);
  });
});

describe('createGovernorStore', () => {
  it('round-trips and upserts bucket state', () => {
    const store = createGovernorStore(handle.db);
    const key = { host: 'api.example.test', providerUserId: '101', bucket: 'core' };
    expect(store.load(key)).toBeUndefined();
    const s1 = { ...key, remaining: 4999, resetAt: '2026-01-01T01:00:00.000Z' as InstantUtc, updatedAt: '2026-01-01T00:00:00.000Z' as InstantUtc };
    store.save([s1, { ...key, bucket: 'graphql', remaining: 10, resetAt: s1.resetAt, updatedAt: s1.updatedAt }]);
    expect(store.load(key)).toEqual(s1);
    store.save([{ ...s1, remaining: 12.7 }]);
    expect(store.load(key)?.remaining).toBe(12);
    store.save([]);
    expect(store.load({ ...key, bucket: 'graphql' })?.remaining).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// disconnect
// ---------------------------------------------------------------------------------------------------------------

type Snapshot = Record<string, unknown[]>;

function snapshot(h: DatabaseHandle): Snapshot {
  const tables = h.sqlite
    .prepare(`select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name`)
    .all() as { name: string }[];
  const out: Snapshot = {};
  for (const { name } of tables) {
    out[name] = h.sqlite.prepare(`select * from "${name}" order by 1, 2`).all();
  }
  return out;
}

function totalRows(s: Snapshot): number {
  return Object.values(s).reduce((n, rows) => n + rows.length, 0);
}

const SRC = JSON.stringify({ provider: 'test-provider' });
const T0 = '2026-02-01T10:00:00.000Z';

function seedCanonicalRepo(db: DbExecutor, id: string, ext: string): void {
  db.insert(canonicalRepository)
    .values({
      id,
      provider: 'test-provider',
      instanceBaseUrl: INSTANCE,
      externalRepositoryId: ext,
      fullName: `octo/${ext}`,
      visibility: 'private',
      isForkStatus: 'available',
      isFork: false,
      isArchivedStatus: 'available',
      isArchived: false,
    })
    .onConflictDoNothing()
    .run();
}

function seedCommit(db: DbExecutor, conn: string, repoId: string, s: string, developerId: string): void {
  db.insert(canonicalCommit)
    .values({
      sha: s,
      isMerge: false,
      activityAt: T0,
      activityAtKind: 'author',
      statsLinesStatus: 'not_collected',
      statsFilesStatus: 'not_collected',
    })
    .onConflictDoNothing()
    .run();
  db.insert(commitAttribution).values({ developerId, sha: s, attributionPath: 'email', computedAt: T0 }).onConflictDoNothing().run();
  db.insert(commitObservation)
    .values({
      id: newId(),
      connectionId: conn,
      repositoryId: repoId,
      sha: s,
      authorEmailNorm: 'octocat@example.com',
      authorDateStatus: 'available',
      authorDate: T0,
      authorTzOffsetStatus: 'not_collected',
      committerDateStatus: 'available',
      committerDate: T0,
      providerDate: T0,
      providerDateKind: 'author',
      parentShasJson: '[]',
      messageLen: 10,
      coAuthorsStatus: 'available',
      coAuthorsJson: '[]',
      linesStatus: 'not_collected',
      filesStatus: 'not_collected',
      verificationStatus: 'not_collected',
      sourceJson: SRC,
      fetchedAt: T0,
    })
    .run();
  db.insert(repoSeenSha).values({ repositoryId: repoId, sha: s, parentsJson: '[]', committerDate: T0 }).run();
}

function seedPr(db: DbExecutor, conn: string, repoId: string, canonicalId: string, ext: string, n: number): string {
  db.insert(canonicalPullRequest)
    .values({
      id: canonicalId,
      provider: 'test-provider',
      instanceBaseUrl: INSTANCE,
      externalRepositoryId: ext,
      number: n,
      state: 'open',
      createdAt: T0,
      mergedAtStatus: 'not_collected',
    })
    .onConflictDoNothing()
    .run();
  const id = newId();
  db.insert(pullRequest)
    .values({
      id,
      connectionId: conn,
      repositoryId: repoId,
      number: n,
      canonicalPullRequestId: canonicalId,
      externalId: `pr-${ext}-${n}`,
      state: 'open',
      originalState: 'OPEN',
      draftStatus: 'available',
      draft: false,
      createdAt: T0,
      closedAtStatus: 'available',
      commitCountStatus: 'available',
      commitCount: 1,
      mergedAtStatus: 'available',
      titleMode: 'not_collected',
      linesStatus: 'not_collected',
      filesStatus: 'not_collected',
      sourceJson: SRC,
      fetchedAt: T0,
    })
    .run();
  return id;
}

/** Seeds one connection's synced data. `shared*` reuse canonical rows another connection already created. */
function seedConnectionData(
  db: DbExecutor,
  conn: string,
  opts: { repoExt: string; repoName: string; ownSha: number; sharedSha: number; prCanonical: string; sharedPrCanonical?: string },
): void {
  const developerId = developersRepo.ensurePrimary(db);
  const ownerId = `own-${conn}`;
  db.insert(owner).values({ id: ownerId, connectionId: conn, externalOwnerId: `o-${conn}`, kind: 'user', login: 'octo' }).run();
  seedCanonicalRepo(db, `crepo-${opts.repoExt}`, opts.repoExt);
  const repoId = `repo-${conn}`;
  db.insert(repository)
    .values({
      id: repoId,
      connectionId: conn,
      externalRepositoryId: opts.repoExt,
      canonicalRepositoryId: `crepo-${opts.repoExt}`,
      name: opts.repoName,
      fullName: `octo/${opts.repoName}`,
      ownerId,
      sourceJson: SRC,
    })
    .run();
  seedCommit(db, conn, repoId, sha(opts.ownSha), developerId);
  seedCommit(db, conn, repoId, sha(opts.sharedSha), developerId);
  const prId = seedPr(db, conn, repoId, opts.prCanonical, opts.repoExt, 1);
  db.insert(prCommit).values({ pullRequestId: prId, sha: sha(opts.ownSha) }).run();
  for (const canonicalId of [opts.prCanonical, ...(opts.sharedPrCanonical ? [opts.sharedPrCanonical] : [])]) {
    if (canonicalId === opts.sharedPrCanonical) seedPr(db, conn, repoId, canonicalId, 'shared-ext', 7);
    db.insert(review)
      .values({
        id: newId(),
        canonicalPullRequestId: canonicalId,
        reviewKey: `rv-${conn}-${canonicalId}`,
        idKind: 'native',
        state: 'approved',
        eventDateStatus: 'available',
        eventDate: T0,
        connectionId: conn,
        sourceJson: SRC,
      })
      .run();
    db.insert(reviewComment)
      .values({
        id: newId(),
        canonicalPullRequestId: canonicalId,
        commentKey: `cm-${conn}-${canonicalId}`,
        idKind: 'native',
        kind: 'general',
        createdAt: T0,
        connectionId: conn,
        sourceJson: SRC,
      })
      .run();
  }
  db.insert(languageStat).values({ id: newId(), repositoryId: repoId, language: 'TypeScript', kind: 'bytes', asOfDate: '2026-02-01', value: 100, sourceJson: SRC }).run();
  db.insert(contributionDay).values({ connectionId: conn, date: '2026-02-01', count: 3, fetchedAt: T0, sourceJson: SRC }).run();
  db.insert(coverageItem).values({ connectionId: conn, fullName: `octo/${opts.repoName}`, source: 'membership', status: 'reachable', lastCheckedAt: T0 }).run();
  db.insert(coverageRestricted).values({ connectionId: conn, year: 2026, count: 2 }).run();
  const runId = `run-${conn}`;
  db.insert(syncRun).values({ id: runId, connectionId: conn, trigger: 'manual', startedAt: T0, finishedAt: T0, outcome: 'ok' }).run();
  db.insert(syncJob).values({ id: `job-${conn}`, runId, connectionId: conn, type: 'repo.commits', dedupeKey: `dk-${conn}`, state: 'succeeded', runAfter: T0, createdAt: T0, updatedAt: T0, finishedAt: T0 }).run();
  db.insert(syncCheckpoint).values({ id: `cp-${conn}`, connectionId: conn, repositoryId: repoId, stream: 'commits', queryHash: 'h', rangeStart: T0, updatedAt: T0 }).run();
  db.insert(syncIssue).values({ id: `is-${conn}`, connectionId: conn, repositoryId: repoId, runId, stream: 'commits', code: 'missing_parent', firstSeenAt: T0, lastSeenAt: T0 }).run();
  db.insert(identityAlias)
    .values({ id: `al-${conn}`, developerId, kind: 'email', emailNorm: `${conn}@example.com`, status: 'suggested', source: 'provider_email_api', connectionId: conn, createdAt: T0, updatedAt: T0 })
    .run();
  credentials.upsert(db, {
    connectionId: conn,
    field: 'access_token',
    provider: 'test-provider',
    keyId: 'k1',
    nonce: 'AAAAAAAAAAAAAAAA',
    ciphertext: `ct-${conn}`,
    aadContext: `${conn}|test-provider|access_token|k1`,
    expiresAt: null,
    refreshExpiresAt: null,
  });
}

describe('disconnectConnection', () => {
  const SENTINEL = 'zz-disconnect-sentinel-repo-qq';

  function seedSurvivor(): void {
    connectionsRepo.create(handle.db, newConn('cB', '202', 'hubot'));
    seedConnectionData(handle.db, 'cB', { repoExt: 'shared-ext', repoName: 'shared', ownSha: 1, sharedSha: 2, prCanonical: 'cpr-shared' });
    // Rows that are not connection-owned and must survive untouched.
    handle.db.insert(user).values({ id: 'u1', name: 'Admin', email: 'admin@example.com', createdAt: new Date(0), updatedAt: new Date(0) }).run();
    settings.set(handle.db, 'app.timezone', 'UTC');
    // Freeze row-maintenance timestamps so the snapshot comparison is exact.
    handle.sqlite.exec(`update provider_credential set created_at = '${T0}', updated_at = '${T0}'`);
    handle.sqlite.exec(`update app_settings set updated_at = '${T0}'`);
  }

  function seedVictim(): void {
    connectionsRepo.create(handle.db, newConn('cA', '101', 'octocat'));
    seedConnectionData(handle.db, 'cA', { repoExt: 'a-only-ext', repoName: SENTINEL, ownSha: 3, sharedSha: 2, prCanonical: 'cpr-a-only' });
    enqueueJob(handle.db, { type: 'repo.commits', dedupeKey: 'dk-live-cA', connectionId: 'cA', runId: null, runAfter: T0 });
  }

  it('delete_data removes exactly the connection-owned rows and garbage-collects orphaned canonical rows', () => {
    seedSurvivor();
    const before = snapshot(handle);
    seedVictim();
    const withVictim = snapshot(handle);
    handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    expect(readFileSync(dbPath).includes(Buffer.from(SENTINEL))).toBe(true);

    const { deletedRows } = disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');

    const after = snapshot(handle);
    expect(after).toEqual(before);
    expect(deletedRows).toBe(totalRows(withVictim) - totalRows(before));
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
    // Shared canonical commit (sha 2) survives; the victim-only one (sha 3) and its attribution are gone.
    expect(handle.db.select().from(canonicalCommit).all().map((c) => c.sha).sort()).toEqual([sha(1), sha(2)]);
    expect(handle.db.select().from(canonicalRepository).all().map((r) => r.id)).toEqual(['crepo-shared-ext']);

    handle.close();
    const bytes = readFileSync(dbPath);
    expect(bytes.includes(Buffer.from(SENTINEL))).toBe(false);
    handle = openDatabase(dbPath);
  });

  it('hands reviews of a still-listed pull request and the aliases to the surviving connection', () => {
    seedSurvivor();
    // A second connection of the same provider account (other credential scope) sees the shared PR too.
    connectionsRepo.create(handle.db, newConn('cA', '202', 'hubot', 'org:example'));
    seedConnectionData(handle.db, 'cA', {
      repoExt: 'a-only-ext',
      repoName: 'a-only',
      ownSha: 3,
      sharedSha: 2,
      prCanonical: 'cpr-a-only',
      sharedPrCanonical: 'cpr-shared',
    });
    disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');
    const shared = handle.db.select().from(review).where(eq(review.reviewKey, 'rv-cA-cpr-shared')).get();
    expect(shared?.connectionId).toBe('cB');
    expect(handle.db.select().from(reviewComment).where(eq(reviewComment.commentKey, 'cm-cA-cpr-shared')).get()?.connectionId).toBe('cB');
    expect(handle.db.select().from(review).where(eq(review.reviewKey, 'rv-cA-cpr-a-only')).get()).toBeUndefined();
    expect(handle.db.select().from(canonicalPullRequest).where(eq(canonicalPullRequest.id, 'cpr-a-only')).get()).toBeUndefined();
    expect(handle.db.select().from(identityAlias).where(eq(identityAlias.id, 'al-cA')).get()?.connectionId).toBe('cB');
    expect(handle.db.select().from(providerAccount).all()).toHaveLength(1);
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  describe('a survivor that lists the pull request only through its review contributions', () => {
    /** cA (account 101) lists cpr-shared through its own walk; cB (account 202) only as a reviewed pull request. */
    function seedReviewedOnlySurvivor(): void {
      connectionsRepo.create(handle.db, newConn('cB', '202', 'hubot'));
      seedConnectionData(handle.db, 'cB', { repoExt: 'b-ext', repoName: 'b-only', ownSha: 1, sharedSha: 2, prCanonical: 'cpr-b-only', sharedPrCanonical: 'cpr-shared' });
      handle.sqlite
        .prepare("UPDATE pull_request SET source_json = json_object('stream', 'reviewed_prs') WHERE connection_id = 'cB' AND canonical_pull_request_id = 'cpr-shared'")
        .run();
      connectionsRepo.create(handle.db, newConn('cA', '101', 'octocat'));
      seedConnectionData(handle.db, 'cA', { repoExt: 'a-only-ext', repoName: 'a-only', ownSha: 3, sharedSha: 2, prCanonical: 'cpr-a-only', sharedPrCanonical: 'cpr-shared' });
      // cA's full walk stored every reviewer on cpr-shared: a third party (999), cA's own account and cB's account
      // (cA detailed the pull request last, so it holds the provenance of cB's review too).
      for (const [key, who] of [['third', '999'], ['acct-a', '101'], ['acct-b', '202']] as const) {
        handle.db
          .insert(review)
          .values({ id: newId(), canonicalPullRequestId: 'cpr-shared', reviewKey: `rv-${key}`, idKind: 'native', state: 'commented', eventDateStatus: 'available', eventDate: T0, reviewerUserId: who, connectionId: 'cA', sourceJson: SRC })
          .run();
        handle.db
          .insert(reviewComment)
          .values({ id: newId(), canonicalPullRequestId: 'cpr-shared', commentKey: `cm-${key}`, idKind: 'native', kind: 'inline', authorUserId: who, createdAt: T0, connectionId: 'cA', sourceJson: SRC })
          .run();
      }
    }
    const reviewsOn = (canonicalId: string) =>
      handle.db
        .select({ key: review.reviewKey, conn: review.connectionId })
        .from(review)
        .where(eq(review.canonicalPullRequestId, canonicalId))
        .all()
        .sort((a, b) => a.key.localeCompare(b.key));
    const commentsOn = (canonicalId: string) =>
      handle.db
        .select({ key: reviewComment.commentKey, conn: reviewComment.connectionId })
        .from(reviewComment)
        .where(eq(reviewComment.canonicalPullRequestId, canonicalId))
        .all()
        .sort((a, b) => a.key.localeCompare(b.key));

    it('takes over only its own account\'s reviews and comments; third-party and deleted-account rows go', () => {
      seedReviewedOnlySurvivor();
      disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');
      expect(reviewsOn('cpr-shared')).toEqual([
        { key: 'rv-acct-b', conn: 'cB' },
        { key: 'rv-cB-cpr-shared', conn: 'cB' },
      ]);
      expect(commentsOn('cpr-shared')).toEqual([
        { key: 'cm-acct-b', conn: 'cB' },
        { key: 'cm-cB-cpr-shared', conn: 'cB' },
      ]);
      expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
    });

    it('a survivor that lists the pull request through its own walk takes every row, even beside a reviewed-only one', () => {
      seedReviewedOnlySurvivor();
      connectionsRepo.create(handle.db, newConn('cC', '303', 'monalisa'));
      seedConnectionData(handle.db, 'cC', { repoExt: 'c-ext', repoName: 'c-only', ownSha: 4, sharedSha: 2, prCanonical: 'cpr-c-only', sharedPrCanonical: 'cpr-shared' });
      disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');
      expect(reviewsOn('cpr-shared')).toEqual([
        { key: 'rv-acct-a', conn: 'cC' },
        { key: 'rv-acct-b', conn: 'cC' },
        { key: 'rv-cA-cpr-shared', conn: 'cC' },
        { key: 'rv-cB-cpr-shared', conn: 'cB' },
        { key: 'rv-cC-cpr-shared', conn: 'cC' },
        { key: 'rv-third', conn: 'cC' },
      ]);
      expect(commentsOn('cpr-shared').map((c) => c.conn)).toEqual(['cC', 'cC', 'cC', 'cB', 'cC', 'cC']);
    });
  });

  it('delete_data drops the groups it emptied and the scope overrides of its repositories, nothing else', () => {
    seedSurvivor();
    seedVictim();
    const group = (id: string, members: string[]) => {
      handle.db.insert(repositoryGroup).values({ id, kind: 'custom', name: id }).run();
      for (const canonicalRepositoryId of members) handle.db.insert(repositoryGroupMember).values({ groupId: id, canonicalRepositoryId, groupKind: 'custom' }).run();
    };
    group('g-victim-only', ['crepo-a-only-ext']);
    group('g-mixed', ['crepo-shared-ext', 'crepo-a-only-ext']);
    group('g-survivor-only', ['crepo-shared-ext']);
    // An empty group the user made on purpose is not this connection's to remove.
    group('g-empty-before', []);
    analyticsSettings.setRepoScopeOverride(handle.db, 'repo-cA', 'default_branch');
    analyticsSettings.setRepoScopeOverride(handle.db, 'repo-cB', 'default_branch');

    disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');

    expect(handle.db.select({ id: repositoryGroup.id }).from(repositoryGroup).all().map((g) => g.id).sort()).toEqual(['g-empty-before', 'g-mixed', 'g-survivor-only']);
    expect(
      handle.db
        .select({ g: repositoryGroupMember.groupId, r: repositoryGroupMember.canonicalRepositoryId })
        .from(repositoryGroupMember)
        .all()
        .sort((a, b) => a.g.localeCompare(b.g)),
    ).toEqual([
      { g: 'g-mixed', r: 'crepo-shared-ext' },
      { g: 'g-survivor-only', r: 'crepo-shared-ext' },
    ]);
    expect(analyticsSettings.get(handle.db).repoScopeOverrides).toEqual({ 'repo-cB': 'default_branch' });
    expect(handle.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('delete_data removes the scope-override setting when its last key goes', () => {
    seedSurvivor();
    seedVictim();
    analyticsSettings.setRepoScopeOverride(handle.db, 'repo-cA', 'default_branch');
    disconnectConnection(handle.db, asConnectionId('cA'), 'delete_data');
    expect(settings.get(handle.db, SETTING_KEYS.repoScopeOverrides)).toBeUndefined();
  });

  it('keep_data leaves groups and scope overrides alone', () => {
    seedSurvivor();
    seedVictim();
    handle.db.insert(repositoryGroup).values({ id: 'g-a', kind: 'custom', name: 'g-a' }).run();
    handle.db.insert(repositoryGroupMember).values({ groupId: 'g-a', canonicalRepositoryId: 'crepo-a-only-ext', groupKind: 'custom' }).run();
    analyticsSettings.setRepoScopeOverride(handle.db, 'repo-cA', 'default_branch');
    disconnectConnection(handle.db, asConnectionId('cA'), 'keep_data');
    expect(handle.db.select().from(repositoryGroupMember).all()).toHaveLength(1);
    expect(analyticsSettings.get(handle.db).repoScopeOverrides).toEqual({ 'repo-cA': 'default_branch' });
  });

  it('keep_data disables the connection, drops credentials and cancels live work but keeps synced rows', () => {
    seedSurvivor();
    seedVictim();
    handle.db.insert(syncRun).values({ id: 'run-open', connectionId: 'cA', trigger: 'manual', startedAt: T0 }).run();
    const rowsBefore = handle.db.select().from(commitObservation).where(eq(commitObservation.connectionId, 'cA')).all();

    const { deletedRows } = disconnectConnection(handle.db, asConnectionId('cA'), 'keep_data');

    expect(deletedRows).toBe(1);
    expect(credentials.listForConnection(handle.db, 'cA')).toEqual([]);
    expect(credentials.listForConnection(handle.db, 'cB')).toHaveLength(1);
    expect(connectionsRepo.get(handle.db, asConnectionId('cA'))?.status).toBe('disabled');
    expect(handle.db.select().from(syncJob).where(eq(syncJob.dedupeKey, 'dk-live-cA')).get()).toMatchObject({ state: 'cancelled' });
    expect(handle.db.select().from(syncJob).where(eq(syncJob.dedupeKey, 'dk-live-cA')).get()?.finishedAt).not.toBeNull();
    expect(handle.db.select().from(syncRun).where(eq(syncRun.id, 'run-open')).get()).toMatchObject({ outcome: 'cancelled' });
    expect(handle.db.select().from(syncRun).where(eq(syncRun.id, 'run-cA')).get()).toMatchObject({ outcome: 'ok' });
    expect(handle.db.select().from(commitObservation).where(eq(commitObservation.connectionId, 'cA')).all()).toEqual(rowsBefore);
  });

  it('is a no-op for an unknown connection', () => {
    expect(disconnectConnection(handle.db, asConnectionId('nope'), 'delete_data')).toMatchObject({ deletedRows: 0, walCheckpoint: 'done' });
  });

  it('runs with secure_delete enabled', () => {
    expect(handle.sqlite.pragma('secure_delete', { simple: true })).toBe(1);
    expect(handle.db.select().from(providerConnection).all()).toEqual([]);
  });
});
