// GitLab adapter (gitlab.com and self-managed CE/EE): read-only REST v4 reads over the guarded HttpClient (report
// §9.2, §12.4). Projects are listed with keyset pagination, everything else with offset pagination; merge requests
// are listed across projects for the viewer; review states come from approvals and reviewer states.
import { available, normalizeEmail, toInstantUtc, unavailable, type Availability, type InstantUtc, type ResolvedCapabilities, type Sha } from '@odw/domain';
import { z } from 'zod';
import { GitlabAuth, type GitlabOAuthOptions } from './auth.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { probeInstance, type GitlabInstanceInfo } from './instance.js';
import { ADAPTER_VERSION, CE_REVIEWS, SEMANTICS, STATIC_CAPABILITIES } from './manifest.js';
import { GitlabMapper, digits, instant, sha } from './mappers.js';
import {
  glApprovals,
  glBranch,
  glCommit,
  glCurrentUser,
  glDiscussion,
  glEmail,
  glEvent,
  glLanguages,
  glMergeRequest,
  glPrCommit,
  glProject,
  glReviewer,
  parseOrThrow,
  type GlMergeRequest,
  type GlNote,
  type GlProject,
} from './schemas.js';
import { GitlabTransport, connectionRoot, type GetResult, type QueryEntries } from './transport.js';
import {
  ProviderFailure,
  isProviderFailure,
  throwIfAborted,
  type BranchDTO,
  type CommitDTO,
  type CommitDetailEntryDTO,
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
  type PullRequestMergeInfoDTO,
  type PullRequestQuery,
  type PullRequestRef,
  type RepoRef,
  type RepositoryDTO,
  type ReviewCommentDTO,
  type ReviewDTO,
  type ViewerEmails,
} from './sdk-seam.js';

const PER_PAGE = '100';
const DAY_MS = 86_400_000;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,255}$/;
// Branch names: no control characters, at most 255 characters (the route's `ref_name` rule).
const REF_NAME_RE = /^[^\x00-\x1f\x7f]{1,255}$/;
const APPROVED_NOTE_RE = /^approved this merge request\b/i;
export const VERSION_TOO_OLD_DETAIL = 'GitLab 16.0 or newer is required';

const pageNumber = z.number().int().min(2).max(9_999_999);
const listCursor = z.object({
  k: z.string(),
  s: z.string(),
  phase: z.enum(['reviewer', 'approver']).optional(),
  idAfter: z.string().regex(/^[0-9]{1,20}$/).optional(),
  page: pageNumber.optional(),
});
type ListCursor = z.infer<typeof listCursor>;

function failureOf(e: unknown): ProviderError | null {
  return isProviderFailure(e) ? e.error : null;
}

function invalidCursor(): ProviderFailure {
  return new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
}

/** `YYYY-MM-DD` (UTC) of an instant shifted by `days`. */
function utcDate(at: InstantUtc, days: number): string {
  return new Date(Date.parse(at) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The next page number of an offset-paginated response: `X-Next-Page` (empty on the last page), else the `page`
 * parameter of the Link `rel="next"` URL (GitLab drops `X-Next-Page` on very large lists). `X-Total` is never read.
 */
function nextPageOf(t: GitlabTransport, r: GetResult, current: number): number | undefined {
  const header = r.headers['x-next-page'];
  let next: number | undefined;
  if (header !== undefined) {
    const v = header.trim();
    if (v === '') return undefined;
    if (!/^[0-9]{1,7}$/.test(v)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'pagination' });
    next = Number(v);
  } else {
    const link = t.nextLink(r);
    if (link === undefined) return undefined;
    const p = link.searchParams.get('page');
    if (p === null || !/^[0-9]{1,7}$/.test(p)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'pagination' });
    next = Number(p);
  }
  if (next <= current) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'pagination' });
  return next;
}

interface OffsetWalk<S extends z.ZodType, T> {
  kind: string;
  scope: string;
  phase?: 'reviewer' | 'approver';
  path: string;
  query: QueryEntries;
  /** First page to read (1 = the first page, sent without `page`). */
  page?: number;
  item: S;
  map: (v: z.infer<S>) => readonly T[];
}

