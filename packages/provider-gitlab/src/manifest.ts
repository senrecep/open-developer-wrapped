// GitLab manifest (gitlab.com and self-managed CE/EE): auth methods, capabilities, the read-only route allow-list and
// rate buckets. Built per instance root, because a self-managed instance may live under a relative root (`/gitlab`).
import type { CapabilityKey, CapabilitySemantics, CapabilityState } from '@odw/domain';
import type { AllowedRoute, AuthMethodDescriptor, ProviderManifest, QueryRules, RateBucketSeed } from './sdk-seam.js';

export const PROVIDER_ID = 'gitlab';
export const CLOUD_BASE_URL = 'https://gitlab.com';
export const API_VERSION = 'v4';
export const ADAPTER_VERSION = '1.0.0';
/** Oldest supported GitLab version (major, minor). */
export const MIN_VERSION = { major: 16, minor: 0 } as const;

export const AUTHORIZE_PATH = '/oauth/authorize';
export const TOKEN_PATH = '/oauth/token';
export const REVOKE_PATH = '/oauth/revoke';

export const AUTH_METHOD = {
  oauth: 'gitlab_oauth',
  pat: 'gitlab_pat',
} as const;
export type GitlabAuthMethodId = (typeof AUTH_METHOD)[keyof typeof AUTH_METHOD];

/** The only scopes ever requested or required: read-only API and profile access (never `api`). */
export const REQUIRED_SCOPES = ['read_api', 'read_user'] as const;
/** Scopes a credential may carry: every other scope (e.g. `api`, `write_repository`, `sudo`) is refused. */
export const ALLOWED_SCOPES: ReadonlySet<string> = new Set([
  'read_api',
  'read_user',
  'read_repository',
  'read_registry',
  'openid',
  'profile',
  'email',
]);

export const BUCKET = {
  /** Every authenticated API read; GitLab sends RateLimit-* headers. */
  api: 'api',
  /** `GET /projects` (GitLab limits the project list separately). */
  projectsList: 'projects_list',
  /** `GET /projects/{id}`. */
  projectGet: 'project_get',
  /** OAuth token and revoke requests, keyed by the OAuth application. */
  oauthToken: 'oauth_token',
} as const;

// ---------- instance root ----------

const ROOT_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * Normalises a GitLab instance root URL: https only, no credentials, query or fragment, and a path that is empty or a
 * relative root such as `/gitlab` (a trailing slash is dropped). Returns `origin + path`. Throws TypeError otherwise.
 */
export function normalizeGitlabBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TypeError('GitLab base URL is not a valid URL');
  }
  if (u.protocol !== 'https:') throw new TypeError('GitLab base URL must use https');
  if (u.username !== '' || u.password !== '') throw new TypeError('GitLab base URL must not contain credentials');
  if (u.search !== '' || raw.includes('?')) throw new TypeError('GitLab base URL must not contain a query');
  if (u.hash !== '' || raw.includes('#')) throw new TypeError('GitLab base URL must not contain a fragment');
  let path = u.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  if (path !== '') {
    const segments = path.slice(1).split('/');
    for (const seg of segments) {
      if (!ROOT_SEGMENT_RE.test(seg) || seg === '.' || seg === '..') throw new TypeError('GitLab base URL has an invalid path');
    }
    if (segments[0] === 'api' || segments[0] === 'oauth' || segments[0] === '-') {
      throw new TypeError('GitLab base URL must be the instance root, not an API path');
    }
  }
  return u.origin + path;
}

/** `cloud` for gitlab.com, `self_managed` otherwise. */
export function instanceKindOf(instanceRoot: string): 'cloud' | 'self_managed' {
  return new URL(instanceRoot).origin === CLOUD_BASE_URL ? 'cloud' : 'self_managed';
}

// ---------- query rules ----------

const PER_PAGE: QueryRules[string] = { pattern: '[1-9][0-9]{0,2}' };
const PAGE: QueryRules[string] = { pattern: '[1-9][0-9]{0,6}' };
const OFFSET: QueryRules = { per_page: PER_PAGE, page: PAGE };
const DIGITS = '[0-9]{1,20}';
const ISO_INSTANT = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z';
const DATE = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
/** Any non-control characters (a branch name), at most 255. */
const REF_NAME = '[^\\x00-\\x1f\\x7f]{1,255}';
/** A GitLab path segment, for the project search fallback. */
const PATH_SEGMENT = '[A-Za-z0-9_.-]{1,255}';
const fixed = (value: string): QueryRules[string] => ({ pattern: value, required: true });

