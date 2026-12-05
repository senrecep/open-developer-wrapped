// A programmatic Bitbucket Cloud 2.0 API for the server end-to-end tests: one MSW handler that answers every read
// route the adapter uses from an in-memory world (workspaces, repositories, branches, a commit graph, pull requests
// with activity, diffstats). Responses follow the documented payload shapes; pagination uses absolute `next` URLs.
// Every value is synthetic: example.com addresses, octocat-style names, made-up UUIDs and hex SHAs, and credentials
// assembled at runtime.
import { http, HttpResponse, type RequestHandler } from 'msw';

export const BB_API = 'https://api.bitbucket.org';
export const BB_SITE = 'https://bitbucket.org';

/** A 40-hex SHA from a number. */
export const bbSha = (n: number): string => n.toString(16).padStart(40, '0');

export interface BbUserJson {
  type?: 'user' | 'app_user';
  uuid: string;
  account_id?: string;
  nickname: string;
  display_name: string;
}

export interface BbWorldCommit {
  hash: string;
  parents: string[];
  /** ISO instant with an offset, as Bitbucket sends it. */
  date: string;
  /** git's raw `Name <email>`. */
  authorRaw: string;
  /** The linked Bitbucket account, when the author email maps to one. */
  user?: BbUserJson;
  message: string;
  /** Diffstat entries (one per changed file). Default: one file, 1 line added. */
  diffstat?: Array<{ added: number; removed: number }>;
}

export interface BbWorldPullRequest {
  id: number;
  title: string;
  state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
  author: BbUserJson;
  createdOn: string;
  updatedOn: string;
  /** The activity log's MERGED update date (merged pull requests only). */
  mergedOn?: string;
  approvals?: Array<{ user: BbUserJson; date: string }>;
  commits?: string[];
  comments?: Array<{ id: number; user: BbUserJson; createdOn: string; inline?: boolean }>;
}

export interface BbWorldRepo {
  workspace: string;
  slug: string;
  /** Repository UUID with braces. */
  uuid: string;
  name: string;
  mainbranch: string;
  language?: string;
  isPrivate?: boolean;
  /** Branch name -> tip SHA. */
  branches: Record<string, string>;
  commits: BbWorldCommit[];
  pullRequests?: BbWorldPullRequest[];
}

export interface BbWorldWorkspace {
  slug: string;
  uuid: string;
  /** The workspace's repository listing answers this status (a token scoped to other workspaces). */
  listingStatus?: 403 | 404;
}

export interface BbWorld {
  /** Basic credentials the API accepts: the account username (email) and the API token. */
  username: string;
  token: string;
  viewer: BbUserJson;
  emails: Array<{ email: string; is_confirmed: boolean }>;
  workspaces: BbWorldWorkspace[];
  repos: BbWorldRepo[];
  /** Most commits one walk page holds, whatever `pagelen` asks (default 100). Small pages let a boundary stop a walk. */
  commitPageSize?: number;
}

/** One API request the world answered (or refused), path and query only. */
export interface BbCall {
  path: string;
  query: Array<[string, string]>;
  status: number;
}

export interface BbWorldServer {
  handler: RequestHandler;
  calls: BbCall[];
  /**
   * Runs before the world answers; a returned response is sent instead (and logged with its status). Used to inject
   * 429s and failures.
   */
  intercept?: ((path: string, url: URL) => Response | undefined) | undefined;
}

const json = (body: unknown, status = 200) => HttpResponse.json(body as Record<string, unknown>, { status, headers: { date: new Date(0).toUTCString() } });
const error = (status: number, message: string) => json({ type: 'error', error: { message } }, status);

function page<T>(url: URL, items: readonly T[], max: number): { values: T[]; next?: string; pagelen: number } {
  const pagelen = Math.min(max, Math.max(1, Number(url.searchParams.get('pagelen') ?? '10') || 10));
  const n = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
  const values = items.slice((n - 1) * pagelen, n * pagelen);
  const out: { values: T[]; next?: string; pagelen: number } = { values, pagelen };
  if (n * pagelen < items.length) {
    const next = new URL(url);
    next.searchParams.set('page', String(n + 1));
    out.next = next.href;
  }
  return out;
}