export interface GitlabAdapterOptions {
  manifest: ProviderManifest;
  /** The configured instance root (normalised); OAuth runs against it. */
  instanceRoot: string;
  oauth?: GitlabOAuthOptions;
}

export class GitlabAdapter implements ProviderAdapter {
  readonly manifest: ProviderManifest;
  readonly auth: GitlabAuth;
  private readonly t: GitlabTransport;
  private readonly map: GitlabMapper;
  private readonly root: string;
  private instancePromise: Promise<GitlabInstanceInfo> | undefined;
  /** Projects seen by any read of this adapter, by lowercase full name and by id. */
  private readonly projectsByName = new Map<string, GlProject>();
  private readonly projectsById = new Map<string, GlProject>();

  constructor(
    private readonly deps: ProviderDeps,
    private readonly conn: ConnectionConfig,
    o: GitlabAdapterOptions,
  ) {
    this.manifest = o.manifest;
    this.root = connectionRoot(deps.baseUrl, o.instanceRoot);
    const providerUserId = conn.externalAccountId ?? conn.credentialScopeKey ?? conn.connectionId;
    this.auth = new GitlabAuth({ deps, instanceRoot: o.instanceRoot, apiRoot: this.root, oauth: { ...(o.oauth ?? {}) } });
    this.t = new GitlabTransport(deps, this.auth, this.root, () => providerUserId);
    this.map = new GitlabMapper(this.root);
  }

  // ---------- paths ----------

  private projectPath(repo: Pick<RepoRef, 'externalRepositoryId'>): string {
    return `/api/v4/projects/${digits(repo.externalRepositoryId, 'repository_id')}`;
  }

  private mrPath(pr: PullRequestRef): string {
    return `${this.projectPath(pr.repo)}/merge_requests/${digits(pr.number, 'merge_request_iid')}`;
  }

  private remember(p: GlProject): void {
    this.projectsByName.set(p.path_with_namespace.toLowerCase(), p);
    this.projectsById.set(String(p.id), p);
  }

  // ---------- pagination ----------

  private decode(cursor: Cursor, kind: string, scope: string): ListCursor {
    const c = decodeCursor(cursor, listCursor);
    if (c.k !== kind || c.s !== scope) throw invalidCursor();
    return c;
  }

  /** Offset pagination (`per_page=100`, then `page=N`); a cursor is `{kind, scope, phase, page}`. */
  private async *offsetPages<S extends z.ZodType, T>(w: OffsetWalk<S, T>, signal: AbortSignal): AsyncGenerator<Page<T>, void, undefined> {
    const schema = z.array(w.item);
    let page: number | undefined = w.page ?? 1;
    while (page !== undefined) {
      throwIfAborted(signal);
      const query: Array<readonly [string, string | undefined]> = [...w.query, ['per_page', PER_PAGE]];
      if (page > 1) query.push(['page', String(page)]);
      const r = await this.t.get(this.t.url(w.path, query), signal);
      const values = parseOrThrow(schema, r.body, w.kind) as Array<z.infer<S>>;
      const items: T[] = [];
      for (const v of values) items.push(...w.map(v));
      const next = nextPageOf(this.t, r, page);
      const out: Page<T> = { items };
      if (next !== undefined) {
        const c: ListCursor = { k: w.kind, s: w.scope, page: next };
        if (w.phase !== undefined) c.phase = w.phase;
        out.next = encodeCursor(c);
      }
      if (r.serverDate !== undefined) out.serverDate = r.serverDate;
      yield out;
      page = next;
    }
  }

  private async drain<S extends z.ZodType, T>(w: OffsetWalk<S, T>, signal: AbortSignal): Promise<T[]> {
    const out: T[] = [];
    for await (const p of this.offsetPages(w, signal)) out.push(...p.items);
    return out;
  }

  private startPage(cursor: Cursor | undefined, kind: string, scope: string): number {
    return cursor === undefined ? 1 : (this.decode(cursor, kind, scope).page ?? 1);
  }

  // ---------- instance ----------

  /** Version and edition of the instance, probed once per adapter (a failed probe is retried next time). */
  instance(signal: AbortSignal): Promise<GitlabInstanceInfo> {
    if (this.instancePromise === undefined) {
      const p = probeInstance(this.t, signal);
      this.instancePromise = p;
      p.catch(() => {
        if (this.instancePromise === p) this.instancePromise = undefined;
      });
    }
    return this.instancePromise;
  }

