// Test harness: a migrated temp DB with one developer and connections, a scripted adapter and a fake registry.
// Synthetic data only (example.test hosts, octocat-style logins).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseHandle, type OdwDatabase } from '@odw/db';
import {
  ProviderFailure,
  type BranchDTO,
  type CommitDTO,
  type CommitDetailDTO,
  type CommitDetailEntryDTO,
  type CommitStatsDTO,
  type ContributionCalendarDTO,
  type ContributedRepositoryDTO,
  type LanguageDTO,
  type Page,
  type PullRequestDTO,
  type PullRequestQuery,
  type PullRequestRef,
  type ReviewCommentDTO,
  type ReviewDTO,
  type Cursor,
  type RepoRef,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderError,
  type ProviderManifest,
  type ProviderRegistry,
  type RedactingLogger,
  type RepositoryDTO,
} from '@odw/provider-sdk';
import { createFakeClock, type FakeClock } from '@odw/provider-sdk/testkit';
import { createSyncEngine } from '../engine.js';
import type { SyncLeaseOptions, TestableSyncEngine } from '../types.js';

export const PROVIDER = 'synthetic-provider';
export const BASE_URL = 'https://api.example.test';

export const silentLogger: RedactingLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

export function repo(n: number, over: Partial<RepositoryDTO> = {}): RepositoryDTO {
  return {
    externalRepositoryId: `r${n}`,
    owner: { externalOwnerId: 'o1', kind: 'user', login: 'octocat' },
    name: `repo-${n}`,
    fullName: `octocat/repo-${n}`,
    description: `synthetic description ${n}`,
    visibility: 'public',
    defaultBranch: 'main',
    isFork: { status: 'available', value: false },
    isArchived: { status: 'available', value: false },
    webUrl: `https://example.test/octocat/repo-${n}`,
    ...over,
  };
}