function repoJson(r: BbWorldRepo, ws: BbWorldWorkspace | undefined): Record<string, unknown> {
  return {
    type: 'repository',
    uuid: r.uuid,
    full_name: `${r.workspace}/${r.slug}`,
    name: r.name,
    slug: r.slug,
    description: '',
    is_private: r.isPrivate ?? true,
    mainbranch: { type: 'branch', name: r.mainbranch },
    created_on: '2024-01-10T09:00:00.000000+00:00',
    updated_on: '2026-05-01T09:00:00.000000+00:00',
    language: r.language ?? '',
    links: { html: { href: `${BB_SITE}/${r.workspace}/${r.slug}` } },
    workspace: { type: 'workspace', slug: r.workspace, uuid: ws?.uuid ?? null },
  };
}

function commitJson(c: BbWorldCommit): Record<string, unknown> {
  return {
    type: 'commit',
    hash: c.hash,
    date: c.date,
    message: c.message,
    author: { type: 'author', raw: c.authorRaw, ...(c.user !== undefined ? { user: c.user } : {}) },
    parents: c.parents.map((hash) => ({ type: 'commit', hash })),
  };
}

function prJson(p: BbWorldPullRequest): Record<string, unknown> {
  const approvedBy = new Set((p.approvals ?? []).map((a) => a.user.uuid));
  return {
    type: 'pullrequest',
    id: p.id,
    title: p.title,
    state: p.state,
    author: p.author,
    created_on: p.createdOn,
    updated_on: p.updatedOn,
    merge_commit: null,
    participants: (p.approvals ?? []).map((a) => ({ user: a.user, role: 'REVIEWER', approved: approvedBy.has(a.user.uuid), state: 'approved' })),
  };
}

function activityJson(p: BbWorldPullRequest): Array<Record<string, unknown>> {
  const out: Array<{ at: string; entry: Record<string, unknown> }> = [];
  for (const a of p.approvals ?? []) out.push({ at: a.date, entry: { approval: { date: a.date, user: a.user } } });
  if (p.mergedOn !== undefined) out.push({ at: p.mergedOn, entry: { update: { state: 'MERGED', date: p.mergedOn, author: p.author } } });
  out.push({ at: p.createdOn, entry: { update: { state: 'OPEN', date: p.createdOn, author: p.author } } });
  // Newest first, like the real activity log.
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).map((x) => x.entry);
}

/**
 * The commits reachable from `include` (every branch when empty) and not from `exclude`, children before parents,
 * newest first among the ready ones: Bitbucket's topological order.
 */
export function topoWalk(repo: BbWorldRepo, include: readonly string[], exclude: readonly string[]): BbWorldCommit[] {
  const byHash = new Map(repo.commits.map((c) => [c.hash, c]));
  const resolve = (ref: string) => repo.branches[ref] ?? (byHash.has(ref) ? ref : undefined);
  const closure = (tips: readonly string[]) => {
    const seen = new Set<string>();
    const stack = tips.map(resolve).filter((s): s is string => s !== undefined);
    while (stack.length > 0) {
      const s = stack.pop() as string;
      if (seen.has(s)) continue;
      const c = byHash.get(s);
      if (c === undefined) continue;
      seen.add(s);
      stack.push(...c.parents);
    }
    return seen;
  };
  const excluded = closure(exclude);
  const reach = closure(include.length > 0 ? include : Object.keys(repo.branches));
  for (const s of excluded) reach.delete(s);
  const pendingChildren = new Map<string, number>([...reach].map((s) => [s, 0]));
  for (const s of reach) for (const p of byHash.get(s)?.parents ?? []) if (reach.has(p)) pendingChildren.set(p, (pendingChildren.get(p) ?? 0) + 1);
  const out: BbWorldCommit[] = [];
  const ready = [...reach].filter((s) => pendingChildren.get(s) === 0);
  while (ready.length > 0) {
    ready.sort((a, b) => {
      const da = byHash.get(a)?.date ?? '';
      const db = byHash.get(b)?.date ?? '';
      return da === db ? (a < b ? -1 : 1) : da < db ? 1 : -1;
    });
    const s = ready.shift() as string;
    const c = byHash.get(s) as BbWorldCommit;
    out.push(c);
    for (const p of c.parents) {
      if (!reach.has(p)) continue;
      const left = (pendingChildren.get(p) ?? 0) - 1;
      pendingChildren.set(p, left);
      if (left === 0) ready.push(p);
    }
  }
  return out;
}

function authorized(world: BbWorld, header: string | null): boolean {
  const expected = `Basic ${Buffer.from(`${world.username}:${world.token}`, 'utf8').toString('base64')}`;
  return header === expected;
}

