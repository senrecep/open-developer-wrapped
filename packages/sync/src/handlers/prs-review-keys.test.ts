// Review keys: a review without a provider id is keyed by (reviewer, state, eventDate) per pull request, stable across
// runs; identical tuples collapse into one row with a multiplicity; a complete listing reconciles the pull request's
// reviews (the ones gone are deleted), a partial one never prunes. Synthetic data only (example.test, octocat-style ids).
import type { Availability, InstantUtc, ReviewState } from '@odw/domain';
import type { Page, ProviderAdapter, ProviderDeps, ProviderManifest, ProviderRegistry, PullRequestRef, ReviewDTO } from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyncEngine } from '../engine.js';
import { adapterFor, BASE_URL, createHarness, PROVIDER, pullRequest, repo, silentLogger, type Harness, type Script } from '../test-support/harness.js';

let h: Harness;
afterEach(() => h.close());

const ME = 'ext-k1';
const DAY = 86_400_000;
const at = (s: string): InstantUtc => s as InstantUtc;
const rows = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).all(...p) as T[];
const mate = (id: string) => ({ provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: id, username: id });
const when = (s: string): Availability<InstantUtc> => ({ status: 'available', value: at(s) });
const NO_DATE: Availability<InstantUtc> = { status: 'unavailable', reason: 'provider_does_not_support' };
const review = (who: string, state: ReviewState, eventDate: Availability<InstantUtc>, externalId?: string): ReviewDTO => ({
  reviewer: mate(who),
  state,
  eventDate,
  ...(externalId === undefined ? {} : { externalId }),
});

interface ReviewRow {
  number: number;
  key: string;
  kind: string;
  who: string;
  state: string;
  date: string | null;
  multiplicity: number;
}
const reviewRows = (x: Harness) =>
  rows<ReviewRow>(
    x,
    `SELECT c.number, r.review_key AS key, r.id_kind AS kind, r.reviewer_user_id AS who, r.state, r.event_date AS date, r.multiplicity
     FROM review r JOIN canonical_pull_request c ON c.id = r.canonical_pull_request_id ORDER BY c.number, r.state, r.event_date, r.review_key`,
  );

/** Reviews served per pull request number; `partial` marks the listing of those numbers as cut short. */
interface Reviews {
  byPr: Map<number, ReviewDTO[]>;
  partial: Set<number>;
}

function script(): Script {
  return {
    repos: [repo(1)],
    // Both updated last so every incremental walk lists them again and pr.details reads their reviews again.
    prs: [pullRequest(1, 1, ME, 20), pullRequest(2, 1, ME, 20)],
    prDetails: new Map([
      [1, { shas: [], reviews: [], comments: [] }],
      [2, { shas: [], reviews: [], comments: [] }],
    ]),
  };
}

function withReviews(base: ProviderAdapter, r: Reviews): ProviderAdapter {
  return Object.assign(base, {
    listReviews: (pr: PullRequestRef): AsyncIterable<Page<ReviewDTO>> =>
      (async function* () {
        const items = r.byPr.get(pr.number) ?? [];
        yield { items, ...(r.partial.has(pr.number) ? { partial: { reason: 'max_pages' } } : {}) };
      })(),
  });
}

async function sync(x: Harness, r: Reviews): Promise<void> {
  const registry: ProviderRegistry = {
    register: () => undefined,
    list: () => [],
    get: () => ({
      manifest: { authMethods: [{ id: 'pat', access: 'read_only' }] } as unknown as ProviderManifest,
      create: (_deps: ProviderDeps, conn: { connectionId: string }) => withReviews(adapterFor(x.script, conn.connectionId), r),
    }),
  };
  const e = createSyncEngine({
    db: x.handle.db,
    registry,
    providerDeps: () => Promise.resolve({} as ProviderDeps),
    clock: x.clock,
    logger: silentLogger,
  });
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  await e.stop();
}

function harness(r: Reviews): Harness {
  const x = createHarness(script());
  x.addConnection('k1');
  return x;
}

const reviews = (byPr: Array<[number, ReviewDTO[]]>): Reviews => ({ byPr: new Map(byPr), partial: new Set() });