const MR_FILTERS: QueryRules = {
  state: { pattern: 'opened|closed|merged|locked|all' },
  created_after: { pattern: ISO_INSTANT },
  created_before: { pattern: ISO_INSTANT },
  updated_after: { pattern: ISO_INSTANT },
  updated_before: { pattern: ISO_INSTANT },
  order_by: { pattern: 'created_at|updated_at' },
  sort: { pattern: 'asc|desc' },
  ...OFFSET,
};

const read = (pathPattern: string, query?: QueryRules): AllowedRoute =>
  query === undefined ? { category: 'read', method: 'GET', pathPattern } : { category: 'read', method: 'GET', pathPattern, query };

// Path parameters are numeric ids ({id}, {iid}) or hex SHAs ({sha}); the adapter checks them before it builds a path,
// and the request guard refuses encoded slashes, so a URL-encoded namespace path can never be sent.
const PROJECT = '/api/v4/projects/{id}';
const MR = `${PROJECT}/merge_requests/{iid}`;

function allowedRoutes(rootPath: string, oauthConfigured: boolean): AllowedRoute[] {
  const routes: AllowedRoute[] = [
    read('/api/v4/metadata'),
    read('/api/v4/version'),
    read('/api/v4/user'),
    read('/api/v4/user/emails', OFFSET),
    read('/api/v4/personal_access_tokens/self'),
    read('/oauth/token/info'),
    // Keyset form: the viewer's projects in id order.
    read('/api/v4/projects', {
      membership: fixed('true'),
      simple: fixed('true'),
      pagination: fixed('keyset'),
      order_by: fixed('id'),
      sort: fixed('asc'),
      per_page: fixed('100'),
      id_after: { pattern: DIGITS },
    }),
    // Search form: resolves one `namespace/project` full name by its last segment.
    read('/api/v4/projects', {
      search: { pattern: PATH_SEGMENT, required: true },
      search_namespaces: fixed('true'),
      simple: fixed('true'),
      per_page: PER_PAGE,
    }),
    read(PROJECT),
    read(`${PROJECT}/languages`),
    read(`${PROJECT}/repository/branches`, OFFSET),
    read(`${PROJECT}/repository/commits`, { ref_name: { pattern: REF_NAME, required: true }, ...OFFSET }),
    read(`${PROJECT}/repository/commits/{sha}`, { stats: { pattern: 'true' } }),
    read('/api/v4/merge_requests', {
      scope: { pattern: 'created_by_me|all' },
      ...MR_FILTERS,
      reviewer_id: { pattern: DIGITS },
      'approved_by_ids[]': { pattern: DIGITS, repeatable: true },
    }),
    read(`${PROJECT}/merge_requests`, MR_FILTERS),
    read(MR),
    read(`${MR}/commits`, OFFSET),
    read(`${MR}/approvals`),
    read(`${MR}/reviewers`),
    read(`${MR}/discussions`, OFFSET),
    read('/api/v4/events', {
      action: fixed('pushed'),
      after: { pattern: DATE },
      before: { pattern: DATE },
      sort: { pattern: 'asc' },
      ...OFFSET,
    }),
  ];
  if (oauthConfigured) {
    // The auth origin carries no path, so the token and revoke routes name the instance's relative root themselves.
    routes.push(
      { category: 'token', method: 'POST', pathPattern: `${rootPath}${TOKEN_PATH}`, origin: 'auth' },
      { category: 'revoke', method: 'POST', pathPattern: `${rootPath}${REVOKE_PATH}`, origin: 'auth' },
    );
  }
  return routes;
}

// ---------- rate buckets (§9.4) ----------

const RATE_BUCKETS: RateBucketSeed[] = [
  { bucket: BUCKET.api, capacity: 5000, windowMs: 3_600_000, paceFraction: 0.8, keyedBy: 'user', accounting: 'headers', maxConcurrency: 2 },
  { bucket: BUCKET.projectsList, capacity: 2000, windowMs: 600_000, paceFraction: 0.8, keyedBy: 'user', accounting: 'client', maxConcurrency: 2 },
  { bucket: BUCKET.projectGet, capacity: 400, windowMs: 60_000, paceFraction: 0.8, keyedBy: 'user', accounting: 'client', maxConcurrency: 2 },
  { bucket: BUCKET.oauthToken, capacity: 100, windowMs: 60_000, keyedBy: 'app', accounting: 'client' },
];

// ---------- capabilities ----------

export const REVIEWS_CE_CAVEAT =
  'GitLab Free/CE: approvals may be unavailable on this instance; reviews come from reviewer states where approvals are missing.';
export const PR_STATS_CAVEAT = 'Commit counts come from each merge request; line counts are not collected.';
export const COMMIT_STATS_CAVEAT = 'One API request per commit; off by default';

const cap = (support: CapabilityState['support'], label: string, extra: Partial<CapabilityState> = {}): CapabilityState => ({
  support,
  ...extra,
  display: extra.display ?? { label },
});

