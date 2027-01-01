// The provider-sdk 1.2.0 seam this package consumes, in one place.
//
// Every module of this package imports SDK names from this file only. Everything is a plain re-export except
// ProviderFactory, narrowed so that this package's persisted GraphQL documents are always present.
import type { ProviderFactory as SdkProviderFactory, Secret } from '@odw/provider-sdk';

export { isRouteDeniedError } from '@odw/provider-sdk';
export type {
  AllowedRoute,
  AuthMethodDescriptor,
  AuthStrategy,
  AuthValidation,
  BranchDTO,
  BucketKey,
  CommitDTO,
  CommitQuery,
  CommitStatsDTO,
  ConnectionCheck,
  ConnectionConfig,
  ContributedRepositoryDTO,
  ContributionCalendarDTO,
  ContributionDayDTO,
  Credentials,
  Cursor,
  DeviceAuthorization,
  DevicePoll,
  HttpClient,
  HttpRequest,
  HttpResponse,
  LanguageDTO,
  Page,
  ProviderAccount,
  ProviderAdapter,
  ProviderDeps,
  ProviderError,
  ProviderManifest,
  PullRequestDTO,
  PullRequestQuery,
  PullRequestRef,
  QueryRules,
  RateBucketSeed,
  RateObservation,
  RepoRef,
  RepositoryDTO,
  ReviewCommentDTO,
  ReviewDTO,
  RevokeResult,
  Secret,
  TokenSet,
  ViewerEmails,
} from '@odw/provider-sdk';
export {
  ProviderFailure,
  abortError,
  dtoSchemas,
  isAbortError,
  isProviderFailure,
  tokenRequestRefused,
  parseDto,
  throwIfAborted,
  toCoAuthors,
} from '@odw/provider-sdk';

/** ProviderFactory whose persisted GraphQL documents are always present. Assignable to the SDK's ProviderFactory. */
export interface ProviderFactory extends SdkProviderFactory {
  readonly graphqlDocuments: Readonly<Record<string, string>>;
}

// ---------- secrets ----------

const REDACTED = '[redacted]';
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** A Secret that never prints its value; only reveal() returns it. Used for tokens this adapter receives. */
export function makeSecret(value: string): Secret {
  return Object.freeze({
    reveal: () => value,
    toString: () => REDACTED,
    toJSON: () => REDACTED,
    [INSPECT]: () => REDACTED,
  });
}
