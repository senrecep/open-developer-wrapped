import { DASHBOARD_KPI_ORDER, HEADLINE_KPIS } from '@odw/reports';
import { analyticsSettings, setupState } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeDashboard } from '../test-support/fake-dashboard.js';
import { FAKE_PROVIDER_ID } from '../test-support/fixtures/provider.js';
import { DATASET, seedCommit, seedConnection, seedContributionDay, seedDataset, seedRepo, seedSha, tempDatabase } from '../test-support/seed.js';
import { availableYears, buildParams, readDashboard, syncIssues } from './dashboard.js';
import { loadAnalyticsInput } from './load-input.js';
import { parseDashboardQuery } from './query.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');

let h: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  h = tempDatabase();
});
afterEach(() => h.dispose());

function read(qs = '', fake = createFakeDashboard()) {
  const result = readDashboard(h.db, new URLSearchParams(qs), { now: NOW, build: fake.build });
  return { result, fake, call: fake.calls.at(-1) };
}

describe('readDashboard with a recording builder', () => {
  it('passes the current year, the developer settings and the stored scope settings by default', () => {
    seedDataset(h);
    const { result, call } = read();
    expect(result.ok).toBe(true);
    expect(call?.params).toEqual({
      period: { kind: 'year', start: '2026-01-01', endExclusive: '2027-01-01' },
      timezone: 'UTC',
      weekStartsOn: 1,
      weekendDays: [6, 0],
      dateBasis: 'author',
      scope: 'all_branches',
      repoScopeOverrides: {},
      exclusionMode: 'sha_set',
      forkCredit: 'upstream',
      includeOrphaned: false,
      activeDayBasis: 'all_events',
      now: NOW.toISOString(),
    });
    expect(call?.input).toEqual(loadAnalyticsInput(h.db, { now: NOW }));
    expect(call?.ctx).toEqual({ syncIssues: [{ code: 'missing_parent', fullName: 'octocat/app', count: 1 }], availableYears: [2025, 2026] });
  });

  it('maps the query choices onto the analytics parameters', () => {
    seedDataset(h);
    const { call } = read('from=2025-03-01&to=2025-03-31&connections=conn-a,conn-z&basis=committer&activity=commits');
    expect(call?.params).toMatchObject({
      period: { kind: 'month', start: '2025-03-01', endExclusive: '2025-04-01' },
      connectionIds: ['conn-a', 'conn-z'],
      dateBasis: 'committer',
      activeDayBasis: 'commits_only',
    });
  });

  it('honours per-repository overrides unless an explicit branch scope is asked for', () => {
    seedDataset(h);
    analyticsSettings.setDefaultScope(h.db, 'default_branch');
    analyticsSettings.setRepoScopeOverride(h.db, DATASET.repos.lib, 'all_branches');
    analyticsSettings.setExclusionMode(h.db, 'this_copy_only');
    analyticsSettings.setForkCredit(h.db, 'both');

    for (const qs of ['', 'scope=per_repo']) {
      expect(read(qs).call?.params).toMatchObject({ scope: 'default_branch', repoScopeOverrides: { [DATASET.repos.lib]: 'all_branches' }, exclusionMode: 'this_copy_only', forkCredit: 'both' });
    }
    expect(read('scope=all_branches').call?.params).toMatchObject({ scope: 'all_branches', repoScopeOverrides: {} });
    expect(read('scope=default_branch').call?.params).toMatchObject({ scope: 'default_branch', repoScopeOverrides: {} });
  });

  it('defaults the period to the current year in the developer time zone', () => {
    seedDataset(h);
    setupState.complete(h.db, 'Pacific/Kiritimati');
    const fake = createFakeDashboard();
    readDashboard(h.db, new URLSearchParams(), { now: new Date('2026-12-31T11:00:00.000Z'), build: fake.build });
    expect(fake.calls[0]?.params.period.start).toBe('2027-01-01');
    expect(fake.calls[0]?.params.timezone).toBe('Pacific/Kiritimati');
  });

  it('rejects an invalid query without reading data or calling the builder', () => {
    seedDataset(h);
    const fake = createFakeDashboard();
    for (const qs of ['year=26', 'scope=mine', 'year=2026&year=2025', 'from=2026-01-01']) {
      expect(readDashboard(h.db, new URLSearchParams(qs), { now: NOW, build: fake.build })).toEqual({ ok: false, error: 'invalid_query' });
    }
    expect(fake.calls).toEqual([]);
  });

  it("forces state 'empty' when there is no connection, whatever the builder said", () => {
    const fake = createFakeDashboard();
    fake.state = 'ready';
    const { result } = read('', fake);
    expect(result.ok && result.view.state).toBe('empty');
    expect(fake.calls[0]?.ctx).toEqual({ syncIssues: [], availableYears: [] });
  });

  it("keeps the builder's state when a connection exists", () => {
    seedConnection(h, { id: 'conn-a', login: 'octocat', externalAccountId: '1' });
    const fake = createFakeDashboard();
    fake.state = 'empty';
    expect(read('', fake).result).toMatchObject({ ok: true, view: { state: 'empty' } });
    fake.state = 'ready';
    expect(read('', fake).result).toMatchObject({ ok: true, view: { state: 'ready' } });
  });
});

