// Row-level reads behind the dashboard (readModel), the repository settings writes (repoSettingsRepo) and the manual
// alias path (aliasesRepo.addManualEmail / evidenceCounts), over a migrated temp database with synthetic rows.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asConnectionId, type InstantUtc } from '@odw/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DuplicateAliasError,
  GroupMembershipConflictError,
  MIGRATIONS_FOLDER,
  REPO_COMMITS_JOB,
  UnknownRepositoryError,
  aliasesRepo,
  canonicalCommit,
  canonicalRepository,
  commitAttribution,
  commitObservation,
  connectionsRepo,
  contributionDay,
  developersRepo,
  identityAlias,
  openDatabase,
  pruneFinishedSyncJobs,
  readModel,
  repoSeenSha,
  repoSettingsRepo,
  repository,
  repositoryGroup,
  repositoryGroupMember,
  runMigrations,
  syncCheckpoint,
  syncIssue,
  syncJob,
  syncRun,
  type DatabaseHandle,
} from './index.js';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odw-db-read-'));
  handle = openDatabase(join(dir, 'odw.db'));
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const INSTANCE = 'https://api.example.test';
const PROVIDER = 'test-provider';
const SOURCE = JSON.stringify({ provider: PROVIDER });
const sha = (n: number): string => n.toString(16).padStart(40, '0');

function conn(id: string, externalAccountId: string, login = 'octocat', provider = PROVIDER): string {
  connectionsRepo.create(handle.db, {
    id: asConnectionId(id),
    provider,
    instanceBaseUrl: INSTANCE,
    authMethodId: 'test_pat',
    externalAccountId,
    login,
    credentialScopeKey: `scope-${id}`,
    scopes: ['repo:read'],
    writeCapable: false,
  });
  return id;
}

function repo(id: string, connectionId: string, o: { canonicalId?: string; name?: string } = {}): string {
  const canonicalId = o.canonicalId ?? `c-${id}`;
  const name = o.name ?? id;
  handle.db
    .insert(canonicalRepository)
    .values({
      id: canonicalId,
      provider: PROVIDER,
      instanceBaseUrl: INSTANCE,
      externalRepositoryId: `ext-${canonicalId}`,
      fullName: `octocat/${name}`,
      visibility: 'private',
      isForkStatus: 'available',
      isFork: false,
      isArchivedStatus: 'available',
      isArchived: false,
    })
    .onConflictDoNothing()
    .run();
  handle.db
    .insert(repository)
    .values({
      id,
      connectionId,
      externalRepositoryId: `ext-${id}`,
      canonicalRepositoryId: canonicalId,
      name,
      fullName: `octocat/${name}`,
      defaultBranch: 'main',
      accessState: 'accessible',
      excludedByUser: false,
      sourceJson: SOURCE,
    })
    .run();
  return id;
}

function observe(
  connectionId: string,
  repositoryId: string,
  n: number,
  o: { at?: string | null; committerAt?: string | null; providerAt?: string; email?: string | null; userId?: string | null; name?: string | null } = {},
): void {
  const at = o.at === undefined ? '2026-03-10T10:00:00.000Z' : o.at;
  const committerAt = o.committerAt === undefined ? at : o.committerAt;
  handle.db
    .insert(commitObservation)
    .values({
      id: `obs-${repositoryId}-${n}`,
      connectionId,
      repositoryId,
      sha: sha(n),
      authorName: o.name ?? null,
      authorEmailNorm: o.email ?? null,
      authorUserId: o.userId ?? null,
      authorDateStatus: at === null ? 'not_collected' : 'available',
      authorDate: at,
      authorTzOffsetStatus: 'not_collected',
      committerDateStatus: committerAt === null ? 'not_collected' : 'available',
      committerDate: committerAt,
      providerDate: o.providerAt ?? at ?? committerAt ?? '2026-01-01T00:00:00.000Z',
      providerDateKind: 'author',
      parentShasJson: '[]',
      messageLen: 0,
      coAuthorsStatus: 'not_collected',
      linesStatus: 'not_collected',
      filesStatus: 'not_collected',
      verificationStatus: 'not_collected',
      sourceJson: SOURCE,
      fetchedAt: '2026-12-01T00:00:00.000Z',
    })
    .run();
}

function seen(repositoryId: string, n: number, o: { email?: string | null; userId?: string | null } = {}): void {
  handle.db
    .insert(repoSeenSha)
    .values({
      repositoryId,
      sha: sha(n),
      parentsJson: '[]',
      authorUserId: o.userId ?? null,
      authorEmailNorm: o.email ?? null,
      authorDate: '2026-03-10T10:00:00.000Z',
      committerDate: '2026-03-10T10:00:00.000Z',
      onDefaultBranch: true,
    })
    .run();
}

