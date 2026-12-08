// Wrapped snapshots over a real database with an injected, recording builder: what goes into the builder, what is
// stored, and how staleness is decided. The view model itself is @odw/reports' concern.
import type { AnalyticsInput, AnalyticsParams } from '@odw/analytics';
import { insertReportSnapshot, setupState } from '@odw/db';
import type { InstantUtc } from '@odw/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATASET, seedCommit, seedDataset, seedPr, seedReview, seedSync, tempDatabase } from '../test-support/seed.js';
import {
  createWrapped,
  defaultYear,
  listWrapped,
  primaryDeveloperId,
  readWrapped,
  scopeLabel,
  type WrappedBuildContext,
  type WrappedViewModel,
} from './wrapped.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');

interface Call {
  params: AnalyticsParams;
  ctx: WrappedBuildContext;
  commits: number;
}

/** A builder that records its calls and returns a minimal K2-shaped view; `marker` lets a test change its output. */
function fakeBuilder() {
  const calls: Call[] = [];
  const state = { marker: 'a' };
  const build = (input: AnalyticsInput, params: AnalyticsParams, ctx: WrappedBuildContext): WrappedViewModel => {
    calls.push({ params, ctx, commits: input.observations.length });
    return {
      schemaVersion: 2,
      kind: ctx.kind,
      period: { start: params.period.start, end: params.period.endExclusive, label: `label-${params.period.start}`, kind: params.period.kind },
      throughDate: params.period.start,
      quietYear: false,
      status: 'no_data',
      noData: { title: state.marker, body: String(input.observations.length), cta: { label: 'Connect', href: '/connections' } },
      coverage: { ratio: 1, blocking: false, note: null },
      insights: [],
      yoy: null,
      screens: [],
    };
  };
  const digest = (view: WrappedViewModel) => `d:${view.noData?.title ?? ''}:${view.noData?.body ?? ''}`;
  return { calls, state, build, digest };
}

let h: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  h = tempDatabase();
});
afterEach(() => h.dispose());

function changes(): number {
  return (h.sqlite.prepare('select total_changes() as n').get() as { n: number }).n;
}

describe('createWrapped', () => {
  it('builds once from one database snapshot and stores view, config, version 2 and digest', () => {
    seedDataset(h);
    const f = fakeBuilder();
    const r = createWrapped(h.db, { year: 2025 }, { now: NOW, build: f.build, digest: f.digest });
    if (!r.ok) throw new Error('expected ok');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.ctx).toEqual({ displayName: expect.any(String), scopeLabel: 'All branches', kind: 'wrapped' });
    expect(f.calls[0]?.params).toMatchObject({ period: { kind: 'year', start: '2025-01-01', endExclusive: '2026-01-01' }, now: NOW.toISOString() });
    const developerId = primaryDeveloperId(h.db);
    if (developerId === undefined) throw new Error('expected a developer');
    const row = h.sqlite.prepare('select * from report_snapshot where id = ?').get(r.id) as Record<string, unknown>;
    expect(row).toMatchObject({ developer_id: developerId, kind: 'wrapped', period_start: '2025-01-01', period_end: '2026-01-01', schema_version: 2, created_at: NOW.toISOString() });
    expect(row.digest).toBe(`d:a:${f.calls[0]?.commits}`);
    expect(JSON.parse(row.config_json as string)).toEqual({ year: 2025, basis: 'author', activity: 'all' });
    expect(JSON.parse(row.report_json as string)).toMatchObject({ kind: 'wrapped', period: { label: 'label-2025-01-01' } });
  });

  it('stores nothing and never builds for an invalid body', () => {
    seedDataset(h);
    const f = fakeBuilder();
    const before = changes();
    for (const body of [{ year: 'x' }, { nope: 1 }, [], 'x', { connections: ['a,b'] }]) {
      expect(createWrapped(h.db, body, { now: NOW, build: f.build, digest: f.digest })).toEqual({ ok: false, error: 'invalid_body' });
    }
    expect(f.calls).toEqual([]);
    expect(changes()).toBe(before);
  });

  it('creates the developer profile first when there is none', () => {
    const f = fakeBuilder();
    expect(primaryDeveloperId(h.db)).toBeUndefined();
    const r = createWrapped(h.db, undefined, { now: NOW, build: f.build, digest: f.digest });
    expect(r.ok).toBe(true);
    expect(primaryDeveloperId(h.db)).toBeDefined();
    expect(f.calls[0]?.params.period).toMatchObject({ kind: 'year', start: '2026-01-01' });
  });
});

