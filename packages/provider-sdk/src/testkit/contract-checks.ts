// Provider contract checks (report §9.2, §16): one list of runner-agnostic checks every adapter must pass against its
// MSW fixtures. No test-runner or MSW import here: each check is an async function that throws on failure.
import { isDeepStrictEqual } from 'node:util';
import type { CapabilityKey, InstantUtc, Sha } from '@odw/domain';
import { toInstantUtc } from '@odw/domain';
import { isAbortError } from '../abort.js';
import { MAX_CO_AUTHORS, isPrimaryAuthorEntry } from '../co-authors.js';
import type { AllowedRouteCategory, ConnectionConfig, ProviderAdapter, ProviderFactory } from '../contract.js';
import type { CommitDTO, CommitQuery, Page, PullRequestQuery, PullRequestRef, RepoRef } from '../dto.js';
import { isProviderFailure, type ProviderErrorKind } from '../errors.js';
import { assertRequestAllowed } from '../http/guard.js';
import type { Credentials } from '../infra.js';
import { createProviderRegistry } from '../registry.js';
import { dtoSchemas, parseDto } from '../schemas.js';
import type { TestDeps } from './deps.js';

export type ContractScenario = 'happy' | 'http401' | 'http403' | 'http404' | 'http429' | 'http5xx' | 'unsupported';

export interface ContractCheck {
  name: string;
  /** Resolves on success, throws a descriptive Error on failure. */
  run(): Promise<void>;
}

export interface ContractCheckOptions {
  factory: ProviderFactory;
  /** Fresh deps per call (createTestDeps); called after `scenarios.use`. */
  makeDeps: () => TestDeps;
  conn: ConnectionConfig;
  /** A repository present in the 'happy' fixtures. */
  repo: RepoRef;
  /** A pull request of `repo` present in the 'happy' fixtures; enables the PR sub-resource calls. */
  pr?: PullRequestRef;
  /** Switches the fixture set (e.g. `server.resetHandlers(...fixtureHandlers(sets[name]))`). */
  scenarios: { use(name: ContractScenario): void | Promise<void> };
  /** Overrides of the default commit and pull-request queries (see below). */
  queries?: { commits?: CommitQuery; pullRequests?: PullRequestQuery };
  /**
   * The pull-request query of the DTO checks, used instead of the viewer query when set (providers whose
   * `semantics.prListing` is 'per_repo' list `{ scope: { repo } }`). `queries.pullRequests` wins when both are set.
   */
  pullRequestQuery?: PullRequestQuery;
}

/** How many listed commit shas the DTO checks hand to `getCommitDetails`. */
const COMMIT_DETAIL_SAMPLE = 5;

const ALL_CATEGORIES: readonly AllowedRouteCategory[] = ['read', 'graphql_read', 'token', 'revoke'];
const DAY_MS = 86_400_000;

const EXPECTED_ERRORS: ReadonlyArray<[ContractScenario, ProviderErrorKind]> = [
  ['http401', 'AuthExpired'],
  ['http403', 'Forbidden'],
  ['http404', 'NotFound'],
  ['http429', 'RateLimited'],
  ['http5xx', 'Transient'],
];

/** Capability key -> how to call the method that serves it (only methods callable from repo/pr). */
type CapabilityProbe = (a: ProviderAdapter, repo: RepoRef, pr: PullRequestRef | undefined, range: { from: InstantUtc; to: InstantUtc }, s: AbortSignal) =>
  | { kind: 'iterable'; run: () => AsyncIterable<Page<unknown>> }
  | { kind: 'availability'; run: () => Promise<{ status: string }> }
  | undefined;

const CAPABILITY_PROBES: Record<string, CapabilityProbe> = {
  branches: (a, repo, _pr, _r, s) => (a.listBranches === undefined ? undefined : { kind: 'iterable', run: () => a.listBranches!(repo, {}, s) }),
  reviews: (a, _repo, pr, _r, s) => (a.listReviews === undefined || pr === undefined ? undefined : { kind: 'iterable', run: () => a.listReviews!(pr, s) }),
  reviewComments: (a, _repo, pr, _r, s) =>
    a.listReviewComments === undefined || pr === undefined ? undefined : { kind: 'iterable', run: () => a.listReviewComments!(pr, s) },
  languages: (a, repo, _pr, _r, s) => (a.getLanguages === undefined ? undefined : { kind: 'availability', run: () => a.getLanguages!(repo, s) }),
  contributionCalendar: (a, _repo, _pr, r, s) =>
    a.getContributionCalendar === undefined ? undefined : { kind: 'availability', run: () => a.getContributionCalendar!(r, s) },
};

