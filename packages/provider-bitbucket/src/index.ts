// @odw/provider-bitbucket: the Bitbucket Cloud provider adapter, read-only (report §4, §9.2, §12.4).
import { BitbucketAdapter } from './adapter.js';
import type { BitbucketOAuthOptions } from './auth.js';
import { bitbucketManifest } from './manifest.js';
import type { ProviderFactory } from './sdk-seam.js';

export type { BitbucketOAuthOptions } from './auth.js';
export { BitbucketAdapter } from './adapter.js';
export {
  ADAPTER_VERSION,
  API_TOKEN_SCOPES,
  AUTH_METHOD,
  BUCKET,
  DEFAULT_BASE_URL,
  INSTANCE_BASE_URL,
  PROVIDER_ID,
  bitbucketManifest,
  type BitbucketAuthMethodId,
} from './manifest.js';

/**
 * The Bitbucket provider factory. `oauthClientId` and `oauthClientSecret` come from the server's OAuth consumer
 * configuration; without both only the API-token method works.
 */
export function createBitbucketProvider(o: BitbucketOAuthOptions = {}): ProviderFactory {
  const oauth: BitbucketOAuthOptions = { ...o };
  return {
    manifest: bitbucketManifest,
    create: (deps, conn) => new BitbucketAdapter(deps, conn, { oauth }),
  };
}

/** Factory without OAuth consumer credentials (API token only). */
export const bitbucketProvider: ProviderFactory = createBitbucketProvider();

export default bitbucketProvider;

// Own-token report lane (P4, ODW_BITBUCKET_LOOKUP).
export {
  ALL_PULL_REQUEST_STATES,
  COMMIT_DATE_MARGIN_DAYS,
  LOOKUP_LABELS,
  LOOKUP_MIN_YEAR,
  LOOKUP_PROVIDER,
  LOOKUP_REPO_CAP,
  LOOKUP_REQUEST_CEILING,
  LOOKUP_TIME_BUDGET_MS,
  OWN_TOKEN_SCOPES,
  SIGN_IN_ENDPOINTS,
  canonicalAccountUuid,
  displayLogin,
  fetchLoginById,
  fetchOwnActivity,
  fetchSignInProfile,
  retryAfterSeconds,
  type LoginByIdResult,
  type OwnActivityAggregate,
  type OwnActivityRequest,
  type OwnActivityResult,
  type RepoCoverage,
  type SignInProfileResult,
} from './lookup.js';