describe('review keys', () => {
  it('a derived key is a stable hash of (reviewer, state, eventDate): identical across runs', async () => {
    const r = reviews([
      [
        1,
        [
          review('ext-mate-1', 'approved', when('2026-01-20T10:00:00.000Z')),
          review('ext-mate-1', 'commented', when('2026-01-20T09:00:00.000Z')),
          review('ext-mate-2', 'changes_requested', when('2026-01-20T08:00:00.000Z'), 'rv-native-1'),
        ],
      ],
    ]);
    h = harness(r);
    await sync(h, r);
    const first = reviewRows(h);
    expect(first).toHaveLength(3);
    for (const row of first.filter((x) => x.kind === 'derived')) expect(row.key).toMatch(/^[0-9a-f]{32,64}$/);
    expect(first.filter((x) => x.kind === 'native').map((x) => x.key)).toEqual(['rv-native-1']);

    // The same reviews, served in another order: the same keys, nothing added or lost.
    r.byPr.set(1, [...(r.byPr.get(1) ?? [])].reverse());
    h.clock.advance(DAY);
    await sync(h, r);
    expect(reviewRows(h)).toEqual(first);
  });

  it('identical (reviewer, state, eventDate) tuples collapse into one row with multiplicity 2', async () => {
    const twice = review('ext-mate-1', 'approved', when('2026-01-20T10:00:00.000Z'));
    const r = reviews([[1, [twice, { ...twice }, review('ext-mate-1', 'approved', when('2026-01-20T11:00:00.000Z'))]]]);
    h = harness(r);
    await sync(h, r);
    expect(reviewRows(h).map(({ date, multiplicity }) => ({ date, multiplicity }))).toEqual([
      { date: '2026-01-20T10:00:00.000Z', multiplicity: 2 },
      { date: '2026-01-20T11:00:00.000Z', multiplicity: 1 },
    ]);
    // One of the two disappears: the row stays, its multiplicity follows.
    r.byPr.set(1, [twice, review('ext-mate-1', 'approved', when('2026-01-20T11:00:00.000Z'))]);
    h.clock.advance(DAY);
    await sync(h, r);
    expect(reviewRows(h).map(({ date, multiplicity }) => ({ date, multiplicity }))).toEqual([
      { date: '2026-01-20T10:00:00.000Z', multiplicity: 1 },
      { date: '2026-01-20T11:00:00.000Z', multiplicity: 1 },
    ]);
  });

  it('an approval without an event date gets one stable key; two of them collapse with multiplicity 2', async () => {
    const r = reviews([[1, [review('ext-mate-1', 'approved', NO_DATE)]]]);
    h = harness(r);
    await sync(h, r);
    const one = reviewRows(h);
    expect(one).toEqual([{ number: 1, key: expect.stringMatching(/^[0-9a-f]{32,64}$/), kind: 'derived', who: 'ext-mate-1', state: 'approved', date: null, multiplicity: 1 }]);
    expect(rows(h, 'SELECT event_date_status AS status, event_date_reason AS reason FROM review')).toEqual([
      { status: 'unavailable', reason: 'provider_does_not_support' },
    ]);

    r.byPr.set(1, [review('ext-mate-1', 'approved', NO_DATE), review('ext-mate-1', 'approved', NO_DATE)]);
    h.clock.advance(DAY);
    await sync(h, r);
    expect(reviewRows(h)).toEqual([{ ...one[0], multiplicity: 2 }]);
  });

  it('a complete listing reconciles the reviews of one pull request; a partial one never prunes', async () => {
    const shared = review('ext-mate-1', 'approved', when('2026-01-20T10:00:00.000Z'));
    const gone = review('ext-mate-2', 'commented', when('2026-01-20T09:00:00.000Z'));
    const r = reviews([
      [1, [shared, gone]],
      [2, [shared, gone]],
    ]);
    h = harness(r);
    await sync(h, r);
    const before = reviewRows(h);
    // The same tuple on two pull requests: one row each, under the same key (keys are scoped per pull request).
    expect(before.map(({ number, who }) => ({ number, who }))).toEqual([
      { number: 1, who: 'ext-mate-1' },
      { number: 1, who: 'ext-mate-2' },
      { number: 2, who: 'ext-mate-1' },
      { number: 2, who: 'ext-mate-2' },
    ]);
    expect(before[0]?.key).toBe(before[2]?.key);

    // #1 lists completely without `gone`: deleted there only. #2's listing is partial: nothing of it is pruned.
    r.byPr.set(1, [shared]);
    r.byPr.set(2, [shared]);
    r.partial.add(2);
    h.clock.advance(DAY);
    await sync(h, r);
    expect(reviewRows(h)).toEqual(before.filter((x) => !(x.number === 1 && x.who === 'ext-mate-2')));

    // Once #2 lists completely, it is reconciled too.
    r.partial.clear();
    h.clock.advance(DAY);
    await sync(h, r);
    expect(reviewRows(h)).toEqual(before.filter((x) => x.who === 'ext-mate-1'));
  });
});