function fail(check: string, detail: string): never {
  throw new Error(`contract check failed [${check}]: ${detail}`);
}

async function drain<T>(it: AsyncIterable<Page<T>>): Promise<Array<Page<T>>> {
  const pages: Array<Page<T>> = [];
  for await (const page of it) pages.push(page);
  return pages;
}

function itemsOf<T>(pages: ReadonlyArray<Page<T>>): T[] {
  return pages.flatMap((p) => p.items);
}

function describeError(e: unknown): string {
  if (isProviderFailure(e)) return `ProviderFailure ${e.error.kind}`;
  if (isAbortError(e)) return 'AbortError';
  return e instanceof Error ? `${e.name}: ${e.message}` : 'non-Error thrown';
}

/**
 * Contract 1.2.0 `CommitDTO.coAuthors` invariants beyond the schema: when present the list holds at most 20
 * entries, each entry carries only `email` and `externalUserId` (never a name or login), at least one of them, a
 * normalised (trimmed, lower-cased) email, no entry naming the primary author, and no duplicate entry.
 */
export function coAuthorViolation(c: CommitDTO): string | undefined {
  const list: unknown = (c as { coAuthors?: unknown }).coAuthors;
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) return 'coAuthors is not an array';
  if (list.length > MAX_CO_AUTHORS) return `coAuthors has ${list.length} entries (at most ${MAX_CO_AUTHORS})`;
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const entry: unknown = list[i];
    if (typeof entry !== 'object' || entry === null) return `coAuthors[${i}] is not an object`;
    const keys = Object.keys(entry).sort();
    if (keys.length !== 2 || keys[0] !== 'email' || keys[1] !== 'externalUserId') return `coAuthors[${i}] has keys ${keys.join(',')} (only email, externalUserId)`;
    const { email, externalUserId } = entry as { email: unknown; externalUserId: unknown };
    if (email !== null && typeof email !== 'string') return `coAuthors[${i}].email is not a string or null`;
    if (externalUserId !== null && typeof externalUserId !== 'string') return `coAuthors[${i}].externalUserId is not a string or null`;
    if ((email === null || email === '') && (externalUserId === null || externalUserId === '')) return `coAuthors[${i}] has neither email nor externalUserId`;
    if (typeof email === 'string' && email !== email.trim().toLowerCase()) return `coAuthors[${i}].email is not normalised`;
    if (isPrimaryAuthorEntry({ email, externalUserId }, c.author)) return `coAuthors[${i}] is the primary author`;
    const key = JSON.stringify([email, externalUserId]);
    if (seen.has(key)) return `coAuthors[${i}] is a duplicate`;
    seen.add(key);
  }
  return undefined;
}

function secretsOf(creds: Credentials): string[] {
  if (creds.kind === 'token') return [creds.token.reveal()];
  const out = [creds.tokens.accessToken.reveal()];
  if (creds.tokens.refreshToken !== undefined) out.push(creds.tokens.refreshToken.reveal());
  return out;
}

/**
 * The adapter contract as a list of checks. Each check selects its scenario, builds fresh deps, and at the end
 * verifies that every recorded request passes the request guard and that no log entry or URL contains a credential.
 *
 * Calls made, with their fixtures needs (scenario 'happy' unless noted):
 * 1. registry: `createProviderRegistry().register(factory)` (no requests).
 * 2. `listRepositories({})` until exhausted: at least 2 pages.
 * 3. `listRepositories({ cursor })` for every `next` of (2): must yield exactly the remaining items.
 * 4. abort between pages of `listRepositories`: no request after the abort, rejects with AbortError.
 * 5. abort while the 2nd request of `listRepositories` is being sent: rejects with AbortError, nothing after it.
 * 6. scenarios http401/http403/http404/http429/http5xx: the first page of `listRepositories({})` throws
 *    ProviderFailure AuthExpired/Forbidden/NotFound/RateLimited/Transient (Transient with status >= 500).
 * 7. DTO validity, every page drained and every item parsed with `dtoSchemas`:
 *    `listRepositories({})`; `listCommits(repo, queries.commits ?? { ref: repo.defaultBranch ?? { all: true },
 *    fields: 'full' })`; `listPullRequests(queries.pullRequests ?? { scope: 'viewer', states: ['open', 'merged',
 *    'closed'], order: 'updated_desc' })`; and when implemented: `listBranches(repo, {})`,
 *    `listContributedRepositories({ from: now - 365 d, to: now })`, `listReviewedPullRequests` (same range),
 *    `getLanguages(repo)`,
 *    `getContributionCalendar({ from: now - 365 d, to: now })`, `getCommitDetails(repo, <first 5 listed commit shas>)`
 *    (items must be for requested shas), and with `pr`: `getPullRequestMergeInfo(pr)`, `listPullRequestCommits(pr, {})`,
 *    `listReviews(pr)`, `listReviewComments(pr)`. `now` is `deps.clock.now()` when the run starts. The pull-request
 *    query is `queries.pullRequests ?? pullRequestQuery ?? <viewer query>`. Every listed commit also passes
 *    {@link coAuthorViolation} (contract 1.2.0 `coAuthors` invariants).
 * 8. idempotence: (7) twice with fresh deps gives deep-equal output.
 * 9. scenario 'unsupported': `resolveCapabilities()` reports at least one 'unavailable' key, and for each such key among
 *    branches, reviews, reviewComments (with `pr`), languages and contributionCalendar whose method exists, the method
 *    returns `unavailable` or throws ProviderFailure Unsupported.
 */
