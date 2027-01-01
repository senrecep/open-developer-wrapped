// Bitbucket Cloud adapter: read-only REST 2.0 reads over the guarded HttpClient (report §9.2, §12.4). Discovery is
// `GET /2.0/user/workspaces` then `GET /2.0/repositories/{workspace}` per workspace; pull requests are listed per
// repository; reviews and merge instants are derived from the pull request activity log.
import { available, normalizeEmail, toInstantUtc, unavailable, type Availability, type ResolvedCapabilities, type Sha } from '@odw/domain';
import { z } from 'zod';
import { mergedAtFromActivity, reviewsFrom } from './activity.js';
import { BitbucketAuth, type BitbucketOAuthOptions } from './auth.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { languageOfPath } from './file-languages.js';
import { ADAPTER_VERSION, INSTANCE_BASE_URL, SEMANTICS, SOURCE_LISTING, STATIC_CAPABILITIES, bitbucketManifest } from './manifest.js';
import { contributor, externalUserIdOf, instant, mapCommit, mapPullRequest, mapRepository, sha } from './mappers.js';
import {
  bbActivity,
  bbBranch,
  bbComment,
  bbCommit,
  bbDiffstat,
  bbEmail,
  bbPrCommit,
  bbPullRequest,
  bbRepository,
  bbSourceFile,
  bbUser,
  bbWorkspaceEntry,
  paged,
  parseOrThrow,
  type BbActivity,
} from './schemas.js';
import { BitbucketTransport } from './transport.js';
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
  type Cursor,
  type LanguageDTO,
  type Page,
  type ProviderAccount,
  type ProviderAdapter,
  type ProviderDeps,
  type ProviderError,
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

const ALL_PR_STATES = ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'] as const;
const PR_PAGELEN = '50';
const PAGELEN = '100';
/** shortcut: only the 1,000 largest files are read, raise it if large repositories look skewed. */
const MAX_SOURCE_PAGES = 10;
const SEGMENT_RE = /^[A-Za-z0-9_.~-]{1,255}$/;

function failureOf(e: unknown): ProviderError | null {
  return isProviderFailure(e) ? e.error : null;
}

function segment(raw: string, what: string): string {
  if (!SEGMENT_RE.test(raw) || raw === '.' || raw === '..') throw new ProviderFailure({ kind: 'InvalidResponse', detail: what });
  return raw;
}

/** `/2.0/repositories/{workspace}/{repo_slug}` of a repository addressed by its `workspace/slug` full name. */
function repoPath(fullName: string): string {
  const parts = fullName.split('/');
  if (parts.length !== 2) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'full_name' });
  return `/2.0/repositories/${segment(parts[0] ?? '', 'full_name')}/${segment(parts[1] ?? '', 'full_name')}`;
}

function prPath(pr: PullRequestRef): string {
  return `${repoPath(pr.repo.fullName)}/pullrequests/${pr.number}`;
}

const listCursor = z.object({ k: z.string(), s: z.string(), u: z.string() });
const repoCursor = z.object({ k: z.literal('repos'), ws: z.array(z.string()).min(1), u: z.string().optional() });

export interface BitbucketAdapterOptions {
  oauth?: BitbucketOAuthOptions;
}

export class BitbucketAdapter implements ProviderAdapter {
  readonly manifest = bitbucketManifest;
  readonly auth: BitbucketAuth;
  private readonly t: BitbucketTransport;

  constructor(
    private readonly deps: ProviderDeps,
    conn: ConnectionConfig,
    o: BitbucketAdapterOptions = {},
  ) {
    const providerUserId = conn.externalAccountId ?? conn.credentialScopeKey ?? conn.connectionId;
    this.auth = new BitbucketAuth({ deps, oauth: { ...(o.oauth ?? {}) } });
    this.t = new BitbucketTransport(deps, this.auth, () => providerUserId);
  }

  // ---------- generic pagination ----------

