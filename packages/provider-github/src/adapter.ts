// The GitHub ProviderAdapter: read-only streams over REST v3 and GraphQL v4 (report §9.2, §12.4).
// Every request goes through GithubTransport (credentials, authorize, rate governor, guarded HttpClient, classifier);
// every DTO goes through parseDto before it is yielded. Cursors are opaque `v1.` tokens bound to their stream.
import {
  available,
  normalizeEmail,
  notCollected,
  toInstantUtc,
  unavailable,
  type Availability,
  type InstantUtc,
  type ResolvedCapabilities,
  type Sha,
} from '@odw/domain';
import { z } from 'zod';
import { GithubAuth, VALIDATION_CODE, type GithubAppOptions } from './auth.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import {
  ADAPTER_VERSION,
  AUTH_METHOD,
  BUCKET,
  CALENDAR_CAVEAT,
  CALENDAR_LABEL,
  STATIC_CAPABILITIES,
} from './manifest.js';
import {
  GHES_VERSION_HEADER,
  GHES_VERSION_TOO_OLD_DETAIL,
  meetsMinimumGhesVersion,
  parseGhesVersion,
  type GhesVersion,
} from './ghes.js';
import { CLOUD_INSTANCE, type GithubInstance } from './instance.js';
import {
  instant,
  mapCommit,
  mapPullRequest,
  mapRestRepository,
  mapReview,
  restVerificationReason,
  userRef,
  type MapContext,
} from './mappers.js';
import {
  gqlCommitContributionRepos,
  gqlContributionsYear,
  gqlCommitAuthorDate,
  gqlRefHistory,
  gqlRepoRefs,
  gqlViewer,
  gqlViewerPullRequests,
  gqlViewerRepositories,
  gqlViewerReviewedPullRequests,
  parseOrThrow,
  restCommitDetail,
  restEmails,
  restInstallationRepositories,
  restInstallations,
  restGhesMeta,
  restLanguages,
  restPullCommits,
  restRepository,
  restRepositoryList,
  restReviewComments,
  restReviews,
  restSearchIssues,
} from './schemas.js';
import {
  ProviderFailure,
  dtoSchemas,
  isProviderFailure,
  parseDto,
  type BranchDTO,
  type CommitDTO,
  type CommitQuery,
  type CommitStatsDTO,
  type ConnectionCheck,
  type ConnectionConfig,
  type ContributedRepositoryDTO,
  type ContributionCalendarDTO,
  type Cursor,
  type LanguageDTO,
  type Page,
  type ProviderAccount,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderError,
  type ProviderManifest,
  type PullRequestDTO,
  type PullRequestQuery,
  type PullRequestRef,
  type RepoRef,
  type RepositoryDTO,
  type ReviewCommentDTO,
  type ReviewDTO,
  isRouteDeniedError,
  type ViewerEmails,
} from './sdk-seam.js';
import {
  GRAPHQL_PAGE_SIZE,
  GithubTransport,
  halvePageSize,
  throwIfAborted,
  type PageMeta,
  type RestBucket,
  type RestResult,
} from './transport.js';

/** contributionsCollection accepts at most one year between `from` and `to`. */
const YEAR_MS = 365 * 86_400_000;
const DAY_MS = 86_400_000;
/** The search API returns at most 1,000 results per query. */
const SEARCH_RESULT_CAP = 1000;
/** The commit endpoint lists at most 300 files per page; beyond that the count is not exact. */
const COMMIT_FILES_PAGE_CAP = 300;

type Viewer = z.infer<typeof gqlViewer>['viewer'];
type RepoLanguages = { totalCount: number; edges: Array<{ size: number; node: { name: string } } | null> };

const restCursor = z.object({ s: z.string(), b: z.string(), u: z.string() });
const gqlCursor = z.object({ s: z.string(), b: z.string(), a: z.string(), n: z.number().int().positive() });
const appReposCursor = z.object({
  s: z.literal('repos_app'),
  ids: z.array(z.number().int()),
  i: z.number().int().nonnegative(),
  u: z.string().optional(),
});
const reviewedCursor = z.object({
  s: z.literal('reviewed'),
  b: z.string(),
  w: z.number().int().nonnegative(),
  c: z.string().optional(),
});
const contribCursor = z.object({
  s: z.literal('contributed'),
  b: z.string(),
  w: z.number().int().nonnegative(),
  u: z.string().optional(),
});

function splitFullName(fullName: string): { owner: string; name: string } {
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(fullName);
  if (!m) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'repo_full_name' });
  return { owner: m[1] as string, name: m[2] as string };
}

function repoPath(repo: RepoRef, suffix = ''): string {
  const { owner, name } = splitFullName(repo.fullName);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
}

function pageOf<T>(items: T[], meta: PageMeta): Page<T> {
  const page: Page<T> = { items };
  if (meta.serverDate !== undefined) page.serverDate = meta.serverDate;
  if (meta.budget !== undefined) page.budget = meta.budget;
  return page;
}

