// A small in-test provider adapter for the contract-check tests (not part of the build). It speaks the synthetic REST
// + GraphQL dialect of src/testkit/fixtures/fake-provider.json through the sdk's own building blocks: guarded deps,
// the rate governor, the paginators and the shared classifier. `Faults` switch on deliberate contract violations.
import { readFileSync } from 'node:fs';
import { available, parseInstantUtc, toInstantUtc, toSha, unavailable } from '@odw/domain';
import type { CapabilityKey, CapabilityState, ContributorRef, InstantUtc, ResolvedCapabilities } from '@odw/domain';
import { failureFromResponse, isSuccess, parseRetryAfterMs, readJson, type ResponseClassifier } from '../classify.js';
import type { AllowedRoute, AuthStrategy, ConnectionConfig, ProviderAdapter, ProviderFactory, ProviderManifest } from '../contract.js';
import type { ContributedRepositoryDTO, Cursor, PullRequestDTO, RepoRef, RepositoryDTO, ReviewDTO } from '../dto.js';
import { ProviderFailure } from '../errors.js';
import type { BucketKey, Credentials, HttpClient, HttpRequest, HttpResponse, ProviderDeps, RateObservation } from '../infra.js';
import { paginateConnection, paginateLink, paginateNextField } from '../pagination.js';
import type { FixtureExchange } from '../testkit/exchange.js';
import { testManifest } from './manifest.js';

export interface FakeProviderFixture {
  manifestId: string;
  baseUrl: string;
  account: { id: number; login: string };
  scenarios: Record<string, FixtureExchange[]>;
}

/** The fixture file; the manifest id comes from here so no provider id literal lives in code. */
export function loadFakeProviderFixture(): FakeProviderFixture {
  const url = new URL('../testkit/fixtures/fake-provider.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FakeProviderFixture;
}

export const CONTRIBUTED_DOC =
  'query Contributed($from: DateTime!, $to: DateTime!, $after: String) { viewer { contributed(from: $from, to: $to, after: $after) { nodes { id nameWithOwner isPrivate } pageInfo { hasNextPage endCursor } } } }';
export const FAKE_DOCS: Readonly<Record<string, string>> = { Contributed: CONTRIBUTED_DOC };

const ROUTES: AllowedRoute[] = [
  { category: 'read', method: 'GET', pathPattern: '/user' },
  { category: 'read', method: 'GET', pathPattern: '/meta' },
  { category: 'read', method: 'GET', pathPattern: '/user/repos', query: { page: { pattern: '\\d+' } } },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/commits', query: { sha: { pattern: '[A-Za-z0-9._/-]+' }, page: { pattern: '\\d+' } } },
  {
    category: 'read',
    method: 'GET',
    pathPattern: '/user/pulls',
    query: { state: { pattern: 'all' }, sort: { pattern: 'updated|created' }, page: { pattern: '\\d+' } },
  },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/branches', query: { page: { pattern: '\\d+' } } },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/languages' },
  {
    category: 'read',
    method: 'GET',
    pathPattern: '/user/calendar',
    query: { from: { pattern: '\\d{4}-\\d{2}-\\d{2}', required: true }, to: { pattern: '\\d{4}-\\d{2}-\\d{2}', required: true } },
  },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/pulls/{number}/commits', query: { page: { pattern: '\\d+' } } },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/pulls/{number}/reviews', query: { page: { pattern: '\\d+' } } },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}/pulls/{number}/comments', query: { page: { pattern: '\\d+' } } },
  { category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: ['Contributed'] },
];

export function fakeManifest(id: string): ProviderManifest {
  return testManifest({
    id,
    allowedRoutes: ROUTES,
    rateBuckets: [{ bucket: 'core', capacity: 5000, windowMs: 3_600_000, keyedBy: 'user', accounting: 'headers' }],
  });
}

/** Deliberate contract violations, one per negative test. */
export interface Faults {
  /** listRepositories restarts from the first page instead of resuming from the cursor. */
  ignoreCursor?: boolean;
  /** Repository DTOs carry a key the schema does not know. */
  extraRepositoryKey?: boolean;
  /** Logs the bearer token. */
  logToken?: boolean;
  /** Classifies every non-2xx response as a status-less Transient. */
  misclassify?: boolean;
  /** resolveCapabilities ignores the server's feature flags. */
  ignoreFeatures?: boolean;
  /** Repository descriptions change from run to run. */
  nondeterministic?: boolean;
  /** getLanguages asks for a query parameter the manifest does not allow. */
  unlistedQuery?: boolean;
}