export interface Script {
  repos: RepositoryDTO[];
  /** Per external repository id: branches and the commit graph served by listBranches/listCommits. */
  graphs?: Map<string, { branches: BranchDTO[]; commits: CommitDTO[] }>;
  /** Branches per listBranches page (all in one page when unset). */
  branchPageSize?: number;
  /** External repository ids that answer NotFound. */
  notFound?: Set<string>;
  /** Pull requests served by listPullRequests (filtered and ordered like a provider would, two per page). */
  prs?: PullRequestDTO[];
  /** Per pull request number: its commits, reviews and review comments (the methods exist only when set). */
  prDetails?: Map<number, { shas: string[]; reviews: ReviewDTO[]; comments: ReviewCommentDTO[] }>;
  /** Per external repository id; getLanguages exists only when set. A missing entry answers unavailable. */
  languages?: Map<string, LanguageDTO[]>;
  /** getContributionCalendar exists only when set; `unavailable` answers auth_type_limitation. */
  calendar?: ContributionCalendarDTO | 'unavailable';
  /** getCommitStats exists only when set: SHA -> [additions, deletions, changedFiles]. */
  stats?: Map<string, [number, number, number]>;
  /** Records every listPullRequests query, for asserting initial vs incremental walks. */
  prQueries?: PullRequestQuery[];
  /**
   * Pull requests the viewer reviewed (any author), served by listReviewedPullRequests, which exists only when set.
   * Like a provider, it serves those with `reviewedAt` inside the queried range, two per page.
   */
  reviewedPrs?: Array<{ pr: PullRequestDTO; reviewedAt: string }>;
  /** Records every listReviewedPullRequests range. */
  reviewedQueries?: Array<{ from: string; to: string }>;
  /** listReviewedPullRequests fails with this error (before its first page) while set. */
  reviewedFails?: ProviderError;
  /** Records every pull request detail call as `<method> #<number>`. */
  detailCalls?: string[];
  /** Called before each getViewer; throw to inject a provider error. */
  beforeViewer?: (connectionId: string, signal: AbortSignal) => Promise<void> | void;
  /** Called before each listCommits page is yielded; block or throw to interrupt a walk mid-stream. */
  beforeCommitsPage?: (info: { repo: string; ref: string; fields: string; page: number }, signal: AbortSignal) => Promise<void> | void;
  /** Called before each getCommitStats batch; block or throw to delay or fail that batch. */
  beforeStats?: (shas: readonly string[], signal: AbortSignal) => Promise<void> | void;
  /** Resolved capabilities answered by resolveCapabilities (discovery stores them on the connection); `{}` when unset. */
  capabilities?: unknown;
  /** Records every listCommits query (ref, fields, exclude, cursor, since, authorFilter). */
  commitQueries?: Array<{
    ref: string;
    fields: string;
    exclude?: string[];
    cursor?: string;
    since?: string;
    authorFilter?: { externalUserId?: string; emails?: string[] };
  }>;
  /** When true, every resume cursor passed to listCommits is rejected as stale (cursor loss). */
  staleCursors?: boolean;
  /** External repository ids whose branch listing is cut short: only the first branch, flagged partial. */
  partialBranches?: Set<string>;
  /**
   * Repositories the viewer contributed to outside its memberships. listContributedRepositories and getRepository
   * exist only when set; getRepository answers from `repos` and `outside`, NotFound otherwise.
   */
  contributed?: {
    items: ContributedRepositoryDTO[];
    partial?: boolean;
    outside: RepositoryDTO[];
    forbidden?: Set<string>;
    /** The listing itself fails with this error. */
    listFails?: ProviderError;
  };
  /** Records every listContributedRepositories range and every getRepository full name. */
  contributedCalls?: string[];
  /** When set, records the name of every adapter method called, on any connection. */
  adapterCalls?: string[];
  /** Pages served by listRepositories instead of the single `repos` page (e.g. a 'workspace_scope' partial). */
  repoPages?: Array<Page<RepositoryDTO>>;
  /** Records the SHAs of every getCommitStats batch. */
  statsRequests?: string[][];
  /** getCommitDetails exists only when set: SHA -> detail (a SHA without an entry is omitted from the answer). */
  details?: Map<string, CommitDetailDTO>;
  /** Records the SHAs of every getCommitDetails batch. */
  detailRequests?: string[][];
  /** getCommitDetails answers its page with this partial while set. */
  detailPartial?: { reason: string; affected?: string[] };
}

/** The emails every fake viewer reports; verified ones are linked to the viewer's account. */
export const VIEWER_EMAILS: ReadonlyArray<{ email: string; verified: boolean }> = Object.freeze([
  { email: 'Octo@Example.test', verified: true },
  { email: 'x@example.test', verified: false },
]);

const norm = (e: string): string => e.trim().toLowerCase();

/**
 * The fake's author filter (`CommitQuery.authorFilter`): an account id takes precedence over emails and matches commits
 * whose author is that account or whose author email is linked to it (the viewer's verified emails, for the viewer's own
 * id), like a provider resolving linked emails to accounts. Without an id, the emails match the author email.
 */
function authorMatches(
  c: CommitDTO,
  f: { externalUserId?: string; emails?: string[] },
  connectionId: string,
): boolean {
  const email = c.author.email === undefined ? undefined : norm(c.author.email);
  if (f.externalUserId !== undefined) {
    if (c.author.externalUserId === f.externalUserId) return true;
    if (f.externalUserId !== `ext-${connectionId}` || email === undefined) return false;
    return VIEWER_EMAILS.some((v) => v.verified && norm(v.email) === email);
  }
  if (f.emails !== undefined) return email !== undefined && f.emails.some((e) => norm(e) === email);
  return true;
}

/** The fake's `since` bound: the committer date, else the provider's own date (an undated commit never matches). */
function sinceMatches(c: CommitDTO, since: string): boolean {
  const date = c.committerDate?.status === 'available' ? c.committerDate.value : c.providerDate;
  return date !== null && date !== undefined && Date.parse(date) >= Date.parse(since);
}

