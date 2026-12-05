// Per-repo pull request listing (semantics.prListing 'per_repo'): every state asked for explicitly, an updatedSince
// bound that stops paging, only the viewer's own or participated pull requests stored, per-repo checkpoints and
// resume. Synthetic data only (example.test hosts, octocat-style logins).
import type { InstantUtc } from '@odw/domain';
import {
  ProviderFailure,
  type Cursor,
  type Page,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderError,
  type ProviderManifest,
  type ProviderRegistry,
  type PullRequestDTO,
  type PullRequestQuery,
} from '@odw/provider-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyncEngine } from '../engine.js';
import { adapterFor, BASE_URL, createHarness, PROVIDER, pullRequest, repo, silentLogger, type Harness, type Script } from '../test-support/harness.js';
import type { TestableSyncEngine } from '../types.js';

let h: Harness;
afterEach(() => h.close());

const ME = 'ext-k1';
const at = (s: string): InstantUtc => s as InstantUtc;
const user = (id: string) => ({ provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: id, username: id });
const rows = <T>(x: Harness, sql: string, ...p: unknown[]) => x.handle.sqlite.prepare(sql).all(...p) as T[];
const PER_REPO = { semantics: { prListing: 'per_repo' } };

/** Per-repo listing state of the fake provider. */
interface RepoListing {
  /** Per external repository id: every pull request of the repository (anyone's). */
  prs: Map<string, PullRequestDTO[]>;
  /** Every repo-scoped query, in call order. */
  queries: PullRequestQuery[];
  /** Pages served, as `<repo>@<offset>`. */
  pages: string[];
  /** Per external repository id: the error a listing fails with (before its first page). */
  fails?: Map<string, ProviderError>;
  /** Fails once, before serving the page at this offset of this repository. */
  failOnce?: { repo: string; offset: number; error: ProviderError };
}

/**
 * The harness adapter with `listPullRequests` answering repo scopes like a provider that ignores `updatedSince`
 * server-side: only the asked states (open only when none are given), newest-updated first, two per page.
 */