interface RawUser {
  id: number;
  login: string;
  name?: string;
}
interface RawRepo {
  id: number;
  name: string;
  full_name: string;
  owner: { id: number; login: string; type: string };
  description: string | null;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch?: string;
  created_at?: string;
  updated_at?: string;
  pushed_at?: string;
  html_url: string;
}
interface RawGitPerson {
  name: string;
  email: string;
  date: string;
}
interface RawCommit {
  sha: string;
  parents: Array<{ sha: string }>;
  author: RawUser | null;
  commit: { author: RawGitPerson; committer: RawGitPerson; message: string };
}
interface RawPull {
  id: number;
  number: number;
  repository: { id: number; full_name: string; default_branch?: string };
  user: RawUser;
  title: string | null;
  state: string;
  draft: boolean;
  created_at: string;
  updated_at?: string;
  merged_at: string | null;
  closed_at: string | null;
  commits: number;
  additions: number;
  deletions: number;
  changed_files: number;
}
interface RawFeatures {
  branches: boolean;
  languages: boolean;
  calendar: boolean;
}

const REVIEW_STATES: Record<string, ReviewDTO['state'] | undefined> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
};

let nondeterministicCounter = 0;

function instantOrUndefined(s: string | undefined | null): InstantUtc | undefined {
  return s === undefined || s === null ? undefined : parseInstantUtc(s);
}

function observationOf(res: HttpResponse, now: Date): RateObservation {
  const o: RateObservation = { status: res.status };
  const remaining = Number(res.headers['x-ratelimit-remaining']);
  if (res.headers['x-ratelimit-remaining'] !== undefined && Number.isFinite(remaining)) o.remaining = remaining;
  const reset = Number(res.headers['x-ratelimit-reset']);
  if (res.headers['x-ratelimit-reset'] !== undefined && Number.isFinite(reset)) o.resetAt = toInstantUtc(reset * 1000);
  const retryAfterMs = parseRetryAfterMs(res.headers['retry-after'], now);
  if (retryAfterMs !== undefined) o.retryAfterMs = retryAfterMs;
  return o;
}

function createAuth(deps: ProviderDeps, conn: ConnectionConfig, faults: Faults): AuthStrategy {
  const bearer = (creds: Credentials): string => (creds.kind === 'token' ? creds.token.reveal() : creds.tokens.accessToken.reveal());
  return {
    authorize(req: HttpRequest, creds: Credentials): HttpRequest {
      const token = bearer(creds);
      if (faults.logToken === true) deps.logger.debug({ token }, 'authorizing');
      return { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } };
    },
    async validate(creds, signal) {
      const res = await deps.http.send(this.authorize({ method: 'GET', url: new URL('/user', deps.baseUrl), headers: {} }, creds), signal);
      if (!isSuccess(res)) throw failureFromResponse(res, deps.clock.now());
      const user = readJson(res) as RawUser;
      return {
        account: { externalAccountId: String(user.id), username: user.login, instanceBaseUrl: conn.instanceBaseUrl },
        credentialScopeKey: `${new URL(deps.baseUrl).host}:${user.id}`,
      };
    },
  };
}

class FakeAdapter implements ProviderAdapter {
  readonly auth: AuthStrategy;
  private readonly api: HttpClient;
  private readonly classify: ResponseClassifier | undefined;
  private features: RawFeatures | undefined;