describe('readWrapped', () => {
  function created() {
    seedDataset(h);
    const f = fakeBuilder();
    const r = createWrapped(h.db, { from: '2025-03-01', to: '2025-05-31', scope: 'default_branch' }, { now: NOW, build: f.build, digest: f.digest });
    if (!r.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    return { f, id: r.id, developerId, opts: { now: NOW, build: f.build, digest: f.digest } };
  }

  it('recomputes from the stored config and reports not stale while the output is unchanged', () => {
    const { f, id, developerId, opts } = created();
    const got = readWrapped(h.db, developerId, id, opts);
    expect(got?.stale).toEqual({ stale: false, reason: null });
    expect(got?.meta).toEqual({ id, kind: 'wrapped', createdAt: NOW.toISOString(), config: { from: '2025-03-01', to: '2025-05-31', scope: 'default_branch', basis: 'author', activity: 'all' } });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.params).toEqual(f.calls[0]?.params);
    expect(f.calls[1]?.ctx).toEqual(f.calls[0]?.ctx);
  });

  it("reports 'data_changed' when the recomputed digest differs, and returns the frozen view unchanged without writing", () => {
    const { f, id, developerId, opts } = created();
    const stored = (h.sqlite.prepare('select report_json from report_snapshot where id = ?').get(id) as { report_json: string }).report_json;
    f.state.marker = 'b';
    const before = changes();
    const got = readWrapped(h.db, developerId, id, opts);
    expect(got?.stale).toEqual({ stale: true, reason: 'data_changed' });
    expect(JSON.stringify(got?.view)).toBe(stored);
    expect(got?.view.noData?.title).toBe('a');
    expect(changes()).toBe(before);
  });

  it.each([
    ['another schema version', 'update report_snapshot set schema_version = 1 where id = ?'],
    ['no digest (written before P5)', "update report_snapshot set digest = '' where id = ?"],
    ['the legacy empty config', "update report_snapshot set config_json = '{}' where id = ?"],
    ['an unparseable config', "update report_snapshot set config_json = 'nope' where id = ?"],
    ['a view of another schema version', `update report_snapshot set report_json = json_set(report_json, '$.schemaVersion', 1) where id = ?`],
  ])("reports 'schema_changed' without recomputing for %s", (_name, sql) => {
    const { f, id, developerId, opts } = created();
    h.sqlite.prepare(sql).run(id);
    const calls = f.calls.length;
    expect(readWrapped(h.db, developerId, id, opts)?.stale).toEqual({ stale: true, reason: 'schema_changed' });
    expect(f.calls).toHaveLength(calls);
  });

  it("is undefined for an unknown id, another developer's id and unreadable JSON", () => {
    const { id, developerId, opts } = created();
    expect(readWrapped(h.db, developerId, '00000000-0000-4000-8000-000000000000', opts)).toBeUndefined();
    expect(readWrapped(h.db, 'someone-else', id, opts)).toBeUndefined();
    h.sqlite.prepare("update report_snapshot set report_json = '[1]' where id = ?").run(id);
    expect(readWrapped(h.db, developerId, id, opts)).toBeUndefined();
  });
});

