// GitHub (github.com) manifest: auth methods, capabilities, the read-only route allow-list and rate buckets.
import type { CapabilityKey, CapabilityState } from '@odw/domain';
import { GRAPHQL_DOCUMENT_IDS } from './graphql.js';
import type { AllowedRoute, AuthMethodDescriptor, ProviderManifest, QueryRules, RateBucketSeed } from './sdk-seam.js';

export const PROVIDER_ID = 'github';
export const DEFAULT_BASE_URL = 'https://api.github.com';
export const AUTH_ORIGIN = 'https://github.com';
export const API_VERSION = '2022-11-28';
export const ADAPTER_VERSION = '0.1.0';

export const AUTH_METHOD = {
  app: 'github_app_user',
  fineGrained: 'fine_grained_pat',
  classic: 'classic_pat_full',
} as const;
export type GithubAuthMethodId = (typeof AUTH_METHOD)[keyof typeof AUTH_METHOD];

export const BUCKET = {
  rest: 'rest',
  graphql: 'graphql',
  restSecondary: 'rest_secondary',
  graphqlSecondary: 'graphql_secondary',
  history: 'graphql_history',
  search: 'search',
  oauthToken: 'oauth_token',
} as const;

const AUTH_METHODS: AuthMethodDescriptor[] = [
  {
    id: AUTH_METHOD.app,
    kind: 'oauth',
    flows: ['device', 'web'],
    pkce: 'supported',
    // The web flow needs the App's client secret; the device flow does not.
    needsClientSecret: false,
    refresh: 'rotating',
    scopes: [],
    access: 'read_only',
    coverage: 'installations',
  },
  {
    id: AUTH_METHOD.fineGrained,
    kind: 'token',
    tokenLabel: 'Fine-grained personal access token (read-only)',
    // GitHub offers no endpoint that names a fine-grained token's resource owner, so the user enters it: one
    // connection per owner (their own account, or an organization) of the same GitHub account.
    extraFields: ['resourceOwner'],
    expiry: 'optional',
    requiredScopes: [],
    access: 'read_only',
    coverage: 'single_owner',
    createUrl: 'https://github.com/settings/personal-access-tokens/new',
  },
  {
    id: AUTH_METHOD.classic,
    kind: 'token',
    tokenLabel: 'Classic personal access token (full coverage, write-capable)',
    expiry: 'optional',
    requiredScopes: ['repo', 'read:user', 'user:email'],
    access: 'read_write',
    coverage: 'all_accessible',
    createUrl: 'https://github.com/settings/tokens/new',
  },
];

// ---------- query rules ----------

const PER_PAGE_100: QueryRules[string] = { pattern: '100' };
const PAGE: QueryRules[string] = { pattern: '[1-9][0-9]{0,4}' };
const PAGED: QueryRules = { per_page: PER_PAGE_100, page: PAGE };
const ISO_INSTANT = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z';
const SEARCH_PR_QUERY = 'is:pr author:[A-Za-z0-9-]+( (created|updated):[0-9TZ:.+-]+(\\.\\.[0-9TZ:.+-]+)?)?';

const read = (pathPattern: string, query?: QueryRules): AllowedRoute =>
  query === undefined ? { category: 'read', method: 'GET', pathPattern } : { category: 'read', method: 'GET', pathPattern, query };

/**
 * Repo-scoped list routes. GitHub's `Link` headers address some repository lists by numeric id
 * (`/repositories/{id}/...`), so every paginated repo route is listed in both forms.
 */
const repoScoped = (suffix: string, query?: QueryRules): AllowedRoute[] => [
  read(`/repos/{owner}/{repo}${suffix}`, query),
  read(`/repositories/{repository_id}${suffix}`, query),
];

const ALLOWED_ROUTES: AllowedRoute[] = [
  read('/user'),
  read('/user/emails', PAGED),
  read('/user/repos', {
    affiliation: { pattern: 'owner,collaborator,organization_member' },
    visibility: { pattern: 'all' },
    sort: { pattern: 'pushed' },
    per_page: PER_PAGE_100,
    page: PAGE,
  }),
  read('/user/installations', PAGED),
  // Connect-time check that a fine-grained token's resource owner (another user or an organization) exists.
  read('/users/{username}'),
  read('/user/installations/{installation_id}/repositories', PAGED),
  read('/repos/{owner}/{repo}'),
  ...repoScoped('/branches', PAGED),
  ...repoScoped('/commits', {
    sha: { pattern: '[A-Za-z0-9._/+-]{1,255}' },
    since: { pattern: ISO_INSTANT },
    until: { pattern: ISO_INSTANT },
    per_page: PER_PAGE_100,
    page: PAGE,
  }),
  read('/repos/{owner}/{repo}/commits/{sha}'),
  read('/repos/{owner}/{repo}/languages'),
  ...repoScoped('/pulls/{number}/reviews', PAGED),
  ...repoScoped('/pulls/{number}/comments', PAGED),
  ...repoScoped('/pulls/{number}/commits', PAGED),
  read('/search/issues', { q: { pattern: SEARCH_PR_QUERY, required: true }, per_page: PER_PAGE_100, page: PAGE }),
  read('/rate_limit'),
  { category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: [...GRAPHQL_DOCUMENT_IDS] },
  { category: 'token', method: 'POST', pathPattern: '/login/device/code', origin: 'auth' },
  { category: 'token', method: 'POST', pathPattern: '/login/oauth/access_token', origin: 'auth' },
  { category: 'revoke', method: 'DELETE', pathPattern: '/applications/{client_id}/grant', origin: 'api' },
];