function seenRow(
  repositoryId: string,
  n: number,
  o: { parents?: number; reachable?: boolean; onDefaultBranch?: boolean; coAuthorsJson?: string | null; providerDate?: string | null; providerDateKind?: string | null } = {},
): void {
  handle.db
    .insert(repoSeenSha)
    .values({
      repositoryId,
      sha: sha(n),
      parentsJson: JSON.stringify(Array.from({ length: o.parents ?? 1 }, (_, i) => sha(9000 + i))),
      authorUserId: 'u-42',
      authorEmailNorm: 'hubot@example.com',
      authorDate: '2026-03-10T10:00:00.000Z',
      committerDate: '2026-03-11T10:00:00.000Z',
      providerDate: o.providerDate === undefined ? '2026-03-11T10:00:00.000Z' : o.providerDate,
      providerDateKind: o.providerDateKind === undefined ? 'committer' : o.providerDateKind,
      reachable: o.reachable ?? true,
      onDefaultBranch: o.onDefaultBranch ?? true,
      coAuthorsJson: o.coAuthorsJson === undefined ? null : o.coAuthorsJson,
    })
    .run();
}

function checkpoint(id: string, connectionId: string, repositoryId: string | null, o: { stream?: string; authorFilterHash?: string | null } = {}): void {
  handle.db
    .insert(syncCheckpoint)
    .values({ id, connectionId, repositoryId, stream: o.stream ?? 'commits', queryHash: 'q', authorFilterHash: o.authorFilterHash ?? null, rangeStart: '2025-01-01T00:00:00.000Z' })
    .run();
}

function manual(n: number): void {
  const developerId = developersRepo.ensurePrimary(handle.db);
  handle.db
    .insert(canonicalCommit)
    .values({ sha: sha(n), isMerge: false, activityAt: '2026-01-01T00:00:00.000Z', activityAtKind: 'author', statsLinesStatus: 'not_collected', statsFilesStatus: 'not_collected' })
    .run();
  handle.db.insert(commitAttribution).values({ developerId, sha: sha(n), attributionPath: 'manual', computedAt: '2026-01-01T00:00:00.000Z' }).run();
}

function run(id: string, connectionId: string, outcome: string | null, finishedAt: string | null): void {
  handle.db
    .insert(syncRun)
    .values({ id, connectionId, trigger: 'manual', startedAt: '2026-01-01T00:00:00.000Z', finishedAt, outcome })
    .run();
}

function job(
  id: string,
  o: { type?: string; payload?: string; state?: string; updatedAt: string; lastErrorJson?: string | null; runId?: string | null },
): void {
  handle.db
    .insert(syncJob)
    .values({
      id,
      connectionId: null,
      runId: o.runId ?? null,
      type: o.type ?? REPO_COMMITS_JOB,
      dedupeKey: `k-${id}`,
      state: o.state ?? 'succeeded',
      runAfter: '2026-01-01T00:00:00.000Z',
      payloadJson: o.payload ?? '{}',
      lastErrorJson: o.lastErrorJson ?? null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: o.updatedAt,
    })
    .run();
}