describe('readDashboard with the report builder', () => {
  it('returns the nine readings for the seeded dataset', () => {
    seedDataset(h);
    const result = readDashboard(h.db, new URLSearchParams('year=2026'), { now: NOW });
    if (!result.ok) throw new Error('expected a view');
    const { view } = result;
    expect(view.state).toBe('ready');
    expect(view.kpis.map((k) => k.id)).toEqual([...DASHBOARD_KPI_ORDER]);
    expect(view.kpis).toHaveLength(9);
    const values = Object.fromEntries(view.kpis.map((k) => [k.id, k.state.kind === 'value' ? k.state.value : k.state.kind]));
    expect(values).toEqual({ commits: 5, active_days: 9, current_streak: 'zero', longest_streak: 4, active_repos: 1, prs_opened: 2, prs_merged: 1, reviews_given: 1, lines_changed: 160 });
    expect(view.headline).toEqual([...HEADLINE_KPIS]);
    // The provider band partitions the counted commits, so it sums to the commits reading.
    expect(view.providerBand?.total).toBe(5);
    expect(view.monthly.state === 'ready' && view.monthly.data.points).toHaveLength(12);
    expect(view.header).toMatchObject({ availableYears: [2025, 2026], providers: [{ connectionId: 'conn-a', providerId: FAKE_PROVIDER_ID, selected: true }], lastSyncAt: '2026-12-01T06:00:00.000Z' });
    expect(view.syncIssues).toEqual([{ code: 'missing_parent', fullName: 'octocat/app', count: 1 }]);
  });

  it('reports 2025 as a lower bound because a repository with 2025 pushes was lost', () => {
    seedDataset(h);
    const result = readDashboard(h.db, new URLSearchParams('year=2025'), { now: NOW });
    // The lost repository was pushed in 2025, so that year can only be a lower bound.
    expect(result.ok && result.view.kpis.find((k) => k.id === 'commits')?.state).toEqual({ kind: 'partial', lowerBound: 2, display: '≥ 2', missingRepos: [{ fullName: 'octocat/gone', reason: 'access_lost' }] });
  });

  it("is 'empty' with nine readings when nothing is connected", () => {
    const result = readDashboard(h.db, new URLSearchParams(), { now: NOW });
    if (!result.ok) throw new Error('expected a view');
    expect(result.view.state).toBe('empty');
    expect(result.view.kpis).toHaveLength(9);
    expect(result.view.header.providers).toEqual([]);
  });
});

describe('availableYears and syncIssues', () => {
  it('assigns years in the developer time zone and includes contribution-calendar years', () => {
    const conn = seedConnection(h, { id: 'conn-a', login: 'octocat', externalAccountId: '1' });
    seedRepo(h.db, { id: 'r1', connectionId: conn, name: 'r1' });
    seedCommit(h.db, { connectionId: conn, repositoryId: 'r1', sha: seedSha(1), at: '2025-12-31T22:30:00.000Z' });
    seedCommit(h.db, { connectionId: conn, repositoryId: 'r1', sha: seedSha(2), at: '2023-01-01T00:30:00.000Z' });
    seedContributionDay(h.db, { connectionId: conn, date: '2021-05-05', count: 2 });
    expect(availableYears(h.db, 'UTC')).toEqual([2021, 2023, 2025]);
    expect(availableYears(h.db, 'Europe/Istanbul')).toEqual([2021, 2023, 2026]);
    expect(availableYears(h.db, 'America/Los_Angeles')).toEqual([2021, 2022, 2025]);
  });

  it('lists unresolved issues only', () => {
    seedDataset(h);
    h.sqlite.prepare("UPDATE sync_issue SET resolved_at = '2026-12-02T00:00:00.000Z'").run();
    expect(syncIssues(h.db)).toEqual([]);
  });

  it('buildParams copies the weekend days instead of sharing the input array', () => {
    seedDataset(h);
    const input = loadAnalyticsInput(h.db, { now: NOW });
    const parsed = parseDashboardQuery(new URLSearchParams(), { timezone: 'UTC', now: NOW.toISOString() as never });
    if (!parsed.ok) throw new Error('parse');
    const params = buildParams(parsed.query, input, analyticsSettings.get(h.db), NOW.toISOString() as never);
    expect(params.weekendDays).toEqual(input.developer.weekendDays);
    expect(params.weekendDays).not.toBe(input.developer.weekendDays);
  });
});