// ---------- rate buckets (§9.4) ----------

const HOUR = 3_600_000;
const MINUTE = 60_000;

const RATE_BUCKETS: RateBucketSeed[] = [
  { bucket: BUCKET.rest, capacity: 5000, windowMs: HOUR, keyedBy: 'user', accounting: 'headers', maxConcurrency: 4 },
  { bucket: BUCKET.graphql, capacity: 5000, windowMs: HOUR, keyedBy: 'user', accounting: 'headers', maxConcurrency: 4 },
  // Secondary limits: 900 REST and 2,000 GraphQL points per minute, client-counted.
  { bucket: BUCKET.restSecondary, capacity: 900, windowMs: MINUTE, keyedBy: 'user', accounting: 'client', maxConcurrency: 4 },
  { bucket: BUCKET.graphqlSecondary, capacity: 2000, windowMs: MINUTE, keyedBy: 'user', accounting: 'client', maxConcurrency: 4 },
  // Heavy `history` queries are serialized: 1 in flight per user.
  { bucket: BUCKET.history, capacity: 2000, windowMs: MINUTE, keyedBy: 'user', accounting: 'client', maxConcurrency: 1 },
  // The search API has its own primary limit (30 requests per minute for authenticated users).
  { bucket: BUCKET.search, capacity: 30, windowMs: MINUTE, keyedBy: 'user', accounting: 'headers', maxConcurrency: 1 },
  // Token requests are counted per App (client id), not per user.
  { bucket: BUCKET.oauthToken, capacity: 2000, windowMs: HOUR, keyedBy: 'app', accounting: 'client' },
];

// ---------- capabilities ----------

const cap = (support: CapabilityState['support'], label: string, extra: Partial<CapabilityState> = {}): CapabilityState => ({
  support,
  ...extra,
  display: extra.display ?? { label },
});

export const STATIC_CAPABILITIES: Record<CapabilityKey, CapabilityState> = {
  repositories: cap('native', 'Repositories', { costHint: 'cheap' }),
  branches: cap('native', 'Branches', { costHint: 'cheap' }),
  commits: cap('native', 'Commits (all branches)', { costHint: 'per_item' }),
  commitStats: cap('native', 'Lines added and deleted per commit', { costHint: 'per_item' }),
  prStats: cap('native', 'Pull request size', { costHint: 'cheap' }),
  pullRequests: cap('native', 'Pull requests you authored', { costHint: 'cheap' }),
  reviews: cap('native', 'Reviews', { costHint: 'per_item' }),
  reviewComments: cap('computed', 'Review comments (counts only)', { costHint: 'per_item' }),
  languages: cap('native', 'Languages (bytes per repository)', { costHint: 'cheap' }),
  contributionCalendar: cap('native', 'Contribution calendar', {
    costHint: 'cheap',
    display: {
      label: 'Contribution calendar',
      caveat: 'Counts only default-branch commits with linked emails, may lag up to 24 hours, and is never added to commit totals.',
    },
  }),
  commitVerification: cap('native', 'Signed commits', { costHint: 'per_item' }),
};

export const CALENDAR_LABEL = 'GitHub contributions';
export const CALENDAR_CAVEAT = STATIC_CAPABILITIES['contributionCalendar']?.display.caveat ?? '';

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3" r="2" fill="currentColor"/><circle cx="4" cy="13" r="2" fill="currentColor"/><circle cx="12" cy="5" r="2" fill="currentColor"/><path d="M4 5v6M12 7c0 3-8 2-8 4" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>';

export const githubManifest: ProviderManifest = {
  id: PROVIDER_ID,
  displayName: 'GitHub',
  contractVersion: '^1.2.0',
  adapterVersion: ADAPTER_VERSION,
  instanceKinds: ['cloud'],
  defaultBaseUrl: DEFAULT_BASE_URL,
  authOrigin: AUTH_ORIGIN,
  apiVersions: { pinned: API_VERSION, header: { name: 'x-github-api-version', value: API_VERSION } },
  branding: { iconSvg: ICON_SVG, color: '#24292f', docsUrl: 'https://docs.github.com/en/rest' },
  authMethods: AUTH_METHODS,
  staticCapabilities: STATIC_CAPABILITIES,
  allowedRoutes: ALLOWED_ROUTES,
  rateBuckets: RATE_BUCKETS,
  stability: {
    repositories: 'stable',
    branches: 'stable',
    commits: 'stable',
    commitStats: 'stable',
    pullRequests: 'stable',
    reviews: 'stable',
    reviewComments: 'stable',
    languages: 'stable',
    contributionCalendar: 'stable',
    contributedRepositories: 'stable',
  },
};
