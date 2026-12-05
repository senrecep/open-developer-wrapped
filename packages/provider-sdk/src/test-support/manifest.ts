// Synthetic manifest builder for provider-sdk unit tests (not part of the build). Hosts are example.com only.
import type { CapabilityKey, CapabilityState } from '@odw/domain';
import type { AllowedRoute, ProviderManifest } from '../contract.js';

export const TEST_PROVIDER_ID = 'fakeprov';

const native = (label: string): CapabilityState => ({ support: 'native', display: { label } });

export const TEST_CAPABILITIES: Record<CapabilityKey, CapabilityState> = {
  repositories: native('Repositories'),
  branches: native('Branches'),
  commits: native('Commits'),
  commitStats: native('Commit stats'),
  prStats: native('PR stats'),
  pullRequests: native('Pull requests'),
  reviews: native('Reviews'),
  reviewComments: native('Review comments'),
  languages: native('Languages'),
  contributionCalendar: native('Calendar'),
  commitVerification: native('Verification'),
};

export function testManifest(over: Partial<ProviderManifest> = {}): ProviderManifest {
  return {
    id: TEST_PROVIDER_ID,
    displayName: 'Fake Provider',
    contractVersion: '^1.0.0',
    adapterVersion: '0.0.1',
    instanceKinds: ['cloud'],
    defaultBaseUrl: 'https://api.example.com',
    apiVersions: { pinned: '2026-01-01' },
    branding: { iconSvg: '<svg/>', color: '#000000', docsUrl: 'https://docs.example.com' },
    authMethods: [
      {
        id: 'pat',
        kind: 'token',
        tokenLabel: 'Personal token',
        expiry: 'optional',
        requiredScopes: ['read'],
        createUrl: 'https://example.com/settings/tokens',
        access: 'read_only',
        coverage: 'all_accessible',
      },
    ],
    staticCapabilities: TEST_CAPABILITIES,
    allowedRoutes: [],
    rateBuckets: [{ bucket: 'core', capacity: 100, windowMs: 3_600_000, keyedBy: 'user', accounting: 'headers' }],
    stability: {},
    ...over,
  };
}

/** Routes covering every category, used by the guard tests. */
export const GUARD_ROUTES: AllowedRoute[] = [
  { category: 'read', method: 'GET', pathPattern: '/user' },
  { category: 'read', method: 'HEAD', pathPattern: '/user' },
  { category: 'read', method: 'GET', pathPattern: '/repos/{owner}/{repo}' },
  {
    category: 'read',
    method: 'GET',
    pathPattern: '/user/repos',
    query: {
      per_page: { pattern: '\\d{1,3}' },
      page: { pattern: '\\d+' },
      visibility: { pattern: 'all|public', required: true },
    },
  },
  {
    category: 'read',
    method: 'GET',
    pathPattern: '/repos/{owner}/{repo}/commits',
    query: { author: { pattern: '[A-Za-z0-9-]+', repeatable: true }, per_page: { pattern: '\\d{1,3}' } },
  },
  { category: 'read', method: 'GET', pathPattern: '/files/v{version}.json' },
  { category: 'graphql_read', method: 'POST', pathPattern: '/graphql', persistedQueryIds: ['Viewer', 'Danger'] },
  { category: 'token', method: 'POST', pathPattern: '/oauth/access_token', origin: 'auth' },
  { category: 'token', method: 'POST', pathPattern: '/device/code', query: { client_id: { pattern: '[a-z0-9]+' } } },
  { category: 'revoke', method: 'DELETE', pathPattern: '/applications/{client}/grant' },
];

export const VIEWER_DOC = 'query Viewer { viewer { login } }';
export const DANGER_DOC = 'mutation Danger { deleteEverything { ok } }';
export const GUARD_DOCS: Readonly<Record<string, string>> = { Viewer: VIEWER_DOC, Danger: DANGER_DOC };