/** The MSW handler answering `https://api.bitbucket.org/2.0/*` from `world` (mutable between runs). */
export function bitbucketWorld(world: BbWorld): BbWorldServer {
  const calls: BbCall[] = [];
  const server: BbWorldServer = {
    calls,
    handler: http.get(`${BB_API}/2.0/*`, ({ request }) => {
      const url = new URL(request.url);
      const record = (res: Response) => {
        calls.push({ path: url.pathname, query: [...url.searchParams.entries()], status: res.status });
        return res;
      };
      const injected = server.intercept?.(url.pathname, url);
      if (injected !== undefined) return record(injected);
      if (!authorized(world, request.headers.get('authorization'))) return record(error(401, 'Unauthorized'));
      return record(answer(world, url));
    }),
  };
  return server;
}

function answer(world: BbWorld, url: URL): Response {
  const parts = url.pathname.split('/').slice(2).map(decodeURIComponent);
  const [root, a, b, c, d, e] = parts;
  if (root === 'user' && a === undefined) return json(world.viewer);
  if (root === 'user' && a === 'emails' && b === undefined) return json(page(url, world.emails, 100));
  if (root === 'user' && a === 'workspaces' && b === undefined) {
    return json(page(url, world.workspaces.map((w) => ({ type: 'workspace_access', workspace: { type: 'workspace', slug: w.slug, uuid: w.uuid } })), 100));
  }
  if (root !== 'repositories' || a === undefined) return error(404, 'Resource not found');
  const ws = world.workspaces.find((w) => w.slug === a);
  if (b === undefined) {
    if (ws?.listingStatus !== undefined) return error(ws.listingStatus, ws.listingStatus === 403 ? 'Access denied' : 'Workspace not found');
    return json(page(url, world.repos.filter((r) => r.workspace === a).map((r) => repoJson(r, ws)), 100));
  }
  const repo = world.repos.find((r) => r.workspace === a && r.slug === b);
  if (repo === undefined) return error(404, 'Repository not found');
  if (c === undefined) return json(repoJson(repo, ws));
  if (c === 'refs' && d === 'branches' && e === undefined) {
    return json(page(url, Object.entries(repo.branches).map(([name, hash]) => ({ type: 'branch', name, target: { type: 'commit', hash } })), 100));
  }
  if (c === 'commits' && d === undefined) {
    const walked = topoWalk(repo, url.searchParams.getAll('include'), url.searchParams.getAll('exclude'));
    return json(page(url, walked.map(commitJson), world.commitPageSize ?? 100));
  }
  if ((c === 'commit' || c === 'diffstat') && d !== undefined && e === undefined) {
    const commit = repo.commits.find((x) => x.hash === d);
    if (commit === undefined) return error(404, 'Commit not found');
    if (c === 'commit') return json(commitJson(commit));
    const stats = commit.diffstat ?? [{ added: 1, removed: 0 }];
    return json(page(url, stats.map((s, i) => ({ type: 'diffstat', status: 'modified', lines_added: s.added, lines_removed: s.removed, new: { path: `f${i}` } })), 500));
  }
  if (c === 'pullrequests') {
    const prs = repo.pullRequests ?? [];
    if (d === undefined) {
      const states = new Set(url.searchParams.getAll('state'));
      const since = /^updated_on>="(.+)"$/.exec(url.searchParams.get('q') ?? '')?.[1];
      const listed = prs
        .filter((p) => (states.size === 0 ? p.state === 'OPEN' : states.has(p.state)))
        .filter((p) => since === undefined || Date.parse(p.updatedOn) >= Date.parse(since))
        .sort((x, y) => Date.parse(y.updatedOn) - Date.parse(x.updatedOn));
      return json(page(url, listed.map(prJson), 50));
    }
    const pr = prs.find((p) => String(p.id) === d);
    if (pr === undefined) return error(404, 'Pull request not found');
    if (e === undefined) return json(prJson(pr));
    if (e === 'activity') return json(page(url, activityJson(pr), 50));
    if (e === 'commits') return json(page(url, (pr.commits ?? []).map((hash) => ({ type: 'commit', hash })), 100));
    if (e === 'comments') {
      return json(
        page(
          url,
          (pr.comments ?? []).map((x) => ({ type: 'pullrequest_comment', id: x.id, created_on: x.createdOn, user: x.user, deleted: false, ...(x.inline === true ? { inline: { path: 'f0', to: 1 } } : {}) })),
          100,
        ),
      );
    }
  }
  return error(404, 'Resource not found');
}