  // ---------- connection ----------

  async validateConnection(signal: AbortSignal): Promise<ConnectionCheck> {
    try {
      let creds = await this.deps.credentials.get(signal);
      let inspection;
      try {
        inspection = await this.auth.inspectCredential(creds, signal);
      } catch (e) {
        const err = failureOf(e);
        // GitLab added `GET /personal_access_tokens/self` in 15.5: an older instance answers 404 there, which is a
        // version problem, not a missing resource.
        if (err?.kind === 'NotFound' && creds.kind === 'token') {
          if ((await this.instance(signal)).tooOld) return { ok: false, code: 'instance_version_too_old', detail: VERSION_TOO_OLD_DETAIL };
          throw e;
        }
        if (err?.kind !== 'AuthExpired' || !err.refreshable) throw e;
        creds = await this.deps.credentials.refresh(signal);
        inspection = await this.auth.inspectCredential(creds, signal);
      }
      const info = await this.instance(signal);
      if (info.tooOld) return { ok: false, code: 'instance_version_too_old', detail: VERSION_TOO_OLD_DETAIL };
      const account = await this.auth.fetchAccount(creds, signal);
      return { ok: true, account, scopes: inspection.scopes };
    } catch (e) {
      const err = failureOf(e);
      if (err === null) throw e;
      switch (err.kind) {
        case 'AuthExpired':
          return { ok: false, code: 'auth_expired' };
        case 'Forbidden':
          if (err.detail === 'forbidden_scope_present') return { ok: false, code: 'forbidden_scope_present' };
          return err.cause === 'missing_scope' ? { ok: false, code: 'missing_scope' } : { ok: false, code: 'forbidden', detail: err.cause };
        case 'Unsupported':
          return { ok: false, code: 'unsupported_auth_method' };
        default:
          throw e;
      }
    }
  }

  /**
   * The static best case, resolved by the instance probe: CE reports reviews as partial (approvals may be missing),
   * and an instance older than 16.0 reports every capability unavailable.
   */
  async resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities> {
    throwIfAborted(signal);
    const info = await this.instance(signal);
    const states = { ...STATIC_CAPABILITIES };
    if (info.tooOld) {
      for (const [key, state] of Object.entries(states)) {
        states[key] = { support: 'unavailable', reason: 'instance_version_too_old', display: { label: state.display.label, caveat: VERSION_TOO_OLD_DETAIL } };
      }
    } else if (info.edition === 'ce') {
      states['reviews'] = { ...CE_REVIEWS };
    }
    return {
      manifestVersion: ADAPTER_VERSION,
      resolvedAt: toInstantUtc(this.deps.clock.now()),
      states,
      semantics: { ...SEMANTICS },
    };
  }

