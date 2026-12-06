// The GitHub Enterprise Server variant of the initial-sync fixture: the same synthetic account and exchanges, served by
// an instance at a documentation host. REST moves under `<root>/api/v3`, GraphQL to `<root>/api/graphql`, web URLs to
// the instance root, and commit nodes carry `changedFiles` (the GHES name of github.com's `changedFilesIfAvailable`).
// Plus the two GHES-only discovery endpoints: `/api/v3/meta` (the release) and `/api/v3/rate_limit`, which answers 404
// when the instance has rate limiting disabled.
import { readFileSync } from 'node:fs';
import type { FixtureExchange } from '@odw/provider-sdk/testkit';
import { http, HttpResponse, type RequestHandler } from 'msw';

/** The synthetic GitHub Enterprise Server instance root (what ODW_GITHUB_BASE_URL holds). */
export const GHES_ROOT = 'https://ghe.example.com';
/** The release the instance reports (newer than the adapter's minimum). */
export const GHES_INSTALLED_VERSION = '3.14.2';

const CLOUD_API = 'https://api.github.com';
const CLOUD_WEB = 'https://github.com';

/** Rewrites one github.com exchange to the instance at `root`. */
function toGhes(ex: FixtureExchange, root: string): FixtureExchange {
  const text = JSON.stringify(ex)
    .replaceAll(`${CLOUD_API}/graphql`, `${root}/api/graphql`)
    .replaceAll(CLOUD_API, `${root}/api/v3`)
    .replaceAll(`${CLOUD_WEB}/`, `${root}/`)
    .replaceAll('"changedFilesIfAvailable"', '"changedFiles"');
  return JSON.parse(text) as FixtureExchange;
}

/**
 * The initial-sync exchanges as a GitHub Enterprise Server instance at `root` answers them. Read from the same file as
 * index.ts's `loadExchanges`, directly: index.ts re-exports this module, and importing it back would be a cycle (R9).
 */
export function loadGhesExchanges(root: string = GHES_ROOT): FixtureExchange[] {
  const file = JSON.parse(readFileSync(new URL('./initial-sync.json', import.meta.url), 'utf8')) as { exchanges: FixtureExchange[] };
  return file.exchanges.map((ex) => toGhes(ex, root));
}

/** What the GHES discovery handlers saw. */
export interface GhesProbeLog {
  meta: number;
  rateLimit: number;
}

/**
 * `GET /api/v3/meta` with `installed_version`, and `GET /api/v3/rate_limit` answering 404 (rate limiting disabled).
 * Both are asked once per adapter, so they answer every time.
 */
export function ghesDiscoveryHandlers(root: string = GHES_ROOT): { handlers: RequestHandler[]; log: GhesProbeLog } {
  const log: GhesProbeLog = { meta: 0, rateLimit: 0 };
  const handlers = [
    http.get(`${root}/api/v3/meta`, () => {
      log.meta += 1;
      return HttpResponse.json(
        { verifiable_password_authentication: false, installed_version: GHES_INSTALLED_VERSION },
        { headers: { 'x-github-enterprise-version': GHES_INSTALLED_VERSION } },
      );
    }),
    http.get(`${root}/api/v3/rate_limit`, () => {
      log.rateLimit += 1;
      return HttpResponse.json({ message: 'Not Found', documentation_url: `${root}/docs` }, { status: 404 });
    }),
  ];
  return { handlers, log };
}
