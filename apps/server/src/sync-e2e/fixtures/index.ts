// Synthetic provider data for the server sync end-to-end test: one fine-grained token connection whose initial run
// reads a small account (two repositories, one of which no longer resolves: GraphQL NOT_FOUND). Every value is
// invented: documentation domains, octocat-style logins, and a token assembled at runtime so no token-shaped string
// is stored in the repository.
import { readFileSync } from 'node:fs';
import type { FixtureExchange } from '@odw/provider-sdk/testkit';

/** Login of the synthetic account the token belongs to. */
export const LOGIN = 'octocat-example';
/** The repository the membership listing names but that resolves to NOT_FOUND when read. */
export const UNREACHABLE_REPO = 'octocat-example/vanished-tools';
/** The repository the run reads in full. */
export const REACHABLE_REPO = 'octocat-example/hello-example';

/** A fine-grained-PAT-shaped synthetic token. Built at runtime, so no scanner ever sees a token in the source. */
export function syntheticToken(): string {
  return ['github', 'pat', `e2e${'0'.repeat(20)}Synthetic${'1'.repeat(8)}`].join('_');
}

interface FixtureFile {
  description: string;
  exchanges: FixtureExchange[];
}

/** The recorded-shape exchanges for the initial run (validation included). */
export function loadExchanges(): FixtureExchange[] {
  const file = JSON.parse(readFileSync(new URL('./initial-sync.json', import.meta.url), 'utf8')) as FixtureFile;
  return file.exchanges;
}

// ---------- provider ids, the synthetic Bitbucket account, the GitLab world and the GHES variant ----------
// Tests outside fixtures/ name providers only through these constants (rule R12: provider literals stay in fixtures).

export const PROVIDER_IDS = { github: 'github', bitbucket: 'bitbucket', gitlab: 'gitlab' } as const;
export const METHOD_IDS = {
  githubFineGrained: 'fine_grained_pat',
  bitbucketApiToken: 'bitbucket_api_token',
  bitbucketOauth: 'bitbucket_oauth',
  gitlabPat: 'gitlab_pat',
  gitlabOauth: 'gitlab_oauth',
} as const;

export {
  BB_API,
  BB_SITE,
  bbSha,
  bitbucketWorld,
  topoWalk,
  type BbCall,
  type BbUserJson,
  type BbWorld,
  type BbWorldCommit,
  type BbWorldPullRequest,
  type BbWorldRepo,
  type BbWorldServer,
  type BbWorldWorkspace,
} from './bitbucket-world.js';
export * from './bitbucket-accounts.js';
export * from './gitlab-world.js';
export { GHES_INSTALLED_VERSION, GHES_ROOT, ghesDiscoveryHandlers, loadGhesExchanges, type GhesProbeLog } from './ghes.js';