function withRepoListing(base: ProviderAdapter, l: RepoListing): ProviderAdapter {
  const viewer = base.listPullRequests.bind(base);
  return Object.assign(base, {
    listPullRequests: (q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> => {
      if (q.scope === 'viewer') return viewer(q, signal);
      const ext = q.scope.repo.externalRepositoryId;
      l.queries.push(q);
      return (async function* () {
        const fail = l.fails?.get(ext);
        if (fail !== undefined) throw new ProviderFailure(fail);
        const states = q.states.length > 0 ? q.states : ['open'];
        const all = (l.prs.get(ext) ?? [])
          .filter((p) => states.includes(p.state))
          .sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
        for (let i = q.cursor === undefined ? 0 : Number(q.cursor); i < all.length; i += 2) {
          if (l.failOnce !== undefined && l.failOnce.repo === ext && l.failOnce.offset === i) {
            const error = l.failOnce.error;
            delete l.failOnce;
            throw new ProviderFailure(error);
          }
          l.pages.push(`${ext}@${i}`);
          yield { items: all.slice(i, i + 2), ...(i + 2 < all.length ? { next: String(i + 2) as Cursor } : {}) };
        }
        if (all.length === 0) yield { items: [] };
      })();
    },
  });
}

function engineFor(x: Harness, l: RepoListing): TestableSyncEngine {
  const registry: ProviderRegistry = {
    register: () => undefined,
    list: () => [],
    get: () => ({
      manifest: { authMethods: [{ id: 'pat', access: 'read_only' }] } as unknown as ProviderManifest,
      create: (_deps: ProviderDeps, conn: { connectionId: string }) => withRepoListing(adapterFor(x.script, conn.connectionId), l),
    }),
  };
  return createSyncEngine({
    db: x.handle.db,
    registry,
    providerDeps: () => Promise.resolve({} as ProviderDeps),
    clock: x.clock,
    logger: silentLogger,
  });
}

async function sync(x: Harness, l: RepoListing): Promise<TestableSyncEngine> {
  const e = engineFor(x, l);
  e.start();
  e.requestSync('k1', 'manual');
  await e.settled();
  await e.stop();
  return e;
}

const teammate = 'ext-mate-1';
const old = (n: number, day: number) =>
  pullRequest(n, 1, ME, 1, {
    createdAt: at(new Date(Date.UTC(2024, 11, day)).toISOString()),
    updatedAt: at(new Date(Date.UTC(2024, 11, day)).toISOString()),
  });

function listing(): RepoListing {
  return {
    prs: new Map([
      [
        'r1',
        [
          pullRequest(1, 1, ME, 10),
          // A teammate's pull request with other participants only: never stored.
          pullRequest(2, 1, teammate, 12, {
            state: 'open',
            originalState: 'OPEN',
            mergedAt: { status: 'available', value: null },
            participants: [{ user: user('ext-mate-2'), role: 'reviewer', approved: false, state: null }],
          }),
          // A teammate's pull request the viewer reviewed: stored, read like a reviewed one.
          pullRequest(3, 1, teammate, 14, {
            participants: [
              { user: user('ext-mate-2'), role: 'participant', approved: false, state: null },
              { user: user(ME), role: 'reviewer', approved: true, state: 'approved' },
            ],
          }),
          pullRequest(4, 1, ME, 5, {
            state: 'closed',
            originalState: 'DECLINED',
            mergedAt: { status: 'available', value: null },
          }),
          // Updated before the range start: paging stops at the first of them.
          old(7, 20),
          old(8, 10),
          old(9, 5),
        ],
      ],
      [
        'r2',
        [
          pullRequest(5, 2, teammate, 11),
          pullRequest(6, 2, ME, 13, { state: 'open', originalState: 'OPEN', mergedAt: { status: 'available', value: null } }),
          // An author without a provider id passes the viewer walk's filter but never a shared repository's.
          pullRequest(10, 2, ME, 9, { author: { provider: PROVIDER, instanceBaseUrl: BASE_URL, username: 'ghost' } }),
        ],
      ],
    ]),
    queries: [],
    pages: [],
  };
}

function script(): Script {
  const reviewer = user('ext-mate-2');
  return {
    repos: [repo(1), repo(2)],
    capabilities: PER_REPO,
    prDetails: new Map([
      [1, { shas: [], reviews: [{ reviewer, state: 'approved', eventDate: { status: 'available', value: at('2026-01-10T05:00:00.000Z') } }], comments: [] }],
      [
        3,
        {
          shas: [],
          reviews: [
            { reviewer: user(ME), state: 'approved', eventDate: { status: 'available', value: at('2026-01-14T05:00:00.000Z') } },
            { reviewer, state: 'changes_requested', eventDate: { status: 'available', value: at('2026-01-14T04:00:00.000Z') } },
          ],
          comments: [
            { externalId: 'c-me', author: user(ME), createdAt: at('2026-01-14T03:00:00.000Z'), kind: 'general' },
            { externalId: 'c-mate', author: reviewer, createdAt: at('2026-01-14T03:30:00.000Z'), kind: 'inline' },
          ],
        },
      ],
    ]),
    detailCalls: [],
    adapterCalls: [],
  };
}

function harness(s: Script = script()): Harness {
  const x = createHarness(s);
  x.addConnection('k1');
  return x;
}

describe('per-repo pull request listing', () => {
  it('asks every tracked repository for every state from the range start, newest-updated first', async () => {
    const l = listing();
    h = harness();
    await sync(h, l);
    expect(l.queries.map((q) => q.scope !== 'viewer' && q.scope.repo.externalRepositoryId).sort()).toEqual(['r1', 'r2']);
    for (const q of l.queries) {
      expect([...q.states].sort()).toEqual(['closed', 'merged', 'open']);
      expect(q).toMatchObject({ order: 'updated_desc', updatedSince: '2025-01-01T00:00:00.000Z' });
      expect(q.createdSince).toBeUndefined();
      expect(q.cursor).toBeUndefined();
    }
    // The viewer-wide walk is not used at all.
    expect(h.script.adapterCalls?.filter((c) => c === 'listPullRequests')).toEqual([]);
  });

  it("stores the viewer's own and participated pull requests only, read in full and reviewed-only respectively", async () => {
    const l = listing();
    h = harness();
    await sync(h, l);
    expect(
      rows(h, "SELECT number, author_user_id AS author, json_extract(source_json, '$.stream') AS stream FROM pull_request ORDER BY number"),
    ).toEqual([
      { number: 1, author: ME, stream: 'prs' },
      { number: 3, author: teammate, stream: 'reviewed_prs' },
      { number: 4, author: ME, stream: 'prs' },
      { number: 6, author: ME, stream: 'prs' },
    ]);
    expect(rows(h, 'SELECT number FROM canonical_pull_request ORDER BY number')).toEqual([{ number: 1 }, { number: 3 }, { number: 4 }, { number: 6 }]);
    // Full details for the viewer's own; no commit list for the participated one.
    const calls = h.script.detailCalls ?? [];
    expect(calls).toEqual(expect.arrayContaining(['commits #1', 'reviews #1', 'comments #1', 'commits #4', 'commits #6']));
    expect(calls).toEqual(expect.arrayContaining(['reviews #3', 'comments #3']));
    expect(calls).not.toContain('commits #3');
    for (const n of [2, 5, 7, 8, 9, 10]) expect(calls.filter((c) => c.endsWith(` #${n}`))).toEqual([]);
    // On the participated pull request only the viewer's own review and comment are kept.
    expect(
      rows(
        h,
        `SELECT c.number, r.reviewer_user_id AS who, r.state FROM review r JOIN canonical_pull_request c ON c.id = r.canonical_pull_request_id
         ORDER BY c.number, r.state`,
      ),
    ).toEqual([
      { number: 1, who: 'ext-mate-2', state: 'approved' },
      { number: 3, who: ME, state: 'approved' },
    ]);
    expect(rows(h, 'SELECT comment_key FROM review_comment')).toEqual([{ comment_key: 'c-me' }]);
  });

  it('stops paging at the first pull request updated before the bound', async () => {
    const l = listing();
    h = harness();
    await sync(h, l);
    // r1 newest-updated first: [#3, #2] [#1, #4] [#7, #8] [#9]; #7 is older than the range start, so [#9] is never read.
    expect(l.pages.filter((p) => p.startsWith('r1@'))).toEqual(['r1@0', 'r1@2', 'r1@4']);
    expect(rows(h, "SELECT cursor, status FROM sync_checkpoint WHERE stream = 'prs' AND repository_id IS NOT NULL")).toEqual([
      { cursor: null, status: 'idle' },
      { cursor: null, status: 'idle' },
    ]);
    expect(rows(h, "SELECT COUNT(*) AS n FROM sync_checkpoint WHERE stream = 'prs' AND repository_id IS NULL")).toEqual([{ n: 0 }]);
  });

  it('walks incrementally from each repository watermark minus the overlap', async () => {
    const l = listing();
    h = harness();
    await sync(h, l);
    // Watermarks: the newest update listed in the window, whoever's pull request it was (r1: #3 on day 14, r2: #6 on day 13).
    expect(
      rows(
        h,
        `SELECT r.external_repository_id AS repo, c.high_watermark AS hw FROM sync_checkpoint c JOIN repository r ON r.id = c.repository_id
         WHERE c.stream = 'prs' ORDER BY repo`,
      ),
    ).toEqual([
      { repo: 'r1', hw: '2026-01-14T00:00:00.000Z' },
      { repo: 'r2', hw: '2026-01-13T00:00:00.000Z' },
    ]);
    l.queries.length = 0;
    l.pages.length = 0;
    h.clock.advance(86_400_000);
    await sync(h, l);
    const since = Object.fromEntries(l.queries.map((q) => [q.scope !== 'viewer' ? q.scope.repo.externalRepositoryId : '', q.updatedSince]));
    expect(since).toEqual({ r1: '2026-01-07T00:00:00.000Z', r2: '2026-01-06T00:00:00.000Z' });
    for (const q of l.queries) expect([...q.states].sort()).toEqual(['closed', 'merged', 'open']);
    // r1: [#3, #2] [#1, #4]; #4 (day 5) is before the bound, so the walk ends there.
    expect(l.pages.filter((p) => p.startsWith('r1@'))).toEqual(['r1@0', 'r1@2']);
    expect(rows(h, 'SELECT COUNT(*) AS n FROM pull_request')).toEqual([{ n: 4 }]);
  });

  it('resumes an interrupted repository walk from its stored cursor with the same bound', async () => {
    const l = { ...listing(), failOnce: { repo: 'r1', offset: 2, error: { kind: 'Transient', status: 503, retryable: true } as ProviderError } };
    h = harness();
    const e = engineFor(h, l);
    e.start();
    e.requestSync('k1', 'manual');
    await e.settled();
    expect(rows(h, "SELECT state FROM sync_job WHERE type = 'prs'")).toEqual([{ state: 'retry_scheduled' }]);
    // The first page's rows committed with the cursor; the watermark is not set yet.
    expect(
      rows(
        h,
        `SELECT c.cursor, c.status, c.high_watermark AS hw FROM sync_checkpoint c JOIN repository r ON r.id = c.repository_id
         WHERE c.stream = 'prs' AND r.external_repository_id = 'r1'`,
      ),
    ).toEqual([{ cursor: '2', status: 'in_progress', hw: null }]);
    expect(
      rows(
        h,
        `SELECT p.number FROM pull_request p JOIN repository r ON r.id = p.repository_id WHERE r.external_repository_id = 'r1'
         ORDER BY p.number`,
      ),
    ).toEqual([{ number: 3 }]);
    h.clock.advance(2_000);
    await new Promise((r) => setImmediate(r));
    await e.settled();
    await e.stop();
    const r1 = l.queries.filter((q) => q.scope !== 'viewer' && q.scope.repo.externalRepositoryId === 'r1');
    expect(r1.map((q) => [q.updatedSince, q.cursor])).toEqual([
      ['2025-01-01T00:00:00.000Z', undefined],
      ['2025-01-01T00:00:00.000Z', '2'],
    ]);
    // The resumed walk did not read the first page again.
    expect(l.pages.filter((p) => p.startsWith('r1@'))).toEqual(['r1@0', 'r1@2', 'r1@4']);
    expect(rows(h, 'SELECT number FROM pull_request ORDER BY number')).toEqual([{ number: 1 }, { number: 3 }, { number: 4 }, { number: 6 }]);
  });

  it('a repository answering NotFound or Forbidden records access_lost and the walk goes on', async () => {
    const l = {
      ...listing(),
      fails: new Map<string, ProviderError>([['r1', { kind: 'Forbidden', cause: 'unknown' }]]),
    };
    h = harness();
    await sync(h, l);
    expect(rows(h, 'SELECT number FROM pull_request ORDER BY number')).toEqual([{ number: 6 }]);
    expect(
      rows(
        h,
        `SELECT r.external_repository_id AS repo, i.stream, i.code, i.detail_json AS detail, i.resolved_at FROM sync_issue i
         JOIN repository r ON r.id = i.repository_id`,
      ),
    ).toEqual([{ repo: 'r1', stream: 'prs', code: 'access_lost', detail: JSON.stringify({ kind: 'Forbidden' }), resolved_at: null }]);
    expect(rows(h, "SELECT state FROM sync_job WHERE type = 'prs'")).toEqual([{ state: 'partial' }]);
    // The next run that lists the repository again resolves the issue; NotFound is handled the same way.
    l.fails = new Map([['r2', { kind: 'NotFound', resource: 'repository' }]]);
    h.clock.advance(86_400_000);
    await sync(h, l);
    expect(
      rows(
        h,
        `SELECT r.external_repository_id AS repo, i.resolved_at IS NOT NULL AS resolved FROM sync_issue i
         JOIN repository r ON r.id = i.repository_id WHERE i.code = 'access_lost' ORDER BY repo`,
      ),
    ).toEqual([
      { repo: 'r1', resolved: 1 },
      { repo: 'r2', resolved: 0 },
    ]);
    // r1 was read from its range start (no watermark was set while it failed).
    expect(l.queries.filter((q) => q.scope !== 'viewer' && q.scope.repo.externalRepositoryId === 'r1').map((q) => q.updatedSince)).toEqual([
      '2025-01-01T00:00:00.000Z',
      '2025-01-01T00:00:00.000Z',
    ]);
    expect(rows(h, 'SELECT number FROM pull_request ORDER BY number')).toEqual([{ number: 1 }, { number: 3 }, { number: 4 }, { number: 6 }]);
  });

  it('an excluded or lost repository is not listed', async () => {
    const l = listing();
    h = harness();
    await sync(h, l);
    h.handle.sqlite.prepare("UPDATE repository SET excluded_by_user = 1 WHERE external_repository_id = 'r1'").run();
    l.queries.length = 0;
    h.clock.advance(86_400_000);
    await sync(h, l);
    expect(l.queries.map((q) => q.scope !== 'viewer' && q.scope.repo.externalRepositoryId)).toEqual(['r2']);
  });
});

describe('viewer-authored listing is unchanged', () => {
  function viewerScript(): Script {
    return {
      repos: [repo(1), repo(2)],
      prs: [
        pullRequest(1, 1, ME, 10),
        pullRequest(2, 2, ME, 20, { state: 'open', originalState: 'OPEN', mergedAt: { status: 'available', value: null } }),
        pullRequest(3, 1, 'someone-else', 15),
        pullRequest(4, 9, ME, 16),
      ],
      prDetails: new Map([[1, { shas: [], reviews: [], comments: [] }]]),
      prQueries: [],
      detailCalls: [],
      adapterCalls: [],
    };
  }

  for (const caps of [undefined, { semantics: { prListing: 'viewer_authored' } }]) {
    it(`semantics ${caps === undefined ? 'absent' : 'viewer_authored'}: one viewer walk, the same calls as before`, async () => {
      const l = listing();
      h = harness({ ...viewerScript(), ...(caps === undefined ? {} : { capabilities: caps }) });
      await sync(h, l);
      h.clock.advance(86_400_000);
      await sync(h, l);
      expect(l.queries).toEqual([]);
      expect(h.script.prQueries).toEqual([
        { scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'created_desc', createdSince: '2025-01-01T00:00:00.000Z' },
        { scope: 'viewer', states: ['open', 'merged', 'closed'], order: 'updated_desc', updatedSince: '2026-01-13T00:00:00.000Z' },
      ]);
      // The second walk reads from 2026-01-13: only #2 (day 20) is listed and read again.
      expect([...(h.script.detailCalls ?? [])].sort()).toEqual(
        ['commits #1', 'comments #1', 'reviews #1', 'commits #2', 'comments #2', 'reviews #2', 'commits #2', 'comments #2', 'reviews #2'].sort(),
      );
      const counts: Record<string, number> = {};
      for (const c of h.script.adapterCalls ?? []) if (/PullRequest|Review/.test(c)) counts[c] = (counts[c] ?? 0) + 1;
      expect(counts).toEqual({ listPullRequests: 2, listPullRequestCommits: 3, listReviews: 3, listReviewComments: 3 });
      expect(rows(h, "SELECT number, json_extract(source_json, '$.stream') AS stream FROM pull_request ORDER BY number")).toEqual([
        { number: 1, stream: 'prs' },
        { number: 2, stream: 'prs' },
      ]);
      expect(rows(h, "SELECT repository_id IS NULL AS conn_wide FROM sync_checkpoint WHERE stream = 'prs'")).toEqual([{ conn_wide: 1 }]);
    });
  }
});
