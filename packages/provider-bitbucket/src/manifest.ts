// Bitbucket Cloud manifest: auth methods, capabilities, the read-only route allow-list and rate buckets.
import type { CapabilityKey, CapabilitySemantics, CapabilityState } from '@odw/domain';
import type { AllowedRoute, AuthMethodDescriptor, ProviderManifest, QueryRules, RateBucketSeed } from './sdk-seam.js';

export const PROVIDER_ID = 'bitbucket';
/** The instance base URL stored on connections and contributor refs (S3 identity). */
export const INSTANCE_BASE_URL = 'https://bitbucket.org';
/** API origin: every read goes here. */
export const DEFAULT_BASE_URL = 'https://api.bitbucket.org';
/** OAuth authorize and token endpoints live on the site origin. */
export const AUTH_ORIGIN = 'https://bitbucket.org';
export const API_VERSION = '2.0';
export const ADAPTER_VERSION = '0.1.0';
export const TOKEN_PATH = '/site/oauth2/access_token';
export const AUTHORIZE_PATH = '/site/oauth2/authorize';

export const AUTH_METHOD = {
  apiToken: 'bitbucket_api_token',
  oauth: 'bitbucket_oauth',
} as const;
export type BitbucketAuthMethodId = (typeof AUTH_METHOD)[keyof typeof AUTH_METHOD];

export const BUCKET = {
  /** `/2.0/repositories/*`: 1,000 requests per rolling hour per user, no rate-limit headers. */
  repositories: 'repositories',
  /** `/2.0/user*`. */
  api: 'api',
  oauthToken: 'oauth_token',
} as const;

export const API_TOKEN_SCOPES = [
  'read:user:bitbucket',
  'read:workspace:bitbucket',
  'read:repository:bitbucket',
  'read:pullrequest:bitbucket',
] as const;

const AUTH_METHODS: AuthMethodDescriptor[] = [
  {
    id: AUTH_METHOD.apiToken,
    kind: 'token',
    tokenLabel: 'API token',
    extraFields: ['username'],
    expiry: 'mandatory',
    requiredScopes: [...API_TOKEN_SCOPES],
    createUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    access: 'read_only',
    coverage: 'all_accessible',
  },
  {
    id: AUTH_METHOD.oauth,
    kind: 'oauth',
    flows: ['web'],
    pkce: 'unknown',
    needsClientSecret: true,
    // Permissions are set on the OAuth consumer, not requested per authorization.
    scopes: ['account', 'email', 'repository', 'pullrequest'],
    refresh: 'rotating',
    access: 'read_only',
    coverage: 'all_accessible',
  },
];

// ---------- query rules ----------

const PAGELEN: QueryRules[string] = { pattern: '[1-9][0-9]{0,2}' };
/** Bitbucket `next` URLs carry opaque page tokens (numeric on most lists, hashes on commit walks). */
const OPAQUE = '[A-Za-z0-9_.~%:-]{1,255}';
const PAGE: QueryRules[string] = { pattern: OPAQUE };
const CTX: QueryRules[string] = { pattern: OPAQUE };
const PAGED: QueryRules = { pagelen: PAGELEN, page: PAGE, ctx: CTX };
const REF: QueryRules[string] = { pattern: '[^\\s]{1,255}', repeatable: true };
const ISO_INSTANT = '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z';

const read = (pathPattern: string, query?: QueryRules): AllowedRoute =>
  query === undefined ? { category: 'read', method: 'GET', pathPattern } : { category: 'read', method: 'GET', pathPattern, query };

