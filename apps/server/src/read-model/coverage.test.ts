import type { CheckpointRecord, RepoCommitsJobState } from '@odw/db';
import type { InstantUtc } from '@odw/domain';
import { describe, expect, it } from 'vitest';
import { deriveCoverageCells, MAX_COVERAGE_MONTHS, type CoverageRepository, type CoverageSources } from './coverage.js';

const NOW = '2026-12-05T12:00:00.000Z' as InstantUtc;

function repo(o: Partial<CoverageRepository> = {}): CoverageRepository {
  return { id: 'r1', connectionId: 'conn-a', canonicalRepositoryId: o.id ?? 'r1', fullName: 'octocat/app', accessState: 'accessible', pushedAt: null, ...o };
}

function checkpoint(o: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: 'cp-r1',
    connectionId: 'conn-a',
    repositoryId: 'r1',
    stream: 'commits',
    cursor: null,
    queryHash: 'q',
    authorFilterHash: null,
    highWatermark: null,
    maxObservedDate: null,
    lastTipSha: null,
    rangeStart: '2026-06-01T00:00:00.000Z',
    lastCompletedAt: '2026-12-01T00:00:00.000Z',
    lastReconciledAt: null,
    status: 'idle',
    walkMode: null,
    restartCount: 0,
    incompleteRuns: 0,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...o,
  };
}

function job(o: Partial<RepoCommitsJobState> = {}): RepoCommitsJobState {
  return { repositoryId: 'r1', state: 'succeeded', lastErrorCode: null, ...o };
}

function cells(o: {
  repositories?: CoverageRepository[];
  checkpoints?: CheckpointRecord[];
  latestJobs?: RepoCommitsJobState[];
  timezone?: string;
  now?: InstantUtc;
  openIssues?: CoverageSources['openIssues'];
  filteredRepositoryIds?: string[];
}) {
  return deriveCoverageCells({
    repositories: o.repositories ?? [repo()],
    checkpoints: o.checkpoints ?? [],
    latestJobs: o.latestJobs ?? [],
    timezone: o.timezone ?? 'UTC',
    now: o.now ?? NOW,
    ...(o.openIssues !== undefined ? { openIssues: o.openIssues } : {}),
    ...(o.filteredRepositoryIds !== undefined ? { filteredRepositoryIds: o.filteredRepositoryIds } : {}),
  });
}

const months = (list: ReturnType<typeof cells>) => list.map((c) => c.month);
const statuses = (list: ReturnType<typeof cells>) => [...new Set(list.map((c) => c.status))];