describe('listWrapped', () => {
  it('lists wrapped snapshots newest first, label from the view, falling back to the dates', () => {
    seedDataset(h);
    const f = fakeBuilder();
    const opts = { build: f.build, digest: f.digest };
    const a = createWrapped(h.db, { year: 2025 }, { ...opts, now: NOW });
    const b = createWrapped(h.db, { year: 2026 }, { ...opts, now: new Date(NOW.getTime() + 1000) });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    const legacy = insertReportSnapshot(h.db, { developerId, kind: 'wrapped', periodStart: '2024-01-01', periodEnd: '2024-12-31', reportJson: '{}', createdAt: new Date(NOW.getTime() - 1000) });
    insertReportSnapshot(h.db, { developerId, kind: 'monthly', periodStart: '2026-11-01', periodEnd: '2026-11-30', reportJson: '{}' });
    const list = listWrapped(h.db, { now: NOW });
    expect(list.reports.map((r) => [r.id, r.periodLabel])).toEqual([
      [b.id, 'label-2026-01-01'],
      [a.id, 'label-2025-01-01'],
      [legacy.id, '2024-01-01 – 2024-12-31'],
    ]);
    expect(list.availableYears).toEqual([2025, 2026]);
    expect(list.defaultYear).toBe(2026);
  });

  it('writes nothing and creates no developer', () => {
    const before = changes();
    expect(listWrapped(h.db, { now: NOW })).toEqual({ reports: [], availableYears: [], defaultYear: null });
    expect(changes()).toBe(before);
    expect(primaryDeveloperId(h.db)).toBeUndefined();
  });
});

describe('defaultYear', () => {
  const at = (iso: string) => iso as InstantUtc;
  it('is the latest year with data that is not in the future', () => {
    expect(defaultYear([2024, 2025, 2026], at('2026-12-05T12:00:00.000Z'), 'UTC')).toBe(2026);
    expect(defaultYear([2024, 2027], at('2026-12-05T12:00:00.000Z'), 'UTC')).toBe(2024);
    expect(defaultYear([2027], at('2026-12-05T12:00:00.000Z'), 'UTC')).toBeNull();
    expect(defaultYear([], at('2026-12-05T12:00:00.000Z'), 'UTC')).toBeNull();
  });
  it('takes the current year in the developer time zone', () => {
    expect(defaultYear([2026, 2027], at('2026-12-31T20:00:00.000Z'), 'Pacific/Kiritimati')).toBe(2027);
    expect(defaultYear([2026, 2027], at('2026-12-31T20:00:00.000Z'), 'UTC')).toBe(2026);
  });
});

describe('scopeLabel', () => {
  const input = { connections: [{ connectionId: 'conn-1' }, { connectionId: 'conn-2' }] } as unknown as AnalyticsInput;
  const params = (p: Partial<AnalyticsParams>) => ({ scope: 'all_branches', repoScopeOverrides: {}, ...p }) as AnalyticsParams;

  it('names the branch scope, per-repository overrides and a connection filter by count only', () => {
    expect(scopeLabel(params({}), input)).toBe('All branches');
    expect(scopeLabel(params({ scope: 'default_branch' }), input)).toBe('Default branch only');
    expect(scopeLabel(params({ repoScopeOverrides: { r1: 'all_branches' } }), input)).toBe('All branches');
    expect(scopeLabel(params({ repoScopeOverrides: { r1: 'default_branch' } }), input)).toBe('All branches, with per-repository overrides');
    expect(scopeLabel(params({ connectionIds: ['conn-1'] as AnalyticsParams['connectionIds'] & {} }), input)).toBe('All branches · 1 of 2 connections');
    const single = { connections: [{ connectionId: 'conn-1' }] } as unknown as AnalyticsInput;
    expect(scopeLabel(params({ scope: 'default_branch', connectionIds: ['conn-1'] as AnalyticsParams['connectionIds'] & {} }), single)).toBe('Default branch only · 1 of 1 connection');
  });
});

describe('setup time zone', () => {
  it('uses the configured time zone for the default period', () => {
    setupState.complete(h.db, 'Pacific/Kiritimati');
    const f = fakeBuilder();
    createWrapped(h.db, {}, { now: new Date('2026-12-31T20:00:00.000Z'), build: f.build, digest: f.digest });
    expect(f.calls[0]?.params.period).toMatchObject({ kind: 'year', start: '2027-01-01' });
  });
});