/** Large files that are never source; left in, they fill the page budget of an asset-heavy (mobile, web) repository. */
const NOT_SOURCE = ['node_modules/', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ttf', '.otf', '.woff', '.mp3', '.mp4', '.pdf', '.json', '.lock'];

/**
 * The one file listing sent: files of the default branch, largest first, path and size only. Assets are excluded by
 * name: on Bitbucket `attributes!="binary"` also drops every file without attributes, which is most source.
 */
export const SOURCE_LISTING = {
  q: `type="commit_file"${NOT_SOURCE.map((part) => ` AND path!~"${part}"`).join('')}`,
  sort: '-size',
  max_depth: '20',
  fields: 'next,values.path,values.size',
} as const;

const REPO = '/2.0/repositories/{workspace}/{repo_slug}';
const PR = `${REPO}/pullrequests/{pull_request_id}`;

const ALLOWED_ROUTES: AllowedRoute[] = [
  read('/2.0/user'),
  read('/2.0/user/emails', PAGED),
  read('/2.0/user/workspaces', PAGED),
  read('/2.0/repositories/{workspace}', PAGED),
  read(REPO),
  read(`${REPO}/refs/branches`, PAGED),
  read(`${REPO}/commits`, { include: REF, exclude: REF, ...PAGED }),
  read(`${REPO}/commit/{commit}`),
  read(`${REPO}/diffstat/{spec}`, PAGED),
  // Root listing only: the trailing slash with no path parameter means a file's contents can never be requested.
  read(`${REPO}/src/HEAD/`, {
    q: { pattern: SOURCE_LISTING.q.replaceAll('.', '\\.'), required: true },
    sort: { pattern: SOURCE_LISTING.sort },
    max_depth: { pattern: SOURCE_LISTING.max_depth },
    fields: { pattern: SOURCE_LISTING.fields.replaceAll('.', '\\.'), required: true },
    ...PAGED,
  }),
  read(`${REPO}/pullrequests`, {
    state: { pattern: 'OPEN|MERGED|DECLINED|SUPERSEDED', repeatable: true },
    q: { pattern: `updated_on>="${ISO_INSTANT}"` },
    sort: { pattern: '-updated_on' },
    fields: { pattern: '\\+values\\.participants' },
    ...PAGED,
  }),
  read(PR),
  read(`${PR}/activity`, PAGED),
  read(`${PR}/comments`, PAGED),
  read(`${PR}/commits`, PAGED),
  { category: 'token', method: 'POST', pathPattern: TOKEN_PATH, origin: 'auth' },
];

// ---------- rate buckets (§9.4) ----------

const HOUR = 3_600_000;

const RATE_BUCKETS: RateBucketSeed[] = [
  { bucket: BUCKET.repositories, capacity: 1000, windowMs: HOUR, paceFraction: 0.8, keyedBy: 'user', accounting: 'client', maxConcurrency: 2 },
  { bucket: BUCKET.api, capacity: 1000, windowMs: HOUR, paceFraction: 0.8, keyedBy: 'user', accounting: 'client', maxConcurrency: 2 },
  { bucket: BUCKET.oauthToken, capacity: 1000, windowMs: HOUR, keyedBy: 'app', accounting: 'client' },
];

// ---------- capabilities ----------

export const DATE_CAVEAT =
  'Bitbucket reports one commit date without saying whether it is the author or the committer date, so times can differ from your local history.';
export const PR_SCOPE_CAVEAT =
  "Bitbucket's pull request read scope also permits comments; Open Developer Wrapped only sends read requests.";

const cap = (support: CapabilityState['support'], label: string, extra: Partial<CapabilityState> = {}): CapabilityState => ({
  support,
  ...extra,
  display: extra.display ?? { label },
});

export const STATIC_CAPABILITIES: Record<CapabilityKey, CapabilityState> = {
  repositories: cap('native', 'Repositories', { costHint: 'cheap' }),
  branches: cap('native', 'Branches', { costHint: 'cheap' }),
  commits: cap('native', 'Commits (all branches)', { costHint: 'per_item', display: { label: 'Commits (all branches)', caveat: DATE_CAVEAT } }),
  commitStats: cap('partial', 'Line stats (opt-in)', {
    costHint: 'expensive',
    optIn: { requestsPerItem: 1, requestsPerHour: 800, skipMergeCommits: true },
    display: { label: 'Line stats (opt-in)', caveat: 'One API request per commit; off by default' },
  }),
  prStats: cap('partial', 'Pull request size', {
    costHint: 'per_item',
    display: { label: 'Pull request size', caveat: 'Commit counts come from each pull request; line counts are not collected.' },
  }),
  pullRequests: cap('native', 'Pull requests', {
    costHint: 'cheap',
    display: { label: 'Pull requests', caveat: PR_SCOPE_CAVEAT },
  }),
  reviews: cap('computed', 'Reviews', {
    costHint: 'per_item',
    display: { label: 'Reviews', caveat: 'Derived from pull request activity' },
  }),
  reviewComments: cap('native', 'Review comments (counts only)', { costHint: 'per_item' }),
  languages: cap('partial', 'Primary language label', {
    costHint: 'cheap',
    display: { label: 'Primary language label', caveat: 'Without a label, languages are estimated from file extensions and sizes.' },
  }),
  contributionCalendar: cap('unavailable', 'Contribution calendar', { reason: 'provider_does_not_support' }),
  commitVerification: cap('unavailable', 'Signed commits', { reason: 'provider_does_not_support' }),
};

export const SEMANTICS: CapabilitySemantics = {
  commitDateKind: 'unknown',
  commitWalk: 'graph_closure',
  prListing: 'per_repo',
  languageMeasure: 'label',
  dateCaveat: DATE_CAVEAT,
  branchExclude: true,
  // Bitbucket has no server-side author or date filter on the commit walk, so a full walk of a large repository
  // could spend the whole 1,000-requests-per-hour budget. By default a run reads at most 300 pages per repository
  // (300 x pagelen 100 = 30,000 commits), under the paced hourly budget (80% of 1,000) with room for the other calls.
  walkCostCap: { defaultMaxPages: 300 },
};

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 1.5h13l-2 13h-9z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6 6h4l-.7 4H6.7z" fill="currentColor"/></svg>';

export const bitbucketManifest: ProviderManifest = {
  id: PROVIDER_ID,
  displayName: 'Bitbucket',
  contractVersion: '^1.2.0',
  adapterVersion: ADAPTER_VERSION,
  instanceKinds: ['cloud'],
  defaultBaseUrl: DEFAULT_BASE_URL,
  authOrigin: AUTH_ORIGIN,
  apiVersions: { pinned: API_VERSION },
  branding: { iconSvg: ICON_SVG, color: '#0052cc', docsUrl: 'https://developer.atlassian.com/cloud/bitbucket/rest/' },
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
  },
};
