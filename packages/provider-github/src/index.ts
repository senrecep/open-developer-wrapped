// @odw/provider-github: the GitHub provider adapter (github.com and GitHub Enterprise Server), read-only
// (report §9.2, §9.6, §12.4).
import { GithubAdapter } from './adapter.js';
import type { GithubAppOptions } from './auth.js';
import { ghesInstance, isGithubDotCom, normalizeGhesBaseUrl } from './ghes.js';
import { GRAPHQL_DOCUMENTS } from './graphql.js';
import { githubManifest } from './manifest.js';
import type { ProviderFactory } from './sdk-seam.js';

export type { GithubAppOptions } from './auth.js';
export { GithubAdapter } from './adapter.js';
export { buildGhesManifest, normalizeGhesBaseUrl, MIN_GHES_VERSION } from './ghes.js';
export { GRAPHQL_DOCUMENTS, GRAPHQL_DOCUMENTS_GHES, GRAPHQL_DOCUMENT_IDS, type GraphqlDocumentId } from './graphql.js';
export {
  ADAPTER_VERSION,
  API_VERSION,
  AUTH_METHOD,
  BUCKET,
  DEFAULT_BASE_URL,
  PROVIDER_ID,
  githubManifest,
  type GithubAuthMethodId,
} from './manifest.js';

/**
 * The GitHub provider factory. `appClientId` (and `appClientSecret` for the web flow and revoke) come from the
 * server's GitHub App configuration; without them only the personal-access-token methods work.
 *
 * `baseUrl` selects a GitHub Enterprise Server instance (`https://ghe.example.com`, optionally with `/api/v3`);
 * unset, or a github.com URL, gives the github.com factory. An invalid `baseUrl` throws TypeError
 * (see normalizeGhesBaseUrl).
 */
export function createGithubProvider(app: GithubAppOptions = {}): ProviderFactory {
  const options: GithubAppOptions = { ...app };
  const root = options.baseUrl === undefined ? undefined : normalizeGhesBaseUrl(options.baseUrl);
  if (root === undefined || isGithubDotCom(root)) {
    return {
      manifest: githubManifest,
      graphqlDocuments: GRAPHQL_DOCUMENTS,
      create: (deps, conn) => new GithubAdapter(deps, conn, { app: options }),
    };
  }
  const instance = ghesInstance(root);
  return {
    manifest: instance.manifest,
    graphqlDocuments: instance.layout.documents,
    create: (deps, conn) => new GithubAdapter(deps, conn, { app: options, instance }),
  };
}

/** Factory without GitHub App credentials (token methods only). */
export const githubProvider: ProviderFactory = createGithubProvider();

export default githubProvider;
export {
  LOOKUP_LABELS,
  LOOKUP_MIN_YEAR,
  LOOKUP_PROVIDER,
  LOOKUP_TOP_REPOSITORIES,
  canonicalLogin,
  fetchLoginById,
  fetchPublicContributions,
  lookupRange,
  OWN_TOKEN_SCOPES,
  publicProfileUrl,
  type LoginByIdResult,
  type LookupBudget,
  type PublicContributionAggregate,
  type PublicLookupRequest,
  type PublicLookupResult,
} from './lookup.js';