describe('readWrapped staleness with the real builder (P5-C1)', () => {
  it('a current-year report is not stale the next day when no data changed, and is when data inside it changed', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: NOW });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    const nextDay = new Date('2026-12-06T12:00:00.000Z');
    expect(readWrapped(h.db, developerId, created.id, { now: nextDay })?.stale).toEqual({ stale: false, reason: null });
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2027-02-01T12:00:00.000Z') })?.stale).toEqual({ stale: false, reason: null });
    seedCommit(h.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: 'c0ffee'.padEnd(40, '7'), at: '2026-03-10T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(readWrapped(h.db, developerId, created.id, { now: nextDay })?.stale).toEqual({ stale: true, reason: 'data_changed' });
  });

  it('activity dated after createdAt, inside the period, does not mark the report stale', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: NOW });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    seedCommit(h.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: 'feed'.padEnd(40, '8'), at: '2026-12-20T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2027-02-01T12:00:00.000Z') })?.stale).toEqual({ stale: false, reason: null });
  });

  it('activity later on the same local day as createdAt does not mark the report stale (P5-R3-03)', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: NOW });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    const later = '2026-12-05T15:00:00.000Z';
    const d = DATASET;
    seedCommit(h.db, { connectionId: d.connectionId, repositoryId: d.repos.app, sha: 'feed'.padEnd(40, '9'), at: later, authorUserId: d.externalAccountId });
    seedPr(h.db, { connectionId: d.connectionId, repositoryId: d.repos.app, number: 4, createdAt: later, authorUserId: d.externalAccountId, authorLogin: d.login });
    const theirs = seedPr(h.db, { connectionId: d.connectionId, repositoryId: d.repos.app, number: 5, createdAt: '2026-11-02T10:00:00.000Z', authorUserId: '1000', authorLogin: 'hubot' });
    seedReview(h.db, { canonicalPullRequestId: theirs, connectionId: d.connectionId, key: 'r-later', at: later, reviewerUserId: d.externalAccountId, reviewerLogin: d.login });
    // The open pull request #2 is merged that afternoon: as of createdAt it was still open.
    h.sqlite.prepare(`update pull_request set state = 'merged', original_state = 'MERGED', merged_at = ?, closed_at = ? where number = 2`).run(later, later);
    h.sqlite.prepare(`update canonical_pull_request set state = 'merged', merged_at = ? where number = 2`).run(later);
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2026-12-07T12:00:00.000Z') })?.stale).toEqual({ stale: false, reason: null });
  });

  it('activity earlier on the same day as createdAt, synced later, still marks the report stale', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: NOW });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    expect(readWrapped(h.db, developerId, created.id, { now: NOW })?.stale).toEqual({ stale: false, reason: null });
    seedCommit(h.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: 'feed'.padEnd(40, 'a'), at: '2026-12-05T09:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2026-12-07T12:00:00.000Z') })?.stale).toEqual({ stale: true, reason: 'data_changed' });
  });

  it('a routine sync that finishes after createdAt with no new activity does not mark the report stale', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: NOW });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    for (const repositoryId of [DATASET.repos.app, DATASET.repos.lib]) {
      seedSync(h.db, {
        connectionId: DATASET.connectionId,
        repositoryId,
        finishedAt: '2026-12-10T06:00:00.000Z',
        rangeStart: '2025-01-01T00:00:00.000Z',
        ...(repositoryId === DATASET.repos.lib ? { authorFilterHash: 'author-filter' } : {}),
      });
    }
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2026-12-11T12:00:00.000Z') })?.stale).toEqual({ stale: false, reason: null });
  });

  it('a create time with milliseconds round-trips through createdAt without marking the report stale', () => {
    seedDataset(h);
    const created = createWrapped(h.db, { year: 2026 }, { now: new Date('2026-12-05T12:34:56.789Z') });
    if (!created.ok) throw new Error('expected ok');
    const developerId = primaryDeveloperId(h.db) as string;
    expect(readWrapped(h.db, developerId, created.id, { now: new Date('2026-12-07T01:02:03.456Z') })?.stale).toEqual({ stale: false, reason: null });
  });
});
