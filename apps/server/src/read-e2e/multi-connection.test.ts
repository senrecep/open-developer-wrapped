// Several connections of one provider end to end (P8-A31): sync, store and analytics. Two credentials of one account
// on one instance see the same repository, commits, pull requests, reviews and contribution calendar; the report must
// equal the one-connection report (nothing counted twice). One account id on two instances is two accounts: their
// pull requests and calendars add up and each keeps its own identity alias. Synthetic data only.
import { computeAnalytics, type AnalyticsResult } from '@odw/analytics';
import { capabilities } from '@odw/analytics/test-support';
import { analyticsSettings } from '@odw/db';
import { toInstantUtc, type InstantUtc } from '@odw/domain';
import type { PullRequestDTO, ReviewDTO } from '@odw/provider-sdk';
import { BASE_URL, PROVIDER, commit, createHarness, pullRequest, repo, sha, type ConnectionOptions, type Harness } from '@odw/sync/test-support';
import { afterEach, describe, expect, it } from 'vitest';
import { buildParams, developerTimezone } from '../read-model/dashboard.js';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { parseDashboardQuery } from '../read-model/query.js';

const ME = 'ext-me';
const OTHER_INSTANCE = 'https://ghe.example.test';
const at = (s: string): InstantUtc => s as InstantUtc;
const person = (id: string) => ({ provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: id, username: id });

function review(id: string, who: string, when: string): ReviewDTO {
  return { externalId: id, reviewer: person(who), state: 'approved', eventDate: { status: 'available', value: at(when) } };
}

let worlds: Harness[] = [];
afterEach(async () => {
  for (const w of worlds) {
    await w.engine.stop();
    w.close();
  }
  worlds = [];
});

/** One repository with three own commits and one by someone else, an own PR, a reviewed PR and a calendar. */
function world(connections: Array<[string, ConnectionOptions]>): Harness {
  const theirs: PullRequestDTO = pullRequest(5, 1, 'octo-other', 20);
  const x = createHarness({
    repos: [repo(1)],
    capabilities: capabilities(),
    graphs: new Map([
      ['r1', { branches: [{ name: 'main', tipSha: sha(4) }], commits: [commit(1, [], ME), commit(2, [1], ME), commit(3, [2], 'octo-other'), commit(4, [3], ME)] }],
    ]),
    prs: [pullRequest(1, 1, ME, 10)],
    reviewedPrs: [{ pr: theirs, reviewedAt: '2026-01-21T10:00:00.000Z' }],
    prDetails: new Map([
      [1, { shas: [sha(1)], reviews: [review('rv-1-other', 'octo-other', '2026-01-11T00:00:00.000Z')], comments: [] }],
      [5, { shas: [sha(50)], reviews: [review('rv-5-me', ME, '2026-01-21T10:00:00.000Z')], comments: [] }],
    ]),
    calendar: {
      days: [
        { date: '2026-01-02', count: 3 },
        { date: '2026-01-03', count: 1 },
      ],
      restrictedContributionsCount: 0,
    },
  });
  worlds.push(x);
  for (const [id, o] of connections) x.addConnection(id, o);
  return x;
}

async function sync(x: Harness, ids: readonly string[]): Promise<void> {
  x.engine.start();
  for (const id of ids) x.engine.requestSync(id, 'manual');
  await x.engine.settled();
}

function analytics(x: Harness): AnalyticsResult {
  const now = toInstantUtc(x.clock.now());
  const parsed = parseDashboardQuery(new URLSearchParams('year=2026'), { timezone: developerTimezone(x.db), now });
  if (!parsed.ok) throw new Error('query did not parse');
  const input = loadAnalyticsInput(x.db, { now: x.clock.now() });
  return computeAnalytics(input, buildParams(parsed.query, input, analyticsSettings.get(x.db), now));
}

/**
 * The report's metrics, without what names or counts the copies that delivered them: the configuration hash (it
 * covers the selected connection ids), the per-connection split, generated lineage and repository ids, and the
 * measured coverage counts (one per stored copy). What is left must not depend on how many connections saw the data.
 */