  /**
   * The viewer and every address GitLab knows for them: confirmed secondary e-mails, the primary and commit e-mail,
   * and the instance's private commit address (`{id}-{username}@users.noreply.{host name}`). A token that may not list
   * e-mails still reports the addresses known from `/user`.
   */
  async getViewer(signal: AbortSignal): Promise<ProviderAccount & { emails: ViewerEmails }> {
    const r = await this.t.get(this.t.url('/api/v4/user'), signal);
    const user = parseOrThrow(glCurrentUser, r.body, 'user');
    const id = String(user.id);
    const account: ProviderAccount = {
      externalAccountId: id,
      username: typeof user.username === 'string' && user.username.length > 0 ? user.username : id,
      instanceBaseUrl: this.root,
    };
    if (typeof user.name === 'string' && user.name.length > 0) account.displayName = user.name;
    const seen = new Map<string, { email: string; verified: boolean }>();
    const add = (raw: string | null | undefined, verified: boolean): void => {
      if (typeof raw !== 'string' || raw.trim().length === 0) return;
      const email = normalizeEmail(raw);
      const prev = seen.get(email);
      if (prev === undefined || (verified && !prev.verified)) seen.set(email, { email, verified });
    };
    // Known from `/user` alone: the primary and commit e-mail, and the private commit address. The noreply domain
    // is the host name without a port (GitLab's `commit_email_hostname` default is `users.noreply.<host name>`).
    add(user.email, true);
    add(user.commit_email, true);
    const noreply =
      typeof user.username === 'string' && PATH_SEGMENT_RE.test(user.username) ? `${id}-${user.username}@users.noreply.${new URL(this.root).hostname}` : undefined;
    let listed: Array<z.infer<typeof glEmail>> = [];
    let forbidden = false;
    try {
      listed = await this.drain(
        { kind: 'user_emails', scope: '', path: '/api/v4/user/emails', query: [], item: glEmail, map: (e) => [e] },
        signal,
      );
    } catch (e) {
      // A token that may read `/user` but not `/user/emails` (a separate permission) still has the known addresses.
      if (failureOf(e)?.kind !== 'Forbidden') throw e;
      forbidden = true;
      this.deps.logger.warn({ provider: 'gitlab', stream: 'viewer_emails', error: 'Forbidden' }, 'email list unavailable; using the known addresses only');
    }
    for (const e of listed) add(e.email, typeof e.confirmed_at === 'string' && e.confirmed_at.length > 0);
    if (noreply !== undefined) add(noreply, true);
    const emails: ViewerEmails = forbidden && seen.size === 0 ? unavailable('insufficient_permission') : available([...seen.values()]);
    return { ...account, emails };
  }

  // ---------- repositories ----------