export function adapterFor(script: Script, connectionId: string): ProviderAdapter {
  const adapter = {
    resolveCapabilities: () => Promise.resolve(script.capabilities ?? {}),
    getViewer: async (signal: AbortSignal) => {
      await script.beforeViewer?.(connectionId, signal);
      return {
        externalAccountId: `ext-${connectionId}`,
        username: 'octocat',
        instanceBaseUrl: BASE_URL,
        emails: { status: 'available', value: VIEWER_EMAILS.map((v) => ({ ...v })) },
      };
    },
    listRepositories: async function* () {
      if (script.repoPages !== undefined) {
        yield* script.repoPages;
        return;
      }
      yield { items: script.repos };
    },
    listBranches: async function* (repoRef: RepoRef) {
      if (script.notFound?.has(repoRef.externalRepositoryId))
        throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
      const branches = script.graphs?.get(repoRef.externalRepositoryId)?.branches ?? [];
      if (script.partialBranches?.has(repoRef.externalRepositoryId)) {
        yield { items: branches.slice(0, 1), partial: { reason: 'graphql_partial' } };
        return;
      }
      const size = script.branchPageSize;
      if (size === undefined) {
        yield { items: branches };
        return;
      }
      for (let i = 0; i < branches.length; i += size) yield { items: branches.slice(i, i + size) };
    },
    // Like GitHub: `ref` is a branch name (CommitQuery contract); an unknown name answers NotFound 'other'.
    // `exclude` names other branches: their history is left out of the stream (Bitbucket's include/exclude).
    // `authorFilter` and `since` filter the branch's ancestry (see authorMatches and sinceMatches).
    listCommits: async function* (
      repoRef: RepoRef,
      q: {
        ref: unknown;
        fields: string;
        cursor?: Cursor;
        exclude?: string[];
        since?: string;
        authorFilter?: { externalUserId?: string; emails?: string[] };
      },
      signal: AbortSignal,
    ) {
      script.commitQueries?.push({
        ref: String(q.ref),
        fields: q.fields,
        ...(q.exclude !== undefined ? { exclude: [...q.exclude] } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(q.since !== undefined ? { since: q.since } : {}),
        ...(q.authorFilter !== undefined
          ? {
              authorFilter: {
                ...(q.authorFilter.externalUserId !== undefined ? { externalUserId: q.authorFilter.externalUserId } : {}),
                ...(q.authorFilter.emails !== undefined ? { emails: [...q.authorFilter.emails] } : {}),
              },
            }
          : {}),
      });
      if (script.notFound?.has(repoRef.externalRepositoryId))
        throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
      const g = script.graphs?.get(repoRef.externalRepositoryId);
      const branch = typeof q.ref === 'string' ? g?.branches.find((b) => b.name === q.ref) : undefined;
      if (branch === undefined) throw new ProviderFailure({ kind: 'NotFound', resource: 'other' });
      if (q.cursor !== undefined && script.staleCursors === true)
        throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
      const bySha = new Map((g?.commits ?? []).map((c) => [c.sha, c]));
      const seen = new Set<string>();
      const excludeQueue = (q.exclude ?? []).flatMap((name) => {
        const tip = g?.branches.find((b) => b.name === name)?.tipSha;
        return tip === undefined ? [] : [tip];
      });
      while (excludeQueue.length > 0) {
        const s = excludeQueue.shift() as string;
        const c = bySha.get(s as CommitDTO['sha']);
        if (seen.has(s) || c === undefined) continue;
        seen.add(s);
        excludeQueue.push(...c.parentShas);
      }
      const ancestry: CommitDTO[] = [];
      const queue = [branch.tipSha as CommitDTO['sha']];
      while (queue.length > 0) {
        const sha = queue.shift() as CommitDTO['sha'];
        const c = bySha.get(sha);
        if (seen.has(sha) || c === undefined) continue;
        seen.add(sha);
        ancestry.push(c);
        queue.push(...c.parentShas);
      }
      const af = q.authorFilter;
      const since = q.since;
      const order = ancestry.filter(
        (c) => (af === undefined || authorMatches(c, af, connectionId)) && (since === undefined || sinceMatches(c, since)),
      );
      for (let i = q.cursor === undefined ? 0 : Number(q.cursor); i < order.length; i += 2) {
        await script.beforeCommitsPage?.(
          { repo: repoRef.externalRepositoryId, ref: branch.name, fields: q.fields, page: i / 2 },
          signal,
        );
        yield {
          items: order.slice(i, i + 2),
          ...(i + 2 < order.length ? { next: String(i + 2) as Cursor } : {}),
        };
      }
    },
    listPullRequests: async function* (q: PullRequestQuery): AsyncIterable<Page<PullRequestDTO>> {
      script.prQueries?.push(q);
      const all = [...(script.prs ?? [])]
        .filter((p) =>
          q.order === 'created_desc'
            ? q.createdSince === undefined || p.createdAt >= q.createdSince
            : q.updatedSince === undefined || (p.updatedAt ?? p.createdAt) >= q.updatedSince,
        )
        .sort((a, b) =>
          (q.order === 'created_desc' ? b.createdAt : (b.updatedAt ?? b.createdAt)).localeCompare(
            q.order === 'created_desc' ? a.createdAt : (a.updatedAt ?? a.createdAt),
          ),
        );
      for (let i = q.cursor === undefined ? 0 : Number(q.cursor); i < all.length; i += 2) {
        yield { items: all.slice(i, i + 2), ...(i + 2 < all.length ? { next: String(i + 2) as Cursor } : {}) };
      }
      if (all.length === 0) yield { items: [] };
    },
  };
  const details = script.prDetails;
  if (details !== undefined) {
    Object.assign(adapter, {
      listPullRequestCommits: async function* (pr: PullRequestRef) {
        script.detailCalls?.push(`commits #${pr.number}`);
        yield { items: details.get(pr.number)?.shas ?? [] };
      },
      listReviews: async function* (pr: PullRequestRef) {
        script.detailCalls?.push(`reviews #${pr.number}`);
        yield { items: details.get(pr.number)?.reviews ?? [] };
      },
      listReviewComments: async function* (pr: PullRequestRef) {
        script.detailCalls?.push(`comments #${pr.number}`);
        yield { items: details.get(pr.number)?.comments ?? [] };
      },
    });
  }
  const reviewed = script.reviewedPrs;
  if (reviewed !== undefined) {
    Object.assign(adapter, {
      listReviewedPullRequests: async function* (q: { from: string; to: string; cursor?: Cursor }): AsyncIterable<Page<PullRequestDTO>> {
        script.reviewedQueries?.push({ from: q.from, to: q.to });
        if (script.reviewedFails !== undefined) throw new ProviderFailure(script.reviewedFails);
        const all = reviewed
          .filter((x) => x.reviewedAt >= q.from && x.reviewedAt <= q.to)
          .sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt))
          .map((x) => x.pr);
        for (let i = q.cursor === undefined ? 0 : Number(q.cursor); i < all.length; i += 2) {
          yield { items: all.slice(i, i + 2), ...(i + 2 < all.length ? { next: String(i + 2) as Cursor } : {}) };
        }
        if (all.length === 0) yield { items: [] };
      },
    });
  }
  const languages = script.languages;
  if (languages !== undefined) {
    Object.assign(adapter, {
      getLanguages: (r: RepoRef) => {
        const l = languages.get(r.externalRepositoryId);
        return Promise.resolve(
          l === undefined ? { status: 'unavailable', reason: 'insufficient_permission' } : { status: 'available', value: l },
        );
      },
    });
  }
  const calendar = script.calendar;
  if (calendar !== undefined) {
    Object.assign(adapter, {
      getContributionCalendar: () =>
        Promise.resolve(
          calendar === 'unavailable'
            ? { status: 'unavailable', reason: 'auth_type_limitation' }
            : { status: 'available', value: calendar },
        ),
    });
  }
  const stats = script.stats;
  if (stats !== undefined) {
    Object.assign(adapter, {
      getCommitStats: async function* (r: RepoRef, shas: string[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>> {
        script.statsRequests?.push([...shas]);
        await script.beforeStats?.(shas, signal);
        const items: CommitStatsDTO[] = [];
        for (const s of shas) {
          const v = stats.get(s);
          if (v === undefined) continue;
          // Like the GitHub per-commit read, the answer also carries the commit's message, signature verdict and raw author date.
          const c = script.graphs?.get(r.externalRepositoryId)?.commits.find((x) => x.sha === s);
          items.push({
            sha: s as CommitStatsDTO['sha'],
            stats: {
              additions: { status: 'available', value: v[0] },
              deletions: { status: 'available', value: v[1] },
              changedFiles: { status: 'available', value: v[2] },
            },
            ...(c === undefined
              ? {}
              : {
                  detail: {
                    message: c.message,
                    ...(c.verification === undefined ? {} : { verification: c.verification }),
                    ...(c.authorDateRaw === undefined ? {} : { authorDateRaw: c.authorDateRaw }),
                  },
                }),
          });
        }
        yield { items };
      },
    });
  }
  const commitDetails = script.details;
  if (commitDetails !== undefined) {
    Object.assign(adapter, {
      getCommitDetails: async function* (_r: RepoRef, shas: string[]): AsyncIterable<Page<CommitDetailEntryDTO>> {
        script.detailRequests?.push([...shas]);
        const items: CommitDetailEntryDTO[] = [];
        for (const s of shas) {
          const detail = commitDetails.get(s);
          if (detail !== undefined) items.push({ sha: s as CommitDetailEntryDTO['sha'], detail });
        }
        yield { items, ...(script.detailPartial !== undefined ? { partial: script.detailPartial } : {}) };
      },
    });
  }
  const contributed = script.contributed;
  if (contributed !== undefined) {
    Object.assign(adapter, {
      listContributedRepositories: async function* (q: { from: string; to: string }) {
        (script.contributedCalls ??= []).push(`list ${q.from}..${q.to}`);
        if (contributed.listFails !== undefined) throw new ProviderFailure(contributed.listFails);
        yield { items: contributed.items, ...(contributed.partial === true ? { partial: { reason: 'search_result_cap' } } : {}) };
      },
      getRepository: (fullName: string) => {
        (script.contributedCalls ??= []).push(`get ${fullName}`);
        if (contributed.forbidden?.has(fullName)) return Promise.reject(new ProviderFailure({ kind: 'Forbidden', cause: 'sso_required' }));
        const hit = [...script.repos, ...contributed.outside].find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
        return hit === undefined || script.notFound?.has(hit.externalRepositoryId)
          ? Promise.reject(new ProviderFailure({ kind: 'NotFound', resource: 'repository' }))
          : Promise.resolve(hit);
      },
    });
  }
  // Every adapter method call is recorded when `script.adapterCalls` is set (asserting that no provider call happens).
  for (const [name, fn] of Object.entries(adapter)) {
    if (typeof fn !== 'function') continue;
    Object.assign(adapter, {
      [name]: (...args: unknown[]): unknown => {
        script.adapterCalls?.push(name);
        return (fn as (...a: unknown[]) => unknown).apply(adapter, args);
      },
    });
  }
  return adapter as unknown as ProviderAdapter;
}

export interface EngineOptions {
  limits?: { maxParallel?: number; maxPerConnection?: number };
  commitWalk?: { boundaryK?: number; maxPagesOverride?: number; filteredThresholdPerYear?: number };
}

export interface ConnectionOptions {
  /** Auth method id of the connection (default 'pat'). */
  authMethodId?: string;
  /** Stored resolved capabilities (provider_connection.capabilities_json); discovery overwrites them. */
  capabilities?: unknown;
  /** The provider account the connection reads as (default `ext-<id>`): two connections may share one account. */
  externalAccountId?: string;
  /** Instance the connection was created against (default BASE_URL). */
  instanceBaseUrl?: string;
  /** Distinguishes two credentials of one account on one instance (default 'default'). */
  credentialScopeKey?: string;
}

export interface Harness {
  dir: string;
  handle: DatabaseHandle;
  /** The current database (follows `reopen()`). */
  readonly db: OdwDatabase;
  clock: FakeClock;
  script: Script;
  /** The current engine: created on first use with the harness options, replaced by `newEngine()`. */
  readonly engine: TestableSyncEngine;
  /** Creates a new engine over the current database and makes it the current one (a process restart). */
  newEngine(
    limits?: EngineOptions['limits'],
    commitWalk?: EngineOptions['commitWalk'],
    overrides?: EngineOverrides,
  ): TestableSyncEngine;
  /** Opens another handle on the same database file (a second process); closed by `close()`. */
  openHandle(): DatabaseHandle;
  addConnection(id: string, opts?: ConnectionOptions): void;
  count(table: string): number;
  /** Closes and reopens the database file (simulates a process restart). */
  reopen(): void;
  close(): void;
}

/** Lets a test run a second engine as another process would: its own database handle, clock and lease. */
export interface EngineOverrides {
  db?: OdwDatabase;
  clock?: FakeClock;
  lease?: SyncLeaseOptions;
  logger?: RedactingLogger;
}

export function createHarness(script: Script = { repos: [repo(1), repo(2)] }, options: EngineOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'odw-sync-'));
  const path = join(dir, 'odw.db');
  const handle = openDatabase(path);
  runMigrations(handle.db);
  const clock = createFakeClock('2026-06-01T00:00:00.000Z');
  const registry: ProviderRegistry = {
    register: () => undefined,
    list: () => [],
    get: () => ({
      manifest: {
        authMethods: [
          { id: 'pat', access: 'read_only' },
          { id: 'fine_grained_pat', access: 'read_only' },
        ],
      } as unknown as ProviderManifest,
      create: (_deps: ProviderDeps, conn: { connectionId: string }) => adapterFor(h.script, conn.connectionId),
    }),
  };
  let current: TestableSyncEngine | undefined;
  const extras: DatabaseHandle[] = [];
  const h: Harness = {
    dir,
    handle,
    get db() {
      return h.handle.db;
    },
    clock,
    script,
    get engine() {
      current ??= h.newEngine(options.limits, options.commitWalk);
      return current;
    },
    newEngine(limits, commitWalk, overrides = {}) {
      const engine = createSyncEngine({
        ...(commitWalk ? { commitWalk } : {}),
        db: overrides.db ?? h.handle.db,
        registry,
        providerDeps: () => Promise.resolve({} as ProviderDeps),
        clock: overrides.clock ?? clock,
        logger: overrides.logger ?? silentLogger,
        ...(limits ? { limits } : {}),
        ...(overrides.lease ? { lease: overrides.lease } : {}),
      });
      if (overrides.db === undefined) current = engine;
      return engine;
    },
    openHandle() {
      const extra = openDatabase(path);
      extras.push(extra);
      return extra;
    },
    addConnection(id, opts = {}) {
      const s = h.handle.sqlite;
      const instance = opts.instanceBaseUrl ?? BASE_URL;
      const external = opts.externalAccountId ?? `ext-${id}`;
      s.prepare("INSERT OR IGNORE INTO developer (id, display_name) VALUES ('dev-1', 'Dev')").run();
      // A second connection of an account already connected reuses its account and alias (like connectionsRepo.create).
      s.prepare(
        "INSERT OR IGNORE INTO provider_account (id, developer_id, provider, instance_base_url, external_account_id, username) VALUES (?, 'dev-1', ?, ?, ?, 'octocat')",
      ).run(`acc-${id}`, PROVIDER, instance, external);
      const account = s
        .prepare('SELECT id FROM provider_account WHERE provider = ? AND instance_base_url = ? AND external_account_id = ?')
        .get(PROVIDER, instance, external) as { id: string };
      s.prepare(
        `INSERT INTO provider_connection (id, developer_id, provider_account_id, provider, instance_base_url, external_account_id,
           credential_scope_key, auth_kind, auth_method_id, capabilities_json) VALUES (?, 'dev-1', ?, ?, ?, ?, ?, 'pat', ?, ?)`,
      ).run(
        id,
        account.id,
        PROVIDER,
        instance,
        external,
        opts.credentialScopeKey ?? 'default',
        opts.authMethodId ?? 'pat',
        opts.capabilities === undefined ? null : JSON.stringify(opts.capabilities),
      );
      s.prepare(
        `INSERT OR IGNORE INTO identity_alias (id, developer_id, kind, provider, instance_base_url, external_user_id, username, status, source, confirmed_at, connection_id)
         VALUES (?, 'dev-1', 'provider_account', ?, ?, ?, 'octocat', 'confirmed', 'connected_account', '2026-01-01T00:00:00.000Z', ?)`,
      ).run(`alias-${id}`, PROVIDER, instance, external, id);
    },
    count: (table) =>
      (
        h.handle.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
          n: number;
        }
      ).n,
    reopen() {
      h.handle.close();
      h.handle = openDatabase(path);
      current = undefined;
    },
    close() {
      for (const extra of extras.splice(0)) extra.close();
      h.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}