function issue(id: string, connectionId: string, repositoryId: string | null, code: string, o: { resolvedAt?: string; stream?: string } = {}): void {
  const resolvedAt = o.resolvedAt ?? null;
  handle.db
    .insert(syncIssue)
    .values({ id, connectionId, repositoryId, stream: o.stream ?? 'commits', code, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z', resolvedAt })
    .run();
}

describe('migrations folder', () => {
  it('holds only the P1, P2, P4, P5, P8, account-security, multi-connection, public-page, fine-grained owner, role, lease and audit migrations: P3 adds none, P5 adds only 0004, P8 only 0005 and 0006, ACC only 0007, P8-A31 only 0008, public pages only 0009, resource owner only 0010, owner/user roles only 0011, job leases and the maintenance lock only 0012, the audit log only 0013, the OAuth account hardening only 0014, the public lookup only 0015, public user claims only 0016', () => {
    expect(readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql')).sort()).toEqual([
      '0000_init.sql',
      '0001_p2_sync.sql',
      '0002_p4_opt_ins.sql',
      '0003_p4_seen_provider_date.sql',
      '0004_p5_report_snapshot.sql',
      '0005_p8_hardening.sql',
      '0006_p8_seen_author_is_bot.sql',
      '0007_acc_step_up_token.sql',
      '0008_multi_connection_label.sql',
      '0009_public_publication.sql',
      '0010_fg_resource_owner.sql',
      '0011_owner_user_roles.sql',
      '0012_job_lease_maintenance_lock.sql',
      '0013_audit_events.sql',
      '0014_account_oauth_hardening.sql',
      '0015_public_lookup.sql',
      '0016_p2_claims.sql',
    ]);
    expect(readdirSync(join(MIGRATIONS_FOLDER, 'meta')).sort()).toEqual([
      '0000_snapshot.json',
      '0001_snapshot.json',
      '0002_snapshot.json',
      '0003_snapshot.json',
      '0004_snapshot.json',
      '0005_snapshot.json',
      '0006_snapshot.json',
      '0007_snapshot.json',
      '0008_snapshot.json',
      '0009_snapshot.json',
      '0010_snapshot.json',
      '0011_snapshot.json',
      '0012_snapshot.json',
      '0013_snapshot.json',
      '0014_snapshot.json',
      '0015_snapshot.json',
      '0016_snapshot.json',
      '_journal.json',
    ]);
  });
});

describe('readModel.lastSuccessfulSyncAt', () => {
  it('keeps the latest finish of an ok or partial run per connection', () => {
    conn('c1', '101');
    conn('c2', '202', 'hubot');
    conn('c3', '303', 'monalisa');
    run('r1', 'c1', 'ok', '2026-05-01T00:00:00.000Z');
    run('r2', 'c1', 'partial', '2026-06-01T00:00:00.000Z');
    run('r3', 'c1', 'failed', '2026-07-01T00:00:00.000Z');
    run('r4', 'c1', 'cancelled', '2026-08-01T00:00:00.000Z');
    run('r5', 'c1', null, null);
    run('r6', 'c2', 'ok', '2026-02-01T00:00:00.000Z');
    run('r7', 'c3', 'failed', '2026-02-01T00:00:00.000Z');
    expect(readModel.lastSuccessfulSyncAt(handle.db)).toEqual(
      new Map([
        ['c1', '2026-06-01T00:00:00.000Z'],
        ['c2', '2026-02-01T00:00:00.000Z'],
      ]),
    );
  });

  it('is empty without runs', () => {
    expect(readModel.lastSuccessfulSyncAt(handle.db).size).toBe(0);
  });
});

describe('readModel.latestCommitJobs', () => {
  it('keeps the most recently updated repo.commits job of each repository', () => {
    job('j1', { payload: JSON.stringify({ repositoryId: 'r-b' }), state: 'failed', updatedAt: '2026-03-01T00:00:00.000Z', lastErrorJson: JSON.stringify({ code: 'not_found' }) });
    job('j2', { payload: JSON.stringify({ repositoryId: 'r-b' }), state: 'succeeded', updatedAt: '2026-04-01T00:00:00.000Z' });
    job('j3', { payload: JSON.stringify({ repositoryId: 'r-a' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z', lastErrorJson: JSON.stringify({ code: 'access_lost', detail: 1 }) });
    job('j4', { payload: JSON.stringify({ repositoryId: 'r-c' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z', lastErrorJson: '{not json' });
    job('j5', { payload: JSON.stringify({ repositoryId: 'r-d' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z', lastErrorJson: JSON.stringify({ code: 7 }) });
    job('j6', { payload: JSON.stringify({ repositoryId: 'r-e' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z', lastErrorJson: JSON.stringify({ code: '' }) });
    job('j7', { payload: JSON.stringify({ repositoryId: 'r-f' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z', lastErrorJson: 'null' });
    // Not a repo.commits job, or no string repository id: ignored.
    job('j8', { type: 'repo.pulls', payload: JSON.stringify({ repositoryId: 'r-a' }), state: 'running', updatedAt: '2026-09-01T00:00:00.000Z' });
    job('j9', { payload: JSON.stringify({ repositoryId: 42 }), updatedAt: '2026-09-01T00:00:00.000Z' });
    job('j10', { payload: '{}', updatedAt: '2026-09-01T00:00:00.000Z' });
    expect(readModel.latestCommitJobs(handle.db)).toEqual([
      { repositoryId: 'r-a', state: 'failed', lastErrorCode: 'access_lost' },
      { repositoryId: 'r-b', state: 'succeeded', lastErrorCode: null },
      { repositoryId: 'r-c', state: 'failed', lastErrorCode: null },
      { repositoryId: 'r-d', state: 'failed', lastErrorCode: null },
      { repositoryId: 'r-e', state: 'failed', lastErrorCode: null },
      { repositoryId: 'r-f', state: 'failed', lastErrorCode: null },
    ]);
  });

  it('breaks an updated_at tie by the larger job id', () => {
    job('j-a', { payload: JSON.stringify({ repositoryId: 'r1' }), state: 'failed', updatedAt: '2026-04-01T00:00:00.000Z' });
    job('j-b', { payload: JSON.stringify({ repositoryId: 'r1' }), state: 'succeeded', updatedAt: '2026-04-01T00:00:00.000Z' });
    expect(readModel.latestCommitJobs(handle.db)).toEqual([{ repositoryId: 'r1', state: 'succeeded', lastErrorCode: null }]);
  });
});

describe('pruneFinishedSyncJobs and coverage', () => {
  it('keeps the newest repo.commits job of each repository, so a failed walk is not turned into complete coverage', () => {
    const old = '2026-01-10T00:00:00.000Z';
    // r1: its only repo.commits job failed long ago (e.g. the connection was disabled afterwards).
    job('only-failed', { payload: JSON.stringify({ repositoryId: 'r1' }), state: 'failed', updatedAt: old, lastErrorJson: JSON.stringify({ code: 'server_error' }) });
    // r2: an old failure superseded by a later (also old) success; the failure may go, the success stays.
    job('superseded', { payload: JSON.stringify({ repositoryId: 'r2' }), state: 'failed', updatedAt: '2026-01-01T00:00:00.000Z' });
    job('newest-r2', { payload: JSON.stringify({ repositoryId: 'r2' }), state: 'succeeded', updatedAt: '2026-01-02T00:00:00.000Z' });
    // r3: an updated_at tie is broken by the larger id, as latestCommitJobs does.
    job('tie-a', { payload: JSON.stringify({ repositoryId: 'r3' }), state: 'succeeded', updatedAt: old });
    job('tie-b', { payload: JSON.stringify({ repositoryId: 'r3' }), state: 'failed', updatedAt: old, lastErrorJson: JSON.stringify({ code: 'not_found' }) });
    // Other job types and repo.commits jobs without a repository id are pruned as before.
    job('pulls', { type: 'repo.pulls', payload: JSON.stringify({ repositoryId: 'r1' }), state: 'succeeded', updatedAt: old });
    job('no-repo', { payload: '{}', state: 'succeeded', updatedAt: old });
    job('recent', { type: 'repo.pulls', state: 'succeeded', updatedAt: '2026-06-30T00:00:00.000Z' });

    const before = readModel.latestCommitJobs(handle.db);
    expect(before).toEqual([
      { repositoryId: 'r1', state: 'failed', lastErrorCode: 'server_error' },
      { repositoryId: 'r2', state: 'succeeded', lastErrorCode: null },
      { repositoryId: 'r3', state: 'failed', lastErrorCode: 'not_found' },
    ]);
    expect(pruneFinishedSyncJobs(handle, new Date('2026-06-01T00:00:00.000Z'))).toBe(4);
    expect(readModel.latestCommitJobs(handle.db)).toEqual(before);
    const left = handle.db.select({ id: syncJob.id }).from(syncJob).all().map((r) => r.id).sort();
    expect(left).toEqual(['newest-r2', 'only-failed', 'recent', 'tie-b']);
  });

  it('prunes a finished repo.commits job whose payload is not JSON instead of failing the whole prune', () => {
    const old = '2026-01-10T00:00:00.000Z';
    job('not-json', { payload: 'not json', state: 'succeeded', updatedAt: old });
    job('keep-r1', { payload: JSON.stringify({ repositoryId: 'r1' }), state: 'succeeded', updatedAt: old });
    expect(pruneFinishedSyncJobs(handle, new Date('2026-06-01T00:00:00.000Z'))).toBe(1);
    const left = handle.db.select({ id: syncJob.id }).from(syncJob).all().map((r) => r.id);
    expect(left).toEqual(['keep-r1']);
  });

  it('never prunes a terminal job of a run that is still open or finished after the cutoff', () => {
    conn('c1', '101');
    const old = '2026-01-10T00:00:00.000Z';
    run('open-run', 'c1', null, null);
    run('late-run', 'c1', 'ok', '2026-06-15T00:00:00.000Z');
    run('done-run', 'c1', 'partial', '2026-01-20T00:00:00.000Z');
    for (const state of ['succeeded', 'partial', 'failed']) {
      job(`open-${state}`, { type: 'repo.pulls', state, updatedAt: old, runId: 'open-run' });
      job(`late-${state}`, { type: 'repo.pulls', state, updatedAt: old, runId: 'late-run' });
      job(`done-${state}`, { type: 'repo.pulls', state, updatedAt: old, runId: 'done-run' });
    }
    job('open-queued', { type: 'repo.pulls', state: 'queued', updatedAt: old, runId: 'open-run' });
    // The coverage rule still holds for a job of a finished run: the newest repo.commits job of r1 stays.
    job('done-commits-r1', { payload: JSON.stringify({ repositoryId: 'r1' }), state: 'failed', updatedAt: old, runId: 'done-run' });
    job('no-run', { type: 'repo.pulls', state: 'succeeded', updatedAt: old });

    expect(pruneFinishedSyncJobs(handle, new Date('2026-06-01T00:00:00.000Z'))).toBe(4);
    const left = handle.db.select({ id: syncJob.id }).from(syncJob).all().map((r) => r.id).sort();
    expect(left).toEqual(
      [
        'done-commits-r1',
        'late-failed',
        'late-partial',
        'late-succeeded',
        'open-failed',
        'open-partial',
        'open-queued',
        'open-succeeded',
      ].sort(),
    );
  });
});

describe('readModel.syncIssueGroups', () => {
  it('groups unresolved issues by code and repository, connection-level issues first within a code', () => {
    conn('c1', '101');
    conn('c2', '202', 'hubot');
    repo('r-z', 'c1', { name: 'zeta' });
    repo('r-a', 'c1', { name: 'alpha' });
    issue('i1', 'c1', 'r-z', 'missing_parent');
    issue('i2', 'c1', 'r-z', 'missing_parent', { stream: 'pulls' });
    issue('i3', 'c1', 'r-a', 'missing_parent');
    issue('i4', 'c1', null, 'missing_parent');
    issue('i8', 'c2', null, 'missing_parent');
    issue('i5', 'c1', 'r-a', 'access_lost');
    issue('i6', 'c1', 'r-a', 'access_lost', { stream: 'pulls', resolvedAt: '2026-02-01T00:00:00.000Z' });
    issue('i7', 'c1', 'r-z', 'rate_limited', { resolvedAt: '2026-02-01T00:00:00.000Z' });
    expect(readModel.syncIssueGroups(handle.db)).toEqual([
      { code: 'access_lost', repositoryId: 'r-a', fullName: 'octocat/alpha', count: 1 },
      { code: 'missing_parent', repositoryId: null, fullName: null, count: 2 },
      { code: 'missing_parent', repositoryId: 'r-a', fullName: 'octocat/alpha', count: 1 },
      { code: 'missing_parent', repositoryId: 'r-z', fullName: 'octocat/zeta', count: 2 },
    ]);
  });
});

describe('readModel.dataYears', () => {
  it('keeps year-edge instants exactly and collapses the rest to mid-June of their UTC year', () => {
    conn('c1', '101');
    repo('r1', 'c1');
    observe('c1', 'r1', 1, { at: '2025-12-31T22:30:00.000Z' });
    observe('c1', 'r1', 2, { at: '2026-01-01T03:00:00.000Z' });
    observe('c1', 'r1', 3, { at: '2026-03-10T10:00:00.000Z' });
    observe('c1', 'r1', 4, { at: '2026-11-30T23:59:59.000Z' });
    // No author date: the committer date counts; neither: the provider date.
    observe('c1', 'r1', 5, { at: null, committerAt: '2023-07-04T00:00:00.000Z' });
    observe('c1', 'r1', 6, { at: null, committerAt: null, providerAt: '2021-01-01T00:00:00.000Z' });
    handle.db.insert(contributionDay).values({ connectionId: 'c1', date: '2020-05-05', count: 1, fetchedAt: '2026-12-01T00:00:00.000Z', sourceJson: SOURCE }).run();
    handle.db.insert(contributionDay).values({ connectionId: 'c1', date: '2020-06-05', count: 2, fetchedAt: '2026-12-01T00:00:00.000Z', sourceJson: SOURCE }).run();
    handle.db.insert(contributionDay).values({ connectionId: 'c1', date: '2019-01-01', count: 0, fetchedAt: '2026-12-01T00:00:00.000Z', sourceJson: SOURCE }).run();
    expect(readModel.dataYears(handle.db)).toEqual({
      observationInstants: ['2021-01-01T00:00:00.000Z', '2023-06-15T00:00:00.000Z', '2025-12-31T22:30:00.000Z', '2026-01-01T03:00:00.000Z', '2026-06-15T00:00:00.000Z'],
      calendarYears: [2019, 2020],
    });
  });

  it('is empty for an empty database', () => {
    expect(readModel.dataYears(handle.db)).toEqual({ observationInstants: [], calendarYears: [] });
  });
});

describe('readModel.analyticsRows', () => {
  it('reads an empty database without a developer', () => {
    const rows = readModel.analyticsRows(handle.db);
    expect(rows.developer).toBeUndefined();
    expect(rows.connections).toEqual([]);
    expect(rows.observations).toEqual([]);
    expect(rows.latestCommitJobs).toEqual([]);
    expect(rows.coAuthorRows).toEqual([]);
    expect(rows.filteredRepositoryIds).toEqual([]);
    expect(rows.openCoverageIssues).toEqual([]);
  });

  it('returns only walked SHAs that are observed or manually attributed', () => {
    conn('c1', '101');
    repo('r1', 'c1');
    observe('c1', 'r1', 1);
    seen('r1', 1);
    seen('r1', 2); // walked, never observed (author filter): not needed by analytics
    seen('r1', 3); // walked, manually attributed
    manual(3);
    manual(4); // attributed but never walked
    const rows = readModel.analyticsRows(handle.db);
    expect(rows.repoShas.map((r) => r.sha)).toEqual([sha(1), sha(3)]);
    expect(rows.manualAttributions.map((a) => a.sha)).toEqual([sha(3), sha(4)]);
    expect(rows.developer?.id).toBe(developersRepo.ensurePrimary(handle.db));
    expect(rows.aliases.map((a) => a.kind)).toEqual(['provider_account']);
  });

  it('ignores attributions that are not manual', () => {
    conn('c1', '101');
    repo('r1', 'c1');
    seen('r1', 5);
    const developerId = developersRepo.ensurePrimary(handle.db);
    handle.db
      .insert(canonicalCommit)
      .values({ sha: sha(5), isMerge: false, activityAt: '2026-01-01T00:00:00.000Z', activityAtKind: 'author', statsLinesStatus: 'not_collected', statsFilesStatus: 'not_collected' })
      .run();
    handle.db.insert(commitAttribution).values({ developerId, sha: sha(5), attributionPath: 'email', computedAt: '2026-01-01T00:00:00.000Z' }).run();
    const rows = readModel.analyticsRows(handle.db);
    expect(rows.manualAttributions).toEqual([]);
    expect(rows.repoShas).toEqual([]);
  });

  it('loads co-author candidates: reachable walked SHAs with at most one parent, with the owning connection', () => {
    conn('c1', '101');
    conn('c2', '202', 'hubot');
    repo('r1', 'c1');
    repo('r2', 'c2');
    seenRow('r1', 1, { coAuthorsJson: '[{"e":"octocat@example.com","u":null}]' });
    seenRow('r1', 2, { coAuthorsJson: '[]', onDefaultBranch: false, providerDate: null, providerDateKind: null });
    seenRow('r1', 3); // co-authors not parsed: NULL is kept (coverage reads it)
    seenRow('r1', 4, { parents: 2, coAuthorsJson: '[]' }); // merge: left out
    seenRow('r1', 5, { reachable: false, coAuthorsJson: '[]' }); // unreachable: left out
    seenRow('r1', 6, { parents: 0, coAuthorsJson: '[]' }); // root commit: a non-merge
    seenRow('r2', 1, { coAuthorsJson: '[{"e":null,"u":"u-7"}]' }); // the same SHA in another repository
    const rows = readModel.analyticsRows(handle.db).coAuthorRows;
    expect(rows.map((r) => [r.repositoryId, r.sha, r.connectionId])).toEqual([
      ['r1', sha(1), 'c1'],
      ['r1', sha(2), 'c1'],
      ['r1', sha(3), 'c1'],
      ['r1', sha(6), 'c1'],
      ['r2', sha(1), 'c2'],
    ]);
    expect(rows[0]).toEqual({
      repositoryId: 'r1',
      connectionId: 'c1',
      sha: sha(1),
      authorDate: '2026-03-10T10:00:00.000Z',
      committerDate: '2026-03-11T10:00:00.000Z',
      providerDate: '2026-03-11T10:00:00.000Z',
      providerDateKind: 'committer',
      authorUserId: 'u-42',
      authorEmailNorm: 'hubot@example.com',
      onDefaultBranch: true,
      coAuthorsJson: '[{"e":"octocat@example.com","u":null}]',
    });
    expect(rows[1]).toMatchObject({ onDefaultBranch: false, providerDate: null, providerDateKind: null, coAuthorsJson: '[]' });
    expect(rows[2]?.coAuthorsJson).toBeNull();
  });

  it('loads the filtered repositories: a commits checkpoint with an author filter hash', () => {
    conn('c1', '101');
    repo('r1', 'c1');
    repo('r2', 'c1');
    repo('r3', 'c1');
    checkpoint('k1', 'c1', 'r1', { authorFilterHash: 'h-1' });
    checkpoint('k2', 'c1', 'r2');
    checkpoint('k3', 'c1', 'r3', { stream: 'pulls', authorFilterHash: 'h-3' });
    checkpoint('k4', 'c1', null, { authorFilterHash: 'h-4' });
    expect(readModel.analyticsRows(handle.db).filteredRepositoryIds).toEqual(['r1']);
  });

  it('loads open repository-scoped heuristic_stop and filtered_mode issues, one per repository and code', () => {
    conn('c1', '101');
    repo('r1', 'c1');
    repo('r2', 'c1');
    issue('i1', 'c1', 'r2', 'heuristic_stop');
    issue('i2', 'c1', 'r2', 'heuristic_stop', { stream: 'pulls' });
    issue('i3', 'c1', 'r1', 'filtered_mode');
    issue('i4', 'c1', 'r1', 'heuristic_stop', { resolvedAt: '2026-02-01T00:00:00.000Z' });
    issue('i5', 'c1', null, 'heuristic_stop');
    issue('i6', 'c1', 'r1', 'missing_parent');
    expect(readModel.analyticsRows(handle.db).openCoverageIssues).toEqual([
      { repositoryId: 'r1', code: 'filtered_mode' },
      { repositoryId: 'r2', code: 'heuristic_stop' },
    ]);
  });
});

describe('repoSettingsRepo', () => {
  beforeEach(() => {
    conn('c1', '101');
    conn('c2', '202', 'hubot');
    repo('r1', 'c1', { name: 'one' });
    repo('r2', 'c1', { name: 'two' });
    repo('r3', 'c1', { name: 'three' });
    // The same repository seen through a second connection: one canonical repository, two local rows.
    repo('r1-copy', 'c2', { canonicalId: 'c-r1', name: 'one' });
  });

  it('sets and clears the exclusion flag', () => {
    expect(repoSettingsRepo.setExcluded(handle.db, 'r1', true)).toBe(true);
    expect(readModel.repositories(handle.db).find((r) => r.id === 'r1')?.excludedByUser).toBe(true);
    expect(repoSettingsRepo.setExcluded(handle.db, 'r1', false)).toBe(true);
    expect(readModel.repositories(handle.db).find((r) => r.id === 'r1')?.excludedByUser).toBe(false);
    expect(repoSettingsRepo.setExcluded(handle.db, 'missing', true)).toBe(false);
  });

  it('creates a group over distinct canonical repositories, deduplicating copies', () => {
    const g = repoSettingsRepo.createGroup(handle.db, { name: 'Mirrors', kind: 'mirror_set', repositoryIds: ['r2', 'r1', 'r1-copy', 'r1'] });
    expect(g).toEqual({ id: g.id, name: 'Mirrors', kind: 'mirror_set', canonicalRepositoryIds: ['c-r1', 'c-r2'] });
    expect(handle.db.select().from(repositoryGroup).all()).toEqual([expect.objectContaining({ id: g.id, kind: 'mirror_set', name: 'Mirrors', confirmedByUser: true })]);
    expect(readModel.groups(handle.db).members).toEqual([
      expect.objectContaining({ groupId: g.id, canonicalRepositoryId: 'c-r1', groupKind: 'mirror_set' }),
      expect.objectContaining({ groupId: g.id, canonicalRepositoryId: 'c-r2', groupKind: 'mirror_set' }),
    ]);
  });

  it('refuses unknown ids, fewer than two canonical repositories and an invalid kind, writing nothing', () => {
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'x', kind: 'custom', repositoryIds: ['r1', 'nope'] })).toThrow(UnknownRepositoryError);
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'x', kind: 'custom', repositoryIds: ['r1', 'r1-copy'] })).toThrow(RangeError);
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'x', kind: 'custom', repositoryIds: ['r1'] })).toThrow(RangeError);
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'x', kind: 'custom', repositoryIds: [] })).toThrow(RangeError);
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'x', kind: 'cluster' as never, repositoryIds: ['r1', 'r2'] })).toThrow(TypeError);
    expect(handle.db.select().from(repositoryGroup).all()).toEqual([]);
    expect(handle.db.select().from(repositoryGroupMember).all()).toEqual([]);
  });

  it('keeps mirror sets and lineages exclusive per repository but lets custom groups overlap', () => {
    repoSettingsRepo.createGroup(handle.db, { name: 'm', kind: 'mirror_set', repositoryIds: ['r1', 'r2'] });
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'm2', kind: 'mirror_set', repositoryIds: ['r1-copy', 'r3'] })).toThrow(GroupMembershipConflictError);
    // Another kind is a separate membership.
    repoSettingsRepo.createGroup(handle.db, { name: 'l', kind: 'lineage', repositoryIds: ['r1', 'r3'] });
    expect(() => repoSettingsRepo.createGroup(handle.db, { name: 'l2', kind: 'lineage', repositoryIds: ['r3', 'r2'] })).toThrow(GroupMembershipConflictError);
    repoSettingsRepo.createGroup(handle.db, { name: 'c1', kind: 'custom', repositoryIds: ['r1', 'r2'] });
    repoSettingsRepo.createGroup(handle.db, { name: 'c2', kind: 'custom', repositoryIds: ['r1', 'r2', 'r3'] });
    expect(readModel.groups(handle.db).groups.map((g) => g.name)).toEqual(['c1', 'c2', 'l', 'm']);
  });

  it('deletes a group with its memberships', () => {
    const g = repoSettingsRepo.createGroup(handle.db, { name: 'm', kind: 'mirror_set', repositoryIds: ['r1', 'r2'] });
    expect(repoSettingsRepo.deleteGroup(handle.db, g.id)).toBe(true);
    expect(repoSettingsRepo.deleteGroup(handle.db, g.id)).toBe(false);
    expect(readModel.groups(handle.db)).toEqual({ groups: [], members: [] });
    // The repositories are free again.
    repoSettingsRepo.createGroup(handle.db, { name: 'm', kind: 'mirror_set', repositoryIds: ['r1', 'r2'] });
  });
});

describe('aliasesRepo.addManualEmail', () => {
  const NOW = '2026-12-05T12:00:00.000Z' as InstantUtc;

  it('adds a confirmed manual email alias for the primary developer', () => {
    conn('c1', '101');
    const alias = aliasesRepo.addManualEmail(handle.db, 'octocat@laptop.example.com', NOW);
    expect(alias).toEqual({ id: alias.id, kind: 'email', value: 'octocat@laptop.example.com', status: 'confirmed', source: 'manual', connectionId: null });
    expect(aliasesRepo.get(handle.db, alias.id)).toEqual(alias);
    const row = handle.db.select().from(identityAlias).all().find((r) => r.id === alias.id);
    expect(row).toMatchObject({ developerId: developersRepo.ensurePrimary(handle.db), confirmedAt: NOW, createdAt: NOW, updatedAt: NOW });
  });

  it('creates the primary developer when none exists yet', () => {
    const alias = aliasesRepo.addManualEmail(handle.db, 'octocat@example.com', NOW);
    expect(readModel.primaryDeveloper(handle.db)).toBeDefined();
    expect(aliasesRepo.list(handle.db)).toEqual([alias]);
  });

  it('refuses an address that already exists in any status, and an empty one', () => {
    conn('c1', '101');
    const developerId = developersRepo.ensurePrimary(handle.db);
    handle.db
      .insert(identityAlias)
      .values([
        { id: 's', developerId, kind: 'email', emailNorm: 'suggested@example.com', status: 'suggested', source: 'observed_in_commits' },
        { id: 'r', developerId, kind: 'email', emailNorm: 'rejected@example.com', status: 'rejected', source: 'observed_in_commits' },
      ])
      .run();
    aliasesRepo.addManualEmail(handle.db, 'manual@example.com', NOW);
    for (const email of ['suggested@example.com', 'rejected@example.com', 'manual@example.com']) {
      expect(() => aliasesRepo.addManualEmail(handle.db, email, NOW), email).toThrow(DuplicateAliasError);
    }
    expect(() => aliasesRepo.addManualEmail(handle.db, '', NOW)).toThrow(TypeError);
    expect(aliasesRepo.list(handle.db)).toHaveLength(4);
    expect(aliasesRepo.get(handle.db, 's')?.status).toBe('suggested');
    expect(aliasesRepo.get(handle.db, 'missing')).toBeUndefined();
  });
});

describe('aliasesRepo.evidenceCounts', () => {
  it('counts distinct matching SHAs among observations and walked rows per alias kind', () => {
    conn('c1', '101');
    conn('c-other', '101', 'octocat', 'other-provider');
    repo('r1', 'c1');
    repo('r2', 'c1');
    repo('r-other', 'c-other');
    const developerId = developersRepo.ensurePrimary(handle.db);
    handle.db
      .insert(identityAlias)
      .values([
        { id: 'mail', developerId, kind: 'email', emailNorm: 'octocat@example.com', status: 'confirmed', source: 'manual' },
        { id: 'none', developerId, kind: 'email', emailNorm: 'nobody@example.com', status: 'suggested', source: 'observed_in_commits' },
        { id: 'name', developerId, kind: 'git_name', gitName: 'The Octocat', status: 'suggested', source: 'observed_in_commits' },
      ])
      .run();
    // sha 1: observed in two repositories and walked: one SHA.
    observe('c1', 'r1', 1, { email: 'octocat@example.com', userId: '101', name: 'The Octocat' });
    observe('c1', 'r2', 1, { email: 'octocat@example.com', userId: '101', name: 'The Octocat' });
    seen('r1', 1, { email: 'octocat@example.com', userId: '101' });
    // sha 2: walked only (author-filtered out of observations).
    seen('r1', 2, { email: 'octocat@example.com', userId: '101' });
    // sha 3: same account id on another provider: not this alias's evidence.
    observe('c-other', 'r-other', 3, { userId: '101' });
    seen('r-other', 4, { userId: '101' });
    // sha 5: someone else.
    observe('c1', 'r1', 5, { email: 'hubot@example.com', userId: '202', name: 'Hubot' });

    const counts = aliasesRepo.evidenceCounts(handle.db);
    const account = aliasesRepo.list(handle.db).filter((a) => a.kind === 'provider_account');
    expect(account).toHaveLength(2);
    const byConn = new Map(account.map((a) => [a.connectionId, counts.get(a.id)]));
    expect(byConn.get(asConnectionId('c1'))).toBe(2);
    expect(byConn.get(asConnectionId('c-other'))).toBe(2);
    expect(counts.get('mail')).toBe(2);
    expect(counts.get('none')).toBe(0);
    expect(counts.get('name')).toBe(1);
  });
});