  /**
   * Every project the viewer is a member of, in id order (keyset pagination). The cursor holds only the `id_after`
   * value read from the Link `rel="next"` URL; the request is always rebuilt from the fixed query.
   */
  async *listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>> {
    let idAfter: string | undefined;
    if (q.cursor !== undefined) {
      idAfter = this.decode(q.cursor, 'repos', '').idAfter;
      if (idAfter === undefined) throw invalidCursor();
    }
    const schema = z.array(glProject);
    for (;;) {
      throwIfAborted(signal);
      const url = this.t.url('/api/v4/projects', [
        ['membership', 'true'],
        ['simple', 'true'],
        ['pagination', 'keyset'],
        ['order_by', 'id'],
        ['sort', 'asc'],
        ['per_page', PER_PAGE],
        ['id_after', idAfter],
      ]);
      const r = await this.t.get(url, signal);
      const projects = parseOrThrow(schema, r.body, 'projects');
      const items: RepositoryDTO[] = [];
      for (const p of projects) {
        this.remember(p);
        items.push(this.map.repository(p));
      }
      const link = this.t.nextLink(r);
      let next: string | undefined;
      if (link !== undefined) {
        const v = link.searchParams.get('id_after');
        if (v === null || !/^[0-9]{1,20}$/.test(v) || v === idAfter) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'pagination' });
        next = v;
      }
      const page: Page<RepositoryDTO> = { items };
      if (next !== undefined) page.next = encodeCursor({ k: 'repos', s: '', idAfter: next } satisfies ListCursor);
      if (r.serverDate !== undefined) page.serverDate = r.serverDate;
      yield page;
      if (next === undefined) return;
      idAfter = next;
    }
  }

  /**
   * One project by its `namespace/project` full name: from projects already read by this adapter, else a project
   * search for the last path segment with an exact (case-insensitive) full-name match. Encoded-path lookups
   * (`/projects/group%2Fproject`) are never sent.
   */
  async getRepository(fullName: string, signal: AbortSignal): Promise<RepositoryDTO> {
    const key = fullName.toLowerCase();
    const cached = this.projectsByName.get(key);
    if (cached !== undefined) return this.map.repository(cached);
    const last = fullName.slice(fullName.lastIndexOf('/') + 1);
    if (!PATH_SEGMENT_RE.test(last) || !fullName.includes('/')) throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
    const url = this.t.url('/api/v4/projects', [
      ['search', last],
      ['search_namespaces', 'true'],
      ['simple', 'true'],
      ['per_page', PER_PAGE],
    ]);
    const r = await this.t.get(url, signal);
    const match = parseOrThrow(z.array(glProject), r.body, 'projects').find((p) => p.path_with_namespace.toLowerCase() === key);
    if (match === undefined) throw new ProviderFailure({ kind: 'NotFound', resource: 'repository' });
    this.remember(match);
    return this.map.repository(match);
  }

  async *listBranches(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>> {
    const scope = repo.externalRepositoryId;
    yield* this.offsetPages(
      {
        kind: 'branches',
        scope,
        path: `${this.projectPath(repo)}/repository/branches`,
        query: [],
        page: this.startPage(q.cursor, 'branches', scope),
        item: glBranch,
        map: (b) => [{ name: b.name, tipSha: sha(b.commit.id, 'branch') }],
      },
      signal,
    );
  }

  // ---------- commits ----------

  /**
   * History reachable from one branch (`ref`, else the default branch). GitLab's commit list has no exclusion, so a
   * non-empty `exclude` is unsupported (semantics.branchExclude is false). `since` and `authorFilter` are not sent:
   * `since`/`until` filter by committer date and would drop rebased history; sync filters after the walk.
   */
  async *listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>> {
    const ref = typeof q.ref === 'string' ? q.ref : repo.defaultBranch;
    if (ref === undefined || (q.exclude !== undefined && q.exclude.length > 0)) throw new ProviderFailure({ kind: 'Unsupported', capability: 'commits' });
    if (!REF_NAME_RE.test(ref)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'ref_name' });
    const scope = `${repo.externalRepositoryId}|${ref}`;
    yield* this.offsetPages(
      {
        kind: 'commits',
        scope,
        path: `${this.projectPath(repo)}/repository/commits`,
        query: [['ref_name', ref]],
        page: this.startPage(q.cursor, 'commits', scope),
        item: glCommit,
        map: (c) => [this.map.commit(c, q.fields)],
      },
      signal,
    );
  }

  /** `GET /repository/commits/{sha}?stats=true`, or null when the commit is gone (404). */
  private async commitWithStats(repo: RepoRef, commit: Sha, signal: AbortSignal): Promise<z.infer<typeof glCommit> | null> {
    try {
      const r = await this.t.get(this.t.url(`${this.projectPath(repo)}/repository/commits/${commit}`, [['stats', 'true']]), signal);
      return parseOrThrow(glCommit, r.body, 'commit');
    } catch (e) {
      if (failureOf(e)?.kind !== 'NotFound') throw e;
      return null;
    }
  }

  /**
   * Line sums per commit (one request each). GitLab's commit stats carry no file count. A commit that answers 404
   * yields unavailable 'commit_not_found' stats so sync settles it instead of asking again.
   */
  async *getCommitStats(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>> {
    for (const s of shas) {
      const commit = sha(s, 'request');
      const c = await this.commitWithStats(repo, commit, signal);
      let item: CommitStatsDTO;
      if (c === null) {
        const gone = unavailable<number>('commit_not_found', 'commit returned 404');
        item = { sha: commit, stats: { additions: gone, deletions: gone, changedFiles: gone } };
      } else {
        const st = c.stats;
        const num = (v: number | null | undefined): Availability<number> => (typeof v === 'number' ? available(v) : unavailable('provider_does_not_support'));
        item = {
          sha: commit,
          stats: { additions: num(st?.additions), deletions: num(st?.deletions), changedFiles: unavailable('provider_does_not_support') },
          detail: { message: c.message ?? null, verification: unavailable('provider_does_not_support'), authorDateRaw: c.authored_date },
        };
      }
      yield { items: [item] };
    }
  }

  /** Message and raw author date of each commit; a commit that answers 404 is reported through `partial`. */
  async *getCommitDetails(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitDetailEntryDTO>> {
    for (const s of shas) {
      const commit = sha(s, 'request');
      const c = await this.commitWithStats(repo, commit, signal);
      if (c === null) {
        yield { items: [], partial: { reason: 'commit_not_found', affected: [commit] } };
        continue;
      }
      yield {
        items: [{ sha: commit, detail: { message: c.message ?? null, verification: unavailable('provider_does_not_support'), authorDateRaw: c.authored_date } }],
      };
    }
  }

  // ---------- merge requests ----------

  /**
   * The viewer's merge requests across every project (`scope=created_by_me`), or one project's (`{ repo }`), all
   * states, in the requested order. States are filtered here (`locked` counts as open).
   */
  async *listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> {
    const orderBy = q.order === 'created_desc' ? 'created_at' : 'updated_at';
    const query: Array<readonly [string, string | undefined]> = [];
    let path: string;
    let known: RepoRef | undefined;
    if (q.scope === 'viewer') {
      path = '/api/v4/merge_requests';
      query.push(['scope', 'created_by_me']);
    } else {
      known = q.scope.repo;
      path = `${this.projectPath(known)}/merge_requests`;
    }
    query.push(['state', 'all'], ['order_by', orderBy], ['sort', 'desc'], ['created_after', q.createdSince], ['updated_after', q.updatedSince]);
    const scope = `${q.scope === 'viewer' ? 'viewer' : `repo:${q.scope.repo.externalRepositoryId}`}|${q.order}|${q.createdSince ?? ''}|${q.updatedSince ?? ''}`;
    const wanted = new Set(q.states);
    yield* this.offsetPages(
      {
        kind: 'merge_requests',
        scope,
        path,
        query,
        page: this.startPage(q.cursor, 'merge_requests', scope),
        item: glMergeRequest,
        map: (m) => {
          const dto = this.map.mergeRequest(m, known);
          return wanted.has(dto.state) ? [dto] : [];
        },
      },
      signal,
    );
  }

  /**
   * Merge requests by others the viewer reviewed in [from, to] (by last update), newest first: those listing the
   * viewer as a reviewer, then (EE only: CE ignores `approved_by_ids`) those the viewer approved without being a
   * reviewer. One walk runs both phases; the last reviewer page carries an approver cursor so a resume can start at
   * the second phase. The second phase drops anything the first already returned, so the dedupe survives a resume.
   */
  async *listReviewedPullRequests(q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> {
    const raw = this.conn.externalAccountId;
    if (raw === undefined) throw new ProviderFailure({ kind: 'Unsupported', capability: 'reviews' });
    const viewer = digits(raw, 'account_id');
    const scope = `${viewer}|${q.from}|${q.to}`;
    let phase: 'reviewer' | 'approver' = 'reviewer';
    let page = 1;
    if (q.cursor !== undefined) {
      const c = this.decode(q.cursor, 'reviewed', scope);
      phase = c.phase ?? 'reviewer';
      page = c.page ?? 1;
    }
    const byOthers = (m: GlMergeRequest): boolean => m.author === null || m.author === undefined || String(m.author.id) !== viewer;
    const common: QueryEntries = [
      ['scope', 'all'],
      ['updated_after', q.from],
      ['updated_before', q.to],
      ['order_by', 'updated_at'],
      ['sort', 'desc'],
    ];
    if (phase === 'reviewer') {
      for await (const p of this.offsetPages(
        {
          kind: 'reviewed',
          scope,
          phase: 'reviewer',
          path: '/api/v4/merge_requests',
          query: [...common, ['reviewer_id', viewer]],
          page,
          item: glMergeRequest,
          map: (m) => (byOthers(m) ? [this.map.mergeRequest(m)] : []),
        },
        signal,
      )) {
        if (p.next === undefined && (await this.instance(signal)).edition === 'ee') {
          p.next = encodeCursor({ k: 'reviewed', s: scope, phase: 'approver' } satisfies ListCursor);
        }
        yield p;
      }
      page = 1;
    }
    throwIfAborted(signal);
    if ((await this.instance(signal)).edition !== 'ee') return;
    yield* this.offsetPages(
      {
        kind: 'reviewed',
        scope,
        phase: 'approver',
        path: '/api/v4/merge_requests',
        query: [...common, ['approved_by_ids[]', viewer]],
        page,
        item: glMergeRequest,
        map: (m) => {
          const reviewer = (m.reviewers ?? []).some((u) => String(u.id) === viewer);
          return byOthers(m) && !reviewer ? [this.map.mergeRequest(m)] : [];
        },
      },
      signal,
    );
  }

  /**
   * Merge instant: `merged_at`, else (MRs merged before GitLab recorded it) the date of the merge or squash commit,
   * else unavailable. An MR that is not merged has none.
   */
  async getPullRequestMergeInfo(pr: PullRequestRef, signal: AbortSignal): Promise<PullRequestMergeInfoDTO> {
    const r = await this.t.get(this.t.url(this.mrPath(pr)), signal);
    const m = parseOrThrow(glMergeRequest, r.body, 'merge_request');
    if (typeof m.merged_at === 'string' && m.merged_at.length > 0) return { mergedAt: available(instant(m.merged_at, 'merge_request')), mergedAtMethod: 'native' };
    if (m.state !== 'merged') return { mergedAt: available(null) };
    const raw = m.merge_commit_sha ?? m.squash_commit_sha;
    if (typeof raw === 'string' && raw.length > 0) {
      const commit = sha(raw, 'merge_commit');
      const c = await this.t.get(this.t.url(`${this.projectPath(pr.repo)}/repository/commits/${commit}`), signal);
      const parsed = parseOrThrow(glCommit, c.body, 'commit');
      return { mergedAt: available(instant(parsed.committed_date ?? parsed.authored_date, 'merge_commit')), mergedAtMethod: 'merge_commit_date' };
    }
    return { mergedAt: unavailable('provider_does_not_support') };
  }

  async *listPullRequestCommits(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>> {
    const scope = pr.externalPullRequestId;
    yield* this.offsetPages(
      {
        kind: 'pr_commits',
        scope,
        path: `${this.mrPath(pr)}/commits`,
        query: [],
        page: this.startPage(q.cursor, 'pr_commits', scope),
        item: glPrCommit,
        map: (c) => [sha(c.id, 'pr_commit')],
      },
      signal,
    );
  }

  private async discussionNotes(pr: PullRequestRef, signal: AbortSignal): Promise<GlNote[]> {
    return this.drain(
      { kind: 'discussions', scope: pr.externalPullRequestId, path: `${this.mrPath(pr)}/discussions`, query: [], item: glDiscussion, map: (d) => d.notes ?? [] },
      signal,
    );
  }

  /** A JSON array endpoint that may be missing on the instance (404 -> empty). */
  private async optionalList<S extends z.ZodType>(path: string, item: S, what: string, signal: AbortSignal): Promise<Array<z.infer<S>> | null> {
    try {
      const r = await this.t.get(this.t.url(path), signal);
      return parseOrThrow(z.array(item), r.body, what) as Array<z.infer<S>>;
    } catch (e) {
      if (failureOf(e)?.kind !== 'NotFound') throw e;
      return null;
    }
  }

  /**
   * Approvals (`approved`, dated by `approved_at`, else by the user's latest "approved this merge request" system
   * note) and reviewer states (`requested_changes`, `reviewed`; GitLab gives them no date). Missing endpoints (e.g.
   * approvals on some CE instances) answer 404 and contribute nothing.
   */
  async *listReviews(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>> {
    const base = this.mrPath(pr);
    const items: ReviewDTO[] = [];
    let approvals: z.infer<typeof glApprovals> | null = null;
    try {
      const r = await this.t.get(this.t.url(`${base}/approvals`), signal);
      approvals = parseOrThrow(glApprovals, r.body, 'approvals');
    } catch (e) {
      if (failureOf(e)?.kind !== 'NotFound') throw e;
    }
    let notes: GlNote[] | undefined;
    for (const a of approvals?.approved_by ?? []) {
      let eventDate: Availability<InstantUtc>;
      if (typeof a.approved_at === 'string' && a.approved_at.length > 0) {
        eventDate = available(instant(a.approved_at, 'approval'));
      } else {
        notes ??= await this.discussionNotes(pr, signal);
        let latest: InstantUtc | undefined;
        for (const n of notes) {
          if (n.system !== true || n.author?.id !== a.user.id || !APPROVED_NOTE_RE.test(n.body ?? '')) continue;
          const at = instant(n.created_at, 'note');
          if (latest === undefined || at > latest) latest = at;
        }
        eventDate = latest === undefined ? unavailable('provider_does_not_support') : available(latest);
      }
      items.push({ reviewer: this.map.user(a.user), state: 'approved', eventDate });
    }
    for (const rv of (await this.optionalList(`${base}/reviewers`, glReviewer, 'reviewers', signal)) ?? []) {
      const state = rv.state === 'requested_changes' ? 'changes_requested' : rv.state === 'reviewed' ? 'reviewed' : null;
      if (state === null) continue;
      items.push({ reviewer: this.map.user(rv.user), state, eventDate: unavailable('provider_does_not_support') });
    }
    yield { items };
  }

  /** Non-system notes of the MR's discussions: diff notes are inline, the rest general. Bodies are never read here. */
  async *listReviewComments(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>> {
    yield* this.offsetPages(
      {
        kind: 'discussions',
        scope: pr.externalPullRequestId,
        path: `${this.mrPath(pr)}/discussions`,
        query: [],
        item: glDiscussion,
        map: (d) =>
          (d.notes ?? [])
            .filter((n) => n.system !== true)
            .map(
              (n): ReviewCommentDTO => ({
                externalId: String(n.id),
                author: this.map.user(n.author),
                createdAt: instant(n.created_at, 'note'),
                kind: n.type === 'DiffNote' ? 'inline' : 'general',
              }),
            ),
      },
      signal,
    );
  }

  // ---------- languages & calendar ----------

  /** GitLab reports each language as a percentage of the repository. */
  async getLanguages(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>> {
    const r = await this.t.get(this.t.url(`${this.projectPath(repo)}/languages`), signal);
    const langs = parseOrThrow(glLanguages, r.body, 'languages');
    return available(
      Object.entries(langs)
        .filter(([name]) => name.trim().length > 0)
        .map(([language, value]) => ({ language, kind: 'percentage' as const, value })),
    );
  }

  /** GitLab's activity calendar is not part of the REST API. */
  async getContributionCalendar(_q: { from: InstantUtc; to: InstantUtc }, signal: AbortSignal): Promise<Availability<ContributionCalendarDTO>> {
    throwIfAborted(signal);
    return unavailable('provider_does_not_support');
  }

  // ---------- contributed repositories ----------

  /**
   * Projects the viewer pushed to (push events) or opened merge requests in during [from, to], resolved by id. A
   * project that answers 403/404 is skipped and named in an `access_lost` partial. One page.
   */
  async *listContributedRepositories(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ): AsyncIterable<Page<ContributedRepositoryDTO>> {
    const sources = new Map<string, ContributedRepositoryDTO['source']>();
    const events = await this.drain(
      {
        kind: 'events',
        scope: '',
        path: '/api/v4/events',
        // `after` and `before` are exclusive dates.
        query: [
          ['action', 'pushed'],
          ['after', utcDate(q.from, -1)],
          ['before', utcDate(q.to, 1)],
          ['sort', 'asc'],
        ],
        item: glEvent,
        map: (e) => (e.project_id === null || e.project_id === undefined ? [] : [String(e.project_id)]),
      },
      signal,
    );
    for (const id of events) if (!sources.has(id)) sources.set(id, 'contributions');
    const mrs = await this.drain(
      {
        kind: 'contributed_mrs',
        scope: '',
        path: '/api/v4/merge_requests',
        query: [
          ['scope', 'created_by_me'],
          ['state', 'all'],
          ['created_after', q.from],
          ['created_before', q.to],
        ],
        item: glMergeRequest,
        map: (m) => [String(m.project_id)],
      },
      signal,
    );
    for (const id of mrs) if (!sources.has(id)) sources.set(id, 'pr_search');
    const items: ContributedRepositoryDTO[] = [];
    const lost: string[] = [];
    for (const [id, source] of sources) {
      let project = this.projectsById.get(id);
      if (project === undefined) {
        try {
          const r = await this.t.get(this.t.url(this.projectPath({ externalRepositoryId: id })), signal);
          project = parseOrThrow(glProject, r.body, 'project');
          this.remember(project);
        } catch (e) {
          const kind = failureOf(e)?.kind;
          if (kind !== 'NotFound' && kind !== 'Forbidden') throw e;
          lost.push(id);
          continue;
        }
      }
      const v = project.visibility;
      items.push({
        fullName: project.path_with_namespace,
        externalRepositoryId: String(project.id),
        isPrivate: v === 'public' ? false : v === 'private' || v === 'internal' ? true : null,
        source,
      });
    }
    const page: Page<ContributedRepositoryDTO> = { items };
    if (lost.length > 0) page.partial = { reason: 'access_lost', affected: lost };
    yield page;
  }
}
