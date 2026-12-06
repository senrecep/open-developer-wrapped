// GitLab end to end through the server, for both editions of a self-managed instance: the provider id's client config
// carries the instance root (as ODW_GITLAB_BASE_URL does through bootstrap), a personal access token connects over the
// HTTP API and the real sync engine runs the initial sync against a programmatic GitLab v4 world. Pages are capped at
// two items, so every list is walked through GitLab's pagination headers.
//
// Proves, with no change to the core: every request passes the manifest's route guard and only reads; commit lists
// never carry `since`/`until`; projects, branches and commits are stored; the viewer's addresses (primary, commit,
// confirmed secondary, instance noreply) are suggested for review while an unconfirmed one is not, and once confirmed
// they attribute the viewer's commits, never someone else's; authored merge requests are counted; the merge request
// the viewer reviewed is stored with an approved review and inline and general comments (on CE the approval date
// comes from the system note); a member project that answers 404 becomes an unreachable coverage item; the token
// never reaches a URL, a log line or the database; CE reports reviews as partial.
import { assertRequestAllowed, type AllowedRouteCategory, type ProviderManifest } from '@odw/provider-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadProviderRegistry } from '../providers.js';
import {
  GL_ALIAS_EMAIL,
  GL_ALPHA_FULL,
  GL_APPROVED_AT,
  GL_BETA_FULL,
  GL_COMMIT_EMAIL,
  GL_GONE_FULL,
  GL_NOREPLY_EMAIL,
  GL_OTHER,
  GL_OTHER_EMAIL,
  GL_PRIMARY_EMAIL,
  GL_PROJECT_ALPHA,
  GL_PROJECT_BETA,
  GL_PROJECT_GONE,
  GL_ROOT,
  GL_UNCONFIRMED_EMAIL,
  GL_VIEWER,
  GL_VIEWER_COMMITS,
  METHOD_IDS,
  PROVIDER_IDS,
  gitlabPersonaWorld,
  gitlabSyntheticPat,
  gitlabWorld,
  glSha,
  type GlEdition,
  type GlWorldServer,
} from './fixtures/index.js';
import { createE2eHarness, type CapturedRequest, type E2eConnectionView, type E2eHarness } from './harness.js';

const PROVIDER_ID = PROVIDER_IDS.gitlab;
const CLIENTS = { [PROVIDER_ID]: { baseUrl: GL_ROOT } };
const PAGE_CAP = 2;

interface CapabilityView {
  states?: Record<string, { support?: string }>;
  semantics?: { languageMeasure?: string };
}

/** The capability states as the connections API reports them (the view nests them or not, depending on the shape). */
function capabilityStates(view: E2eConnectionView | undefined): Record<string, { support?: string }> {
  const caps = view?.capabilities as CapabilityView | Record<string, { support?: string }> | null | undefined;
  if (caps === null || caps === undefined) return {};
  if ('states' in caps && typeof caps.states === 'object' && caps.states !== null) return caps.states as Record<string, { support?: string }>;
  return caps as Record<string, { support?: string }>;
}

