// Provider contract (report §9.2): manifest, registry, auth strategy and adapter.
import type {
  Availability,
  CapabilityKey,
  CapabilityState,
  ConnectionId,
  InstantUtc,
  ProviderId,
  ResolvedCapabilities,
  Sha,
} from '@odw/domain';
import type {
  BranchDTO,
  CommitDetailEntryDTO,
  CommitDTO,
  CommitQuery,
  CommitStatsDTO,
  ContributedRepositoryDTO,
  ContributionCalendarDTO,
  Cursor,
  LanguageDTO,
  Page,
  PullRequestDTO,
  PullRequestMergeInfoDTO,
  PullRequestQuery,
  PullRequestRef,
  RepoRef,
  RepositoryDTO,
  ReviewCommentDTO,
  ReviewDTO,
} from './dto.js';
import type { Credentials, HttpRequest, ProviderDeps, RateBucketSeed, Secret, TokenSet } from './infra.js';

/**
 * Semver; a major bump = breaking for adapters.
 * 1.1.0 (additive): optional `getPullRequestMergeInfo` and `getCommitDetails`, optional `PullRequestDTO.participants`,
 * `CapabilityState.optIn`, and the `listRepositories` 'workspace_scope' partial convention.
 * 1.2.0 (additive): optional CommitDTO.coAuthors; CapabilitySemantics.walkCostCap and authorFilteredWalk
 */
export const PROVIDER_CONTRACT_VERSION = '1.2.0';

// ---------- manifest & registry ----------

export type InstanceKind = 'cloud' | 'self_managed';
export type DataSourceStability = 'stable' | 'experiment';

export interface ProviderManifest {
  id: ProviderId;
  displayName: string;
  /** Range the adapter implements, e.g. '^1.2.0'. */
  contractVersion: string;
  /** Package version, independent semver (goes into SourceRecord). */
  adapterVersion: string;
  instanceKinds: InstanceKind[];
  defaultBaseUrl?: string;
  /**
   * Second pinned origin (e.g. a separate OAuth host), used only by 'token' and 'revoke' routes whose `origin` is
   * 'auth'. Read and GraphQL routes always go to the connection base URL.
   */
  authOrigin?: string;
  /** e.g. a pinned API-version header. */
  apiVersions: { pinned: string; header?: { name: string; value: string } };
  /** Web never hard-codes providers. */
  branding: { iconSvg: string; color: string; docsUrl: string };
  /** Ordered by preference. */
  authMethods: AuthMethodDescriptor[];
  /** Best case; resolved per connection. */
  staticCapabilities: Record<CapabilityKey, CapabilityState>;
  /** §11.7: everything else is refused by HttpClient. */
  allowedRoutes: AllowedRoute[];
  /** §9.4. */
  rateBuckets: RateBucketSeed[];
  /** Per data source. */
  stability: Record<string, DataSourceStability>;
}

/**
 * Query rules: parameter name -> value regex. Names are default-deny: a route without `query` accepts no query
 * string. The same check runs on provider-supplied `next` / `Link` pagination URLs. Patterns are full-match
 * (`^(?:pattern)$`). A repeated name is rejected unless its rule sets `repeatable`; every value must then match.
 */
export type QueryRules = Record<string, { pattern: string; required?: boolean; repeatable?: boolean }>;

/**
 * Which pinned origin a route lives on: 'api' = the connection base URL (default), 'auth' = manifest.authOrigin.
 * Only 'token' and 'revoke' routes may use 'auth'.
 */
export type RouteOrigin = 'api' | 'auth';

/**
 * `pathPattern` is relative to the path prefix of its origin (e.g. `/api/v3` on a self-managed base URL) and is
 * matched in full; `{name}` stands for exactly one non-empty path segment (no `/`, no encoded `/` or `\`, no dot
 * segment).
 */
export type AllowedRoute =
  /** Sync code. */
  | { category: 'read'; method: 'GET' | 'HEAD'; pathPattern: string; query?: QueryRules }
  /** No query string. The body must be `{query, variables}` with `query` byte-equal to a listed document. */
  | { category: 'graphql_read'; method: 'POST'; pathPattern: string; persistedQueryIds: string[] }
  /** Auth module only. */
  | { category: 'token'; method: 'POST'; pathPattern: string; query?: QueryRules; origin?: RouteOrigin }
  /** Disconnect only. */
  | { category: 'revoke'; method: 'DELETE' | 'POST'; pathPattern: string; query?: QueryRules; origin?: RouteOrigin };

