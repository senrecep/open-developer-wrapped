// @odw/provider-gitlab: the GitLab provider adapter for gitlab.com and self-managed GitLab CE/EE, read-only
// (report §4, §9.2, §12.4).
import { GitlabAdapter } from './adapter.js';
import type { GitlabOAuthOptions } from './auth.js';
import { CLOUD_BASE_URL, buildGitlabManifest, normalizeGitlabBaseUrl } from './manifest.js';
import type { ProviderFactory } from './sdk-seam.js';

export type { GitlabOAuthOptions } from './auth.js';
export { GitlabAdapter, VERSION_TOO_OLD_DETAIL } from './adapter.js';
export { parseGitlabVersion, type GitlabEdition, type GitlabInstanceInfo } from './instance.js';
export {
  ADAPTER_VERSION,
  ALLOWED_SCOPES,
  API_VERSION,
  AUTH_METHOD,
  BUCKET,
  CLOUD_BASE_URL,
  MIN_VERSION,
  PROVIDER_ID,
  REQUIRED_SCOPES,
  buildGitlabManifest,
  instanceKindOf,
  normalizeGitlabBaseUrl,
  type GitlabAuthMethodId,
} from './manifest.js';

export interface GitlabProviderOptions {
  /** OAuth application id registered on the instance; without id and secret only personal access tokens work. */
  oauthClientId?: string;
  oauthClientSecret?: string;
  /**
   * The instance root, e.g. `https://gitlab.example.com` or `https://gitlab.example.com/gitlab` (relative URL root).
   * Defaults to gitlab.com. Must be https, without credentials, query or fragment.
   */
  baseUrl?: string;
}

/**
 * The GitLab provider factory. The manifest (allowed routes, auth origin, defaults) is built for the configured
 * instance; an invalid `baseUrl` throws a TypeError at configuration time.
 */
export function createGitlabProvider(o: GitlabProviderOptions = {}): ProviderFactory {
  const instanceRoot = normalizeGitlabBaseUrl(o.baseUrl ?? CLOUD_BASE_URL);
  const oauth: GitlabOAuthOptions = {};
  if (o.oauthClientId !== undefined && o.oauthClientId.length > 0) oauth.oauthClientId = o.oauthClientId;
  if (o.oauthClientSecret !== undefined && o.oauthClientSecret.length > 0) oauth.oauthClientSecret = o.oauthClientSecret;
  const oauthConfigured = oauth.oauthClientId !== undefined && oauth.oauthClientSecret !== undefined;
  const manifest = buildGitlabManifest(instanceRoot, oauthConfigured);
  return {
    manifest,
    graphqlDocuments: {},
    create: (deps, conn) => new GitlabAdapter(deps, conn, { manifest, instanceRoot, oauth }),
  };
}

/** Factory for gitlab.com without OAuth application credentials (personal access tokens only). */
export const gitlabProvider: ProviderFactory = createGitlabProvider();

export default gitlabProvider;

// Public lookup fast lane (P3): public event counts of one gitlab.com user for one year.
export {
  EVENT_RETENTION_YEARS,
  EVENTS_PER_PAGE,
  LOOKUP_LABELS,
  LOOKUP_MAX_PAGES,
  LOOKUP_MIN_YEAR,
  LOOKUP_PROVIDER,
  LOOKUP_TIME_BUDGET_MS,
  OWN_TOKEN_SCOPES,
  RETENTION_LABEL,
  canonicalLogin,
  fetchLoginById,
  fetchPublicEvents,
  lookupRange,
  publicProfileUrl,
  type EventsCoverage,
  type LoginByIdResult,
  type LookupBudget,
  type PublicEventsAggregate,
  type PublicEventsRequest,
  type PublicEventsResult,
} from './lookup.js';