export function sha(n: number): CommitDTO['sha'] {
  return n.toString(16).padStart(40, '0') as CommitDTO['sha'];
}

/** A synthetic commit authored by `authorId` (provider user id) at day `day` of 2026. */
export function commit(n: number, parents: number[], authorId: string, message = `feat: change ${n}`): CommitDTO {
  const date = new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
  return {
    sha: sha(n),
    parentShas: parents.map(sha),
    author: {
      provider: PROVIDER,
      instanceBaseUrl: BASE_URL,
      externalUserId: authorId,
      username: authorId,
    },
    authorDate: { status: 'available', value: date },
    committerDate: { status: 'available', value: date },
    providerDate: date,
    providerDateKind: 'committer',
    message,
  } as CommitDTO;
}

/** A synthetic pull request in repository `r<repoN>` authored by `authorId`, created on day `day` of 2026. */
export function pullRequest(
  number: number,
  repoN: number,
  authorId: string,
  day: number,
  over: Partial<PullRequestDTO> = {},
): PullRequestDTO {
  const created = new Date(Date.UTC(2026, 0, day)).toISOString();
  return {
    externalPullRequestId: `pr-${number}`,
    repo: { externalRepositoryId: `r${repoN}`, fullName: `octocat/repo-${repoN}` },
    number,
    author: { provider: PROVIDER, instanceBaseUrl: BASE_URL, externalUserId: authorId, username: authorId },
    title: `synthetic title ${number}`,
    state: 'merged',
    originalState: 'MERGED',
    isDraft: { status: 'available', value: false },
    createdAt: created,
    updatedAt: created,
    mergedAt: { status: 'available', value: created },
    mergedAtMethod: 'native',
    closedAt: { status: 'available', value: created },
    commitCount: { status: 'available', value: 1 },
    stats: {
      additions: { status: 'available', value: 10 },
      deletions: { status: 'available', value: 2 },
      changedFiles: { status: 'available', value: 1 },
    },
    ...over,
  } as PullRequestDTO;
}