export type AllowedRouteCategory = AllowedRoute['category'];

/** Per-connection configuration handed to ProviderFactory.create (no secrets: those come via deps.credentials). */
export interface ConnectionConfig {
  connectionId: ConnectionId;
  instanceBaseUrl: string;
  authMethodId: string;
  externalAccountId?: string;
  credentialScopeKey?: string;
}

export interface ProviderRegistry {
  /** Throws if the contract range is incompatible. */
  register(factory: ProviderFactory): void;
  get(id: ProviderId): ProviderFactory;
  list(): ProviderManifest[];
}

export interface ProviderFactory {
  manifest: ProviderManifest;
  create(deps: ProviderDeps, conn: ConnectionConfig): ProviderAdapter;
  /**
   * Persisted GraphQL documents: id -> exact document text. A 'graphql_read' request is allowed only when its
   * `query` is byte-equal to the document of an id listed in the route's `persistedQueryIds`, and the document
   * contains no mutation or subscription.
   */
  graphqlDocuments?: Readonly<Record<string, string>>;
}

// ---------- auth ----------

/** Whether a credential kind can write on the provider (ODW itself never writes; 'read_write' drives a UI warning). */
export type AuthAccess = 'read_only' | 'read_write';
/** What a credential kind can see: one owner, everything the account can access, or app installations only. */
export type AuthCoverage = 'single_owner' | 'all_accessible' | 'installations';
export type OAuthFlow = 'web' | 'device';

export type AuthMethodDescriptor =
  | {
      id: string;
      kind: 'oauth';
      /** Supported authorization flows: browser redirect and/or device code. */
      flows: OAuthFlow[];
      pkce: 'required' | 'supported' | 'unsupported' | 'unknown';
      needsClientSecret: boolean;
      scopes: string[];
      refresh: 'rotating' | 'static' | 'none';
      access: AuthAccess;
      coverage: AuthCoverage;
    }
  | {
      id: string;
      kind: 'token';
      tokenLabel: string;
      extraFields?: Array<'email' | 'username' | 'resourceOwner'>;
      expiry: 'mandatory' | 'optional' | 'none';
      requiredScopes: string[];
      forbiddenScopes?: string[];
      createUrl: string;
      access: AuthAccess;
      coverage: AuthCoverage;
    };

/** Result of starting a device-code flow. `deviceCode` stays in server memory; only `userCode` is shown. */
export interface DeviceAuthorization {
  deviceCode: Secret;
  userCode: string;
  verificationUri: string;
  expiresInSec: number;
  intervalSec: number;
}

export type DevicePoll =
  | { status: 'pending' }
  | { status: 'slow_down'; intervalSec: number }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'complete'; tokens: TokenSet };

/** The provider account a credential belongs to. */
export interface ProviderAccount {
  externalAccountId: string;
  username: string;
  displayName?: string;
  instanceBaseUrl: string;
}

export interface AuthValidation {
  account: ProviderAccount;
  credentialScopeKey: string;
  /**
   * The key an earlier version stored for this kind of credential, when the key format changed (a GitHub fine-grained
   * token was keyed by login alone before it carried its resource owner). A connection still under it may be
   * re-keyed to `credentialScopeKey` on reconnect.
   */
  legacyCredentialScopeKey?: string;
  /** The account or organization the credential was issued for, when the user named one (`resourceOwner` field). */
  resourceOwner?: string;
  scopes?: string[];
  expiresAt?: InstantUtc;
}

export type RevokeResult = 'revoked' | 'not_supported' | 'failed';

