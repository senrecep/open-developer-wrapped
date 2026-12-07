// End to end through the server for the first provider package: connect with a fine-grained token over the HTTP API,
// let the real sync engine run the initial sync against fixture-backed provider HTTP, then read coverage back over
// the API. Also proves the run stayed read-only and never put the token anywhere but the authorization header.
import { AUTH_METHOD, githubProvider } from '@odw/provider-github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOGIN, REACHABLE_REPO, UNREACHABLE_REPO, loadExchanges, syntheticToken } from './fixtures/index.js';
import { createE2eHarness, type CapturedRequest, type E2eHarness } from './harness.js';

const PROVIDER_ID = githubProvider.manifest.id;
const GRAPHQL_DOCUMENTS: Readonly<Record<string, string>> = githubProvider.graphqlDocuments ?? {};

interface ConnectionView {
  id: string;
  provider: string;
  login: string;
  authMethodId: string;
  lastRun: { outcome: string | null; finishedAt: string | null; jobCounts: Record<string, number> } | null;
  activeRun: unknown;
}

interface CoverageView {
  reachableCount: number;
  unreachable: Array<{ fullName: string; reason: string; source: string }>;
}

describe('initial sync through the server with fixture-backed provider HTTP', () => {
  const token = syntheticToken();
  let h: E2eHarness;
  let cookie: string;
  let connection: ConnectionView;
  let requests: CapturedRequest[];

  beforeAll(async () => {
    h = await createE2eHarness({ providerId: PROVIDER_ID, exchanges: loadExchanges(), graphqlDocuments: GRAPHQL_DOCUMENTS });
    cookie = await h.signIn();
    const res = await h.post('/api/connections/token', { provider: PROVIDER_ID, authMethodId: AUTH_METHOD.fineGrained, token, resourceOwner: LOGIN }, cookie);
    const body = (await res.json()) as { connection?: ConnectionView; error?: unknown };
    if (res.status !== 201 || body.connection === undefined) throw new Error(`connect failed: ${res.status} ${JSON.stringify(body)}`);
    connection = body.connection;
    await h.engine.settled();
    requests = await h.requests();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('connects the token as the synthetic account', () => {
    expect(connection).toMatchObject({ provider: PROVIDER_ID, login: LOGIN, authMethodId: AUTH_METHOD.fineGrained });
  });

  it('answers every provider request from a fixture', () => {
    expect(h.unmatched).toEqual([]);
  });

  // §12.7: a known repository answering NotFound is repository state, not a failed item: it is marked lost, raises
  // `access_lost` ("Repo no longer accessible. Data kept.") and shows as unreachable coverage, while its commit job
  // and the run itself finish clean. The fixture holds exactly one such repository, so the run must end `ok` with
  // every job succeeded and that one issue.
  it("finishes the initial run 'ok' and reports the repository that no longer resolves as access_lost", async () => {
    const res = await h.get('/api/connections', cookie);
    expect(res.status).toBe(200);
    const { connections } = (await res.json()) as { connections: ConnectionView[] };
    const view = connections.find((c) => c.id === connection.id);
    expect(view?.activeRun).toBeNull();
    expect(view?.lastRun?.finishedAt).not.toBeNull();
    // Codes, streams and repository names only, never values.
    const sync = h.engine.view({ connectionId: connection.id });
    const failed = sync.jobs
      .filter((j) => j.state !== 'succeeded')
      .map((j) => ({ type: j.type, state: j.state, repo: j.repoFullName, error: j.lastErrorCode }));
    const issues = sync.issues.map((i) => ({ stream: i.stream, code: i.code, repo: i.repoFullName }));
    const diagnosis = JSON.stringify({ failed, issues });
    expect(failed, diagnosis).toEqual([]);
    expect(issues, diagnosis).toEqual([{ stream: 'repository', code: 'access_lost', repo: UNREACHABLE_REPO }]);
    expect(sync.jobs.filter((j) => j.state === 'succeeded').length, diagnosis).toBeGreaterThan(0);
    expect(view?.lastRun?.outcome, diagnosis).toBe('ok');
  });

  it('reports the repository that no longer resolves as unreachable and the other one as reachable', async () => {
    const res = await h.get(`/api/connections/${connection.id}/coverage`, cookie);
    expect(res.status).toBe(200);
    const coverage = (await res.json()) as CoverageView;
    expect(coverage.unreachable.map(({ fullName, reason }) => ({ fullName, reason }))).toEqual([
      { fullName: UNREACHABLE_REPO, reason: 'not_found_or_no_access' },
    ]);
    expect(coverage.unreachable.some((u) => u.fullName === REACHABLE_REPO)).toBe(false);
    expect(coverage.reachableCount).toBe(1);
  });

  // §3.9 reviews given: the pull request someone else opened comes from the viewer's review contributions; its row is
  // kept with the viewer's own review only, and its commit list is never requested.
  it("stores a pull request the viewer reviewed with the viewer's review only, without reading its commits", () => {
    const rows = h.handle.sqlite
      .prepare(
        `SELECT p.number, p.author_login AS author, json_extract(p.source_json, '$.stream') AS stream, r.reviewer_login AS reviewer
         FROM pull_request p LEFT JOIN review r ON r.canonical_pull_request_id = p.canonical_pull_request_id ORDER BY p.number, r.reviewer_login`,
      )
      .all();
    expect(rows).toEqual([
      { number: 1, author: LOGIN, stream: 'prs', reviewer: 'octocat-2' },
      { number: 2, author: 'octocat-2', stream: 'reviewed_prs', reviewer: LOGIN },
    ]);
    const paths = requests.map((r) => new URL(r.url).pathname);
    expect(paths).toContain('/repos/octocat-example/hello-example/pulls/2/reviews');
    expect(paths).not.toContain('/repos/octocat-example/hello-example/pulls/2/commits');
  });

  it('only reads: every request is a GET or a known GraphQL query, and no body carries a mutation', () => {
    expect(requests.length).toBeGreaterThan(0);
    const known = new Set(Object.values(GRAPHQL_DOCUMENTS));
    for (const r of requests) {
      if (r.method === 'GET') continue;
      expect(`${r.method} ${new URL(r.url).pathname}`).toBe('POST /graphql');
      const body = JSON.parse(r.bodyText ?? '{}') as { query?: unknown };
      expect(typeof body.query).toBe('string');
      expect(known.has(body.query as string)).toBe(true);
      expect(r.bodyText).not.toMatch(/\bmutation\b/i);
    }
    expect(requests.some((r) => r.method === 'POST')).toBe(true);
  });

  it('sends the token only in the authorization header: never in a URL, a body or a log line', () => {
    expect(requests.some((r) => r.authorization?.includes(token) === true)).toBe(true);
    for (const r of requests) {
      expect(r.url.includes(token)).toBe(false);
      expect(r.bodyText?.includes(token) ?? false).toBe(false);
    }
    expect(h.logs.length).toBeGreaterThan(0);
    const leaking = h.logs.filter((line) => line.includes(token));
    expect(leaking).toEqual([]);
  });
});
