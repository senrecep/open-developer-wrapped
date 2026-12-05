// @odw/provider-github: the GitHub (github.com) provider adapter, read-only (report §9.2, §9.6, §12.4).
import { GithubAdapter } from './adapter.js';
import type { GithubAppOptions } from './auth.js';
import { GRAPHQL_DOCUMENTS } from './graphql.js';
import { githubManifest } from './manifest.js';
import type { ProviderFactory } from './sdk-seam.js';

export type { GithubAppOptions } from './auth.js';
export { GithubAdapter } from './adapter.js';
export { GRAPHQL_DOCUMENTS, GRAPHQL_DOCUMENT_IDS, type GraphqlDocumentId } from './graphql.js';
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
 */
export function createGithubProvider(app: GithubAppOptions = {}): ProviderFactory {
  const options: GithubAppOptions = { ...app };
  return {
    manifest: githubManifest,
    graphqlDocuments: GRAPHQL_DOCUMENTS,
    create: (deps, conn) => new GithubAdapter(deps, conn, { app: options }),
  };
}

/** Factory without GitHub App credentials (token methods only). */
export const githubProvider: ProviderFactory = createGithubProvider();

export default githubProvider;
