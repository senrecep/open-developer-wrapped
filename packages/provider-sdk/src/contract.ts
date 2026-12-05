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
  CommitDTO,
  CommitQuery,
  CommitStatsDTO,
  ContributionDayDTO,
  Cursor,
  LanguageDTO,
  Page,
  PullRequestDTO,
  PullRequestQuery,
  PullRequestRef,
  RepoRef,
  RepositoryDTO,
  ReviewCommentDTO,
  ReviewDTO,
} from './dto.js';
import type { Credentials, HttpRequest, ProviderDeps, RateBucketSeed, TokenSet } from './infra.js';

/** Semver; a major bump = breaking for adapters. */
export const PROVIDER_CONTRACT_VERSION = '1.0.0';

// ---------- manifest & registry ----------

export type InstanceKind = 'cloud' | 'self_managed';
export type DataSourceStability = 'stable' | 'experiment';

export interface ProviderManifest {
  id: ProviderId;
  displayName: string;
  /** Range the adapter implements, e.g. '^1.0.0'. */
  contractVersion: string;
  /** Package version, independent semver (goes into SourceRecord). */
  adapterVersion: string;
  instanceKinds: InstanceKind[];
  defaultBaseUrl?: string;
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

export type AllowedRoute =
  /** Sync code. */
  | { category: 'read'; method: 'GET' | 'HEAD'; pathPattern: string; query?: QueryRules }
  /** No query string. */
  | { category: 'graphql_read'; method: 'POST'; pathPattern: string; persistedQueryIds: string[] }
  /** Auth module only. */
  | { category: 'token'; method: 'POST'; pathPattern: string; query?: QueryRules }
  /** Disconnect only. */
  | { category: 'revoke'; method: 'DELETE' | 'POST'; pathPattern: string; query?: QueryRules };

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
}

// ---------- auth ----------

export type AuthMethodDescriptor =
  | {
      id: string;
      kind: 'oauth';
      pkce: 'required' | 'supported' | 'unsupported' | 'unknown';
      needsClientSecret: boolean;
      scopes: string[];
      refresh: 'rotating' | 'static' | 'none';
    }
  | {
      id: string;
      kind: 'token';
      tokenLabel: string;
      extraFields?: Array<'email' | 'username'>;
      expiry: 'mandatory' | 'optional' | 'none';
      requiredScopes: string[];
      forbiddenScopes?: string[];
      createUrl: string;
    };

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
  scopes?: string[];
  expiresAt?: InstantUtc;
}

export type RevokeResult = 'revoked' | 'not_supported' | 'failed';

export interface AuthStrategy {
  beginAuthorization?(p: { redirectUri: string; state: string; codeChallenge?: string }): URL;
  completeAuthorization?(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet>;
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

  listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>>;
  listBranches?(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>>;
  listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>>;
  /** Sums only. */
  getCommitStats?(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>>;
  listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>>;
  listPullRequestCommits?(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>>;
  listReviews?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>>;
  listReviewComments?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>>;
  getLanguages?(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>>;
  getContributionCalendar?(
    q: { from: InstantUtc; to: InstantUtc },
    signal: AbortSignal,
  ): Promise<Availability<ContributionDayDTO[]>>;
}
