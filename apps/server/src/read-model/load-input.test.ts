import { readModel, setupState } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_PROVIDER_ID } from '../test-support/fixtures/provider.js';
import { DATASET, OUTSIDE_PARENT, seedCommit, seedConnection, seedDataset, seedManualAttribution, seedRepo, seedSha, tempDatabase } from '../test-support/seed.js';
import { analyticsInputFromRows, loadAnalyticsInput } from './load-input.js';
import { patchRepo } from './repos.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');

let h: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  h = tempDatabase();
});
afterEach(() => h.dispose());

describe('loadAnalyticsInput', () => {
  it('maps an empty database to an empty input with a placeholder developer', () => {
    const input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.developer).toEqual({ id: 'primary', displayName: '', timezone: 'UTC', weekStartsOn: 1, weekendDays: [6, 0] });
    for (const key of ['aliases', 'observations', 'manualAttributions', 'repoShas', 'pullRequests', 'reviews', 'reviewComments', 'languages', 'calendar', 'repositories', 'groups', 'connections', 'coverage', 'excludedRepositoryIds'] as const) {
      expect(input[key], key).toEqual([]);
    }
    expect(input.capabilities).toEqual({});
  });

  it('maps the seeded dataset to the expected analytics input', () => {
    const d = seedDataset(h);
    const input = loadAnalyticsInput(h.db, { now: NOW });

    expect(input.developer.timezone).toBe('UTC');
    expect(input.aliases.map((a) => [a.alias.kind, a.status, a.source])).toEqual([
      ['provider_account', 'confirmed', 'connected_account'],
      ['email', 'confirmed', 'manual'],
    ]);
    expect(input.aliases[0]?.alias).toEqual({ kind: 'provider_account', provider: FAKE_PROVIDER_ID, instanceBaseUrl: 'https://api.example.test', externalUserId: d.externalAccountId, username: d.login });

    expect(input.connections).toEqual([{ connectionId: d.connectionId, providerId: FAKE_PROVIDER_ID, providerPriority: 0, lastSuccessfulSyncAt: '2026-12-01T06:00:00.000Z', status: 'active' }]);
    expect(Object.keys(input.capabilities)).toEqual([d.connectionId]);

    // 5 own 2026 + 2 own 2025 + 1 other author + 1 merge in lib.
    expect(input.observations).toHaveLength(9);
    const first = input.observations.find((o) => o.sha === d.ownShas2026[0]);
    expect(first).toMatchObject({
      connectionId: d.connectionId,
      repositoryId: d.repos.app,
      author: { provider: FAKE_PROVIDER_ID, instanceBaseUrl: 'https://api.example.test', externalUserId: d.externalAccountId },
      authorDate: { status: 'available', value: '2026-01-05T10:00:00.000Z' },
      parentShas: [OUTSIDE_PARENT],
      message: { mode: 'not_collected' },
      stats: { additions: { status: 'available', value: 10 }, deletions: { status: 'available', value: 0 }, changedFiles: { status: 'not_collected' } },
    });
    expect(input.observations.find((o) => o.sha === d.ownShas2026[1])?.author.email).toBe(d.email);
    expect(input.observations.find((o) => o.sha === seedSha(21))?.parentShas).toHaveLength(2);

    expect(input.repoShas).toHaveLength(9);
    expect(input.repositories.map((r) => [r.id, r.fullName, r.accessState])).toEqual([
      [d.repos.app, 'octocat/app', 'accessible'],
      [d.repos.gone, 'octocat/gone', 'lost'],
      [d.repos.lib, 'octocat/lib', 'accessible'],
    ]);
    expect(input.repositories.every((r) => r.description.status === 'not_collected')).toBe(true);

    expect(input.pullRequests.map((p) => [p.number, p.state])).toEqual([
      [1, 'merged'],
      [2, 'open'],
      [3, 'open'],
    ]);
    expect(input.pullRequests.every((p) => p.title.mode === 'not_collected')).toBe(true);
    expect(input.reviews).toHaveLength(1);
    expect(input.languages.map((l) => [l.language, l.value])).toEqual([
      ['CSS', 1000],
      ['TypeScript', 9000],
    ]);
    expect(input.calendar).toEqual([expect.objectContaining({ connectionId: d.connectionId, date: '2026-03-10', count: 4 })]);
    expect(input.excludedRepositoryIds).toEqual([]);

    // Coverage: 2025-01 .. 2026-12 for each repository (24 months × 3).
    expect(input.coverage).toHaveLength(72);
    const cell = (repo: string, month: string) => input.coverage.find((c) => c.repositoryId === repo && c.month === month);
    expect(cell(d.repos.app, '2026-11')).toEqual({ repositoryId: d.repos.app, connectionId: d.connectionId, fullName: 'octocat/app', month: '2026-11', status: 'synced', pushedInMonth: true });
    expect(cell(d.repos.gone, '2025-03')).toMatchObject({ status: 'failed', reason: 'access_lost', pushedInMonth: true });
  });

  it('never carries commit messages, pull request titles or repository descriptions, even when stored', () => {
    const d = seedDataset(h);
    const secret = 'confidential roadmap text';
    h.sqlite.prepare("UPDATE commit_observation SET message_mode = 'stored', message_text = ?").run(secret);
    h.sqlite.prepare("UPDATE pull_request SET title_mode = 'stored', title_text = ?").run(secret);
    h.sqlite.prepare("UPDATE canonical_repository SET description_status = 'available', description = ?").run(secret);
    const input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.observations.length).toBeGreaterThan(0);
    expect(JSON.stringify(input)).not.toContain(secret);
    expect(input.observations.find((o) => o.sha === d.ownShas2026[0])?.message).toEqual({ mode: 'not_collected' });
  });

  it('lists excluded repositories and resolves the time zone from the developer, then setup, then UTC', () => {
    const d = seedDataset(h);
    patchRepo(h.db, d.repos.lib, { excluded: true });
    setupState.complete(h.db, 'Europe/Istanbul');
    let input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.excludedRepositoryIds).toEqual([d.repos.lib]);
    expect(input.developer.timezone).toBe('Europe/Istanbul');

    h.sqlite.prepare("UPDATE developer SET timezone = 'America/Sao_Paulo', week_starts_on = 0, weekend_days_json = '[5,6]'").run();
    input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.developer).toMatchObject({ timezone: 'America/Sao_Paulo', weekStartsOn: 0, weekendDays: [5, 6] });

    h.sqlite.prepare("UPDATE developer SET timezone = 'Not/AZone', weekend_days_json = 'oops'").run();
    input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.developer).toMatchObject({ timezone: 'Europe/Istanbul', weekendDays: [6, 0] });
  });

  it('keeps walk rows only for SHAs with an observation or a manual attribution', () => {
    const conn = seedConnection(h, { id: 'conn-a', login: 'octocat', externalAccountId: '1' });
    seedRepo(h.db, { id: 'r1', connectionId: conn, name: 'r1' });
    seedCommit(h.db, { connectionId: conn, repositoryId: 'r1', sha: seedSha(1), at: '2026-02-01T00:00:00.000Z', authorUserId: '1' });
    // Walked but never observed (a foreign commit the filtered walk only saw as a parent).
    h.sqlite
      .prepare("INSERT INTO repo_seen_sha (repository_id, sha, parents_json) VALUES ('r1', ?, '[]'), ('r1', ?, '[]')")
      .run(seedSha(2), seedSha(3));
    seedManualAttribution(h.db, seedSha(3));
    const input = loadAnalyticsInput(h.db, { now: NOW });
    expect(input.repoShas.map((r) => r.sha)).toEqual([seedSha(1), seedSha(3)]);
    expect(input.manualAttributions).toEqual([expect.objectContaining({ sha: seedSha(3), attributionPath: 'manual' })]);
  });

  it('skips rows that do not fit the domain shape instead of failing the whole read', () => {
    const d = seedDataset(h);
    const rows = readModel.analyticsRows(h.db);
    const tampered: typeof rows = {
      ...rows,
      aliases: rows.aliases.map((a, i) => (i === 0 ? { ...a, status: 'unknown' } : a)),
      observations: rows.observations.map((o) => {
        if (o.sha === d.ownShas2026[0]) return { ...o, parentShasJson: 'not json' };
        if (o.sha === d.ownShas2026[1]) return { ...o, providerDate: 'yesterday' };
        if (o.sha === d.ownShas2026[2]) return { ...o, connectionId: 'conn-unknown' };
        if (o.sha === d.ownShas2026[3]) return { ...o, sha: 'XYZ' };
        return o;
      }),
    };
    const input = analyticsInputFromRows(tampered, null, NOW.toISOString() as never);
    expect(input.aliases.map((a) => a.alias.kind)).toEqual(['email']);
    expect(input.observations).toHaveLength(5);
    expect(input.observations.map((o) => o.sha)).not.toContain(d.ownShas2026[0]);
    expect(input.observations.map((o) => o.sha)).toContain(d.ownShas2026[4]);
  });

  it('maps a hand-built row snapshot the same way as the database read', () => {
    seedDataset(h);
    const rows = readModel.analyticsRows(h.db);
    const fromRows = analyticsInputFromRows(rows, null, NOW.toISOString() as never);
    expect(fromRows).toEqual(loadAnalyticsInput(h.db, { now: NOW }));
  });

  it('runs coverage months through the month of `now`', () => {
    seedDataset(h);
    const months = (now: Date) => [...new Set(loadAnalyticsInput(h.db, { now }).coverage.map((c) => c.month))];
    expect(months(NOW).at(-1)).toBe('2026-12');
    expect(months(new Date('2027-02-10T00:00:00.000Z')).at(-1)).toBe('2027-02');
    expect(DATASET.repos.app).toBe('repo-app');
  });
});