export interface AuthStrategy {
  beginAuthorization?(p: { redirectUri: string; state: string; codeChallenge?: string }): URL;
  completeAuthorization?(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet>;
  /** Device flow, step 1 (uses 'token' routes only). */
  beginDeviceAuthorization?(signal: AbortSignal): Promise<DeviceAuthorization>;
  /** Device flow, step 2: one poll; the caller honours `intervalSec` and `slow_down`. */
  pollDeviceAuthorization?(deviceCode: Secret, signal: AbortSignal): Promise<DevicePoll>;
  /** Token kinds: validate the pasted token, return identity, scopes and the credential scope key. */
  validate(creds: Credentials, signal: AbortSignal): Promise<AuthValidation>;
  /** Refresh if the provider supports it; only called by the connections module (single-flight). */
  refresh?(t: TokenSet, signal: AbortSignal): Promise<TokenSet>;
  /** Best-effort provider-side revocation on disconnect; uses 'revoke' routes only. */
  revoke?(creds: Credentials, signal: AbortSignal): Promise<RevokeResult>;
  /** Produces headers; never logs. */
  authorize(req: HttpRequest, creds: Credentials): HttpRequest;
}

// ---------- adapter ----------

export type ConnectionCheck =
  | { ok: true; account: ProviderAccount; scopes?: string[] }
  | {
      ok: false;
      code: 'auth_expired' | 'forbidden_scope_present' | 'missing_scope' | 'pending_approval' | (string & {});
      detail?: string;
    };

export type ViewerEmails = Availability<Array<{ email: string; verified: boolean }>>;

export interface ProviderAdapter {
  readonly manifest: ProviderManifest;
  readonly auth: AuthStrategy;
  /** Cheap check run on connect and before each sync run: identity, scopes, forbidden scopes, pending approval. */
  validateConnection(signal: AbortSignal): Promise<ConnectionCheck>;
  resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities>;
  getViewer(signal: AbortSignal): Promise<ProviderAccount & { emails: ViewerEmails }>;

  /**
   * Every repository the credential can see. Partial-listing convention: a page whose `partial` is
   * `{ reason: 'workspace_scope', affected: [ownerSlug, ...] }` names owners (workspaces or organisations) whose
   * repositories could not be listed (e.g. a token scoped to other workspaces); sync records one issue per owner and
   * resolves it once a later listing covers that owner. A `partial` without `affected` is a generic partial listing.
   */
  listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>>;
  /** Repositories the viewer contributed to in [from, to] that `listRepositories` may not return (others' repos). */
  listContributedRepositories?(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ): AsyncIterable<Page<ContributedRepositoryDTO>>;
  /**
   * One repository by its `owner/name` full name, read-only. Sync resolves contributed repositories (above) with it.
   * Throws `NotFound` / `Forbidden` like any other read when the repository is gone or not visible.
   */
  getRepository?(fullName: string, signal: AbortSignal): Promise<RepositoryDTO>;
  listBranches?(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>>;
  listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>>;
  /**
   * Line and file sums, never paths or contents. An item may also carry `detail` (message, signature verdict) when the
   * same read answers it, so a promoted observation can be completed (§12.4 step 4).
   */
  getCommitStats?(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>>;
  /**
   * Message, signature verdict and raw author date of the given commits, for observations first written from a graph
   * row (promotion, §12.4 step 4) on providers whose stats read does not answer them. One item per sha found; a sha
   * the provider cannot read is left out and reported through `Page.partial`.
   */
  getCommitDetails?(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitDetailEntryDTO>>;
  listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>>;
  /**
   * The merge instant of one merged pull request whose listing reported `mergedAt` as 'not_collected' (e.g. from the
   * PR activity log). Read-only; called by sync only for kept merged PRs.
   */
  getPullRequestMergeInfo?(pr: PullRequestRef, signal: AbortSignal): Promise<PullRequestMergeInfoDTO>;
  /**
   * Pull requests opened by someone else that the viewer reviewed in [from, to] (its review contributions, §3.9 and
   * §12.4), newest first. Metadata only, like `listPullRequests`; sync reads the viewer's own reviews and review
   * comments on them through `listReviews` / `listReviewComments`.
   */
  listReviewedPullRequests?(
    q: { from: InstantUtc; to: InstantUtc; cursor?: Cursor },
    signal: AbortSignal,
  ): AsyncIterable<Page<PullRequestDTO>>;
  listPullRequestCommits?(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>>;
  listReviews?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>>;
  listReviewComments?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>>;
  getLanguages?(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>>;
  getContributionCalendar?(
    q: { from: InstantUtc; to: InstantUtc },
    signal: AbortSignal,
  ): Promise<Availability<ContributionCalendarDTO>>;
}