/** Best case (GitLab EE / gitlab.com); resolved per connection by the instance probe. */
export const STATIC_CAPABILITIES: Record<CapabilityKey, CapabilityState> = {
  repositories: cap('native', 'Projects', { costHint: 'cheap' }),
  branches: cap('native', 'Branches', { costHint: 'cheap' }),
  commits: cap('native', 'Commits (all branches)', { costHint: 'per_item' }),
  commitStats: cap('native', 'Line stats (opt-in)', {
    costHint: 'expensive',
    optIn: { requestsPerItem: 1, requestsPerHour: 1000, skipMergeCommits: true },
    display: { label: 'Line stats (opt-in)', caveat: COMMIT_STATS_CAVEAT },
  }),
  prStats: cap('partial', 'Merge request size', {
    costHint: 'per_item',
    display: { label: 'Merge request size', caveat: PR_STATS_CAVEAT },
  }),
  pullRequests: cap('native', 'Merge requests', { costHint: 'cheap' }),
  reviews: cap('native', 'Reviews and approvals', { costHint: 'per_item' }),
  reviewComments: cap('native', 'Review comments (counts only)', { costHint: 'per_item' }),
  languages: cap('native', 'Languages (percentage)', { costHint: 'cheap' }),
  contributionCalendar: cap('unavailable', 'Contribution calendar', { reason: 'provider_does_not_support' }),
  commitVerification: cap('unavailable', 'Signed commits', { reason: 'provider_does_not_support' }),
};

/** The CE (Free) variant of a capability state, where it differs from {@link STATIC_CAPABILITIES}. */
export const CE_REVIEWS: CapabilityState = cap('partial', 'Reviews and approvals', {
  costHint: 'per_item',
  display: { label: 'Reviews and approvals', caveat: REVIEWS_CE_CAVEAT },
});

export const SEMANTICS: CapabilitySemantics = {
  commitDateKind: 'author',
  commitWalk: 'graph_closure',
  prListing: 'viewer_authored',
  languageMeasure: 'percentage',
  branchExclude: false,
};

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14.5 1.5 9.6 3.2 2l2 5.6h5.6l2-5.6 1.7 7.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';

const STABILITY: ProviderManifest['stability'] = {
  repositories: 'stable',
  branches: 'stable',
  commits: 'stable',
  commitStats: 'stable',
  pullRequests: 'stable',
  reviews: 'stable',
  reviewComments: 'stable',
  languages: 'stable',
};

function authMethods(instanceRoot: string): AuthMethodDescriptor[] {
  return [
    {
      id: AUTH_METHOD.oauth,
      kind: 'oauth',
      flows: ['web'],
      pkce: 'required',
      needsClientSecret: true,
      scopes: [...REQUIRED_SCOPES],
      refresh: 'rotating',
      access: 'read_only',
      coverage: 'all_accessible',
    },
    {
      id: AUTH_METHOD.pat,
      kind: 'token',
      tokenLabel: 'Personal access token',
      expiry: 'mandatory',
      requiredScopes: [...REQUIRED_SCOPES],
      forbiddenScopes: ['api', 'write_repository', 'write_registry', 'sudo', 'admin_mode', 'create_runner', 'manage_runner', 'k8s_proxy', 'ai_features'],
      createUrl: `${instanceRoot}/-/user_settings/personal_access_tokens?name=Open%20Developer%20Wrapped&scopes=read_api,read_user`,
      access: 'read_only',
      coverage: 'all_accessible',
    },
  ];
}

/**
 * The manifest for one GitLab instance. `instanceRoot` must be normalised ({@link normalizeGitlabBaseUrl}); API routes
 * are relative to it, the OAuth token and revoke routes (only when an OAuth application is configured) to its origin.
 */
export function buildGitlabManifest(instanceRoot: string, oauthConfigured: boolean): ProviderManifest {
  const root = new URL(instanceRoot);
  const rootPath = root.pathname === '/' ? '' : root.pathname.replace(/\/+$/, '');
  return {
    id: PROVIDER_ID,
    displayName: 'GitLab',
    contractVersion: '^1.2.0',
    adapterVersion: ADAPTER_VERSION,
    instanceKinds: ['cloud', 'self_managed'],
    defaultBaseUrl: instanceRoot,
    authOrigin: root.origin,
    apiVersions: { pinned: API_VERSION },
    branding: { iconSvg: ICON_SVG, color: '#fc6d26', docsUrl: 'https://docs.gitlab.com/api/rest/' },
    authMethods: authMethods(instanceRoot),
    staticCapabilities: STATIC_CAPABILITIES,
    allowedRoutes: allowedRoutes(rootPath, oauthConfigured),
    rateBuckets: RATE_BUCKETS,
    stability: STABILITY,
  };
}