describe('deriveCoverageCells', () => {
  it('covers the default window (January of the previous year) as not_synced before the first walk', () => {
    const list = cells({});
    expect(list).toHaveLength(24);
    expect(list[0]?.month).toBe('2025-01');
    expect(list.at(-1)?.month).toBe('2026-12');
    expect(statuses(list)).toEqual(['not_synced']);
    expect(list.every((c) => c.reason === undefined && c.pushedInMonth === false)).toBe(true);
  });

  type Row = { name: string; cp?: Partial<CheckpointRecord> | null; job?: Partial<RepoCommitsJobState>; access?: string; status: string; reason?: string };
  const table: Row[] = [
    { name: 'idle checkpoint with a completed walk', cp: {}, status: 'synced' },
    { name: 'idle checkpoint that never completed', cp: { lastCompletedAt: null }, status: 'not_synced' },
    { name: 'walk in progress', cp: { status: 'in_progress' }, status: 'not_synced' },
    { name: 'partial checkpoint (the walk stopped short)', cp: { status: 'partial' }, status: 'partial', reason: 'partial_sync' },
    { name: 'failed checkpoint, error code from the job', cp: { status: 'failed' }, job: { state: 'retry_wait', lastErrorCode: 'rate_limited' }, status: 'failed', reason: 'rate_limited' },
    { name: 'failed job without a code', cp: {}, job: { state: 'failed' }, status: 'failed', reason: 'failed' },
    { name: 'job blocked on auth', cp: {}, job: { state: 'blocked_auth', lastErrorCode: 'auth_revoked' }, status: 'failed', reason: 'auth_revoked' },
    { name: 'a running job does not fail a synced repository', cp: {}, job: { state: 'running' }, status: 'synced' },
    { name: 'lost access wins over everything', cp: {}, access: 'lost', status: 'failed', reason: 'access_lost' },
  ];

  it.each(table)('$name → $status', (row) => {
    const list = cells({
      repositories: [repo({ accessState: row.access ?? 'accessible' })],
      checkpoints: row.cp === undefined || row.cp === null ? [] : [checkpoint(row.cp)],
      latestJobs: row.job === undefined ? [] : [job(row.job)],
    });
    const inRange = list.filter((c) => c.month >= '2026-06');
    expect(statuses(inRange)).toEqual([row.status]);
    expect([...new Set(inRange.map((c) => c.reason))]).toEqual([row.reason]);
  });

  describe('a lost repository with a copy on another connection', () => {
    const lost = repo({ canonicalRepositoryId: 'canon', accessState: 'lost' });
    const copy = (id: string, o: Partial<CoverageRepository> = {}) => repo({ id, connectionId: 'conn-b', canonicalRepositoryId: 'canon', ...o });
    const walk = (repositoryId: string, o: Partial<CheckpointRecord> = {}) => checkpoint({ id: `cp-${repositoryId}`, connectionId: 'conn-b', repositoryId, ...o });
    const lostCells = (repositories: CoverageRepository[], checkpoints: CheckpointRecord[], openIssues: CoverageSources['openIssues'] = []) =>
      cells({ repositories, checkpoints: [checkpoint(), ...checkpoints], openIssues }).filter((c) => c.repositoryId === 'r1');

    it('follows the copy that is still read', () => {
      expect(statuses(lostCells([lost, copy('r2')], [walk('r2')]))).toEqual(['synced']);
      expect(statuses(lostCells([lost, copy('r2')], [walk('r2')], [{ repositoryId: 'r2', code: 'heuristic_stop' }]))).toEqual(['partial']);
      expect(statuses(lostCells([lost, copy('r2')], [walk('r2', { status: 'failed' })]))).toEqual(['failed']);
    });

    it('prefers a synced copy over a failed one, in either order', () => {
      const walks = [walk('r2'), walk('r3', { status: 'failed' })];
      expect(statuses(lostCells([lost, copy('r2'), copy('r3')], walks))).toEqual(['synced']);
      expect(statuses(lostCells([lost, copy('r3'), copy('r2')], walks))).toEqual(['synced']);
    });

    it('stays failed when the other copy is lost too or is another repository', () => {
      expect(statuses(lostCells([lost, copy('r2', { accessState: 'lost' })], [walk('r2')]))).toEqual(['failed']);
      expect(statuses(lostCells([lost, copy('r2', { canonicalRepositoryId: 'other' })], [walk('r2')]))).toEqual(['failed']);
    });
  });

  it('starts at the checkpoint range start and marks a push month', () => {
    const list = cells({ repositories: [repo({ pushedAt: '2026-09-14T08:00:00.000Z' })], checkpoints: [checkpoint()] });
    expect(months(list)).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(list.filter((c) => c.pushedInMonth).map((c) => c.month)).toEqual(['2026-09']);
  });

  it('reaches back to an earlier push as not_synced months before the walk range', () => {
    const list = cells({ repositories: [repo({ pushedAt: '2026-03-02T00:00:00.000Z' })], checkpoints: [checkpoint()] });
    expect(list[0]).toMatchObject({ month: '2026-03', status: 'not_synced', pushedInMonth: true });
    expect(list.filter((c) => c.month < '2026-06').every((c) => c.status === 'not_synced')).toBe(true);
    expect(list.filter((c) => c.month >= '2026-06').every((c) => c.status === 'synced')).toBe(true);
  });

  it('marks every month failed (with the reason) when the repository failed, even before the range start', () => {
    const list = cells({ repositories: [repo({ pushedAt: '2026-03-02T00:00:00.000Z' })], checkpoints: [checkpoint({ status: 'failed' })], latestJobs: [job({ state: 'failed', lastErrorCode: 'server_error' })] });
    expect(statuses(list)).toEqual(['failed']);
    expect(list.every((c) => c.reason === 'server_error')).toBe(true);
  });

  it('keeps the oldest range start when a repository has several checkpoints', () => {
    const list = cells({ checkpoints: [checkpoint({ id: 'a' }), checkpoint({ id: 'b', connectionId: 'conn-b', rangeStart: '2026-02-01T00:00:00.000Z' })] });
    expect(list[0]?.month).toBe('2026-02');
  });

  it('ignores connection-level checkpoints and jobs of other repositories', () => {
    const list = cells({ checkpoints: [checkpoint({ repositoryId: null })], latestJobs: [job({ repositoryId: 'r2', state: 'failed' })] });
    expect(list[0]?.month).toBe('2025-01');
    expect(statuses(list)).toEqual(['not_synced']);
  });

  it('gives deleted repositories no cells and keeps the repository order', () => {
    const list = cells({ repositories: [repo({ id: 'b', fullName: 'octocat/b' }), repo({ id: 'gone', accessState: 'deleted' }), repo({ id: 'a', fullName: 'octocat/a' })] });
    expect([...new Set(list.map((c) => c.repositoryId))]).toEqual(['b', 'a']);
  });

  it('uses civil months in the developer time zone', () => {
    // 2026-12-31T22:00Z is already January 2027 in Istanbul (UTC+3).
    const now = '2026-12-31T22:00:00.000Z' as InstantUtc;
    expect(cells({ now }).at(-1)?.month).toBe('2026-12');
    const tz = cells({ now, timezone: 'Europe/Istanbul' });
    expect(tz[0]?.month).toBe('2026-01');
    expect(tz.at(-1)?.month).toBe('2027-01');
    const pushed = cells({ now, timezone: 'Europe/Istanbul', repositories: [repo({ pushedAt: '2026-11-30T22:30:00.000Z' })] });
    expect(pushed.filter((c) => c.pushedInMonth).map((c) => c.month)).toEqual(['2026-12']);
  });

  it('clamps a range start in the future to the current month and caps very old ranges', () => {
    expect(months(cells({ checkpoints: [checkpoint({ rangeStart: '2030-01-01T00:00:00.000Z' })] }))).toEqual(['2026-12']);
    const old = cells({ checkpoints: [checkpoint({ rangeStart: '1900-01-01T00:00:00.000Z' })] });
    expect(old).toHaveLength(MAX_COVERAGE_MONTHS);
    expect(old.at(-1)?.month).toBe('2026-12');
  });

  it('falls back to the default window when the stored range start or push date is malformed', () => {
    const list = cells({ repositories: [repo({ pushedAt: 'last week' })], checkpoints: [checkpoint({ rangeStart: 'garbage' })] });
    expect(list[0]?.month).toBe('2025-01');
    expect(list.some((c) => c.pushedInMonth)).toBe(false);
  });
});

