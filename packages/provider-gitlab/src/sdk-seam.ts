// The provider-sdk 1.2.0 seam this package consumes, in one place: every module imports SDK names from this file only.
import type { Secret } from '@odw/provider-sdk';

export type {
  AllowedRoute,
  AuthMethodDescriptor,
  AuthStrategy,
  AuthValidation,
  BranchDTO,
  BucketKey,
  CommitDTO,
  CommitDetailDTO,
  CommitDetailEntryDTO,
  CommitQuery,
  CommitStatsDTO,
  ContributedRepositoryDTO,
  ContributionCalendarDTO,
  ConnectionCheck,
  ConnectionConfig,
  Credentials,
  Cursor,
  HttpClient,
  HttpRequest,
  HttpResponse,
  LanguageDTO,
  Page,
  ProviderAccount,
  ProviderAdapter,
  ProviderDeps,
  ProviderError,
  ProviderFactory,
  ProviderManifest,
  PullRequestDTO,
  PullRequestMergeInfoDTO,
  PullRequestParticipantDTO,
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
  oauthErrorCodeOf,
  tokenRequestRefused,
  nextLinkUrl,
  parseCoAuthorTrailers,
  parseDto,
  parseRetryAfterMs,
  serverDateOf,
  throwIfAborted,
  toCoAuthors,
} from '@odw/provider-sdk';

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
