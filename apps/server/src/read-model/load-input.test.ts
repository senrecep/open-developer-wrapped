import { readModel, setupState } from '@odw/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_PROVIDER_ID } from '../test-support/fixtures/provider.js';
import { DATASET, OUTSIDE_PARENT, seedCommit, seedConnection, seedDataset, seedIssue, seedManualAttribution, seedRepo, seedSha, seedSync, tempDatabase } from '../test-support/seed.js';
import { computeAnalytics } from '@odw/analytics';
import { yearParams } from '@odw/analytics/test-support';
import { commit, createHarness, repo as syncRepo, sha as syncSha } from '@odw/sync/test-support';
import { parseCoAuthors, toCoAuthorRow } from './to-domain.js';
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
    for (const key of ['aliases', 'observations', 'manualAttributions', 'repoShas', 'pullRequests', 'reviews', 'reviewComments', 'languages', 'calendar', 'repositories', 'groups', 'connections', 'coverage', 'excludedRepositoryIds', 'coAuthorRows', 'filteredRepositoryIds'] as const) {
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

    expect(input.connections).toEqual([{ connectionId: d.connectionId, providerId: FAKE_PROVIDER_ID, providerPriority: 0, lastSuccessfulSyncAt: '2026-12-01T06:00:00.000Z', status: 'active', accountKey: expect.any(String) }]);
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

describe('co-author rows and coverage issues (P8)', () => {
  const insertSeen = (repositoryId: string, sha: string, o: { parents?: string[]; coAuthors?: string | null; reachable?: boolean; authorEmail?: string | null; at?: string; providerDate?: string | null } = {}) =>
    h.sqlite
      .prepare(
        'INSERT INTO repo_seen_sha (repository_id, sha, parents_json, author_email_norm, author_date, committer_date, provider_date, reachable, on_default_branch, co_authors_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
      )
      .run(
        repositoryId,
        sha,
        JSON.stringify(o.parents ?? [OUTSIDE_PARENT]),
        o.authorEmail === undefined ? 'pair@example.com' : o.authorEmail,
        o.at ?? '2026-03-05T10:00:00.000Z',
        o.at ?? '2026-03-05T10:00:00.000Z',
        o.providerDate ?? null,
        o.reachable === false ? 0 : 1,
        o.coAuthors === undefined ? null : o.coAuthors,
      );

  it('maps the seen-graph co-author rows (reachable, non-merge) and the coAuthored count follows them', () => {
    const conn = seedConnection(h, { id: 'conn-a', login: 'octocat', externalAccountId: '1' });
    seedRepo(h.db, { id: 'r1', connectionId: conn, name: 'r1' });
    seedCommit(h.db, { connectionId: conn, repositoryId: 'r1', sha: seedSha(1), at: '2026-02-01T00:00:00.000Z', authorUserId: '1' });
    seedSync(h.db, { connectionId: conn, repositoryId: 'r1', finishedAt: '2026-12-01T00:00:00.000Z', rangeStart: '2026-01-01T00:00:00.000Z' });
    insertSeen('r1', seedSha(101), { coAuthors: JSON.stringify([{ e: 'pair@example.com', u: null }, { e: null, u: '1' }]) });
    insertSeen('r1', seedSha(102), { coAuthors: '[]' });
    insertSeen('r1', seedSha(103), { coAuthors: null });
    insertSeen('r1', seedSha(104), { coAuthors: JSON.stringify([{ e: null, u: '1' }]), parents: [OUTSIDE_PARENT, seedSha(102)] });
    insertSeen('r1', seedSha(105), { coAuthors: JSON.stringify([{ e: null, u: '1' }]), reachable: false });
    const input = loadAnalyticsInput(h.db, { now: NOW });
    const bySha = new Map<string, NonNullable<typeof input.coAuthorRows>[number]>((input.coAuthorRows ?? []).map((r) => [r.sha, r]));
    // The own commit's seen row is loaded too (the analytics skip own commits); the merge and the unreachable row are not.
    expect([...bySha.keys()].sort()).toEqual([seedSha(1), seedSha(101), seedSha(102), seedSha(103)].sort());
    expect(bySha.get(seedSha(101))).toEqual({
      repositoryId: 'r1',
      connectionId: conn,
      sha: seedSha(101),
      at: '2026-03-05T10:00:00.000Z',
      coAuthors: [
        { email: 'pair@example.com', externalUserId: null },
        { email: null, externalUserId: '1' },
      ],
      authorAt: '2026-03-05T10:00:00.000Z',
      committerAt: '2026-03-05T10:00:00.000Z',
      onDefaultBranch: true,
      authorEmailNorm: 'pair@example.com',
      authorUserId: null,
    });
    expect(bySha.get(seedSha(102))?.coAuthors).toEqual([]);
    expect(bySha.get(seedSha(103))?.coAuthors).toBeNull();
    const r = computeAnalytics(input, yearParams(2026, NOW.toISOString()));
    // 101 names the connected account as a co-author; r1 has an unparsed in-period row (103), so coverage is 0 / 1.
    expect(r.coAuthored).toEqual({ status: 'available', value: { value: 1, coverage: { available: 0, total: 1 } } });
    const ownOnly = { ...input, coAuthorRows: (input.coAuthorRows ?? []).filter((x) => x.sha !== seedSha(103)) };
    expect(computeAnalytics(ownOnly, yearParams(2026, NOW.toISOString())).coAuthored).toEqual({ status: 'available', value: { value: 1, coverage: { available: 1, total: 1 } } });
    expect(computeAnalytics(input, yearParams(2026, NOW.toISOString())).commits.total).toEqual(computeAnalytics({ ...input, coAuthorRows: [] }, yearParams(2026, NOW.toISOString())).commits.total);
  });

  it('parseCoAuthors: NULL and malformed JSON are not parsed; empty entries are dropped; numeric ids become strings', () => {
    expect(parseCoAuthors(null)).toBeNull();
    expect(parseCoAuthors('not json')).toBeNull();
    expect(parseCoAuthors('{"e":"a@example.com"}')).toBeNull();
    expect(parseCoAuthors('[1]')).toBeNull();
    expect(parseCoAuthors('[]')).toEqual([]);
    expect(parseCoAuthors('[{"e":"  ","u":""},{"e":"a@example.com"},{"u":42}]')).toEqual([
      { email: 'a@example.com', externalUserId: null },
      { email: null, externalUserId: '42' },
    ]);
  });

  it('toCoAuthorRow: the provider date wins, then committer, then author; no date or a bad SHA drops the row', () => {
    const base = { repositoryId: 'r1', connectionId: 'conn-a', sha: seedSha(7), authorDate: '2026-01-01T00:00:00.000Z', committerDate: '2026-01-02T00:00:00.000Z', providerDate: null, providerDateKind: null, authorUserId: null, authorEmailNorm: null, onDefaultBranch: false, coAuthorsJson: '[]' };
    expect(toCoAuthorRow(base)?.at).toBe('2026-01-02T00:00:00.000Z');
    expect(toCoAuthorRow({ ...base, providerDate: '2026-01-03T00:00:00.000Z' })?.at).toBe('2026-01-03T00:00:00.000Z');
    expect(toCoAuthorRow({ ...base, committerDate: null })?.at).toBe('2026-01-01T00:00:00.000Z');
    expect(toCoAuthorRow({ ...base, committerDate: null, authorDate: 'soon' })).toBeUndefined();
    expect(toCoAuthorRow({ ...base, sha: 'XYZ' })).toBeUndefined();
    expect(toCoAuthorRow(base)?.onDefaultBranch).toBe(false);
  });

  it('passes open heuristic_stop / filtered_mode issues and filtered checkpoints to the coverage cells', () => {
    const conn = seedConnection(h, { id: 'conn-a', login: 'octocat', externalAccountId: '1' });
    for (const id of ['r1', 'r2', 'r3', 'r4']) {
      seedRepo(h.db, { id, connectionId: conn, name: id });
      seedSync(h.db, { connectionId: conn, repositoryId: id, finishedAt: '2026-12-01T00:00:00.000Z', rangeStart: '2026-06-01T00:00:00.000Z', ...(id === 'r3' ? { authorFilterHash: 'f' } : {}) });
    }
    seedIssue(h.db, { id: 'i1', connectionId: conn, repositoryId: 'r1', code: 'heuristic_stop', at: '2026-12-01T00:00:00.000Z' });
    seedIssue(h.db, { id: 'i2', connectionId: conn, repositoryId: 'r2', code: 'filtered_mode', at: '2026-12-01T00:00:00.000Z' });
    seedIssue(h.db, { id: 'i3', connectionId: conn, repositoryId: 'r4', code: 'heuristic_stop', at: '2026-11-01T00:00:00.000Z', resolvedAt: '2026-11-02T00:00:00.000Z' });
    const input = loadAnalyticsInput(h.db, { now: NOW });
    const of = (repo: string) => input.coverage.filter((c) => c.repositoryId === repo && c.month >= '2026-06');
    expect(of('r1').every((c) => c.status === 'partial' && c.reason === 'heuristic_stop' && c.caveat === undefined)).toBe(true);
    expect(of('r2').every((c) => c.status === 'synced' && c.caveat === 'filtered_mode')).toBe(true);
    expect(of('r3').every((c) => c.status === 'synced' && c.caveat === 'filtered_mode')).toBe(true);
    // A resolved issue changes nothing.
    expect(of('r4').every((c) => c.status === 'synced' && c.caveat === undefined)).toBe(true);
    expect(input.filteredRepositoryIds).toEqual(['r3']);
  });

  it('a cut-short branch listing gives partial cells, never synced ones (§10.9)', async () => {
    // main (tip 2) is listed; zfeat (commits 3 and 4) is not, because the branch listing comes back partial.
    const s = createHarness({
      repos: [syncRepo(1)],
      graphs: new Map([
        [
          'r1',
          {
            branches: [
              { name: 'main', tipSha: syncSha(2) },
              { name: 'zfeat', tipSha: syncSha(4) },
            ],
            commits: [commit(1, [], 'ext-k1'), commit(2, [1], 'ext-k1'), commit(3, [1], 'ext-k1'), commit(4, [3], 'ext-k1')],
          },
        ],
      ]),
      partialBranches: new Set(['r1']),
    });
    try {
      s.addConnection('k1');
      s.engine.start();
      s.engine.requestSync('k1', 'manual');
      await s.engine.settled();
      expect(s.handle.sqlite.prepare("SELECT state FROM sync_job WHERE type = 'repo.commits'").get()).toEqual({ state: 'partial' });
      const now = new Date(s.clock.now().getTime() + 86_400_000);
      const walked = loadAnalyticsInput(s.db, { now }).coverage.filter((c) => c.status !== 'not_synced');
      expect(walked.length).toBeGreaterThan(0);
      expect(walked.every((c) => c.status === 'partial' && c.reason === 'partial_sync')).toBe(true);
    } finally {
      await s.engine.stop();
      s.close();
    }
  });

  it('a real capped walk (§9.5 cost cap) gives partial cells, and the completing run makes them synced', async () => {
    // A 10-commit linear history served two commits per page under a 2-page cap: the first run stops early (open
    // heuristic_stop, commits checkpoint idle, job and run 'partial'), the third run completes and resolves it.
    const s = createHarness({
      repos: [syncRepo(1)],
      capabilities: { semantics: { branchExclude: true, walkCostCap: { defaultMaxPages: 2 } } },
      commitQueries: [],
      graphs: new Map([['r1', { branches: [{ name: 'main', tipSha: syncSha(10) }], commits: Array.from({ length: 10 }, (_, i) => commit(i + 1, i === 0 ? [] : [i], 'ext-k1')) }]]),
    });
    try {
      s.addConnection('k1');
      const run = async (): Promise<void> => {
        s.engine.start();
        s.engine.requestSync('k1', 'manual');
        await s.engine.settled();
      };
      const now = new Date(s.clock.now().getTime() + 86_400_000);
      // The only repository (its local id is generated by discovery).
      const cellsOf = () => loadAnalyticsInput(s.db, { now }).coverage;
      await run();
      // The exact stored state the stop leaves: a 'partial', completed commits checkpoint and a 'partial' job.
      expect(s.handle.sqlite.prepare("SELECT status, last_completed_at IS NOT NULL AS done FROM sync_checkpoint WHERE stream = 'commits'").get()).toEqual({ status: 'partial', done: 1 });
      expect(s.handle.sqlite.prepare("SELECT state FROM sync_job WHERE type = 'repo.commits'").get()).toEqual({ state: 'partial' });
      const stopped = cellsOf().filter((c) => c.status !== 'not_synced');
      expect(stopped.length).toBeGreaterThan(0);
      expect(stopped.every((c) => c.status === 'partial' && c.reason === 'heuristic_stop')).toBe(true);
      await run();
      await run();
      const done = cellsOf().filter((c) => c.status !== 'not_synced');
      expect(done.length).toBe(stopped.length);
      expect(done.every((c) => c.status === 'synced' && c.reason === undefined)).toBe(true);
    } finally {
      await s.engine.stop();
      s.close();
    }
  });
});