describe.each<{ edition: GlEdition }>([{ edition: 'ee' }, { edition: 'ce' }])('GitLab $edition initial sync through the server', ({ edition }) => {
  const token = gitlabSyntheticPat(`e2e${edition}`);
  let manifest: ProviderManifest;
  let world: GlWorldServer;
  let h: E2eHarness;
  let cookie: string;
  let connection: E2eConnectionView;
  let requests: CapturedRequest[];

  beforeAll(async () => {
    const registry = await loadProviderRegistry({ ids: [PROVIDER_ID], clients: CLIENTS });
    const factory = registry.get(PROVIDER_ID);
    if (factory === undefined) throw new Error('the GitLab factory is not registered');
    manifest = factory.manifest;
    world = gitlabWorld(gitlabPersonaWorld(edition, { pageCap: PAGE_CAP }), { pats: [token] });
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_ID }], clients: CLIENTS, handlers: [world.handler] });
    cookie = await h.signIn();
    connection = await h.connect(cookie, { provider: PROVIDER_ID, authMethodId: METHOD_IDS.gitlabPat, token });
    await h.engine.settled();
    requests = await h.requests();
  });

  afterAll(async () => {
    await h?.close();
  });

  it('connects the token as the viewer on the configured instance', () => {
    expect(connection).toMatchObject({ provider: PROVIDER_ID, login: GL_VIEWER.username, authMethodId: METHOD_IDS.gitlabPat });
    const row = h.handle.sqlite.prepare('SELECT instance_base_url AS base FROM provider_connection WHERE id = ?').get(connection.id) as { base: string } | undefined;
    expect(row?.base).toBe(GL_ROOT);
    expect(manifest.defaultBaseUrl).toBe(GL_ROOT);
  });

  it('answers every request from the world, authenticated, with no rule broken', () => {
    expect(h.unmatched).toEqual([]);
    expect(world.violations).toEqual([]);
    expect(world.calls.length).toBeGreaterThan(0);
    for (const c of world.calls) {
      expect(c.auth, `${c.method} ${c.path}`).not.toBe('none');
      expect([401, 405], `${c.method} ${c.path}`).not.toContain(c.status);
    }
    // The only non-2xx answers: the vanished project's routes.
    const failed = world.calls.filter((c) => c.status >= 300).map((c) => c.path);
    for (const p of failed) expect(p.startsWith(`/api/v4/projects/${GL_PROJECT_GONE.id}/`), p).toBe(true);
  });

  it("passes every request through the manifest's route guard, all GETs on the instance's API", () => {
    const categories = [...new Set(manifest.allowedRoutes.map((r) => r.category))] as AllowedRouteCategory[];
    const policy = { manifest, baseUrl: new URL(GL_ROOT), categories };
    expect(requests.length).toBe(world.calls.length);
    for (const r of requests) {
      const url = new URL(r.url);
      expect(r.method).toBe('GET');
      expect(url.origin).toBe(GL_ROOT);
      expect(url.pathname.startsWith('/api/v4/')).toBe(true);
      expect(() => assertRequestAllowed(policy, { method: 'GET', url, headers: {} }), r.url).not.toThrow();
    }
  });

  it('follows the pagination headers: later pages of offset and keyset lists are read', () => {
    const paged = world.calls.filter((c) => c.query.some(([k, v]) => k === 'page' && Number(v) > 1));
    expect(paged.length).toBeGreaterThan(0);
    const keyset = world.calls.filter((c) => c.path === '/api/v4/projects' && c.query.some(([k]) => k === 'id_after'));
    expect(keyset.length).toBeGreaterThan(0);
  });

  it('lists commits per branch without since or until', () => {
    const lists = world.calls.filter((c) => /^\/api\/v4\/projects\/\d+\/repository\/commits$/.test(c.path));
    expect(lists.length).toBeGreaterThan(0);
    for (const l of lists) {
      const keys = l.query.map(([k]) => k);
      expect(keys).not.toContain('since');
      expect(keys).not.toContain('until');
      expect(keys).toContain('ref_name');
    }
    const refs = new Set(lists.map((l) => l.query.find(([k]) => k === 'ref_name')?.[1]));
    expect(refs).toEqual(new Set(['main', 'feature/login']));
  });

  it("finishes the initial run 'ok', reporting only the vanished project and the missing calendar", async () => {
    const sync = h.engine.view({ connectionId: connection.id });
    const failed = sync.jobs.filter((j) => j.state !== 'succeeded').map((j) => ({ type: j.type, state: j.state, error: j.lastErrorCode }));
    const issues = sync.issues.map((i) => ({ stream: i.stream, code: i.code, repo: i.repoFullName }));
    const diagnosis = JSON.stringify({ failed, issues });
    expect(failed, diagnosis).toEqual([]);
    // GitLab's activity calendar is not in the REST API: reported, not failed.
    expect(issues, diagnosis).toEqual(
      expect.arrayContaining([
        { stream: 'repository', code: 'access_lost', repo: GL_GONE_FULL },
        { stream: 'calendar', code: 'calendar_unavailable', repo: null },
      ]),
    );
    expect(issues.filter((i) => i.code !== 'calendar_unavailable'), diagnosis).toEqual([{ stream: 'repository', code: 'access_lost', repo: GL_GONE_FULL }]);
    const { connections } = (await (await h.get('/api/connections', cookie)).json()) as { connections: E2eConnectionView[] };
    const view = connections.find((c) => c.id === connection.id);
    expect(view?.activeRun).toBeNull();
    expect(view?.lastRun?.outcome, diagnosis).toBe('ok');
  });

  it('stores every member project, the vanished one as lost, with the branches of the readable ones walked', () => {
    const repos = h.handle.sqlite
      .prepare('SELECT full_name AS name, default_branch AS branch, access_state AS access FROM repository ORDER BY full_name')
      .all() as Array<{ name: string; branch: string; access: string }>;
    expect(repos).toEqual([
      { name: GL_ALPHA_FULL, branch: 'main', access: 'accessible' },
      { name: GL_BETA_FULL, branch: 'main', access: 'accessible' },
      { name: GL_GONE_FULL, branch: 'main', access: 'lost' },
    ]);
    const branchLists = world.calls.filter((c) => /\/repository\/branches$/.test(c.path) && c.status === 200).map((c) => c.path);
    expect(new Set(branchLists)).toEqual(new Set([`/api/v4/projects/${GL_PROJECT_ALPHA.id}/repository/branches`, `/api/v4/projects/${GL_PROJECT_BETA.id}/repository/branches`]));
  });

  it("stores the viewer's commits of every branch once; someone else's and an unconfirmed address's are not kept", () => {
    const observed = (h.handle.sqlite.prepare('SELECT DISTINCT sha FROM commit_observation ORDER BY sha').all() as Array<{ sha: string }>).map((r) => r.sha);
    expect(observed).toEqual(GL_VIEWER_COMMITS.map(glSha).sort());
    const canonical = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM canonical_commit').get() as { n: number };
    expect(canonical.n).toBe(GL_VIEWER_COMMITS.length);
  });

  it("suggests the viewer's addresses (confirmed secondary and instance noreply included, the unconfirmed one not); confirming them attributes the viewer's commits", async () => {
    const before = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM commit_attribution').get() as { n: number };
    expect(before.n).toBe(0);
    const listed = (await (await h.get('/api/identity/aliases', cookie)).json()) as { aliases: Array<{ kind: string; value: string; status: string }> };
    const suggested = listed.aliases.filter((a) => a.kind === 'email' && a.status === 'suggested').map((a) => a.value).sort();
    expect(suggested).toEqual([GL_ALIAS_EMAIL, GL_COMMIT_EMAIL, GL_NOREPLY_EMAIL, GL_PRIMARY_EMAIL].sort());
    expect(listed.aliases.some((a) => a.value === GL_UNCONFIRMED_EMAIL || a.value === GL_OTHER_EMAIL)).toBe(false);
    const res = await h.post('/api/identity/aliases/confirm-all', {}, cookie);
    expect(res.status).toBe(200);
    const attributed = h.handle.sqlite.prepare('SELECT sha, attribution_path AS path FROM commit_attribution ORDER BY sha').all() as Array<{ sha: string; path: string }>;
    expect(attributed.map((r) => r.sha)).toEqual(GL_VIEWER_COMMITS.map(glSha).sort());
    // GitLab commit lists carry no author account id: every match is by address.
    expect(new Set(attributed.map((r) => r.path))).toEqual(new Set(['email']));
    const notMine = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM commit_attribution WHERE sha IN (?, ?)').get(glSha(3), glSha(10)) as { n: number };
    expect(notMine.n).toBe(0);
  });

  it('stores the authored merge requests (merged and open) and the one the viewer reviewed', () => {
    const prs = h.handle.sqlite
      .prepare('SELECT number, state, author_login AS author, merged_at IS NOT NULL AS merged FROM pull_request ORDER BY number')
      .all() as Array<{ number: number; state: string; author: string; merged: number }>;
    expect(prs).toEqual([
      { number: 1, state: 'merged', author: GL_VIEWER.username, merged: 1 },
      { number: 2, state: 'open', author: GL_VIEWER.username, merged: 0 },
      { number: 3, state: 'merged', author: GL_OTHER.username, merged: 1 },
    ]);
    const prCommits = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM pr_commit').get() as { n: number };
    expect(prCommits.n).toBeGreaterThan(0);
  });

  it("stores the viewer's approval of the reviewed merge request, dated on both editions", () => {
    const reviews = h.handle.sqlite
      .prepare(
        `SELECT r.state, r.event_date AS at, r.event_date_status AS status FROM review r
         JOIN pull_request p ON p.canonical_pull_request_id = r.canonical_pull_request_id
         WHERE p.number = 3 AND r.reviewer_login = ? ORDER BY r.state`,
      )
      .all(GL_VIEWER.username) as Array<{ state: string; at: string | null; status: string }>;
    expect(reviews).toContainEqual({ state: 'approved', at: GL_APPROVED_AT, status: 'available' });
    expect(reviews.map((r) => r.state)).toContain('reviewed');
  });

  it("stores the viewer's inline and general comments on the reviewed merge request (system notes and others' notes are not kept)", () => {
    const comments = h.handle.sqlite
      .prepare(
        `SELECT c.kind, c.author_login AS author FROM review_comment c
         JOIN pull_request p ON p.canonical_pull_request_id = c.canonical_pull_request_id
         WHERE p.number = 3 ORDER BY c.created_at`,
      )
      .all() as Array<{ kind: string; author: string }>;
    expect(comments).toEqual([
      { kind: 'inline', author: GL_VIEWER.username },
      { kind: 'general', author: GL_VIEWER.username },
    ]);
  });

  it('turns the project that answers 404 into an unreachable coverage item', () => {
    const items = h.handle.sqlite.prepare('SELECT full_name AS name, external_repository_id AS id, reason FROM coverage_item WHERE status = ?').all('unreachable');
    expect(items).toEqual([{ name: GL_GONE_FULL, id: String(GL_PROJECT_GONE.id), reason: 'not_found_or_no_access' }]);
    const reachable = h.handle.sqlite.prepare('SELECT full_name AS name FROM coverage_item WHERE status = ? ORDER BY full_name').all('reachable') as Array<{ name: string }>;
    expect(reachable.map((r) => r.name)).toEqual([GL_ALPHA_FULL, GL_BETA_FULL]);
  });

  it('stores the project languages as percentages', () => {
    const kinds = h.handle.sqlite.prepare('SELECT DISTINCT kind FROM language_stat').all();
    expect(kinds).toEqual([{ kind: 'percentage' }]);
  });

  it(`reports reviews as ${edition === 'ce' ? 'partial on CE' : 'native on EE'}`, async () => {
    const { connections } = (await (await h.get('/api/connections', cookie)).json()) as { connections: E2eConnectionView[] };
    const states = capabilityStates(connections.find((c) => c.id === connection.id));
    expect(states['reviews']?.support, JSON.stringify(states)).toBe(edition === 'ce' ? 'partial' : 'native');
    // On CE the approvals carry no date, so the reviewed merge request's discussions were read to date them.
    const approvals = world.calls.filter((c) => c.path.endsWith('/approvals'));
    expect(approvals.length).toBeGreaterThan(0);
    for (const a of approvals) expect(a.status).toBe(200);
  });

  it('sends the token only in the authorization header: never in a URL, a log line or the database', () => {
    for (const r of requests) {
      expect(r.authorization).toBe(`Bearer ${token}`);
      expect(r.url.includes(token)).toBe(false);
      expect(r.bodyText ?? '').toBe('');
    }
    expect(h.logs.length).toBeGreaterThan(0);
    expect(h.logs.filter((line) => line.includes(token))).toEqual([]);
    const tables = h.handle.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const rows = h.handle.sqlite.prepare(`SELECT * FROM "${name}"`).all();
      expect(JSON.stringify(rows).includes(token), name).toBe(false);
    }
  });
});