export function contractChecks(o: ContractCheckOptions): ContractCheck[] {
  const docs = o.factory.graphqlDocuments;

  async function setup(scenario: ContractScenario): Promise<{ deps: TestDeps; adapter: ProviderAdapter }> {
    await o.scenarios.use(scenario);
    const deps = o.makeDeps();
    return { deps, adapter: o.factory.create(deps, o.conn) };
  }

  async function verifyHygiene(check: string, deps: TestDeps): Promise<void> {
    const policy = {
      manifest: o.factory.manifest,
      baseUrl: new URL(deps.baseUrl),
      categories: ALL_CATEGORIES,
      ...(docs === undefined ? {} : { graphqlDocuments: docs }),
    };
    deps.requests.forEach((req, i) => {
      try {
        assertRequestAllowed(policy, req);
      } catch (e) {
        fail(check, `request #${i + 1} (${req.method} ${req.url.pathname}) is not allowed: ${describeError(e)}`);
      }
    });
    const secrets = secretsOf(await deps.credentials.get(new AbortController().signal)).filter((s) => s.length >= 4);
    const logText = JSON.stringify(deps.logs);
    for (const secret of secrets) {
      if (logText.includes(secret)) fail(check, 'a credential appears in the logs');
      if (deps.requests.some((r) => r.url.href.includes(secret) || (r.body ?? '').includes(secret))) {
        fail(check, 'a credential appears in a request URL or body');
      }
    }
  }

  async function collectAll(adapter: ProviderAdapter, deps: TestDeps, check: string): Promise<Record<string, unknown>> {
    const signal = new AbortController().signal;
    const now = deps.clock.now().getTime();
    const range = { from: toInstantUtc(now - 365 * DAY_MS), to: toInstantUtc(now) };
    const out: Record<string, unknown> = {};
    const parseAll = <T>(name: keyof typeof dtoSchemas, items: unknown[]): T[] =>
      items.map((item, i) => {
        try {
          return parseDto(dtoSchemas[name] as never, item) as T;
        } catch (e) {
          return fail(check, `${name} item ${i}: ${isProviderFailure(e) && e.error.kind === 'InvalidResponse' ? e.error.detail : describeError(e)}`);
        }
      });
    const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        out[label] = await fn();
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('contract check failed')) throw e;
        fail(check, `${label} threw ${describeError(e)}`);
      }
    };

    await run('repositories', async () => parseAll('repository', itemsOf(await drain(adapter.listRepositories({}, signal)))));
    const commitQuery: CommitQuery = o.queries?.commits ?? { ref: o.repo.defaultBranch ?? { all: true }, fields: 'full' };
    await run('commits', async () => {
      const listed = parseAll<CommitDTO>('commit', itemsOf(await drain(adapter.listCommits(o.repo, commitQuery, signal))));
      listed.forEach((c, i) => {
        const violation = coAuthorViolation(c);
        if (violation !== undefined) fail(check, `commit item ${i}: ${violation}`);
      });
      return listed;
    });
    const commits = out['commits'] as Array<{ sha: Sha }>;
    const prQuery: PullRequestQuery = o.queries?.pullRequests ??
      o.pullRequestQuery ?? {
        scope: 'viewer',
        states: ['open', 'merged', 'closed'],
        order: 'updated_desc',
      };
    await run('pullRequests', async () => parseAll('pullRequest', itemsOf(await drain(adapter.listPullRequests(prQuery, signal)))));
    if (adapter.listBranches !== undefined) {
      const listBranches = adapter.listBranches.bind(adapter);
      await run('branches', async () => parseAll('branch', itemsOf(await drain(listBranches(o.repo, {}, signal)))));
    }
    if (adapter.listContributedRepositories !== undefined) {
      const list = adapter.listContributedRepositories.bind(adapter);
      await run('contributedRepositories', async () => parseAll('contributedRepository', itemsOf(await drain(list(range, signal)))));
    }
    if (adapter.listReviewedPullRequests !== undefined) {
      const list = adapter.listReviewedPullRequests.bind(adapter);
      await run('reviewedPullRequests', async () => parseAll('pullRequest', itemsOf(await drain(list(range, signal)))));
    }
    if (adapter.getLanguages !== undefined) {
      const get = adapter.getLanguages.bind(adapter);
      await run('languages', async () => {
        const r = await get(o.repo, signal);
        return r.status === 'available' ? parseAll('language', r.value) : r;
      });
    }
    if (adapter.getContributionCalendar !== undefined) {
      const get = adapter.getContributionCalendar.bind(adapter);
      await run('contributionCalendar', async () => {
        const r = await get(range, signal);
        return r.status === 'available' ? parseAll('contributionCalendar', [r.value]) : r;
      });
    }
    if (adapter.getCommitDetails !== undefined) {
      const get = adapter.getCommitDetails.bind(adapter);
      const shas = commits.slice(0, COMMIT_DETAIL_SAMPLE).map((c) => c.sha);
      await run('commitDetails', async () => {
        const entries = parseAll<{ sha: Sha }>('commitDetailEntry', itemsOf(await drain(get(o.repo, shas, signal))));
        entries.forEach((e, i) => {
          if (!shas.includes(e.sha)) fail(check, `commitDetailEntry item ${i} is for a sha that was not requested`);
        });
        return entries;
      });
    }
    const pr = o.pr;
    if (pr !== undefined) {
      if (adapter.getPullRequestMergeInfo !== undefined) {
        const get = adapter.getPullRequestMergeInfo.bind(adapter);
        await run('pullRequestMergeInfo', async () => parseAll('pullRequestMergeInfo', [await get(pr, signal)])[0]);
      }
      if (adapter.listPullRequestCommits !== undefined) {
        const list = adapter.listPullRequestCommits.bind(adapter);
        await run('pullRequestCommits', async () => {
          const shas = itemsOf(await drain(list(pr, {}, signal)));
          shas.forEach((sha, i) => {
            if (typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) fail(check, `pullRequestCommits item ${i} is not a full sha`);
          });
          return shas;
        });
      }
      if (adapter.listReviews !== undefined) {
        const list = adapter.listReviews.bind(adapter);
        await run('reviews', async () => parseAll('review', itemsOf(await drain(list(pr, signal)))));
      }
      if (adapter.listReviewComments !== undefined) {
        const list = adapter.listReviewComments.bind(adapter);
        await run('reviewComments', async () => parseAll('reviewComment', itemsOf(await drain(list(pr, signal)))));
      }
    }
    return out;
  }

  const checks: ContractCheck[] = [];
  const add = (name: string, run: () => Promise<void>): void => {
    checks.push({ name, run });
  };

  add('manifest registers in a fresh registry', async () => {
    try {
      createProviderRegistry().register(o.factory);
    } catch (e) {
      fail('manifest', describeError(e));
    }
  });

  add('listRepositories paginates (at least 2 pages) and is exhausted', async () => {
    const check = 'pagination';
    const { deps, adapter } = await setup('happy');
    const pages = await drain(adapter.listRepositories({}, new AbortController().signal));
    if (pages.length < 2) fail(check, `expected at least 2 pages, got ${pages.length}`);
    pages.forEach((p, i) => {
      const last = i === pages.length - 1;
      if (last && p.next !== undefined) fail(check, 'the last page still has a next cursor');
      if (!last && p.next === undefined) fail(check, `page ${i} has no next cursor but more pages followed`);
    });
    await verifyHygiene(check, deps);
  });

  add('listRepositories resumes from every cursor', async () => {
    const check = 'resume';
    const first = await setup('happy');
    const pages = await drain(first.adapter.listRepositories({}, new AbortController().signal));
    await verifyHygiene(check, first.deps);
    for (let i = 0; i < pages.length; i++) {
      const cursor = (pages[i] as Page<unknown>).next;
      if (cursor === undefined) continue;
      const { deps, adapter } = await setup('happy');
      const resumed = itemsOf(await drain(adapter.listRepositories({ cursor }, new AbortController().signal)));
      const expected = itemsOf(pages.slice(i + 1));
      if (!isDeepStrictEqual(resumed, expected)) fail(check, `resuming after page ${i} did not yield the remaining items`);
      await verifyHygiene(check, deps);
    }
  });

  add('abort between pages stops the walk without further requests', async () => {
    const check = 'abort-between-pages';
    const { deps, adapter } = await setup('happy');
    const ac = new AbortController();
    const it = adapter.listRepositories({}, ac.signal)[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done === true) fail(check, 'no first page');
    const sent = deps.requests.length;
    ac.abort();
    try {
      const r = await it.next();
      if (r.done !== true) fail(check, 'a page was yielded after the abort');
      fail(check, 'the walk ended normally instead of rejecting with AbortError');
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('contract check failed')) throw e;
      if (!isAbortError(e)) fail(check, `expected AbortError, got ${describeError(e)}`);
    } finally {
      await it.return?.();
    }
    if (deps.requests.length !== sent) fail(check, `${deps.requests.length - sent} request(s) sent after the abort`);
    await verifyHygiene(check, deps);
  });

  add('abort during the second request rejects with AbortError', async () => {
    const check = 'abort-in-flight';
    const { deps, adapter } = await setup('happy');
    const ac = new AbortController();
    deps.hooks.beforeSend = () => {
      if (deps.requests.length === 2) ac.abort();
    };
    try {
      await drain(adapter.listRepositories({}, ac.signal));
      fail(check, 'the walk completed although the signal was aborted');
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('contract check failed')) throw e;
      if (!isAbortError(e)) fail(check, `expected AbortError, got ${describeError(e)}`);
    }
    if (deps.requests.length !== 2) fail(check, `expected exactly 2 requests, got ${deps.requests.length}`);
    await verifyHygiene(check, deps);
  });

  for (const [scenario, kind] of EXPECTED_ERRORS) {
    add(`errors: ${scenario} is classified as ${kind}`, async () => {
      const check = `errors-${scenario}`;
      const { deps, adapter } = await setup(scenario);
      try {
        const it = adapter.listRepositories({}, new AbortController().signal)[Symbol.asyncIterator]();
        try {
          await it.next();
        } finally {
          await it.return?.();
        }
        fail(check, `expected ProviderFailure ${kind}, got a page`);
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('contract check failed')) throw e;
        if (!isProviderFailure(e) || e.error.kind !== kind) fail(check, `expected ProviderFailure ${kind}, got ${describeError(e)}`);
        if (e.error.kind === 'Transient' && !(e.error.status !== undefined && e.error.status >= 500)) {
          fail(check, 'a 5xx must be Transient with its status (a network error is not enough)');
        }
      }
      await verifyHygiene(check, deps);
    });
  }

  add('every DTO validates against dtoSchemas', async () => {
    const check = 'dto';
    const { deps, adapter } = await setup('happy');
    await collectAll(adapter, deps, check);
    await verifyHygiene(check, deps);
  });

  add('a second run gives deep-equal output (idempotent)', async () => {
    const check = 'idempotent';
    const a = await setup('happy');
    const first = await collectAll(a.adapter, a.deps, check);
    await verifyHygiene(check, a.deps);
    const b = await setup('happy');
    const second = await collectAll(b.adapter, b.deps, check);
    await verifyHygiene(check, b.deps);
    if (!isDeepStrictEqual(first, second)) fail(check, 'the second run differs from the first');
  });

  add('unsupported capabilities are reported and honoured', async () => {
    const check = 'unsupported';
    const { deps, adapter } = await setup('unsupported');
    const signal = new AbortController().signal;
    const caps = await adapter.resolveCapabilities(signal);
    const unavailable = Object.entries(caps.states)
      .filter(([, state]) => state.support === 'unavailable')
      .map(([key]) => key as CapabilityKey);
    if (unavailable.length === 0) fail(check, "resolveCapabilities reported no 'unavailable' capability");
    const now = deps.clock.now().getTime();
    const range = { from: toInstantUtc(now - 365 * DAY_MS), to: toInstantUtc(now) };
    for (const key of unavailable) {
      const probe = CAPABILITY_PROBES[key]?.(adapter, o.repo, o.pr, range, signal);
      if (probe === undefined) continue;
      try {
        if (probe.kind === 'availability') {
          const r = await probe.run();
          if (r.status !== 'unavailable') fail(check, `${key}: expected 'unavailable', got '${r.status}'`);
        } else {
          await drain(probe.run());
          fail(check, `${key}: expected ProviderFailure Unsupported, the walk completed`);
        }
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('contract check failed')) throw e;
        if (!isProviderFailure(e) || e.error.kind !== 'Unsupported') fail(check, `${key}: expected Unsupported, got ${describeError(e)}`);
      }
    }
    await verifyHygiene(check, deps);
  });

  return checks;
}