  /**
   * Follows Bitbucket's opaque absolute `next` URLs. A cursor is `{kind, scope, next URL}`; it is only honoured for the
   * same kind and scope, and the URL is re-validated (same origin) before it is followed.
   */
  private async *pages<S extends z.ZodType, T>(
    kind: string,
    scope: string,
    first: URL,
    cursor: Cursor | undefined,
    signal: AbortSignal,
    item: S,
    map: (v: z.infer<S>) => T | null,
  ): AsyncIterable<Page<T>> {
    let url: URL | undefined = first;
    if (cursor !== undefined) {
      const c = decodeCursor(cursor, listCursor);
      if (c.k !== kind || c.s !== scope) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'cursor' });
      url = this.t.sameOrigin(c.u);
    }
    const schema = paged(item);
    while (url !== undefined) {
      throwIfAborted(signal);
      const r = await this.t.get(url, signal);
      const body = parseOrThrow(schema, r.body, kind);
      const items: T[] = [];
      for (const v of body.values as Array<z.infer<S>>) {
        const m = map(v);
        if (m !== null) items.push(m);
      }
      const next: URL | undefined = typeof body.next === 'string' && body.next.length > 0 ? this.t.sameOrigin(body.next) : undefined;
      const page: Page<T> = { items };
      if (next !== undefined) page.next = encodeCursor({ k: kind, s: scope, u: next.href });
      if (r.serverDate !== undefined) page.serverDate = r.serverDate;
      yield page;
      url = next;
    }
  }

  private async drainValues<S extends z.ZodType>(kind: string, first: URL, signal: AbortSignal, item: S): Promise<Array<z.infer<S>>> {
    const out: Array<z.infer<S>> = [];
    for await (const p of this.pages(kind, '', first, undefined, signal, item, (v) => v)) out.push(...p.items);
    return out;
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
      const ok: ConnectionCheck = { ok: true, account: v.account };
      if (v.scopes !== undefined) ok.scopes = v.scopes;
      return ok;
    } catch (e) {
      const err = failureOf(e);
      if (err === null) throw e;
      switch (err.kind) {
        case 'AuthExpired':
          return { ok: false, code: 'auth_expired' };
        case 'Forbidden':
          return err.cause === 'missing_scope' ? { ok: false, code: 'missing_scope' } : { ok: false, code: 'forbidden', detail: err.cause };
        case 'Unsupported':
          return { ok: false, code: 'unsupported_auth_method' };
        default:
          throw e;
      }
    }
  }

  async resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities> {
    throwIfAborted(signal);
    return {
      manifestVersion: ADAPTER_VERSION,
      resolvedAt: toInstantUtc(this.deps.clock.now()),
      states: { ...STATIC_CAPABILITIES },
      semantics: { ...SEMANTICS },
    };
  }

  async getViewer(signal: AbortSignal): Promise<ProviderAccount & { emails: ViewerEmails }> {
    const r = await this.t.get(this.t.url('/2.0/user'), signal);
    const user = parseOrThrow(bbUser, r.body, 'user');
    const id = externalUserIdOf(user);
    if (id === undefined) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:user' });
    const account: ProviderAccount = {
      externalAccountId: id,
      username: user.nickname ?? user.display_name ?? user.username ?? id,
      instanceBaseUrl: INSTANCE_BASE_URL,
    };
    if (typeof user.display_name === 'string' && user.display_name.length > 0) account.displayName = user.display_name;
    let emails: ViewerEmails;
    try {
      const list = await this.drainValues('user_emails', this.t.url('/2.0/user/emails', [['pagelen', PAGELEN]]), signal, bbEmail);
      const seen = new Map<string, { email: string; verified: boolean }>();
      for (const e of list) {
        const email = normalizeEmail(e.email);
        const verified = e.is_confirmed === true;
        const prev = seen.get(email);
        if (prev === undefined || (verified && !prev.verified)) seen.set(email, { email, verified });
      }
      emails = available([...seen.values()]);
    } catch (e) {
      const err = failureOf(e);
      if (err?.kind !== 'Forbidden') throw e;
      emails = unavailable('insufficient_permission');
    }
    return { ...account, emails };
  }

  // ---------- repositories ----------

  private async workspaces(signal: AbortSignal): Promise<string[]> {
    const entries = await this.drainValues('workspaces', this.t.url('/2.0/user/workspaces', [['pagelen', PAGELEN]]), signal, bbWorkspaceEntry);
    const out: string[] = [];
    for (const e of entries) {
      const slug = e.workspace?.slug ?? e.slug;
      if (typeof slug !== 'string') throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:workspaces' });
      const s = segment(slug, 'workspace');
      if (!out.includes(s)) out.push(s);
    }
    return out;
  }

  /**
   * Walks every workspace the credential can see. A workspace whose repository list answers 403/404 (e.g. a token
   * scoped to other workspaces) yields an empty page with a `workspace_scope` partial and the walk continues.
   */
  async *listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>> {
    let queue: string[];
    let inWorkspace: URL | undefined;
    if (q.cursor !== undefined) {
      const c = decodeCursor(q.cursor, repoCursor);
      queue = c.ws.map((w) => segment(w, 'cursor'));
      if (c.u !== undefined) inWorkspace = this.t.sameOrigin(c.u);
    } else {
      queue = await this.workspaces(signal);
      if (queue.length === 0) {
        yield { items: [] };
        return;
      }
    }
    const schema = paged(bbRepository);
    while (queue.length > 0) {
      const ws = queue[0] as string;
      const rest = queue.slice(1);
      const url: URL = inWorkspace ?? this.t.url(`/2.0/repositories/${ws}`, [['pagelen', PAGELEN]]);
      throwIfAborted(signal);
      let page: Page<RepositoryDTO>;
      let next: URL | undefined;
      try {
        const r = await this.t.get(url, signal);
        const body = parseOrThrow(schema, r.body, 'repositories');
        next = typeof body.next === 'string' && body.next.length > 0 ? this.t.sameOrigin(body.next) : undefined;
        page = { items: body.values.map((v) => mapRepository(v, ws)) };
        if (r.serverDate !== undefined) page.serverDate = r.serverDate;
      } catch (e) {
        const err = failureOf(e);
        if (err?.kind !== 'Forbidden' && err?.kind !== 'NotFound') throw e;
        page = { items: [], partial: { reason: 'workspace_scope', affected: [ws] } };
        next = undefined;
      }
      if (next !== undefined) page.next = encodeCursor({ k: 'repos', ws: queue, u: next.href });
      else if (rest.length > 0) page.next = encodeCursor({ k: 'repos', ws: rest });
      yield page;
      inWorkspace = next;
      if (next === undefined) queue = rest;
    }
  }

  async getRepository(fullName: string, signal: AbortSignal): Promise<RepositoryDTO> {
    const path = repoPath(fullName);
    const r = await this.t.get(this.t.url(path), signal);
    return mapRepository(parseOrThrow(bbRepository, r.body, 'repository'), fullName.split('/')[0] as string);
  }

  async *listBranches(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>> {
    const first = this.t.url(`${repoPath(repo.fullName)}/refs/branches`, [['pagelen', PAGELEN]]);
    yield* this.pages('branches', repo.externalRepositoryId, first, q.cursor, signal, bbBranch, (b) => ({ name: b.name, tipSha: sha(b.target.hash, 'branch') }));
  }

  // ---------- commits ----------

  /**
   * Graph walk from `ref` (or from every branch with `{all: true}`), minus anything reachable from `exclude`. The
   * endpoint has no date or author filters, so `since` and `authorFilter` are not sent; sync filters after the walk.
   */
  async *listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>> {
    const query: Array<readonly [string, string]> = [];
    if (typeof q.ref === 'string') query.push(['include', q.ref]);
    for (const x of q.exclude ?? []) query.push(['exclude', x]);
    query.push(['pagelen', PAGELEN]);
    const first = this.t.url(`${repoPath(repo.fullName)}/commits`, query);
    const scope = `${repo.externalRepositoryId}|${typeof q.ref === 'string' ? q.ref : '*'}|${(q.exclude ?? []).join(',')}`;
    yield* this.pages('commits', scope, first, q.cursor, signal, bbCommit, (c) => {
      const dto = mapCommit(c);
      return q.fields === 'graph' ? { ...dto, message: null } : dto;
    });
  }

  /**
   * Line sums per commit from `/diffstat/{sha}` (one request per commit, more for large diffs). File paths are read
   * only to count entries and never leave this method. A commit whose diffstat answers 404 yields unavailable
   * 'commit_not_found' stats: the repository is still readable, the commit is not (a rewritten or pruned SHA), so
   * sync settles it instead of asking again.
   */
  async *getCommitStats(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>> {
    const base = repoPath(repo.fullName);
    for (const s of shas) {
      const commit = sha(s, 'request');
      let additions = 0;
      let deletions = 0;
      let files = 0;
      let item: CommitStatsDTO;
      try {
        for await (const p of this.pages('diffstat', commit, this.t.url(`${base}/diffstat/${commit}`, [['pagelen', PAGELEN]]), undefined, signal, bbDiffstat, (d) => d)) {
          for (const d of p.items) {
            additions += d.lines_added ?? 0;
            deletions += d.lines_removed ?? 0;
            files += 1;
          }
        }
        item = { sha: commit, stats: { additions: available(additions), deletions: available(deletions), changedFiles: available(files) } };
      } catch (e) {
        if (failureOf(e)?.kind !== 'NotFound') throw e;
        const gone = unavailable<number>('commit_not_found', 'diffstat returned 404');
        item = { sha: commit, stats: { additions: gone, deletions: gone, changedFiles: gone } };
      }
      yield { items: [item] };
    }
  }

  /** Message of each commit from `/commit/{sha}`; Bitbucket has no signature verdict and no raw author date. */
  async *getCommitDetails(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitDetailEntryDTO>> {
    const base = repoPath(repo.fullName);
    for (const s of shas) {
      const commit = sha(s, 'request');
      try {
        const r = await this.t.get(this.t.url(`${base}/commit/${commit}`), signal);
        const c = parseOrThrow(bbCommit, r.body, 'commit');
        yield { items: [{ sha: commit, detail: { message: c.message ?? null, verification: unavailable('provider_does_not_support') } }] };
      } catch (e) {
        if (failureOf(e)?.kind !== 'NotFound') throw e;
        yield { items: [], partial: { reason: 'commit_not_found', affected: [commit] } };
      }
    }
  }

  // ---------- pull requests ----------

  /**
   * Pull requests of one repository (Bitbucket has no cross-repository viewer listing), all four states, newest update
   * first, with reviewers and participants. `updatedSince` is sent as a BBQL filter.
   */
  async *listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>> {
    if (q.scope === 'viewer') throw new ProviderFailure({ kind: 'Unsupported', capability: 'pullRequests' });
    const repo = q.scope.repo;
    const query: Array<readonly [string, string]> = ALL_PR_STATES.map((s) => ['state', s] as const);
    if (q.updatedSince !== undefined) query.push(['q', `updated_on>="${q.updatedSince}"`]);
    query.push(['sort', '-updated_on'], ['fields', '+values.participants'], ['pagelen', PR_PAGELEN]);
    const first = this.t.url(`${repoPath(repo.fullName)}/pullrequests`, query);
    const wanted = new Set(q.states);
    const scope = `${repo.externalRepositoryId}|${q.updatedSince ?? ''}`;
    yield* this.pages('pull_requests', scope, first, q.cursor, signal, bbPullRequest, (p) => {
      const dto = mapPullRequest(p, repo);
      if (!wanted.has(dto.state)) return null;
      if (q.createdSince !== undefined && dto.createdAt < q.createdSince) return null;
      return dto;
    });
  }

  private async activity(pr: PullRequestRef, signal: AbortSignal, stop?: (e: BbActivity) => boolean): Promise<BbActivity[]> {
    const out: BbActivity[] = [];
    const first = this.t.url(`${prPath(pr)}/activity`, [['pagelen', PR_PAGELEN]]);
    for await (const p of this.pages('activity', pr.externalPullRequestId, first, undefined, signal, bbActivity, (v) => v)) {
      out.push(...p.items);
      if (stop !== undefined && p.items.some(stop)) break;
    }
    return out;
  }

  /**
   * Merge instant: the activity log's MERGED update, else the merge commit's date, else unavailable. `updated_on` is
   * never used: later comments move it past the merge.
   */
  async getPullRequestMergeInfo(pr: PullRequestRef, signal: AbortSignal): Promise<PullRequestMergeInfoDTO> {
    const entries = await this.activity(pr, signal, (e) => e.update?.state === 'MERGED');
    const fromLog = mergedAtFromActivity(entries);
    if (fromLog !== undefined) return { mergedAt: available(fromLog), mergedAtMethod: 'activity_log' };
    const r = await this.t.get(this.t.url(prPath(pr)), signal);
    const p = parseOrThrow(bbPullRequest, r.body, 'pull_request');
    if (p.state !== 'MERGED') return { mergedAt: available(null) };
    const hash = p.merge_commit?.hash;
    if (typeof hash === 'string' && hash.length > 0) {
      const c = await this.t.get(this.t.url(`${repoPath(pr.repo.fullName)}/commit/${segment(hash, 'merge_commit')}`), signal);
      const commit = parseOrThrow(bbCommit, c.body, 'commit');
      return { mergedAt: available(instant(commit.date, 'merge_commit')), mergedAtMethod: 'merge_commit_date' };
    }
    return { mergedAt: unavailable('provider_does_not_support') };
  }

  async *listReviews(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>> {
    const r = await this.t.get(this.t.url(prPath(pr)), signal);
    const p = parseOrThrow(bbPullRequest, r.body, 'pull_request');
    const entries = await this.activity(pr, signal);
    const page: Page<ReviewDTO> = { items: reviewsFrom(entries, p.participants) };
    if (r.serverDate !== undefined) page.serverDate = r.serverDate;
    yield page;
  }

  async *listReviewComments(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>> {
    const first = this.t.url(`${prPath(pr)}/comments`, [['pagelen', PAGELEN]]);
    yield* this.pages('comments', pr.externalPullRequestId, first, undefined, signal, bbComment, (c) => {
      if (c.deleted === true) return null;
      return {
        externalId: String(c.id),
        author: contributor(c.user),
        createdAt: instant(c.created_on, 'comment'),
        kind: c.inline !== undefined && c.inline !== null ? 'inline' : 'general',
      } satisfies ReviewCommentDTO;
    });
  }

  async *listPullRequestCommits(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>> {
    const first = this.t.url(`${prPath(pr)}/commits`, [['pagelen', PAGELEN]]);
    yield* this.pages('pr_commits', pr.externalPullRequestId, first, q.cursor, signal, bbPrCommit, (c) => sha(c.hash, 'pr_commit'));
  }

  // ---------- languages ----------

  /** The one language label the repository owner set, or bytes per language from the file listing when there is none. */
  async getLanguages(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>> {
    const r = await this.t.get(this.t.url(repoPath(repo.fullName)), signal);
    const language = parseOrThrow(bbRepository, r.body, 'repository').language;
    if (typeof language !== 'string' || language.trim().length === 0) return this.languagesFromFiles(repo, signal);
    return available([{ language: language.trim(), kind: 'label', value: 1 }]);
  }

  /** File paths are read only to pick a language and never leave this method. */
  private async languagesFromFiles(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>> {
    const first = this.t.url(`${repoPath(repo.fullName)}/src/HEAD/`, [...Object.entries(SOURCE_LISTING), ['pagelen', PAGELEN]]);
    const bytes = new Map<string, number>();
    let pages = 0;
    try {
      for await (const p of this.pages('source_files', repo.externalRepositoryId, first, undefined, signal, bbSourceFile, (f) => f)) {
        for (const f of p.items) {
          const language = languageOfPath(f.path);
          if (language !== null) bytes.set(language, (bytes.get(language) ?? 0) + (f.size ?? 0));
        }
        pages += 1;
        if (pages === MAX_SOURCE_PAGES) break;
      }
    } catch (e) {
      const err = failureOf(e);
      // 555: Bitbucket could not list the tree in time, and a retry would not either. 404: a repository without commits.
      if (err?.kind === 'Transient' && err.status === 555) return unavailable('provider_error');
      if (err?.kind !== 'NotFound') throw e;
    }
    return available([...bytes].filter(([, value]) => value > 0).map(([language, value]) => ({ language, kind: 'bytes', value })));
  }
}