  constructor(
    readonly manifest: ProviderManifest,
    private readonly deps: ProviderDeps,
    private readonly conn: ConnectionConfig,
    private readonly faults: Faults,
  ) {
    this.auth = createAuth(deps, conn, faults);
    this.classify = faults.misclassify === true ? () => ({ kind: 'Transient', retryable: true }) : undefined;
    const key: BucketKey = { host: new URL(deps.baseUrl).host, providerUserId: conn.externalAccountId ?? 'unknown', bucket: 'core' };
    this.api = {
      send: async (req, signal) => {
        const creds = await deps.credentials.get(signal);
        await deps.governor.acquire(key, 1, signal);
        let res: HttpResponse;
        try {
          res = await deps.http.send(this.auth.authorize(req, creds), signal);
        } catch (e) {
          deps.governor.release?.(key);
          throw e;
        }
        deps.governor.observe(key, observationOf(res, deps.clock.now()));
        deps.logger.debug({ path: req.url.pathname, status: res.status }, 'provider request');
        return res;
      },
    };
  }

  private get(pathAndQuery: string): HttpRequest {
    return { method: 'GET', url: new URL(pathAndQuery, this.deps.baseUrl), headers: { accept: 'application/json' } };
  }

  private async getJson(pathAndQuery: string, signal: AbortSignal): Promise<unknown> {
    const res = await this.api.send(this.get(pathAndQuery), signal);
    if (!isSuccess(res)) throw failureFromResponse(res, this.deps.clock.now(), this.classify);
    return readJson(res);
  }

  private async featureFlags(signal: AbortSignal): Promise<RawFeatures> {
    if (this.features === undefined) this.features = ((await this.getJson('/meta', signal)) as { features: RawFeatures }).features;
    return this.features;
  }

  private contributor(user: RawUser | null, git?: RawGitPerson): ContributorRef {
    const ref: ContributorRef = { provider: this.manifest.id, instanceBaseUrl: this.conn.instanceBaseUrl };
    if (user !== null) {
      ref.externalUserId = String(user.id);
      ref.username = user.login;
    }
    if (git !== undefined) {
      ref.displayName = git.name;
      ref.email = git.email;
    }
    return ref;
  }

  private paging() {
    return { http: this.api, clock: this.deps.clock, ...(this.classify === undefined ? {} : { classify: this.classify }) };
  }

  async validateConnection(signal: AbortSignal) {
    const account = await this.getViewer(signal);
    return { ok: true as const, account };
  }

  async resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities> {
    const states: Record<CapabilityKey, CapabilityState> = { ...this.manifest.staticCapabilities };
    if (this.faults.ignoreFeatures !== true) {
      const f = await this.featureFlags(signal);
      const off = (key: CapabilityKey, on: boolean): void => {
        const base = states[key];
        if (!on && base !== undefined) states[key] = { ...base, support: 'unavailable', reason: 'provider_does_not_support' };
      };
      off('branches', f.branches);
      off('languages', f.languages);
      off('contributionCalendar', f.calendar);
    }
    return {
      manifestVersion: this.manifest.adapterVersion,
      resolvedAt: toInstantUtc(this.deps.clock.now()),
      states,
      semantics: { commitDateKind: 'committer', commitWalk: 'graph_closure', prListing: 'viewer_authored', languageMeasure: 'bytes' },
    };
  }

  async getViewer(signal: AbortSignal) {
    const user = (await this.getJson('/user', signal)) as RawUser;
    return {
      externalAccountId: String(user.id),
      username: user.login,
      ...(user.name === undefined ? {} : { displayName: user.name }),
      instanceBaseUrl: this.conn.instanceBaseUrl,
      emails: unavailable<Array<{ email: string; verified: boolean }>>('provider_does_not_support'),
    };
  }

  listRepositories(q: { cursor?: Cursor }, signal: AbortSignal) {
    const cursor = this.faults.ignoreCursor === true ? undefined : q.cursor;
    return paginateLink<RepositoryDTO>({
      ...this.paging(),
      first: this.get('/user/repos?page=1'),
      signal,
      ...(cursor === undefined ? {} : { cursor }),
      parse: (res) => (readJson(res) as RawRepo[]).map((r) => this.repository(r)),
    });
  }