function isoNoMillis(i: InstantUtc): string {
  return new Date(i).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function failureOf(e: unknown): ProviderError | null {
  return isProviderFailure(e) ? e.error : null;
}

/** Failures that say "try again later" rather than "this cannot work". */
function isRetryable(e: ProviderError): boolean {
  return e.kind === 'RateLimited' || e.kind === 'Transient' || (e.kind === 'AuthExpired' && e.refreshable);
}

/**
 * Windows of at most one year (365 days) covering [from, to]. A range that fits is one window; a longer one is split
 * at UTC midnights so no calendar day is shared by two windows.
 */
export function yearWindows(from: InstantUtc, to: InstantUtc): Array<{ from: InstantUtc; to: InstantUtc }> {
  const end = Date.parse(to);
  let start = Date.parse(from);
  if (end - start <= YEAR_MS) return [{ from, to }];
  const out: Array<{ from: InstantUtc; to: InstantUtc }> = [];
  while (start <= end) {
    const midnight = Math.floor(start / DAY_MS) * DAY_MS;
    const windowEnd = Math.min(end, midnight + YEAR_MS - 1);
    out.push({ from: toInstantUtc(start), to: toInstantUtc(windowEnd) });
    start = windowEnd + 1;
  }
  return out;
}

/** OQ-GH8: `viewer.pullRequests` can include PRs the viewer did not author; only the viewer's own are kept. */
export function authoredByViewer(authorId: string | undefined, viewerId: string): boolean {
  return authorId !== undefined && authorId === viewerId;
}

export interface GithubAdapterOptions {
  app: GithubAppOptions;
  /** github.com (default) or one GitHub Enterprise Server instance. */
  instance?: GithubInstance;
}

export class GithubAdapter implements ProviderAdapter {
  readonly manifest: ProviderManifest;
  readonly auth: GithubAuth;
  private readonly instance: GithubInstance;
  private readonly t: GithubTransport;
  /** GHES only: the instance release from `/api/v3/meta` (null when unknown), fetched once per adapter. */
  private versionPromise: Promise<GhesVersion | null> | undefined;
  /** GHES only: the release once known (undefined before the probe answered). */
  private knownVersion: GhesVersion | null | undefined;
  private readonly ctx: MapContext;
  private viewerPromise: Promise<Viewer> | undefined;
  private languageCache: Promise<Map<string, RepoLanguages>> | undefined;

  constructor(
    private readonly deps: ProviderDeps,
    private readonly conn: ConnectionConfig,
    o: GithubAdapterOptions,
  ) {
    const providerUserId = conn.externalAccountId ?? conn.credentialScopeKey ?? conn.connectionId;
    this.instance = o.instance ?? CLOUD_INSTANCE;
    this.manifest = this.instance.manifest;
    this.ctx = { instanceBaseUrl: conn.instanceBaseUrl };
    this.auth = new GithubAuth({
      deps,
      app: o.app,
      apiUrl: (path) => this.t.url(path),
      instanceBaseUrl: conn.instanceBaseUrl,
      authOrigin: this.instance.authOrigin,
    });
    this.t = new GithubTransport(deps, this.auth, () => providerUserId, this.instance.layout);
  }

  private get isApp(): boolean {
    return this.conn.authMethodId === AUTH_METHOD.app;
  }

  // ---------- connection ----------

  async validateConnection(signal: AbortSignal): Promise<ConnectionCheck> {
    try {
      let creds = await this.deps.credentials.get(signal);
      let v;
      try {
        v = await this.auth.validate(creds, signal);
      } catch (e) {
        const err = failureOf(e);
        if (err?.kind !== 'AuthExpired' || !err.refreshable) throw e;
        creds = await this.deps.credentials.refresh(signal);
        v = await this.auth.validate(creds, signal);
      }
      if (this.isGhes) {
        const version = await this.instanceVersion(signal);
        if (version !== null && !meetsMinimumGhesVersion(version)) {
          return { ok: false, code: 'instance_version_too_old', detail: GHES_VERSION_TOO_OLD_DETAIL };
        }
      }
      const ok: ConnectionCheck = { ok: true, account: v.account };
      if (v.scopes !== undefined) ok.scopes = v.scopes;
      return ok;
    } catch (e) {
      const err = failureOf(e);
      if (err === null) throw e;
      switch (err.kind) {
        case 'AuthExpired':
          return { ok: false, code: 'auth_expired' };
        case 'Forbidden': {
          const codes: readonly string[] = Object.values(VALIDATION_CODE);
          if (err.detail !== undefined && codes.includes(err.detail)) return { ok: false, code: err.detail };
          if (err.cause === 'pending_approval' || err.cause === 'missing_scope' || err.cause === 'sso_required') {
            return { ok: false, code: err.cause };
          }
          return { ok: false, code: 'forbidden', detail: err.cause };
        }
        case 'Unsupported':
          return { ok: false, code: 'unsupported_auth_method' };
        default:
          throw e;
      }
    }
  }

  async resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities> {
    throwIfAborted(signal);
    const states = { ...STATIC_CAPABILITIES };
    const tooOld = this.isGhes ? await this.probeGhes(signal) : false;
    if (tooOld) {
      // contributionsCollection on releases before the minimum lacks fields the calendar query selects.
      const cal = STATIC_CAPABILITIES['contributionCalendar'];
      if (cal !== undefined) states['contributionCalendar'] = { ...cal, support: 'unavailable', reason: 'instance_version_too_old' };
    } else if (this.isApp) {
      // Spike OQ-GH1 fallback (report §9.6): an App user token does not see private or restricted contributions.
      const cal = STATIC_CAPABILITIES['contributionCalendar'];
      if (cal !== undefined) states['contributionCalendar'] = { ...cal, support: 'unavailable', reason: 'auth_type_limitation' };
    }
    return {
      manifestVersion: ADAPTER_VERSION,
      resolvedAt: toInstantUtc(this.deps.clock.now()),
      states,
      semantics: {
        commitDateKind: 'author',
        commitWalk: 'graph_closure',
        prListing: 'viewer_authored',
        languageMeasure: 'bytes',
        calendarLabel: CALENDAR_LABEL,
        calendarCaveat: CALENDAR_CAVEAT,
        // The history walk is narrowed server-side by `CommitQuery.authorFilter` (`history(author:)`).
        authorFilteredWalk: true,
      },
    };
  }

  private get isGhes(): boolean {
    return this.instance.kind === 'ghes';
  }

  /**
   * GHES: the release from `GET /api/v3/meta` (`installed_version`, else the `x-github-enterprise-version` header).
   * Null when the instance does not say (404, 403, or an unparsable value): the adapter then proceeds as supported.
   */
  private instanceVersion(signal: AbortSignal): Promise<GhesVersion | null> {
    if (this.versionPromise === undefined) {
      const p = (async (): Promise<GhesVersion | null> => {
        let r: RestResult;
        try {
          r = await this.t.rest(this.t.url('/meta'), signal);
        } catch (e) {
          const kind = failureOf(e)?.kind;
          if (kind === 'NotFound' || kind === 'Forbidden') return null;
          throw e;
        }
        const meta = restGhesMeta.safeParse(r.body);
        const fromBody = meta.success ? parseGhesVersion(meta.data.installed_version) : null;
        return fromBody ?? parseGhesVersion(r.headers[GHES_VERSION_HEADER]);
      })();
      this.versionPromise = p;
      p.then(
        (v) => {
          if (this.versionPromise === p) this.knownVersion = v;
        },
        () => {
          if (this.versionPromise === p) this.versionPromise = undefined;
        },
      );
    }
    return this.versionPromise;
  }

  /**
   * GHES discovery: the release (true when it is below the minimum) and the rate-limit status. `GET /api/v3/rate_limit`
   * answers 404 when the instance has rate limiting disabled; that is "unlimited", not a failure (no budget is
   * reported, and the governor keeps pacing with the static bucket seeds).
   */
  private async probeGhes(signal: AbortSignal): Promise<boolean> {
    const version = await this.instanceVersion(signal);
    try {
      await this.t.rest(this.t.url('/rate_limit'), signal);
    } catch (e) {
      if (failureOf(e)?.kind !== 'NotFound') throw e;
      this.deps.logger.info({ provider: 'github', stream: 'rate_limit' }, 'rate limiting is disabled on this instance');
    }
    return version !== null && !meetsMinimumGhesVersion(version);
  }

  private viewer(signal: AbortSignal): Promise<Viewer> {
    if (this.viewerPromise === undefined) {
      const p = this.t.graphql('viewer', {}, gqlViewer, signal).then((r) => r.data.viewer);
      this.viewerPromise = p;
      p.catch(() => {
        if (this.viewerPromise === p) this.viewerPromise = undefined;
      });
    }
    return this.viewerPromise;
  }

  async getViewer(signal: AbortSignal): Promise<ProviderAccount & { emails: ViewerEmails }> {
    const v = await this.viewer(signal);
    const list: Array<{ email: string; verified: boolean }> = [];
    try {
      let url: URL | undefined = this.t.url('/user/emails', { per_page: '100' });
      while (url !== undefined) {
        throwIfAborted(signal);
        const r: RestResult = await this.t.rest(url, signal);
        for (const e of parseOrThrow(restEmails, r.body, 'user_emails')) list.push({ email: e.email, verified: e.verified });
        url = r.next;
      }
    } catch (e) {
      const err = failureOf(e);
      // Fine-grained tokens and App tokens without the "Email addresses" permission get 403/404 here.
      if (err?.kind !== 'Forbidden' && err?.kind !== 'NotFound') throw e;
      this.deps.logger.warn({ provider: 'github', stream: 'viewer_emails', error: err.kind }, 'email list unavailable; using noreply aliases only');
    }
    // Commits made through the web UI or with "keep my email private" use these addresses.
    const noreply = this.instance.noreplyDomain;
    if (v.databaseId !== null) list.push({ email: `${v.databaseId}+${v.login}@${noreply}`, verified: true });
    list.push({ email: `${v.login}@${noreply}`, verified: true });
    const seen = new Map<string, { email: string; verified: boolean }>();
    for (const e of list) {
      const key = normalizeEmail(e.email);
      const prev = seen.get(key);
      if (prev === undefined) seen.set(key, e);
      else if (e.verified && !prev.verified) seen.set(key, { email: prev.email, verified: true });
    }
    const account: ProviderAccount & { emails: ViewerEmails } = {
      externalAccountId: v.id,
      username: v.login,
      instanceBaseUrl: this.conn.instanceBaseUrl,
      emails: available([...seen.values()]),
    };
    if (v.name !== null && v.name !== '') account.displayName = v.name;
    return parseDto(dtoSchemas.viewer, account);
  }

  // ---------- generic paging ----------

  /** REST pages following `Link: rel="next"`; the cursor holds the next URL, bound to `stream` and `bind`. */
  private async *restPages<T>(
    stream: string,
    bind: string,
    first: URL,
    cursor: Cursor | undefined,
    signal: AbortSignal,
    mapBody: (body: unknown) => T[],
    bucket: RestBucket = BUCKET.rest,
  ): AsyncGenerator<Page<T>> {
    let url: URL = first;
    if (cursor !== undefined) {
      const c = decodeCursor(cursor, restCursor);
      if (c.s !== stream || c.b !== bind) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
      url = this.t.sameOrigin(c.u);
    }
    for (;;) {
      throwIfAborted(signal);
      const r = await this.t.rest(url, signal, bucket);
      const page = pageOf(mapBody(r.body), r);
      if (r.next !== undefined) page.next = encodeCursor({ s: stream, b: bind, u: r.next.href });
      yield page;
      if (r.next === undefined) return;
      url = r.next;
    }
  }

  /**
   * GraphQL connection pages. A 502/504 retries the same page with half the page size (50 -> 25 -> 12 -> 6 -> 5);
   * the smaller size is kept for the rest of the walk and in the cursor.
   */
  private async *gqlPages<T>(
    stream: string,
    bind: string,
    cursor: Cursor | undefined,
    signal: AbortSignal,
    fetchPage: (
      after: string | null,
      first: number,
    ) => Promise<{ items: T[]; hasNextPage: boolean; endCursor: string | null; meta: PageMeta; partial?: Page<T>['partial']; stop?: boolean }>,
  ): AsyncGenerator<Page<T>> {
    let after: string | null = null;
    let size = GRAPHQL_PAGE_SIZE;
    if (cursor !== undefined) {
      const c = decodeCursor(cursor, gqlCursor);
      if (c.s !== stream || c.b !== bind) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
      after = c.a;
      size = Math.min(c.n, GRAPHQL_PAGE_SIZE);
    }
    for (;;) {
      throwIfAborted(signal);
      let r;
      try {
        r = await fetchPage(after, size);
      } catch (e) {
        const err = failureOf(e);
        if (err?.kind === 'Transient' && err.halvePageSize === true) {
          const smaller = halvePageSize(size);
          if (smaller !== null) {
            this.deps.logger.debug({ provider: 'github', stream, pageSize: smaller }, 'gateway error; retrying with a smaller page');
            size = smaller;
            continue;
          }
        }
        throw e;
      }
      const page = pageOf(r.items, r.meta);
      if (r.partial !== undefined) page.partial = r.partial;
      const more = r.hasNextPage && r.stop !== true && r.endCursor !== null;
      if (more && r.endCursor === after) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor_stalled' });
      if (more) page.next = encodeCursor({ s: stream, b: bind, a: r.endCursor, n: size });
      yield page;
      if (!more) return;
      after = r.endCursor;
    }
  }

  // ---------- repositories ----------

  async *listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>> {
    const map = (body: unknown, what: string) =>
      parseOrThrow(what === 'app' ? restInstallationRepositories : restRepositoryList, body, `repos_${what}`);
    if (!this.isApp) {
      const first = this.t.url('/user/repos', {
        affiliation: 'owner,collaborator,organization_member',
        visibility: 'all',
        sort: 'pushed',
        per_page: '100',
      });
      yield* this.restPages('repos', '', first, q.cursor, signal, (body) =>
        (map(body, 'user') as z.infer<typeof restRepositoryList>).map((r) => parseDto(dtoSchemas.repository, mapRestRepository(r))),
      );
      return;
    }

    // App user tokens: repositories of every installation the user can access.
    let state: z.infer<typeof appReposCursor>;
    if (q.cursor !== undefined) {
      state = decodeCursor(q.cursor, appReposCursor);
    } else {
      const ids: number[] = [];
      let url: URL | undefined = this.t.url('/user/installations', { per_page: '100' });
      while (url !== undefined) {
        throwIfAborted(signal);
        const r: RestResult = await this.t.rest(url, signal);
        for (const inst of parseOrThrow(restInstallations, r.body, 'installations').installations) ids.push(inst.id);
        url = r.next;
      }
      state = { s: 'repos_app', ids, i: 0 };
    }
    const seen = new Set<string>();
    if (state.ids.length === 0) {
      yield { items: [] };
      return;
    }
    while (state.i < state.ids.length) {
      throwIfAborted(signal);
      const id = state.ids[state.i] as number;
      const url = state.u !== undefined ? this.t.sameOrigin(state.u) : this.t.url(`/user/installations/${id}/repositories`, { per_page: '100' });
      const r = await this.t.rest(url, signal);
      const items: RepositoryDTO[] = [];
      for (const repo of (map(r.body, 'app') as z.infer<typeof restInstallationRepositories>).repositories) {
        if (seen.has(repo.node_id)) continue;
        seen.add(repo.node_id);
        items.push(parseDto(dtoSchemas.repository, mapRestRepository(repo)));
      }
      const next: z.infer<typeof appReposCursor> =
        r.next !== undefined ? { s: 'repos_app', ids: state.ids, i: state.i, u: r.next.href } : { s: 'repos_app', ids: state.ids, i: state.i + 1 };
      const page = pageOf(items, r);
      if (next.i < next.ids.length) page.next = encodeCursor(next);
      yield page;
      state = next;
    }
  }

  async getRepository(fullName: string, signal: AbortSignal): Promise<RepositoryDTO> {
    throwIfAborted(signal);
    const r = await this.t.rest(this.t.url(repoPath({ externalRepositoryId: '', fullName })), signal);
    return parseDto(dtoSchemas.repository, mapRestRepository(parseOrThrow(restRepository, r.body, 'repository')));
  }

  // ---------- branches & commits ----------

  async *listBranches(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>> {
    const { owner, name } = splitFullName(repo.fullName);
    yield* this.gqlPages('branches', repo.externalRepositoryId, q.cursor, signal, async (after, first) => {
      const r = await this.t.graphql('repoRefs', { owner, name, first, after: after ?? undefined }, gqlRepoRefs, signal);
      if (r.data.repository === null) throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
      const refs = r.data.repository.refs;
      if (refs === null) return { items: [], hasNextPage: false, endCursor: null, meta: r };
      const items: BranchDTO[] = [];
      for (const n of refs.nodes) {
        if (n === null || n.target === null) continue;
        items.push(parseDto(dtoSchemas.branch, { name: n.name, tipSha: n.target.oid.toLowerCase() }));
      }
      return { items, hasNextPage: refs.pageInfo.hasNextPage, endCursor: refs.pageInfo.endCursor, meta: r, ...(r.partial ? { partial: r.partial } : {}) };
    });
  }

  async *listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>> {
    // GitHub has no "all refs" history; sync walks branch by branch (commitWalk 'graph_closure').
    if (typeof q.ref !== 'string') throw new ProviderFailure({ kind: 'Unsupported', capability: 'commits' });
    const { owner, name } = splitFullName(repo.fullName);
    const qualifiedName = q.ref.startsWith('refs/') ? q.ref : `refs/heads/${q.ref}`;
    const full = q.fields === 'full';
    let author: { id: string } | { emails: string[] } | undefined;
    if (q.authorFilter?.externalUserId !== undefined) author = { id: q.authorFilter.externalUserId };
    else if (q.authorFilter?.emails !== undefined && q.authorFilter.emails.length > 0) author = { emails: q.authorFilter.emails };
    const bind = JSON.stringify([repo.externalRepositoryId, qualifiedName, q.fields, q.since ?? null, author ?? null]);
    yield* this.gqlPages('commits', bind, q.cursor, signal, async (after, first) => {
      const r = await this.t.graphql(
        'refHistory',
        { owner, name, qualifiedName, first, after: after ?? undefined, since: q.since, author, full },
        gqlRefHistory,
        signal,
        BUCKET.history,
      );
      const repository = r.data.repository;
      if (repository === null) throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
      if (repository.ref === null) throw new ProviderFailure({ kind: 'NotFound', resource: 'other' });
      const history = repository.ref.target?.history;
      // A ref pointing at a tag or tree has no commit history.
      if (history === undefined) return { items: [], hasNextPage: false, endCursor: null, meta: r };
      const items = history.nodes
        .filter((n) => n !== null)
        .map((n) => parseDto(dtoSchemas.commit, mapCommit(n, this.ctx, full)));
      return {
        items,
        hasNextPage: history.pageInfo.hasNextPage,
        endCursor: history.pageInfo.endCursor,
        meta: r,
        ...(r.partial ? { partial: r.partial } : {}),
      };
    });
  }

  async *getCommitStats(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>> {
    for (const sha of shas) {
      throwIfAborted(signal);
      const url = this.t.url(repoPath(repo, `/commits/${encodeURIComponent(sha)}`));
      let r: RestResult;
      try {
        r = await this.t.rest(url, signal);
      } catch (e) {
        const err = failureOf(e);
        // 422 "No commit found for SHA": the commit is gone from this repository (force-push), not a contract break.
        if (err?.kind === 'InvalidResponse' && err.detail === 'http_422') {
          yield { items: [], partial: { reason: 'commit_not_found', affected: [sha] } };
          continue;
        }
        throw e;
      }
      const c = parseOrThrow(restCommitDetail, r.body, 'commit_detail');
      const files = c.files?.length;
      const dto: CommitStatsDTO = {
        sha,
        stats: {
          additions: c.stats ? available(c.stats.additions) : unavailable('provider_does_not_support'),
          deletions: c.stats ? available(c.stats.deletions) : unavailable('provider_does_not_support'),
          changedFiles:
            files === undefined
              ? unavailable('provider_does_not_support')
              : files >= COMMIT_FILES_PAGE_CAP
                ? unavailable('provider_does_not_support', 'file_list_truncated')
                : available(files),
        },
      };
      // The same read answers the message and the signature verdict, which a promoted observation lacks (§12.4 step
      // 4). Its author date is normalised to UTC, so one small GraphQL read supplies the raw date with its offset.
      if (c.commit !== undefined) {
        const v = c.commit.verification;
        const raw = await this.commitAuthorDateRaw(repo, sha, signal);
        dto.detail = {
          message: c.commit.message,
          ...(v === undefined ? {} : { verification: available({ verified: v.verified, reason: restVerificationReason(v.reason) }) }),
          ...(raw === undefined ? {} : { authorDateRaw: raw }),
        };
      }
      yield pageOf([parseDto(dtoSchemas.commitStats, dto)], r);
    }
  }

  /** The author date exactly as a commit listing reports it (`mapCommit`: GitTimestamp first, then authoredDate). */
  private async commitAuthorDateRaw(repo: RepoRef, sha: Sha, signal: AbortSignal): Promise<string | undefined> {
    const { owner, name } = splitFullName(repo.fullName);
    const r = await this.t.graphql('commitAuthorDate', { owner, name, oid: sha }, gqlCommitAuthorDate, signal);
    const o = r.data.repository?.object;
    if (o === null || o === undefined) return undefined;
    const raw = o.author?.date ?? o.authoredDate;
    return raw === null || raw === undefined || raw === '' ? undefined : raw;
  }

  // ---------- pull requests ----------

  async *listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> {
    if (q.scope !== 'viewer') throw new ProviderFailure({ kind: 'Unsupported', capability: 'pullRequests' });
    if (q.states.length === 0) {
      yield { items: [] };
      return;
    }
    const states = [...new Set(q.states)].map((s) => s.toUpperCase()).sort();
    const orderField = q.order === 'updated_desc' ? 'UPDATED_AT' : 'CREATED_AT';
    const createdSince = q.createdSince === undefined ? undefined : Date.parse(q.createdSince);
    const updatedSince = q.updatedSince === undefined ? undefined : Date.parse(q.updatedSince);
    const bind = JSON.stringify([states, orderField, q.createdSince ?? null, q.updatedSince ?? null]);
    yield* this.gqlPages('pulls', bind, q.cursor, signal, async (after, first) => {
      const r = await this.t.graphql('viewerPullRequests', { first, after: after ?? undefined, states, orderField }, gqlViewerPullRequests, signal);
      const viewerId = r.data.viewer.id;
      const conn = r.data.viewer.pullRequests;
      const items: PullRequestDTO[] = [];
      let stop = false;
      for (const n of conn.nodes) {
        if (n === null) continue;
        const created = Date.parse(n.createdAt);
        const updated = Date.parse(n.updatedAt);
        // The list is ordered newest first: the first item older than the bound ends the walk.
        if (orderField === 'CREATED_AT' && createdSince !== undefined && created < createdSince) {
          stop = true;
          break;
        }
        if (orderField === 'UPDATED_AT' && updatedSince !== undefined && updated < updatedSince) {
          stop = true;
          break;
        }
        if (createdSince !== undefined && created < createdSince) continue;
        if (updatedSince !== undefined && updated < updatedSince) continue;
        if (!authoredByViewer(n.author?.id, viewerId)) continue;
        items.push(parseDto(dtoSchemas.pullRequest, mapPullRequest(n, this.ctx)));
      }
      return {
        items,
        hasNextPage: conn.pageInfo.hasNextPage,
        endCursor: conn.pageInfo.endCursor,
        meta: r,
        stop,
        ...(r.partial ? { partial: r.partial } : {}),
      };
    });
  }

  /**
   * Pull requests opened by others that the viewer reviewed in [from, to]: `pullRequestReviewContributions` of the
   * viewer's contribution collection, one year window at a time (GitHub lists one contribution per reviewed PR, its
   * most recent review). The viewer's own pull requests are left out; `listPullRequests` covers them.
   */
  async *listReviewedPullRequests(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ): AsyncIterable<Page<PullRequestDTO>> {
    const windows = yearWindows(q.from, q.to);
    const bind = `${q.from}|${q.to}`;
    let state: z.infer<typeof reviewedCursor> = { s: 'reviewed', b: bind, w: 0 };
    if (q.cursor !== undefined) {
      state = decodeCursor(q.cursor, reviewedCursor);
      if (state.b !== bind || state.w >= windows.length) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
    }
    for (let i = state.w; i < windows.length; i++) {
      const w = windows[i] as { from: InstantUtc; to: InstantUtc };
      const inner = i === state.w && state.c !== undefined ? (state.c as Cursor) : undefined;
      const pages = this.gqlPages('reviewed', `${bind}|${i}`, inner, signal, async (after, first) => {
        const r = await this.t.graphql(
          'viewerReviewedPullRequests',
          { from: w.from, to: w.to, first, after: after ?? undefined },
          gqlViewerReviewedPullRequests,
          signal,
        );
        const viewerId = r.data.viewer.id;
        const conn = r.data.viewer.contributionsCollection.pullRequestReviewContributions;
        const items: PullRequestDTO[] = [];
        for (const n of conn.nodes) {
          if (n === null || n.pullRequest === null) continue;
          if (authoredByViewer(n.pullRequest.author?.id, viewerId)) continue;
          items.push(parseDto(dtoSchemas.pullRequest, mapPullRequest(n.pullRequest, this.ctx)));
        }
        return {
          items,
          hasNextPage: conn.pageInfo.hasNextPage,
          endCursor: conn.pageInfo.endCursor,
          meta: r,
          ...(r.partial ? { partial: r.partial } : {}),
        };
      });
      for await (const page of pages) {
        const innerNext = page.next;
        delete page.next;
        if (innerNext !== undefined) {
          page.next = encodeCursor({ s: 'reviewed', b: bind, w: i, c: innerNext } satisfies z.infer<typeof reviewedCursor>);
        } else if (i + 1 < windows.length) {
          page.next = encodeCursor({ s: 'reviewed', b: bind, w: i + 1 } satisfies z.infer<typeof reviewedCursor>);
        }
        yield page;
      }
    }
  }

  async *listPullRequestCommits(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>> {
    const first = this.t.url(repoPath(pr.repo, `/pulls/${pr.number}/commits`), { per_page: '100' });
    yield* this.restPages('pr_commits', pr.externalPullRequestId, first, q.cursor, signal, (body) =>
      parseOrThrow(restPullCommits, body, 'pull_commits').map((c) => parseDto(dtoSchemas.commitStats.shape.sha, c.sha.toLowerCase())),
    );
  }

  async *listReviews(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>> {
    const first = this.t.url(repoPath(pr.repo, `/pulls/${pr.number}/reviews`), { per_page: '100' });
    yield* this.restPages('reviews', pr.externalPullRequestId, first, undefined, signal, (body) =>
      parseOrThrow(restReviews, body, 'reviews')
        .map((r) => mapReview(r, this.ctx))
        .filter((r): r is ReviewDTO => r !== null)
        .map((r) => parseDto(dtoSchemas.review, r)),
    );
  }

  async *listReviewComments(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>> {
    const first = this.t.url(repoPath(pr.repo, `/pulls/${pr.number}/comments`), { per_page: '100' });
    yield* this.restPages('review_comments', pr.externalPullRequestId, first, undefined, signal, (body) =>
      parseOrThrow(restReviewComments, body, 'review_comments').map((c) =>
        parseDto(dtoSchemas.reviewComment, {
          externalId: c.node_id !== undefined && c.node_id !== '' ? c.node_id : String(c.id),
          author: userRef(c.user, this.ctx),
          createdAt: instant(c.created_at, 'review_comment.created_at'),
          // Pull request review comments are always attached to the diff.
          kind: 'inline',
        } satisfies ReviewCommentDTO),
      ),
    );
  }

  // ---------- languages ----------

  /** Languages of every repository the viewer query returns, fetched once per adapter instance. */
  private languages(signal: AbortSignal): Promise<Map<string, RepoLanguages>> {
    if (this.languageCache === undefined) {
      const p = (async () => {
        const out = new Map<string, RepoLanguages>();
        for await (const page of this.gqlPages('languages', '', undefined, signal, async (after, first) => {
          const r = await this.t.graphql('viewerRepositories', { first, after: after ?? undefined }, gqlViewerRepositories, signal);
          const conn = r.data.viewer.repositories;
          const items = conn.nodes.filter((n) => n !== null);
          return { items, hasNextPage: conn.pageInfo.hasNextPage, endCursor: conn.pageInfo.endCursor, meta: r };
        })) {
          for (const n of page.items) if (n.languages !== null) out.set(n.id, n.languages);
        }
        return out;
      })();
      this.languageCache = p;
      p.catch(() => {
        if (this.languageCache === p) this.languageCache = undefined;
      });
    }
    return this.languageCache;
  }

  async getLanguages(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>> {
    let cached: RepoLanguages | undefined;
    try {
      cached = (await this.languages(signal)).get(repo.externalRepositoryId);
    } catch (e) {
      const err = failureOf(e);
      if (err === null || isRetryable(err)) throw e;
      // The bulk query failed for a non-transient reason: fall back to the per-repository endpoint.
      cached = undefined;
    }
    const edges = cached?.edges.filter((x) => x !== null) ?? [];
    if (cached !== undefined && cached.totalCount <= edges.length) {
      return available(edges.map((x) => parseDto(dtoSchemas.language, { language: x.node.name, kind: 'bytes', value: x.size })));
    }
    let r: RestResult;
    try {
      r = await this.t.rest(this.t.url(repoPath(repo, '/languages')), signal);
    } catch (e) {
      // The name now redirects to another path. A repository still listed under a new name gets it at the next discovery;
      // otherwise the target may be a different repository, so its languages are not stored under this one.
      if (isRouteDeniedError(e) && e.code === 'redirect_denied') return notCollected();
      if (failureOf(e)?.kind === 'Forbidden') return unavailable('insufficient_permission');
      throw e;
    }
    const langs = parseOrThrow(restLanguages, r.body, 'languages');
    return available(
      Object.entries(langs)
        .sort(([, a], [, b]) => b - a)
        .map(([language, value]) => parseDto(dtoSchemas.language, { language, kind: 'bytes', value })),
    );
  }

  // ---------- contributions ----------

  async getContributionCalendar(q: { from: InstantUtc; to: InstantUtc }, signal: AbortSignal): Promise<Availability<ContributionCalendarDTO>> {
    if (this.isGhes && this.knownVersion != null && !meetsMinimumGhesVersion(this.knownVersion)) {
      return unavailable('instance_version_too_old');
    }
    if (this.isApp) return unavailable('auth_type_limitation');
    const fromDate = q.from.slice(0, 10);
    const toDate = q.to.slice(0, 10);
    const days = new Map<string, number>();
    let restricted = 0;
    try {
      for (const w of yearWindows(q.from, q.to)) {
        throwIfAborted(signal);
        const r = await this.t.graphql('contributionsYear', { from: w.from, to: w.to }, gqlContributionsYear, signal);
        const coll = r.data.viewer.contributionsCollection;
        restricted += coll.restrictedContributionsCount;
        for (const week of coll.contributionCalendar.weeks) {
          for (const d of week.contributionDays) {
            if (d.date < fromDate || d.date > toDate) continue;
            // Windows meet at a UTC midnight; a day reported by two windows keeps the larger count.
            days.set(d.date, Math.max(days.get(d.date) ?? 0, d.contributionCount));
          }
        }
      }
    } catch (e) {
      const kind = failureOf(e)?.kind;
      if (kind === 'Forbidden') return unavailable('insufficient_permission');
      // GHES releases whose contributionsCollection rejects the query (GraphQL errors, or a shape the schema refuses).
      if (this.isGhes && kind === 'InvalidResponse') return unavailable('instance_version_too_old');
      throw e;
    }
    const dto: ContributionCalendarDTO = {
      days: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, count]) => ({ date, count })),
      restrictedContributionsCount: restricted,
    };
    return available(parseDto(dtoSchemas.contributionCalendar, dto));
  }

  /**
   * Phase 1: the contribution graph, one page per year window (repositories with commits or PRs, up to 100 each).
   * Phase 2: PR search `is:pr author:<login> created:<from>..<to>` for repositories the graph leaves out.
   * Deduplicated by full name (case-insensitive) within one run.
   */
  async *listContributedRepositories(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ): AsyncIterable<Page<ContributedRepositoryDTO>> {
    const windows = yearWindows(q.from, q.to);
    const bind = `${q.from}|${q.to}`;
    let state: z.infer<typeof contribCursor> = { s: 'contributed', b: bind, w: 0 };
    if (q.cursor !== undefined) {
      state = decodeCursor(q.cursor, contribCursor);
      if (state.b !== bind) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
    }
    const seen = new Set<string>();
    const windowRepos = async (i: number) => {
      const w = windows[i] as { from: InstantUtc; to: InstantUtc };
      const r = await this.t.graphql('commitContributionRepos', { from: w.from, to: w.to }, gqlCommitContributionRepos, signal);
      const coll = r.data.viewer.contributionsCollection;
      const items: ContributedRepositoryDTO[] = [];
      for (const c of [...coll.commitContributionsByRepository, ...coll.pullRequestContributionsByRepository]) {
        const key = c.repository.nameWithOwner.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(
          parseDto(dtoSchemas.contributedRepository, {
            fullName: c.repository.nameWithOwner,
            externalRepositoryId: c.repository.id,
            isPrivate: c.repository.isPrivate,
            source: 'contributions',
          }),
        );
      }
      return { items, r };
    };
    // On resume, earlier windows are replayed silently so the dedupe set matches an uninterrupted run.
    for (let i = 0; i < Math.min(state.w, windows.length); i++) {
      throwIfAborted(signal);
      await windowRepos(i);
    }
    for (let i = state.w; i < windows.length; i++) {
      throwIfAborted(signal);
      const { items, r } = await windowRepos(i);
      const page = pageOf(items, r);
      if (r.partial !== undefined) page.partial = r.partial;
      page.next = encodeCursor({ s: 'contributed', b: bind, w: i + 1 } satisfies z.infer<typeof contribCursor>);
      yield page;
    }

    const viewer = await this.viewer(signal);
    if (!/^[A-Za-z0-9-]+$/.test(viewer.login)) {
      yield { items: [], partial: { reason: 'pr_search_skipped', affected: ['login'] } };
      return;
    }
    const first = this.t.url('/search/issues', {
      q: `is:pr author:${viewer.login} created:${isoNoMillis(q.from)}..${isoNoMillis(q.to)}`,
      per_page: '100',
    });
    let url = state.u !== undefined ? this.t.sameOrigin(state.u) : first;
    for (;;) {
      throwIfAborted(signal);
      const r = await this.t.rest(url, signal, BUCKET.search);
      const body = parseOrThrow(restSearchIssues, r.body, 'search_issues');
      const items: ContributedRepositoryDTO[] = [];
      for (const it of body.items) {
        const m = /\/repos\/([^/]+)\/([^/]+)$/.exec(new URL(it.repository_url).pathname);
        if (!m) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'search_repository_url' });
        const fullName = `${decodeURIComponent(m[1] as string)}/${decodeURIComponent(m[2] as string)}`;
        const key = fullName.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(parseDto(dtoSchemas.contributedRepository, { fullName, isPrivate: null, source: 'pr_search' }));
      }
      const page = pageOf(items, r);
      if (body.total_count > SEARCH_RESULT_CAP) page.partial = { reason: 'search_result_cap', affected: ['pr_search'] };
      else if (body.incomplete_results) page.partial = { reason: 'search_incomplete', affected: ['pr_search'] };
      if (r.next !== undefined) page.next = encodeCursor({ s: 'contributed', b: bind, w: windows.length, u: r.next.href } satisfies z.infer<typeof contribCursor>);
      yield page;
      if (r.next === undefined) return;
      url = r.next;
    }
  }
}
