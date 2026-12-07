// GitHub Enterprise Server end to end through the server: the provider id's client config carries a self-managed base
// URL (as ODW_GITHUB_BASE_URL does through bootstrap), the registry builds the GHES factory from it, a fine-grained
// token connects, and the real sync engine runs the initial sync. Proves the instance layout (REST under /api/v3,
// GraphQL at /api/graphql, all on the instance host), the release probe (/api/v3/meta) and that a 404 from
// /api/v3/rate_limit (rate limiting disabled) is tolerated, with no request leaving for github.com.
import { AUTH_METHOD, createGithubProvider } from '@odw/provider-github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GHES_ROOT,
  LOGIN,
  REACHABLE_REPO,
  UNREACHABLE_REPO,
  ghesDiscoveryHandlers,
  loadGhesExchanges,
  syntheticToken,
  type GhesProbeLog,
} from './fixtures/index.js';
import { createE2eHarness, type CapturedRequest, type E2eConnectionView, type E2eHarness } from './harness.js';

const ghes = createGithubProvider({ baseUrl: GHES_ROOT });
const PROVIDER_ID = ghes.manifest.id;
const GRAPHQL_DOCUMENTS: Readonly<Record<string, string>> = ghes.graphqlDocuments ?? {};

describe('GitHub Enterprise Server initial sync through the server', () => {
  const token = syntheticToken();
  let h: E2eHarness;
  let cookie: string;
  let connection: E2eConnectionView;
  let requests: CapturedRequest[];
  let probes: GhesProbeLog;

  beforeAll(async () => {
    const discovery = ghesDiscoveryHandlers();
    probes = discovery.log;
    h = await createE2eHarness({
      providers: [{ providerId: PROVIDER_ID, exchanges: loadGhesExchanges(), graphqlDocuments: GRAPHQL_DOCUMENTS }],
      clients: { [PROVIDER_ID]: { baseUrl: GHES_ROOT } },
      handlers: discovery.handlers,
    });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_ID, authMethodId: AUTH_METHOD.fineGrained, token, resourceOwner: LOGIN });
    await h.engine.settled();
    requests = await h.requests();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('builds the instance factory from the configured base URL', () => {
    expect(ghes.manifest.defaultBaseUrl).toBe(GHES_ROOT);
    expect(ghes.manifest.instanceKinds).toEqual(['self_managed']);
    // The GHES document set: the github.com-only field name is gone.
    expect(Object.values(GRAPHQL_DOCUMENTS).some((d) => d.includes('changedFilesIfAvailable'))).toBe(false);
  });

  it('connects the token as the synthetic account on the instance', () => {
    expect(connection).toMatchObject({ provider: PROVIDER_ID, login: LOGIN, authMethodId: AUTH_METHOD.fineGrained });
    const row = h.handle.sqlite.prepare('SELECT instance_base_url AS base FROM provider_connection WHERE id = ?').get(connection.id) as
      | { base: string }
      | undefined;
    expect(row?.base).toBe(GHES_ROOT);
  });

  it('answers every provider request from a fixture or a discovery handler', () => {
    expect(h.unmatched).toEqual([]);
  });

  it('sends every request to the instance host: REST under /api/v3, GraphQL at /api/graphql', () => {
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      const u = new URL(r.url);
      expect(u.origin).toBe(GHES_ROOT);
      if (r.method === 'POST') expect(u.pathname).toBe('/api/graphql');
      else expect(u.pathname.startsWith('/api/v3/')).toBe(true);
    }
    const paths = requests.map((r) => new URL(r.url).pathname);
    expect(paths).toContain('/api/v3/user');
    expect(paths).toContain('/api/graphql');
    expect(paths).not.toContain('/graphql');
  });

  it('probes the release and tolerates the rate-limit 404', () => {
    expect(probes.meta).toBeGreaterThan(0);
    expect(probes.rateLimit).toBeGreaterThan(0);
    const paths = requests.map((r) => new URL(r.url).pathname);
    expect(paths).toContain('/api/v3/meta');
    expect(paths).toContain('/api/v3/rate_limit');
  });

  it("finishes the initial run 'ok' with only the vanished repository reported", async () => {
    const res = await h.get('/api/connections', cookie);
    expect(res.status).toBe(200);
    const { connections } = (await res.json()) as { connections: E2eConnectionView[] };
    const view = connections.find((c) => c.id === connection.id);
    const sync = h.engine.view({ connectionId: connection.id });
    const failed = sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state, error: j.lastErrorCode }));
    const issues = sync.issues.map((i) => ({ stream: i.stream, code: i.code, repo: i.repoFullName }));
    const diagnosis = JSON.stringify({ failed, issues });
    expect(failed, diagnosis).toEqual([]);
    expect(issues, diagnosis).toEqual([{ stream: 'repository', code: 'access_lost', repo: UNREACHABLE_REPO }]);
    expect(view?.lastRun?.outcome, diagnosis).toBe('ok');
  });

  it('stores the repositories, commits and pull requests read from the instance', () => {
    const repos = h.handle.sqlite.prepare('SELECT full_name AS name FROM repository ORDER BY full_name').all() as Array<{ name: string }>;
    expect(repos.map((r) => r.name)).toContain(REACHABLE_REPO);
    const commits = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM commit_observation').get() as { n: number };
    expect(commits.n).toBeGreaterThan(0);
    const prs = h.handle.sqlite.prepare('SELECT number FROM pull_request ORDER BY number').all() as Array<{ number: number }>;
    expect(prs.map((p) => p.number)).toEqual([1, 2]);
  });

  it('only reads: every request is a GET or a known GHES GraphQL query', () => {
    const known = new Set(Object.values(GRAPHQL_DOCUMENTS));
    for (const r of requests) {
      if (r.method === 'GET') continue;
      expect(r.method).toBe('POST');
      const body = JSON.parse(r.bodyText ?? '{}') as { query?: unknown };
      expect(known.has(body.query as string)).toBe(true);
      expect(r.bodyText).not.toMatch(/\bmutation\b/i);
    }
  });

  it('sends the token only in the authorization header: never in a URL, a body or a log line', () => {
    expect(requests.some((r) => r.authorization?.includes(token) === true)).toBe(true);
    for (const r of requests) {
      expect(r.url.includes(token)).toBe(false);
      expect(r.bodyText?.includes(token) ?? false).toBe(false);
    }
    expect(h.logs.filter((line) => line.includes(token))).toEqual([]);
  });
});