function metrics(r: AnalyticsResult): unknown {
  const drop = new Set(['configHash', 'perConnection', 'lineageId', 'repositoryIds', 'expected', 'synced']);
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const measuredCoverage = k === 'coverage' && x !== null && typeof x === 'object' && 'available' in x && 'total' in x;
      if (!drop.has(k) && !measuredCoverage) out[k] = strip(x);
    }
    return out;
  };
  return strip(r);
}

const rows = <T>(x: Harness, sql: string): T[] => x.handle.sqlite.prepare(sql).all() as T[];

describe('two connections of one account on one instance', () => {
  it('give the same report as one connection: no commit, pull request, review or calendar day counted twice', async () => {
    const one = world([['k1', { externalAccountId: ME }]]);
    await sync(one, ['k1']);
    const two = world([
      ['k1', { externalAccountId: ME }],
      ['k2', { externalAccountId: ME, credentialScopeKey: 'second-token' }],
    ]);
    await sync(two, ['k1', 'k2']);

    // Both connections really synced: each has its own repository row, observations and calendar.
    expect(rows<{ connection_id: string }>(two, 'SELECT connection_id FROM repository ORDER BY connection_id')).toEqual([{ connection_id: 'k1' }, { connection_id: 'k2' }]);
    expect(rows<{ n: number }>(two, 'SELECT COUNT(DISTINCT connection_id) AS n FROM commit_observation')).toEqual([{ n: 2 }]);
    expect(rows<{ n: number }>(two, 'SELECT COUNT(*) AS n FROM contribution_day')).toEqual([{ n: 4 }]);
    // One account, one alias.
    expect(rows<{ n: number }>(two, 'SELECT COUNT(*) AS n FROM provider_account')).toEqual([{ n: 1 }]);
    expect(rows<{ n: number }>(two, "SELECT COUNT(*) AS n FROM identity_alias WHERE kind = 'provider_account'")).toEqual([{ n: 1 }]);

    const single = analytics(one);
    const both = analytics(two);
    expect(single.commits.total).toMatchObject({ status: 'available', value: { value: 3 } });
    expect(single.pullRequests.authored).toMatchObject({ status: 'available', value: 1 });
    expect(single.reviews.reviewEvents).toEqual({ status: 'available', value: 1 });
    expect(single.contributions).toMatchObject({ status: 'available', value: { total: 4 } });
    expect(metrics(both)).toEqual(metrics(single));
    expect(both.coverage.ratio).toEqual(single.coverage.ratio);
    // The split by connection shows what each connection saw: both saw everything.
    expect(both.perConnection.map((c) => c.connectionId)).toEqual(['k1', 'k2']);
    expect(both.perConnection[1]).toEqual({ ...single.perConnection[0], connectionId: 'k2' });
  });
});

describe('one account id on two instances', () => {
  it('is two accounts: pull requests and calendars add up, and each instance keeps its own alias', async () => {
    const one = world([['k1', { externalAccountId: ME }]]);
    await sync(one, ['k1']);
    const two = world([
      ['k1', { externalAccountId: ME }],
      ['k2', { externalAccountId: ME, instanceBaseUrl: OTHER_INSTANCE }],
    ]);
    await sync(two, ['k1', 'k2']);

    expect(rows<{ instance_base_url: string }>(two, "SELECT instance_base_url FROM identity_alias WHERE kind = 'provider_account' ORDER BY instance_base_url")).toEqual([
      { instance_base_url: BASE_URL },
      { instance_base_url: OTHER_INSTANCE },
    ]);
    // The same repository id and PR number on another instance is another repository and pull request.
    expect(rows<{ n: number }>(two, 'SELECT COUNT(*) AS n FROM canonical_repository')).toEqual([{ n: 2 }]);
    expect(rows<{ n: number }>(two, 'SELECT COUNT(*) AS n FROM canonical_pull_request')).toEqual([{ n: 4 }]);

    const single = analytics(one);
    const both = analytics(two);
    expect(both.pullRequests.authored).toMatchObject({ status: 'available', value: 2 });
    expect(both.reviews.reviewEvents).toEqual({ status: 'available', value: 2 });
    expect(both.contributions).toMatchObject({ status: 'available', value: { total: 8 } });
    expect(single.contributions).toMatchObject({ status: 'available', value: { total: 4 } });
  });
});
