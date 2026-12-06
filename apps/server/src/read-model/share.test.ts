// The share read model over a real database: which stored snapshots can be shared, that the share is built from the
// snapshot's own request as of its createdAt, and that a read never writes.
import { insertReportSnapshot } from '@odw/db';
import { buildShareViewModel, buildWrapped, DEFAULT_SHARE_OPTIONS, wrappedDigest } from '@odw/reports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATASET, seedCommit, seedDataset, seedSha, tempDatabase } from '../test-support/seed.js';
import { readShare } from './share.js';
import { createWrapped, loadSnapshotInputs, primaryDeveloperId, readWrapped, reportInputs } from './wrapped.js';
import { parseStoredReportConfig } from './query.js';
import { toInstantUtc } from '@odw/domain';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const LATER = new Date('2026-12-06T08:00:00.000Z');

let h: ReturnType<typeof tempDatabase>;
beforeEach(() => {
  h = tempDatabase();
});
afterEach(() => h.dispose());

function changes(): number {
  return (h.sqlite.prepare('select total_changes() as n').get() as { n: number }).n;
}

function created(body: unknown = { year: 2026 }): string {
  seedDataset(h);
  const r = createWrapped(h.db, body, { now: NOW });
  if (!r.ok) throw new Error('expected ok');
  return r.id;
}

describe('readShare', () => {
  it('builds the share from the stored request as of createdAt, with the report id on the composer', () => {
    const id = created({ year: 2026, scope: 'default_branch' });
    const got = readShare(h.db, id, DEFAULT_SHARE_OPTIONS, LATER);
    if (got.status !== 'ok') throw new Error(`expected ok, got ${got.status}`);
    const stored = parseStoredReportConfig(JSON.stringify({ year: 2026, scope: 'default_branch', basis: 'author', activity: 'all' }), {
      timezone: 'UTC',
      now: toInstantUtc(NOW),
    });
    if (!stored.ok) throw new Error('expected a parsed config');
    const r = h.db.transaction((tx) => reportInputs(tx, stored.query, 'wrapped', NOW));
    const expected = buildShareViewModel(r.input, r.params, { displayName: r.ctx.displayName, kind: 'wrapped' }, DEFAULT_SHARE_OPTIONS);
    expect(got.body).toEqual({ share: expected.share, composer: { reportId: id, ...expected.composer } });
    // A running year ends at the Wrapped through date (today at createdAt, 2026-12-05), not at 31 December (AT-3).
    expect(got.body.share.period).toEqual({ kind: 'year', start: { year: 2026, month: 1, day: 1 }, end: { year: 2026, month: 12, day: 5 } });
  });

  it('applies the options it is given', () => {
    const id = created();
    const got = readShare(h.db, id, { ...DEFAULT_SHARE_OPTIONS, initials: true, roundCounts: true }, NOW);
    if (got.status !== 'ok') throw new Error(`expected ok, got ${got.status}`);
    expect(got.body.share.identity.kind).toBe('initials');
    expect(got.body.share.redaction.countsRounded).toBe(true);
  });

  it("is 'not_found' for an unknown id, a monthly snapshot, and without a developer profile", () => {
    expect(readShare(h.db, 'nope', DEFAULT_SHARE_OPTIONS, NOW)).toEqual({ status: 'not_found' });
    const id = created();
    expect(readShare(h.db, 'nope', DEFAULT_SHARE_OPTIONS, NOW)).toEqual({ status: 'not_found' });
    const developerId = primaryDeveloperId(h.db) as string;
    const row = h.sqlite.prepare('select * from report_snapshot where id = ?').get(id) as Record<string, string | number>;
    const monthly = insertReportSnapshot(h.db, {
      developerId,
      kind: 'monthly',
      periodStart: '2026-03-01',
      periodEnd: '2026-04-01',
      reportJson: row.report_json as string,
      configJson: row.config_json as string,
      schemaVersion: 1,
      digest: row.digest as string,
      createdAt: NOW,
    });
    expect(readShare(h.db, monthly.id, DEFAULT_SHARE_OPTIONS, NOW)).toEqual({ status: 'not_found' });
  });

  it.each([
    ['another schema version', 'update report_snapshot set schema_version = 2 where id = ?'],
    ['no digest (written before P5)', "update report_snapshot set digest = '' where id = ?"],
    ['the legacy empty config', "update report_snapshot set config_json = '{}' where id = ?"],
    ['an unparseable config', "update report_snapshot set config_json = 'nope' where id = ?"],
    ['an unparseable view', "update report_snapshot set report_json = 'nope' where id = ?"],
    ['a view of another schema version', `update report_snapshot set report_json = json_set(report_json, '$.schemaVersion', 2) where id = ?`],
  ])("is 'snapshot_unreadable' for %s", (_name, sql) => {
    const id = created();
    h.sqlite.prepare(sql).run(id);
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW)).toEqual({ status: 'snapshot_unreadable' });
  });

  it("is 'snapshot_unreadable' for a snapshot dated after the read time", () => {
    const id = created();
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, new Date(NOW.getTime() - 1))).toEqual({ status: 'snapshot_unreadable' });
  });

  it("is 'snapshot_stale' once data inside the report window changed, matching readWrapped's 'data_changed'", () => {
    const id = created();
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW).status).toBe('ok');
    seedCommit(h.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(500), at: '2026-08-08T10:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW)).toEqual({ status: 'snapshot_stale' });
    const developerId = primaryDeveloperId(h.db) as string;
    expect(readWrapped(h.db, developerId, id, { now: NOW })?.stale).toEqual({ stale: true, reason: 'data_changed' });
  });

  it('activity dated after createdAt does not make the share stale', () => {
    const id = created();
    seedCommit(h.db, { connectionId: DATASET.connectionId, repositoryId: DATASET.repos.app, sha: seedSha(501), at: '2026-12-05T18:00:00.000Z', authorUserId: DATASET.externalAccountId });
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, LATER).status).toBe('ok');
  });

  it('uses the injected builder and digest for the staleness check', () => {
    const id = created();
    let calls = 0;
    const build: typeof buildWrapped = (input, params, ctx) => {
      calls++;
      return buildWrapped(input, params, ctx);
    };
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW, { build }).status).toBe('ok');
    expect(calls).toBe(1);
    expect(readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW, { digest: (v) => `${wrappedDigest(v)}-other` })).toEqual({ status: 'snapshot_stale' });
  });

  it('never writes', () => {
    const id = created();
    const before = changes();
    readShare(h.db, id, DEFAULT_SHARE_OPTIONS, NOW);
    readShare(h.db, id, { ...DEFAULT_SHARE_OPTIONS, revealPrivateOrdinals: [1] }, NOW);
    readShare(h.db, 'nope', DEFAULT_SHARE_OPTIONS, NOW);
    expect(changes()).toBe(before);
  });
});

describe('loadSnapshotInputs', () => {
  it("is 'missing' for another developer's id and 'ok' with the stored digest for the owner", () => {
    const id = created();
    const developerId = primaryDeveloperId(h.db) as string;
    expect(loadSnapshotInputs(h.db, 'someone-else', id)).toEqual({ status: 'missing' });
    const got = loadSnapshotInputs(h.db, developerId, id);
    if (got.status !== 'ok') throw new Error(`expected ok, got ${got.status}`);
    const row = h.sqlite.prepare('select digest from report_snapshot where id = ?').get(id) as { digest: string };
    expect(got).toMatchObject({ id, kind: 'wrapped', digest: row.digest });
    expect(got.createdAt.toISOString()).toBe(NOW.toISOString());
    expect(got.inputs.params.asOf).toBe(NOW.toISOString());
  });
});