describe('deriveCoverageCells: P8 heuristic stop and filtered mode', () => {
  const pushedEarly = repo({ pushedAt: '2026-03-02T00:00:00.000Z' });

  it('an open heuristic_stop makes the cells from the range start onward partial, never synced', () => {
    const list = cells({ repositories: [pushedEarly], checkpoints: [checkpoint()], openIssues: [{ repositoryId: 'r1', code: 'heuristic_stop' }] });
    const inRange = list.filter((c) => c.month >= '2026-06');
    expect(inRange).toHaveLength(7);
    expect(inRange.every((c) => c.status === 'partial' && c.reason === 'heuristic_stop')).toBe(true);
    // Months before the walk range stay not_synced (the walk was never asked to cover them).
    const before = list.filter((c) => c.month < '2026-06');
    expect(before.every((c) => c.status === 'not_synced' && c.reason === undefined)).toBe(true);
    expect(list.some((c) => c.status === 'synced')).toBe(false);
  });

  it('a heuristic stop on a walk that has not completed yet is still partial', () => {
    const list = cells({ checkpoints: [checkpoint({ status: 'in_progress', lastCompletedAt: null })], openIssues: [{ repositoryId: 'r1', code: 'heuristic_stop' }] });
    expect(statuses(list.filter((c) => c.month >= '2026-06'))).toEqual(['partial']);
  });

  it('a failed repository stays failed with its own reason despite a heuristic stop', () => {
    const list = cells({ checkpoints: [checkpoint({ status: 'failed' })], latestJobs: [job({ state: 'failed', lastErrorCode: 'server_error' })], openIssues: [{ repositoryId: 'r1', code: 'heuristic_stop' }] });
    expect(statuses(list)).toEqual(['failed']);
    expect(list.every((c) => c.reason === 'server_error')).toBe(true);
  });

  it('issues of other repositories and other codes change nothing', () => {
    const base = cells({ checkpoints: [checkpoint()] });
    const other = cells({
      checkpoints: [checkpoint()],
      openIssues: [
        { repositoryId: 'r2', code: 'heuristic_stop' },
        { repositoryId: 'r2', code: 'filtered_mode' },
        { repositoryId: 'r1', code: 'rate_limited' },
      ],
      filteredRepositoryIds: ['r2'],
    });
    expect(other).toEqual(base);
    expect(base.every((c) => c.caveat === undefined)).toBe(true);
  });

  it('an open filtered_mode issue adds the filtered_mode caveat to every cell without changing the status', () => {
    const list = cells({ repositories: [pushedEarly], checkpoints: [checkpoint()], openIssues: [{ repositoryId: 'r1', code: 'filtered_mode' }] });
    expect(list.every((c) => c.caveat === 'filtered_mode')).toBe(true);
    expect(list.filter((c) => c.month >= '2026-06').every((c) => c.status === 'synced' && c.reason === undefined)).toBe(true);
    expect(list.filter((c) => c.month < '2026-06').every((c) => c.status === 'not_synced')).toBe(true);
  });

  it('a filtered commit checkpoint carries the same caveat; both issues together give partial cells with the caveat', () => {
    expect(cells({ checkpoints: [checkpoint()], filteredRepositoryIds: ['r1'] }).every((c) => c.caveat === 'filtered_mode' && c.status === 'synced')).toBe(true);
    const both = cells({ checkpoints: [checkpoint()], openIssues: [{ repositoryId: 'r1', code: 'heuristic_stop' }, { repositoryId: 'r1', code: 'filtered_mode' }] });
    expect(both.every((c) => c.status === 'partial' && c.reason === 'heuristic_stop' && c.caveat === 'filtered_mode')).toBe(true);
  });
});
