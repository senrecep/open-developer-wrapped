// GitHub Enterprise Server: base URL normalization, the per-instance manifest and version gating.
// REST lives under `<root>/api/v3`, GraphQL at `<root>/api/graphql`, OAuth at `<root>/login/...` (all one host).
import { GRAPHQL_DOCUMENTS_GHES } from './graphql.js';
import type { GithubInstance } from './instance.js';
import { AUTH_METHOD, AUTH_ORIGIN, DEFAULT_BASE_URL, githubManifest } from './manifest.js';
import type { AllowedRoute, ProviderManifest } from './sdk-seam.js';

export const GHES_REST_PREFIX = '/api/v3';
export const GHES_GRAPHQL_PATH = '/api/graphql';

/** Oldest supported GitHub Enterprise Server release (feature releases are `3.<minor>`). */
export const MIN_GHES_VERSION = { major: 3, minor: 9 } as const;
export const GHES_VERSION_TOO_OLD_DETAIL = `GitHub Enterprise Server ${MIN_GHES_VERSION.major}.${MIN_GHES_VERSION.minor} or newer is required`;

/** Response header carrying the release on GHES (fallback when `/api/v3/meta` has no `installed_version`). */
export const GHES_VERSION_HEADER = 'x-github-enterprise-version';

const API_SUFFIXES = [GHES_REST_PREFIX, GHES_GRAPHQL_PATH] as const;

function invalid(reason: string): TypeError {
  return new TypeError(`invalid GitHub Enterprise Server base URL: ${reason}`);
}

/**
 * The instance root (`https://host[:port]`) of a GitHub Enterprise Server base URL. Accepts the root itself or the
 * root plus `/api/v3` or `/api/graphql` (an optional trailing slash). Throws TypeError for anything else: an empty
 * value, a non-https scheme, userinfo, a query or fragment, or any other path (GHES serves its API at the host root).
 */
export function normalizeGhesBaseUrl(raw: string): string {
  if (typeof raw !== 'string') throw invalid('not a string');
  const value = raw.trim();
  if (value.length === 0) throw invalid('empty');
  // URL drops a bare `?` or `#`; reject them before parsing.
  if (value.includes('?') || value.includes('#')) throw invalid('query and fragment are not allowed');
  const u = URL.parse(value);
  if (u === null) throw invalid('not a URL');
  if (u.protocol !== 'https:') throw invalid('https is required');
  if (u.username !== '' || u.password !== '') throw invalid('credentials in the URL are not allowed');
  if (u.hostname === '') throw invalid('missing host');
  let path = u.pathname.replace(/\/+$/, '');
  for (const suffix of API_SUFFIXES) {
    if (path === suffix) {
      path = '';
      break;
    }
  }
  if (path !== '') throw invalid('a path is not allowed (use the instance root)');
  return u.origin;
}

/** True when a normalized root is github.com itself (served by the cloud factory). */
export function isGithubDotCom(root: string): boolean {
  return root === DEFAULT_BASE_URL || root === AUTH_ORIGIN;
}

function ghesRoute(r: AllowedRoute): AllowedRoute {
  switch (r.category) {
    case 'read':
    case 'revoke':
      // REST reads and the revoke route are API routes: same rules under `/api/v3`.
      return { ...r, pathPattern: GHES_REST_PREFIX + r.pathPattern };
    case 'graphql_read':
      return { ...r, pathPattern: GHES_GRAPHQL_PATH, persistedQueryIds: [...r.persistedQueryIds] };
    default:
      // Token routes (`/login/device/code`, `/login/oauth/access_token`) stay on the auth origin, the instance root.
      return { ...r };
  }
}

/** The GitHub manifest for one GitHub Enterprise Server instance (`instanceRoot` as from normalizeGhesBaseUrl). */
export function buildGhesManifest(instanceRoot: string): ProviderManifest {
  const root = normalizeGhesBaseUrl(instanceRoot);
  if (isGithubDotCom(root)) throw invalid('github.com is not a GitHub Enterprise Server instance');
  const base = structuredClone(githubManifest);
  const routes: AllowedRoute[] = [];
  for (const r of base.allowedRoutes) {
    routes.push(ghesRoute(r));
    // GHES only: the release probe next to the rate-limit route.
    if (r.category === 'read' && r.pathPattern === '/rate_limit') {
      routes.push({ category: 'read', method: 'GET', pathPattern: `${GHES_REST_PREFIX}/meta` });
    }
  }
  const createUrl: Record<string, string> = {
    [AUTH_METHOD.fineGrained]: `${root}/settings/personal-access-tokens/new`,
    [AUTH_METHOD.classic]: `${root}/settings/tokens/new`,
  };
  return {
    ...base,
    instanceKinds: ['self_managed'],
    defaultBaseUrl: root,
    authOrigin: root,
    authMethods: base.authMethods.map((m) => {
      const url = createUrl[m.id];
      return m.kind === 'token' && url !== undefined ? { ...m, createUrl: url } : m;
    }),
    allowedRoutes: routes,
  };
}

/** Everything the adapter needs to talk to one GHES instance. */
export function ghesInstance(instanceRoot: string): GithubInstance {
  const root = normalizeGhesBaseUrl(instanceRoot);
  return {
    kind: 'ghes',
    manifest: buildGhesManifest(root),
    layout: { restPrefix: GHES_REST_PREFIX, graphqlPath: GHES_GRAPHQL_PATH, documents: GRAPHQL_DOCUMENTS_GHES },
    authOrigin: root,
    noreplyDomain: `users.noreply.${new URL(root).hostname}`,
  };
}

export interface GhesVersion {
  major: number;
  minor: number;
  patch?: number;
}

/** `3.22.0` -> { major: 3, minor: 22, patch: 0 }; null for anything without a leading `major.minor`. */
export function parseGhesVersion(raw: string | undefined | null): GhesVersion | null {
  if (typeof raw !== 'string') return null;
  const m = /^\s*v?(\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?/.exec(raw);
  if (m === null) return null;
  const v: GhesVersion = { major: Number(m[1]), minor: Number(m[2]) };
  if (m[3] !== undefined) v.patch = Number(m[3]);
  return v;
}

/** True when `v` is at least MIN_GHES_VERSION (compared numerically: 3.10 is newer than 3.9). */
export function meetsMinimumGhesVersion(v: GhesVersion): boolean {
  if (v.major !== MIN_GHES_VERSION.major) return v.major > MIN_GHES_VERSION.major;
  return v.minor >= MIN_GHES_VERSION.minor;
}
