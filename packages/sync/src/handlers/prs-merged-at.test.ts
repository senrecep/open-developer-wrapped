// Merge instants: a listing that cannot say when a pull request merged ('not_collected') never downgrades a stored
// one, pr.details reads it through the optional getPullRequestMergeInfo only when it is missing, and an unavailable
// answer stays unavailable (never derived from updatedAt). Synthetic data only (example.test hosts, octocat-style logins).
import type { Availability, InstantUtc } from '@odw/domain';
import type {
  Page,
  ProviderAdapter,
  ProviderDeps,
  ProviderManifest,
  ProviderRegistry,
  PullRequestDTO,
  PullRequestMergeInfoDTO,
  PullRequestQuery,
  PullRequestRef,
} from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyncEngine } from '../engine.js';
import { adapterFor, BASE_URL, createHarness, PROVIDER, pullRequest, repo, silentLogger, type Harness, type Script } from '../test-support/harness.js';

let h: Harness;
afterEach(() => h.close());

const ME = 'ext-k1';
const DAY = 86_400_000;
const at = (s: string): InstantUtc => s as InstantUtc;
const rows = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).all(...p) as T[];
const NOT_COLLECTED: Availability<InstantUtc> = { status: 'not_collected' };

interface Fake {
  /** Answers of getPullRequestMergeInfo per pull request number; the method exists only when set. */
  mergeInfo?: Map<number, PullRequestMergeInfoDTO>;
  /** Every getPullRequestMergeInfo call as `merge #<number>`. */
  calls: string[];
  /** When set, repository-scoped listings answer from here (every pull request of the repository, anyone's). */
  repoPrs?: Map<string, PullRequestDTO[]>;
}