  private repository(r: RawRepo): RepositoryDTO {
    const dto: RepositoryDTO = {
      externalRepositoryId: String(r.id),
      owner: { externalOwnerId: String(r.owner.id), kind: r.owner.type === 'Organization' ? 'organization' : 'user', login: r.owner.login },
      name: r.name,
      fullName: r.full_name,
      description: this.faults.nondeterministic === true ? `run ${++nondeterministicCounter}` : r.description,
      visibility: r.private ? 'private' : 'public',
      isFork: available(r.fork),
      isArchived: available(r.archived),
      webUrl: r.html_url,
    };
    if (r.default_branch !== undefined) dto.defaultBranch = r.default_branch;
    const createdAt = instantOrUndefined(r.created_at);
    if (createdAt !== undefined) dto.createdAt = createdAt;
    const updatedAt = instantOrUndefined(r.updated_at);
    if (updatedAt !== undefined) dto.updatedAt = updatedAt;
    const pushedAt = instantOrUndefined(r.pushed_at);
    if (pushedAt !== undefined) dto.pushedAt = pushedAt;
    if (this.faults.extraRepositoryKey === true) Object.assign(dto, { stars: 1 });
    return dto;
  }

  async *listContributedRepositories(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ) {
    yield* paginateConnection<ContributedRepositoryDTO>({
      signal,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      fetchPage: async (after, s) => {
        const req: HttpRequest = {
          method: 'POST',
          url: new URL('/graphql', this.deps.baseUrl),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: CONTRIBUTED_DOC, variables: { from: q.from, to: q.to, after } }),
        };
        const res = await this.api.send(req, s);
        if (!isSuccess(res)) throw failureFromResponse(res, this.deps.clock.now(), this.classify);
        const conn = (
          readJson(res) as {
            data: { viewer: { contributed: { nodes: Array<{ id: string; nameWithOwner: string; isPrivate: boolean }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } };
          }
        ).data.viewer.contributed;
        return {
          items: conn.nodes.map((n) => ({ fullName: n.nameWithOwner, externalRepositoryId: n.id, isPrivate: n.isPrivate, source: 'contributions' as const })),
          hasNextPage: conn.pageInfo.hasNextPage,
          endCursor: conn.pageInfo.endCursor,
        };
      },
    });
  }

  async *listBranches(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal) {
    if (!(await this.featureFlags(signal)).branches) throw new ProviderFailure({ kind: 'Unsupported', capability: 'branches' });
    yield* paginateLink({
      ...this.paging(),
      first: this.get(`/repos/${repo.fullName}/branches`),
      signal,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      parse: (res) => (readJson(res) as Array<{ name: string; commit: { sha: string } }>).map((b) => ({ name: b.name, tipSha: toSha(b.commit.sha) })),
    });
  }

  listCommits(repo: RepoRef, q: { ref: string | { all: true }; cursor?: Cursor }, signal: AbortSignal) {
    const path = typeof q.ref === 'string' ? `/repos/${repo.fullName}/commits?sha=${encodeURIComponent(q.ref)}` : `/repos/${repo.fullName}/commits`;
    return paginateLink({
      ...this.paging(),
      first: this.get(path),
      signal,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      parse: (res) =>
        (readJson(res) as RawCommit[]).map((c) => ({
          sha: toSha(c.sha),
          parentShas: c.parents.map((p) => toSha(p.sha)),
          author: this.contributor(c.author, c.commit.author),
          committer: this.contributor(null, c.commit.committer),
          authorDate: available(parseInstantUtc(c.commit.author.date)),
          authorDateRaw: c.commit.author.date,
          committerDate: available(parseInstantUtc(c.commit.committer.date)),
          providerDate: parseInstantUtc(c.commit.committer.date),
          providerDateKind: 'committer' as const,
          message: c.commit.message,
        })),
    });
  }

  listPullRequests(q: { cursor?: Cursor }, signal: AbortSignal) {
    return paginateNextField<PullRequestDTO>({
      ...this.paging(),
      first: this.get('/user/pulls?state=all&sort=updated'),
      signal,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      parse: (res) => {
        const body = readJson(res) as { items: RawPull[]; next: string | null };
        return { items: body.items.map((p) => this.pullRequest(p)), next: body.next };
      },
    });
  }

  private pullRequest(p: RawPull): PullRequestDTO {
    const repo: RepoRef = { externalRepositoryId: String(p.repository.id), fullName: p.repository.full_name };
    if (p.repository.default_branch !== undefined) repo.defaultBranch = p.repository.default_branch;
    const dto: PullRequestDTO = {
      externalPullRequestId: String(p.id),
      repo,
      number: p.number,
      author: this.contributor(p.user),
      title: p.title,
      state: p.merged_at !== null ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      originalState: p.state,
      isDraft: available(p.draft),
      createdAt: parseInstantUtc(p.created_at),
      mergedAt: available(p.merged_at === null ? null : parseInstantUtc(p.merged_at)),
      closedAt: available(p.closed_at === null ? null : parseInstantUtc(p.closed_at)),
      commitCount: available(p.commits),
      stats: { additions: available(p.additions), deletions: available(p.deletions), changedFiles: available(p.changed_files) },
    };
    const updatedAt = instantOrUndefined(p.updated_at);
    if (updatedAt !== undefined) dto.updatedAt = updatedAt;
    if (p.merged_at !== null) dto.mergedAtMethod = 'native';
    return dto;
  }

  listPullRequestCommits(pr: { repo: RepoRef; number: number }, q: { cursor?: Cursor }, signal: AbortSignal) {
    return paginateLink({
      ...this.paging(),
      first: this.get(`/repos/${pr.repo.fullName}/pulls/${pr.number}/commits`),
      signal,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      parse: (res) => (readJson(res) as Array<{ sha: string }>).map((c) => toSha(c.sha)),
    });
  }

  listReviews(pr: { repo: RepoRef; number: number }, signal: AbortSignal) {
    return paginateLink<ReviewDTO>({
      ...this.paging(),
      first: this.get(`/repos/${pr.repo.fullName}/pulls/${pr.number}/reviews`),
      signal,
      parse: (res) =>
        (readJson(res) as Array<{ id: number; user: RawUser; state: string; submitted_at: string | null }>).flatMap((r) => {
          const state = REVIEW_STATES[r.state];
          // Pending reviews are drafts nobody else can see yet.
          if (state === undefined || r.submitted_at === null) return [];
          return [{ externalId: String(r.id), reviewer: this.contributor(r.user), state, eventDate: available(parseInstantUtc(r.submitted_at)) }];
        }),
    });
  }

  listReviewComments(pr: { repo: RepoRef; number: number }, signal: AbortSignal) {
    return paginateLink({
      ...this.paging(),
      first: this.get(`/repos/${pr.repo.fullName}/pulls/${pr.number}/comments`),
      signal,
      parse: (res) =>
        (readJson(res) as Array<{ id: number; user: RawUser; created_at: string }>).map((c) => ({
          externalId: String(c.id),
          author: this.contributor(c.user),
          createdAt: parseInstantUtc(c.created_at),
          kind: 'inline' as const,
        })),
    });
  }

  async getLanguages(repo: RepoRef, signal: AbortSignal) {
    if (!(await this.featureFlags(signal)).languages) return unavailable<Array<{ language: string; kind: 'bytes'; value: number }>>('provider_does_not_support');
    const suffix = this.faults.unlistedQuery === true ? '?include=all' : '';
    const body = (await this.getJson(`/repos/${repo.fullName}/languages${suffix}`, signal)) as Record<string, number>;
    return available(Object.entries(body).map(([language, value]) => ({ language, kind: 'bytes' as const, value })));
  }

  async getContributionCalendar(q: { from: InstantUtc; to: InstantUtc }, signal: AbortSignal) {
    if (!(await this.featureFlags(signal)).calendar) {
      return unavailable<{ days: Array<{ date: string; count: number }>; restrictedContributionsCount: number }>('provider_does_not_support');
    }
    const body = (await this.getJson(`/user/calendar?from=${q.from.slice(0, 10)}&to=${q.to.slice(0, 10)}`, signal)) as {
      days: Array<{ date: string; count: number }>;
      restricted: number;
    };
    return available({ days: body.days.map((d) => ({ date: d.date, count: d.count })), restrictedContributionsCount: body.restricted });
  }
}

/** The fake provider's factory; `faults` turn on one deliberate contract violation each. */
export function createFakeProviderFactory(id: string, faults: Faults = {}): ProviderFactory {
  const manifest = fakeManifest(id);
  return {
    manifest,
    graphqlDocuments: FAKE_DOCS,
    create: (deps, conn) => new FakeAdapter(manifest, deps, conn, faults),
  };
}