function adapterWith(base: ProviderAdapter, f: Fake): ProviderAdapter {
  const viewer = base.listPullRequests.bind(base);
  const extra: Partial<ProviderAdapter> = {
    listPullRequests: (q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> => {
      if (q.scope === 'viewer') return viewer(q, signal);
      const all = (f.repoPrs?.get(q.scope.repo.externalRepositoryId) ?? [])
        .filter((p) => q.states.includes(p.state))
        .sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
      return (async function* () {
        yield { items: all };
      })();
    },
  };
  const info = f.mergeInfo;
  if (info !== undefined) {
    extra.getPullRequestMergeInfo = (pr: PullRequestRef): Promise<PullRequestMergeInfoDTO> => {
      f.calls.push(`merge #${pr.number}`);
      const answer = info.get(pr.number);
      return answer === undefined ? Promise.reject(new Error(`unexpected merge info read #${pr.number}`)) : Promise.resolve(answer);
    };
  }
  return Object.assign(base, extra);
}

async function sync(x: Harness, f: Fake): Promise<void> {
  const registry: ProviderRegistry = {
    register: () => undefined,
    list: () => [],
    get: () => ({
      manifest: { authMethods: [{ id: 'pat', access: 'read_only' }] } as unknown as ProviderManifest,
      create: (_deps: ProviderDeps, conn: { connectionId: string }) => adapterWith(adapterFor(x.script, conn.connectionId), f),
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
  expect(rows(x, "SELECT state FROM sync_job WHERE state NOT IN ('succeeded', 'skipped')")).toEqual([]);
}

function harness(s: Script): Harness {
  const x = createHarness(s);
  x.addConnection('k1');
  return x;
}

/** The pull request without a merge method (the harness default is 'native'). */
function noMethod(p: PullRequestDTO): PullRequestDTO {
  const q = { ...p };
  delete q.mergedAtMethod;
  return q;
}

const merged = (n: number, repoN: number, author: string, day: number, mergedAt: Availability<InstantUtc>) => {
  const p = pullRequest(n, repoN, author, day, { mergedAt, updatedAt: at(new Date(Date.UTC(2026, 0, day, 18)).toISOString()) });
  return mergedAt.status === 'available' ? p : noMethod(p);
};

const prRow = (x: Harness, n: number) =>
  rows(x, 'SELECT merged_at_status AS status, merged_at_reason AS reason, merged_at AS at, merged_at_method AS method FROM pull_request WHERE number = ?', n);
const canonicalRow = (x: Harness, n: number) =>
  rows(x, 'SELECT merged_at_status AS status, merged_at_reason AS reason, merged_at AS at FROM canonical_pull_request WHERE number = ?', n);

const details = (...ns: number[]) => new Map(ns.map((n) => [n, { shas: [], reviews: [], comments: [] }]));

describe('merge instant of a viewer-authored listing', () => {
  it('a not_collected listing gets the activity_log instant from pr.details, and the next listing keeps it', async () => {
    const f: Fake = {
      mergeInfo: new Map([[1, { mergedAt: { status: 'available', value: at('2026-01-10T08:00:00.000Z') }, mergedAtMethod: 'activity_log' }]]),
      calls: [],
    };
    h = harness({ repos: [repo(1)], prs: [merged(1, 1, ME, 10, NOT_COLLECTED)], prDetails: details(1), prQueries: [], detailCalls: [] });
    await sync(h, f);
    const stored = [{ status: 'available', reason: null, at: '2026-01-10T08:00:00.000Z', method: 'activity_log' }];
    expect(prRow(h, 1)).toEqual(stored);
    expect(canonicalRow(h, 1)).toEqual([{ status: 'available', reason: null, at: '2026-01-10T08:00:00.000Z' }]);
    expect(f.calls).toEqual(['merge #1']);

    // The incremental walk lists #1 again, still without a merge instant: the stored one stays and is not read again.
    h.clock.advance(DAY);
    await sync(h, f);
    expect(h.script.prQueries?.map((q) => q.order)).toEqual(['created_desc', 'updated_desc']);
    expect(h.script.detailCalls?.filter((c) => c === 'reviews #1')).toEqual(['reviews #1', 'reviews #1']);
    expect(prRow(h, 1)).toEqual(stored);
    expect(canonicalRow(h, 1)).toEqual([{ status: 'available', reason: null, at: '2026-01-10T08:00:00.000Z' }]);
    expect(f.calls).toEqual(['merge #1']);
  });

  it('stores the merge_commit_date method', async () => {
    const f: Fake = {
      mergeInfo: new Map([[1, { mergedAt: { status: 'available', value: at('2026-01-10T09:30:00.000Z') }, mergedAtMethod: 'merge_commit_date' }]]),
      calls: [],
    };
    h = harness({ repos: [repo(1)], prs: [merged(1, 1, ME, 10, NOT_COLLECTED)], prDetails: details(1) });
    await sync(h, f);
    expect(prRow(h, 1)).toEqual([{ status: 'available', reason: null, at: '2026-01-10T09:30:00.000Z', method: 'merge_commit_date' }]);
    expect(f.calls).toEqual(['merge #1']);
  });

  it('an unavailable answer stays unavailable and is never taken from updatedAt', async () => {
    const f: Fake = {
      mergeInfo: new Map([[1, { mergedAt: { status: 'unavailable', reason: 'provider_does_not_support' } }]]),
      calls: [],
    };
    h = harness({ repos: [repo(1)], prs: [merged(1, 1, ME, 10, NOT_COLLECTED)], prDetails: details(1) });
    await sync(h, f);
    const unavailable = [{ status: 'unavailable', reason: 'provider_does_not_support', at: null, method: null }];
    expect(prRow(h, 1)).toEqual(unavailable);
    expect(canonicalRow(h, 1)).toEqual([{ status: 'unavailable', reason: 'provider_does_not_support', at: null }]);
    expect(rows(h, 'SELECT updated_at FROM pull_request')).toEqual([{ updated_at: '2026-01-10T18:00:00.000Z' }]);
    expect(f.calls).toEqual(['merge #1']);

    // Still without an instant, so the next pr.details asks again; the answer is the same and so is the row.
    h.clock.advance(DAY);
    await sync(h, f);
    expect(f.calls).toEqual(['merge #1', 'merge #1']);
    expect(prRow(h, 1)).toEqual(unavailable);
  });

  it('a later listing with a native instant replaces a read one', async () => {
    const f: Fake = {
      mergeInfo: new Map([[1, { mergedAt: { status: 'available', value: at('2026-01-10T08:00:00.000Z') }, mergedAtMethod: 'activity_log' }]]),
      calls: [],
    };
    h = harness({ repos: [repo(1)], prs: [merged(1, 1, ME, 10, NOT_COLLECTED)], prDetails: details(1) });
    await sync(h, f);
    h.script.prs = [merged(1, 1, ME, 10, { status: 'available', value: at('2026-01-10T07:59:00.000Z') })];
    h.script.prs[0] = { ...h.script.prs[0], mergedAtMethod: 'native' } as PullRequestDTO;
    h.clock.advance(DAY);
    await sync(h, f);
    expect(prRow(h, 1)).toEqual([{ status: 'available', reason: null, at: '2026-01-10T07:59:00.000Z', method: 'native' }]);
    expect(f.calls).toEqual(['merge #1']);
  });

  it('reads merge info only for merged pull requests without an instant', async () => {
    const f: Fake = {
      mergeInfo: new Map([[1, { mergedAt: { status: 'available', value: at('2026-01-10T08:00:00.000Z') }, mergedAtMethod: 'activity_log' }]]),
      calls: [],
    };
    h = harness({
      repos: [repo(1)],
      prs: [
        merged(1, 1, ME, 10, NOT_COLLECTED),
        // Native instant from the listing.
        pullRequest(2, 1, ME, 11),
        noMethod(pullRequest(3, 1, ME, 12, { state: 'open', originalState: 'OPEN', mergedAt: { status: 'available', value: null } })),
        noMethod(pullRequest(4, 1, ME, 13, { state: 'closed', originalState: 'DECLINED', mergedAt: NOT_COLLECTED })),
      ],
      prDetails: details(1, 2, 3, 4),
    });
    await sync(h, f);
    expect(f.calls).toEqual(['merge #1']);
    expect(rows(h, 'SELECT number, merged_at_status AS status, merged_at_method AS method FROM pull_request ORDER BY number')).toEqual([
      { number: 1, status: 'available', method: 'activity_log' },
      { number: 2, status: 'available', method: 'native' },
      { number: 3, status: 'available', method: null },
      { number: 4, status: 'not_collected', method: null },
    ]);
  });

  it('without getPullRequestMergeInfo a not_collected instant stays not_collected', async () => {
    const f: Fake = { calls: [] };
    h = harness({ repos: [repo(1)], prs: [merged(1, 1, ME, 10, NOT_COLLECTED)], prDetails: details(1) });
    await sync(h, f);
    expect(prRow(h, 1)).toEqual([{ status: 'not_collected', reason: null, at: null, method: null }]);
  });
});

describe('merge instant of a per-repo listing', () => {
  const teammate = 'ext-mate-1';
  const me = { provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: ME, username: 'octocat' };

  it('reads kept merged pull requests once, keeps the instant on relisting, never reads one sync did not keep', async () => {
    const participated = { ...merged(3, 1, teammate, 9, NOT_COLLECTED), participants: [{ user: me, role: 'reviewer' as const, approved: true, state: 'approved' as const }] };
    const f: Fake = {
      mergeInfo: new Map<number, PullRequestMergeInfoDTO>([
        [1, { mergedAt: { status: 'available', value: at('2026-01-10T08:00:00.000Z') }, mergedAtMethod: 'activity_log' }],
        [3, { mergedAt: { status: 'available', value: at('2026-01-09T08:00:00.000Z') }, mergedAtMethod: 'merge_commit_date' }],
      ]),
      calls: [],
      repoPrs: new Map([['r1', [merged(1, 1, ME, 10, NOT_COLLECTED), merged(2, 1, teammate, 11, NOT_COLLECTED), participated]]]),
    };
    h = harness({ repos: [repo(1)], capabilities: { semantics: { prListing: 'per_repo' } }, prDetails: details(1, 2), detailCalls: [] });
    await sync(h, f);
    const stored = [{ status: 'available', reason: null, at: '2026-01-10T08:00:00.000Z', method: 'activity_log' }];
    // #2 (a teammate's, the viewer not involved) is not stored; #3 (the viewer reviewed it) is, under the reviewed stream.
    expect(rows(h, "SELECT number, json_extract(source_json, '$.stream') AS stream FROM pull_request ORDER BY number")).toEqual([
      { number: 1, stream: 'prs' },
      { number: 3, stream: 'reviewed_prs' },
    ]);
    expect(prRow(h, 1)).toEqual(stored);
    const participatedRow = [{ status: 'available', reason: null, at: '2026-01-09T08:00:00.000Z', method: 'merge_commit_date' }];
    expect(prRow(h, 3)).toEqual(participatedRow);
    expect([...f.calls].sort()).toEqual(['merge #1', 'merge #3']);

    h.clock.advance(DAY);
    await sync(h, f);
    expect(h.script.detailCalls?.filter((c) => c === 'reviews #1')).toEqual(['reviews #1', 'reviews #1']);
    expect(prRow(h, 1)).toEqual(stored);
    expect(canonicalRow(h, 1)).toEqual([{ status: 'available', reason: null, at: '2026-01-10T08:00:00.000Z' }]);
    expect(prRow(h, 3)).toEqual(participatedRow);
    expect([...f.calls].sort()).toEqual(['merge #1', 'merge #3']);
  });
});
