// A programmatic GitLab REST API v4 (plus the OAuth token endpoints) for the server end-to-end tests: one MSW handler
// answers every read route the GitLab manifest allows, from an in-memory world: a viewer with confirmed and unconfirmed
// email addresses, projects with branches and a commit graph, merge requests with approvals, reviewers and discussions,
// push events and project languages (percentages). Two editions: EE answers the approvals endpoint with `approved_at`;
// CE answers it with the approvers only (no `approved_at`), so the approval instant exists only as the "approved this
// merge request" system note, at the same instant.
//
// Pagination follows GitLab's documented headers: offset routes send `x-page`, `x-per-page`, `x-next-page`,
// `x-prev-page` and a `Link` header (no `x-total`, which GitLab omits on large collections); the keyset project list
// sends only `Link: rel="next"` with `id_after`. Pages are capped at `pageCap` items whatever `per_page` asks (GitLab's
// own cap is 100), so small caps make every client follow the headers instead of guessing from page sizes.
//
// Everything is synthetic: a documentation host, example.com/example.org addresses, octocat-style names, hex SHAs from
// counters, and tokens assembled at runtime. Commit bodies hold no source code.
import { http, HttpResponse, type RequestHandler } from 'msw';

/** The self-managed instance root (what ODW_GITLAB_BASE_URL holds). */
export const GL_ROOT = 'https://gitlab.example.com';
const API = `${GL_ROOT}/api/v4`;

export type GlEdition = 'ee' | 'ce';

/** A 40-hex SHA from a number. */
export const glSha = (n: number): string => (0xa000 + n).toString(16).padStart(40, '0');

// ---------- the persona ----------

export const GL_VIEWER = { id: 4242, username: 'octocat-gl', name: 'Octo Cat' } as const;
export const GL_OTHER = { id: 5151, username: 'hubot-gl', name: 'Hubot Example' } as const;
/** Primary email (confirmed, on `/user`). */
export const GL_PRIMARY_EMAIL = 'octocat-gl@example.com';
/** Commit email (on `/user`, also confirmed). */
export const GL_COMMIT_EMAIL = 'octo-commits@example.com';
/** A confirmed secondary address, only on `/user/emails`: commits with it are the viewer's. */
export const GL_ALIAS_EMAIL = 'octo-alias@example.com';
/** An unconfirmed address: commits with it must not be attributed. */
export const GL_UNCONFIRMED_EMAIL = 'octo-pending@example.com';
/** Someone else's address. */
export const GL_OTHER_EMAIL = 'other@example.org';
/** GitLab's noreply commit address of the viewer on this instance. */
export const GL_NOREPLY_EMAIL = `${GL_VIEWER.id}-${GL_VIEWER.username}@users.noreply.gitlab.example.com`;

export interface GlWorldCommit {
  sha: string;
  parents: string[];
  /** ISO instant with an offset, as GitLab sends it. */
  authoredAt: string;
  committedAt: string;
  authorEmail: string;
  authorName: string;
  additions: number;
  deletions: number;
}

export interface GlWorldMergeRequest {
  id: number;
  iid: number;
  projectId: number;
  state: 'opened' | 'merged' | 'closed';
  author: typeof GL_VIEWER | typeof GL_OTHER;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  draft: boolean;
  commits: string[];
  mergeCommitSha: string | null;
  reviewers: Array<{ user: typeof GL_VIEWER | typeof GL_OTHER; state: 'unreviewed' | 'reviewed' | 'requested_changes' }>;
  /** Approvals: on EE from `/approvals` with `approved_at`; on CE `/approvals` names the approver and the system note dates it. */
  approvals: Array<{ user: typeof GL_VIEWER | typeof GL_OTHER; at: string }>;
  /** Non-system notes. `DiffNote` = inline, `DiscussionNote`/null = general. */
  notes: Array<{ id: number; type: 'DiffNote' | 'DiscussionNote' | null; author: typeof GL_VIEWER | typeof GL_OTHER; at: string }>;
}

export interface GlWorldProject {
  id: number;
  namespace: string;
  path: string;
  defaultBranch: string;
  /** Branch name -> tip SHA. */
  branches: Record<string, string>;
  languages: Record<string, number>;
  /** False: every project route answers 404 (the project was deleted or access was lost). */
  readable: boolean;
  /** Listed by `GET /projects?membership=true` (even when unreadable: the listing can predate a deletion). */
  member: boolean;
}

export interface GlWorld {
  edition: GlEdition;
  version: string;
  viewer: typeof GL_VIEWER;
  projects: GlWorldProject[];
  commits: GlWorldCommit[];
  mergeRequests: GlWorldMergeRequest[];
  /** Push events of the viewer: project id and instant. */
  pushEvents: Array<{ projectId: number; at: string }>;
  /** Most items one page holds, whatever `per_page` asks (GitLab: 100). */
  pageCap: number;
}

export function fullPath(p: GlWorldProject): string {
  return `${p.namespace}/${p.path}`;
}

// Persona projects.
export const GL_PROJECT_ALPHA = { id: 101, namespace: 'octo-group', path: 'alpha-service' } as const;
export const GL_PROJECT_BETA = { id: 102, namespace: 'octo-group', path: 'beta-tools' } as const;
/** Listed as a member project and named by a push event, but every project route answers 404 (deleted after the listing). */
export const GL_PROJECT_GONE = { id: 103, namespace: 'octo-group', path: 'vanished-lib' } as const;
export const GL_ALPHA_FULL = `${GL_PROJECT_ALPHA.namespace}/${GL_PROJECT_ALPHA.path}`;
export const GL_BETA_FULL = `${GL_PROJECT_BETA.namespace}/${GL_PROJECT_BETA.path}`;
export const GL_GONE_FULL = `${GL_PROJECT_GONE.namespace}/${GL_PROJECT_GONE.path}`;

export const GL_ALPHA_LANGUAGES = { TypeScript: 70.5, Go: 29.5 } as const;
export const GL_BETA_LANGUAGES = { Go: 80, Shell: 20 } as const;

/** The approval instant of the reviewed merge request: EE `approved_at` and the CE system note share it. */
export const GL_APPROVED_AT = '2026-03-21T09:00:00.000Z';

interface PersonaCommit {
  n: number;
  repo: 'alpha' | 'beta';
  /** Calendar day and time in UTC (sent with a +02:00 offset, same instant). */
  at: string;
  email: string;
  parents: number[];
  additions: number;
  deletions: number;
}

/**
 * The persona's commits. Alpha main: 1 -> 2 -> 3 -> 4; alpha feature/login: 4 -> 5 -> 6 -> 7; beta main: 8 -> 9 -> 10
 * -> 11. Viewer-attributed: alias (1, 5, 6), commit email (2, 9), primary (4, 7), noreply (8), commit email (11).
 * Not the viewer: 3 (other@example.org) and 10 (an unconfirmed address).
 */
export const GL_PERSONA_COMMITS: readonly PersonaCommit[] = [
  { n: 1, repo: 'alpha', at: '2026-03-02T10:00:00Z', email: GL_ALIAS_EMAIL, parents: [], additions: 40, deletions: 0 },
  { n: 2, repo: 'alpha', at: '2026-03-03T11:00:00Z', email: GL_COMMIT_EMAIL, parents: [1], additions: 12, deletions: 3 },
  { n: 3, repo: 'alpha', at: '2026-03-03T15:00:00Z', email: GL_OTHER_EMAIL, parents: [2], additions: 7, deletions: 7 },
  { n: 4, repo: 'alpha', at: '2026-03-05T09:30:00Z', email: GL_PRIMARY_EMAIL, parents: [3], additions: 5, deletions: 1 },
  { n: 5, repo: 'alpha', at: '2026-03-10T12:00:00Z', email: GL_ALIAS_EMAIL, parents: [4], additions: 20, deletions: 4 },
  { n: 6, repo: 'alpha', at: '2026-03-11T12:00:00Z', email: GL_ALIAS_EMAIL, parents: [5], additions: 9, deletions: 2 },
  { n: 7, repo: 'alpha', at: '2026-03-12T08:00:00Z', email: GL_PRIMARY_EMAIL, parents: [6], additions: 3, deletions: 3 },
  { n: 8, repo: 'beta', at: '2026-04-01T10:00:00Z', email: GL_NOREPLY_EMAIL, parents: [], additions: 30, deletions: 0 },
  { n: 9, repo: 'beta', at: '2026-04-02T10:00:00Z', email: GL_COMMIT_EMAIL, parents: [8], additions: 6, deletions: 2 },
  { n: 10, repo: 'beta', at: '2026-04-02T18:00:00Z', email: GL_UNCONFIRMED_EMAIL, parents: [9], additions: 4, deletions: 4 },
  { n: 11, repo: 'beta', at: '2026-04-15T10:00:00Z', email: GL_COMMIT_EMAIL, parents: [10], additions: 8, deletions: 1 },
];

/** Commit numbers attributed to the viewer. */
export const GL_VIEWER_COMMITS: readonly number[] = [1, 2, 4, 5, 6, 7, 8, 9, 11];

/** `2026-03-02T10:00:00Z` -> `2026-03-02T12:00:00.000+02:00` (the same instant, as a self-managed host in UTC+2 sends it). */
export function withOffset(isoUtc: string): string {
  const d = new Date(Date.parse(isoUtc) + 2 * 3_600_000);
  return `${d.toISOString().slice(0, 23)}+02:00`;
}

/** The persona world for one edition. */
export function gitlabPersonaWorld(edition: GlEdition, o: { pageCap?: number } = {}): GlWorld {
  const commits: GlWorldCommit[] = GL_PERSONA_COMMITS.map((c) => ({
    sha: glSha(c.n),
    parents: c.parents.map(glSha),
    authoredAt: withOffset(c.at),
    committedAt: withOffset(c.at),
    authorEmail: c.email,
    authorName: c.email === GL_OTHER_EMAIL ? GL_OTHER.name : GL_VIEWER.name,
    additions: c.additions,
    deletions: c.deletions,
  }));
  const projects: GlWorldProject[] = [
    {
      ...GL_PROJECT_ALPHA,
      defaultBranch: 'main',
      branches: { main: glSha(4), 'feature/login': glSha(7) },
      languages: { ...GL_ALPHA_LANGUAGES },
      readable: true,
      member: true,
    },
    {
      ...GL_PROJECT_BETA,
      defaultBranch: 'main',
      branches: { main: glSha(11) },
      languages: { ...GL_BETA_LANGUAGES },
      readable: true,
      member: true,
    },
    { ...GL_PROJECT_GONE, defaultBranch: 'main', branches: {}, languages: {}, readable: false, member: true },
  ];
  const mergeRequests: GlWorldMergeRequest[] = [
    {
      // Authored by the viewer, merged: feature/login into main.
      id: 9001,
      iid: 1,
      projectId: GL_PROJECT_ALPHA.id,
      state: 'merged',
      author: GL_VIEWER,
      createdAt: '2026-03-10T13:00:00.000Z',
      updatedAt: '2026-03-12T10:00:00.000Z',
      mergedAt: '2026-03-12T10:00:00.000Z',
      closedAt: null,
      draft: false,
      commits: [glSha(7), glSha(6), glSha(5)],
      mergeCommitSha: null,
      reviewers: [{ user: GL_OTHER, state: 'reviewed' }],
      approvals: [{ user: GL_OTHER, at: '2026-03-12T09:00:00.000Z' }],
      notes: [{ id: 70001, type: 'DiscussionNote', author: GL_OTHER, at: '2026-03-11T14:00:00.000Z' }],
    },
    {
      // Authored by the viewer, still open.
      id: 9002,
      iid: 2,
      projectId: GL_PROJECT_BETA.id,
      state: 'opened',
      author: GL_VIEWER,
      createdAt: '2026-04-16T09:00:00.000Z',
      updatedAt: '2026-04-16T09:00:00.000Z',
      mergedAt: null,
      closedAt: null,
      draft: false,
      commits: [glSha(11)],
      mergeCommitSha: null,
      reviewers: [],
      approvals: [],
      notes: [],
    },
    {
      // Opened by someone else; the viewer reviewed it (an inline and a general note) and approved it.
      id: 9003,
      iid: 3,
      projectId: GL_PROJECT_ALPHA.id,
      state: 'merged',
      author: GL_OTHER,
      createdAt: '2026-03-20T10:00:00.000Z',
      updatedAt: '2026-03-22T10:00:00.000Z',
      mergedAt: '2026-03-22T10:00:00.000Z',
      closedAt: null,
      draft: false,
      commits: [glSha(3)],
      mergeCommitSha: null,
      reviewers: [{ user: GL_VIEWER, state: 'reviewed' }],
      approvals: [{ user: GL_VIEWER, at: GL_APPROVED_AT }],
      notes: [
        { id: 70011, type: 'DiffNote', author: GL_VIEWER, at: '2026-03-21T08:00:00.000Z' },
        { id: 70012, type: 'DiscussionNote', author: GL_VIEWER, at: '2026-03-21T08:30:00.000Z' },
        { id: 70013, type: null, author: GL_OTHER, at: '2026-03-21T08:45:00.000Z' },
      ],
    },
  ];
  return {
    edition,
    version: edition === 'ee' ? '17.6.2-ee' : '17.6.2',
    viewer: GL_VIEWER,
    projects,
    commits,
    mergeRequests,
    pushEvents: [
      { projectId: GL_PROJECT_ALPHA.id, at: '2026-03-02T10:05:00.000Z' },
      { projectId: GL_PROJECT_GONE.id, at: '2026-03-15T10:00:00.000Z' },
      { projectId: GL_PROJECT_ALPHA.id, at: '2026-03-11T12:05:00.000Z' },
      { projectId: GL_PROJECT_BETA.id, at: '2026-04-01T10:05:00.000Z' },
      { projectId: GL_PROJECT_BETA.id, at: '2026-04-15T10:05:00.000Z' },
    ],
    pageCap: o.pageCap ?? 100,
  };
}

// ---------- credentials ----------

/** A legacy personal access token shape (`glpat-` + 20 characters), assembled at runtime. */
export function gitlabSyntheticPat(tag = 'e2e'): string {
  return ['glpat', `${tag}${'0'.repeat(20 - tag.length - 4)}Synt`].join('-');
}

/** An OAuth access or refresh token shape (64 hex), assembled at runtime from a counter. */
function oauthToken(kind: 'access' | 'refresh', n: number): string {
  const body = `${kind === 'access' ? 'a' : 'f'}${n.toString(16)}`;
  return body.padEnd(64, kind === 'access' ? '1' : '2');
}

export interface GlOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** The authorization code the authorize redirect carries back. */
  code: string;
  redirectUri: string;
  /** Access token lifetime (seconds). */
  expiresIn: number;
}

export interface GlOAuthState {
  config: GlOAuthConfig;
  /** Every token request, without secrets: grant type and outcome. */
  exchanges: Array<{ grant: string; status: number; codeVerifier: boolean; clientAuth: 'body' | 'basic' | 'none' }>;
  /** Access tokens currently accepted (latest pair only after a rotation). */
  access: Set<string>;
  /** The refresh token currently accepted (rotating: each refresh replaces it). */
  refresh: string | undefined;
  /** Every refresh token ever issued, in order. */
  issuedRefresh: string[];
  /** Every access token ever issued, in order. */
  issuedAccess: string[];
  /** Makes the next refresh answer 400 invalid_grant (the grant was revoked at GitLab). */
  failRefresh: boolean;
  revocations: number;
}

// ---------- the server ----------

/** One API request the world answered, path (relative to the instance root) and query only. */
export interface GlCall {
  method: string;
  path: string;
  query: Array<[string, string]>;
  status: number;
  /** How the request authenticated: `PRIVATE-TOKEN`, a Bearer token, or not at all. */
  auth: 'private_token' | 'bearer' | 'none';
}

export interface GlWorldServer {
  handler: RequestHandler;
  calls: GlCall[];
  /** Requests that broke a world rule (e.g. `since`/`until` on a commit list): `METHOD path reason`. */
  violations: string[];
  /** Personal access tokens the API accepts. */
  pats: Set<string>;
  oauth: GlOAuthState | undefined;
  /** Runs before the world answers; a returned response is sent instead (and logged). */
  intercept?: ((path: string, url: URL) => Response | undefined) | undefined;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  HttpResponse.json(body as Record<string, unknown>, { status, headers });
const glError = (status: number, message: string) => json({ message }, status);

function userJson(u: { id: number; username: string; name: string }): Record<string, unknown> {
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    state: 'active',
    locked: false,
    avatar_url: `${GL_ROOT}/uploads/-/system/user/avatar/${u.id}/avatar.png`,
    web_url: `${GL_ROOT}/${u.username}`,
  };
}

function projectJson(p: GlWorldProject): Record<string, unknown> {
  return {
    id: p.id,
    description: null,
    name: p.path,
    name_with_namespace: `Octo Group / ${p.path}`,
    path: p.path,
    path_with_namespace: fullPath(p),
    created_at: '2025-11-01T10:00:00.000Z',
    default_branch: p.defaultBranch,
    tag_list: [],
    topics: [],
    ssh_url_to_repo: `git@gitlab.example.com:${fullPath(p)}.git`,
    http_url_to_repo: `${GL_ROOT}/${fullPath(p)}.git`,
    web_url: `${GL_ROOT}/${fullPath(p)}`,
    readme_url: null,
    forks_count: 0,
    avatar_url: null,
    star_count: 0,
    last_activity_at: '2026-04-16T09:00:00.000Z',
    namespace: { id: 300, name: 'Octo Group', path: p.namespace, kind: 'group', full_path: p.namespace, parent_id: null, web_url: `${GL_ROOT}/groups/${p.namespace}` },
    visibility: 'private',
    archived: false,
    empty_repo: false,
  };
}

function commitJson(c: GlWorldCommit, withStats: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: c.sha,
    short_id: c.sha.slice(0, 8),
    created_at: c.committedAt,
    parent_ids: c.parents,
    title: 'Synthetic change',
    message: 'Synthetic change\n',
    author_name: c.authorName,
    author_email: c.authorEmail,
    authored_date: c.authoredAt,
    committer_name: c.authorName,
    committer_email: c.authorEmail,
    committed_date: c.committedAt,
    trailers: {},
    extended_trailers: {},
    web_url: `${GL_ROOT}/-/commit/${c.sha}`,
  };
  if (withStats) out['stats'] = { additions: c.additions, deletions: c.deletions, total: c.additions + c.deletions };
  return out;
}

function mrJson(w: GlWorld, m: GlWorldMergeRequest): Record<string, unknown> {
  const project = w.projects.find((p) => p.id === m.projectId);
  return {
    id: m.id,
    iid: m.iid,
    project_id: m.projectId,
    title: `Synthetic merge request ${m.iid}`,
    description: null,
    state: m.state,
    created_at: m.createdAt,
    updated_at: m.updatedAt,
    merged_at: m.mergedAt,
    closed_at: m.closedAt,
    merged_by: m.mergedAt === null ? null : userJson(GL_OTHER),
    target_branch: project?.defaultBranch ?? 'main',
    source_branch: 'feature/login',
    author: userJson(m.author),
    assignees: [],
    reviewers: m.reviewers.map((r) => userJson(r.user)),
    draft: m.draft,
    work_in_progress: m.draft,
    merge_status: 'can_be_merged',
    detailed_merge_status: 'mergeable',
    sha: m.commits[0] ?? null,
    merge_commit_sha: m.mergeCommitSha,
    squash_commit_sha: null,
    user_notes_count: m.notes.length,
    references: { short: `!${m.iid}`, relative: `!${m.iid}`, full: `${project === undefined ? 'unknown' : fullPath(project)}!${m.iid}` },
    web_url: `${GL_ROOT}/${project === undefined ? 'unknown' : fullPath(project)}/-/merge_requests/${m.iid}`,
  };
}

/** Offset pagination with GitLab's headers. */
function offsetPage<T>(url: URL, items: readonly T[], cap: number): { items: T[]; headers: Record<string, string> } {
  const asked = Number(url.searchParams.get('per_page') ?? '20');
  const perPage = Math.min(cap, Number.isInteger(asked) && asked > 0 ? Math.min(asked, 100) : 20);
  const askedPage = Number(url.searchParams.get('page') ?? '1');
  const page = Number.isInteger(askedPage) && askedPage > 0 ? askedPage : 1;
  const slice = items.slice((page - 1) * perPage, page * perPage);
  const hasNext = page * perPage < items.length;
  const link = (p: number) => {
    const u = new URL(url);
    u.searchParams.set('page', String(p));
    u.searchParams.set('per_page', String(perPage));
    return u.href;
  };
  const links = [`<${link(1)}>; rel="first"`];
  if (hasNext) links.unshift(`<${link(page + 1)}>; rel="next"`);
  if (page > 1) links.unshift(`<${link(page - 1)}>; rel="prev"`);
  return {
    items: slice,
    headers: {
      'x-page': String(page),
      'x-per-page': String(perPage),
      'x-next-page': hasNext ? String(page + 1) : '',
      'x-prev-page': page > 1 ? String(page - 1) : '',
      link: links.join(', '),
    },
  };
}

/** Commits reachable from `tip`, newest first by committed date (GitLab's default order), first-seen dedup. */
function reachable(w: GlWorld, tip: string): GlWorldCommit[] {
  const bySha = new Map(w.commits.map((c) => [c.sha, c]));
  const seen = new Set<string>();
  const out: GlWorldCommit[] = [];
  const stack = [tip];
  while (stack.length > 0) {
    const s = stack.pop() as string;
    if (seen.has(s)) continue;
    seen.add(s);
    const c = bySha.get(s);
    if (c === undefined) continue;
    out.push(c);
    stack.push(...c.parents);
  }
  return out.sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt));
}

function dateOnly(iso: string): string {
  return new Date(Date.parse(iso)).toISOString().slice(0, 10);
}

/** MR list filters GitLab applies (state, created/updated windows, order). */
function filterMrs(url: URL, list: GlWorldMergeRequest[]): GlWorldMergeRequest[] {
  const q = url.searchParams;
  let out = list;
  const state = q.get('state');
  if (state !== null && state !== 'all') out = out.filter((m) => m.state === state);
  const ts = (name: string) => (q.get(name) === null ? undefined : Date.parse(q.get(name) as string));
  const ca = ts('created_after');
  const cb = ts('created_before');
  const ua = ts('updated_after');
  const ub = ts('updated_before');
  if (ca !== undefined) out = out.filter((m) => Date.parse(m.createdAt) >= ca);
  if (cb !== undefined) out = out.filter((m) => Date.parse(m.createdAt) <= cb);
  if (ua !== undefined) out = out.filter((m) => Date.parse(m.updatedAt) >= ua);
  if (ub !== undefined) out = out.filter((m) => Date.parse(m.updatedAt) <= ub);
  const key = q.get('order_by') === 'updated_at' ? 'updatedAt' : 'createdAt';
  const dir = q.get('sort') === 'asc' ? 1 : -1;
  return [...out].sort((a, b) => dir * (Date.parse(a[key]) - Date.parse(b[key])) || dir * (a.id - b.id));
}

function discussionsJson(m: GlWorldMergeRequest): unknown[] {
  const notes: Array<Record<string, unknown> & { created_at: string }> = m.notes.map((n) => ({
    id: n.id,
    type: n.type,
    body: 'Synthetic review note',
    attachment: null,
    author: userJson(n.author),
    created_at: n.at,
    updated_at: n.at,
    system: false,
    noteable_id: m.id,
    noteable_type: 'MergeRequest',
    noteable_iid: m.iid,
    resolvable: n.type === 'DiffNote',
    ...(n.type === 'DiffNote' ? { position: { base_sha: glSha(2), start_sha: glSha(2), head_sha: m.commits[0], position_type: 'text', new_line: 3, old_line: null } } : {}),
  }));
  // GitLab writes a system note for every approval (both editions); CE has no other source for the approval date.
  m.approvals.forEach((a, i) => {
    notes.push({
      id: 80000 + m.id * 10 + i,
      type: null,
      body: 'approved this merge request',
      attachment: null,
      author: userJson(a.user),
      created_at: a.at,
      updated_at: a.at,
      system: true,
      noteable_id: m.id,
      noteable_type: 'MergeRequest',
      noteable_iid: m.iid,
      resolvable: false,
    });
  });
  // A system note that is not an approval (must not become a review).
  notes.push({
    id: 90000 + m.id,
    type: null,
    body: 'requested review from @hubot-gl',
    attachment: null,
    author: userJson(m.author),
    created_at: m.createdAt,
    updated_at: m.createdAt,
    system: true,
    noteable_id: m.id,
    noteable_type: 'MergeRequest',
    noteable_iid: m.iid,
    resolvable: false,
  });
  notes.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return notes.map((n, i) => ({ id: `${(0xd15c + i).toString(16).padStart(40, '0')}`, individual_note: n['type'] !== 'DiffNote', notes: [n] }));
}

export interface GitlabWorldOptions {
  /** Personal access tokens the API accepts. */
  pats?: readonly string[];
  /** OAuth application and code (enables `POST /oauth/token`). */
  oauth?: GlOAuthConfig;
  /** Scopes the PAT self endpoint reports (default read_api, read_user). */
  patScopes?: readonly string[];
}

/** The MSW handler of one world. */
export function gitlabWorld(world: GlWorld, o: GitlabWorldOptions = {}): GlWorldServer {
  const calls: GlCall[] = [];
  const violations: string[] = [];
  const pats = new Set(o.pats ?? []);
  const oauth: GlOAuthState | undefined =
    o.oauth === undefined
      ? undefined
      : { config: o.oauth, exchanges: [], access: new Set(), refresh: undefined, issuedRefresh: [], issuedAccess: [], failRefresh: false, revocations: 0 };
  let tokenCounter = 0;
  const server: GlWorldServer = { handler: undefined as unknown as RequestHandler, calls, violations, pats, oauth };

  const authOf = (request: Request): { kind: GlCall['auth']; ok: boolean } => {
    const pat = request.headers.get('private-token');
    if (pat !== null) return { kind: 'private_token', ok: pats.has(pat) };
    const header = request.headers.get('authorization');
    if (header !== null && header.startsWith('Bearer ')) {
      const t = header.slice('Bearer '.length);
      return { kind: 'bearer', ok: pats.has(t) || (oauth?.access.has(t) ?? false) };
    }
    return { kind: 'none', ok: false };
  };

  const issue = (): { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string; created_at: number } => {
    tokenCounter += 1;
    const access = oauthToken('access', tokenCounter);
    const refresh = oauthToken('refresh', tokenCounter);
    if (oauth === undefined) throw new Error('oauth not configured');
    oauth.access.clear();
    oauth.access.add(access);
    oauth.refresh = refresh;
    oauth.issuedAccess.push(access);
    oauth.issuedRefresh.push(refresh);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: oauth.config.expiresIn, scope: 'read_api read_user', created_at: 1_780_000_000 };
  };

  async function tokenEndpoint(request: Request): Promise<Response> {
    if (oauth === undefined) return glError(404, '404 Not Found');
    const form = new URLSearchParams(await request.text());
    const basic = request.headers.get('authorization');
    let clientId = form.get('client_id');
    let clientSecret = form.get('client_secret');
    let clientAuth: 'body' | 'basic' | 'none' = clientSecret !== null ? 'body' : 'none';
    if (basic !== null && basic.startsWith('Basic ')) {
      const [id, secret] = Buffer.from(basic.slice(6), 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id ?? '');
      clientSecret = decodeURIComponent(secret ?? '');
      clientAuth = 'basic';
    }
    const grant = form.get('grant_type') ?? '';
    const record = (status: number, body: unknown) => {
      oauth.exchanges.push({ grant, status, codeVerifier: form.has('code_verifier'), clientAuth });
      return json(body, status, { 'cache-control': 'no-store' });
    };
    if (clientId !== oauth.config.clientId || clientSecret !== oauth.config.clientSecret) {
      return record(401, { error: 'invalid_client', error_description: 'Client authentication failed.' });
    }
    if (grant === 'authorization_code') {
      const verifier = form.get('code_verifier');
      if (form.get('code') !== oauth.config.code || form.get('redirect_uri') !== oauth.config.redirectUri || verifier === null || verifier.length < 43) {
        return record(400, { error: 'invalid_grant', error_description: 'The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.' });
      }
      return record(200, issue());
    }
    if (grant === 'refresh_token') {
      if (oauth.failRefresh || form.get('refresh_token') !== oauth.refresh) {
        return record(400, { error: 'invalid_grant', error_description: 'The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.' });
      }
      return record(200, issue());
    }
    return record(400, { error: 'unsupported_grant_type', error_description: 'The authorization grant type is not supported by the authorization server.' });
  }

  server.handler = http.all(`${GL_ROOT}/*`, async ({ request }) => {
    const url = new URL(request.url);
    const path = url.pathname;
    const query = [...url.searchParams.entries()];

    if (request.method === 'POST' && path === '/oauth/token') {
      const res = await tokenEndpoint(request);
      calls.push({ method: 'POST', path, query, status: res.status, auth: 'none' });
      return res;
    }
    if (request.method === 'POST' && path === '/oauth/revoke') {
      if (oauth !== undefined) oauth.revocations += 1;
      calls.push({ method: 'POST', path, query, status: 200, auth: 'none' });
      return json({});
    }

    const auth = authOf(request);
    const record = (res: Response) => {
      calls.push({ method: request.method, path, query, status: res.status, auth: auth.kind });
      return res;
    };
    if (request.method !== 'GET') {
      violations.push(`${request.method} ${path} write`);
      return record(glError(405, '405 Method Not Allowed'));
    }
    const intercepted = server.intercept?.(path, url);
    if (intercepted !== undefined) return record(intercepted);
    if (!auth.ok) return record(glError(401, '401 Unauthorized'));

    if (path === '/oauth/token/info') {
      return record(json({ resource_owner_id: world.viewer.id, scope: ['read_api', 'read_user'], expires_in: oauth?.config.expiresIn ?? 7200, application: { uid: 'synthetic-app' }, created_at: 1_780_000_000 }));
    }
    if (!path.startsWith('/api/v4/')) return record(glError(404, '404 Not Found'));
    const p = path.slice('/api/v4'.length);

    if (p === '/metadata') {
      return record(json({ version: world.version, revision: '0a1b2c3d', kas: { enabled: false, externalUrl: null, version: null }, enterprise: world.edition === 'ee' }));
    }
    if (p === '/version') return record(json({ version: world.version, revision: '0a1b2c3d' }));
    if (p === '/user') {
      return record(
        json({
          ...userJson(world.viewer),
          bio: '',
          created_at: '2024-01-01T00:00:00.000Z',
          public_email: '',
          email: GL_PRIMARY_EMAIL,
          commit_email: GL_COMMIT_EMAIL,
          bot: false,
          two_factor_enabled: true,
        }),
      );
    }
    if (p === '/user/emails') {
      const emails = [
        { id: 1, email: GL_COMMIT_EMAIL, confirmed_at: '2024-01-02T00:00:00.000Z' },
        { id: 2, email: GL_ALIAS_EMAIL, confirmed_at: '2024-02-01T00:00:00.000Z' },
        { id: 3, email: GL_UNCONFIRMED_EMAIL, confirmed_at: null },
      ];
      const pg = offsetPage(url, emails, world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    if (p === '/personal_access_tokens/self') {
      return record(
        json({ id: 77, name: 'odw-example', revoked: false, created_at: '2026-01-01T00:00:00.000Z', scopes: [...(o.patScopes ?? ['read_api', 'read_user'])], user_id: world.viewer.id, last_used_at: null, active: true, expires_at: '2026-12-31' }),
      );
    }
    if (p === '/events') {
      if (url.searchParams.get('action') !== 'pushed') violations.push(`GET ${path} events without action=pushed`);
      const after = url.searchParams.get('after');
      const before = url.searchParams.get('before');
      let events = world.pushEvents.filter((e) => (after === null || dateOnly(e.at) > after) && (before === null || dateOnly(e.at) < before));
      events = [...events].sort((a, b) => (url.searchParams.get('sort') === 'asc' ? 1 : -1) * (Date.parse(a.at) - Date.parse(b.at)));
      const pg = offsetPage(
        url,
        events.map((e, i) => ({
          id: 500 + i,
          project_id: e.projectId,
          action_name: 'pushed to',
          target_id: null,
          target_type: null,
          author_id: world.viewer.id,
          created_at: e.at,
          author: userJson(world.viewer),
          author_username: world.viewer.username,
          push_data: { commit_count: 1, action: 'pushed', ref_type: 'branch', ref: 'main', commit_title: 'Synthetic change' },
        })),
        world.pageCap,
      );
      return record(json(pg.items, 200, pg.headers));
    }
    if (p === '/projects') {
      const q = url.searchParams;
      if (q.get('search') !== null) {
        const term = q.get('search') as string;
        const found = world.projects.filter((x) => x.readable && (x.path.includes(term) || x.namespace.includes(term)));
        const pg = offsetPage(url, found.map(projectJson), world.pageCap);
        return record(json(pg.items, 200, pg.headers));
      }
      // Keyset: id ascending, `id_after`, only a `Link: rel="next"`.
      const after = Number(q.get('id_after') ?? '0');
      const members = world.projects.filter((x) => x.member && x.id > after).sort((a, b) => a.id - b.id);
      const perPage = Math.min(world.pageCap, Number(q.get('per_page') ?? '20') || 20);
      const slice = members.slice(0, perPage);
      const headers: Record<string, string> = {};
      const last = slice[slice.length - 1];
      if (members.length > slice.length && last !== undefined) {
        const next = new URL(url);
        next.searchParams.set('id_after', String(last.id));
        headers['link'] = `<${next.href}>; rel="next"`;
      }
      return record(json(slice.map(projectJson), 200, headers));
    }
    if (p === '/merge_requests') {
      const q = url.searchParams;
      let list = world.mergeRequests;
      if (q.get('scope') === 'created_by_me') list = list.filter((m) => m.author.id === world.viewer.id);
      const reviewer = q.get('reviewer_id');
      if (reviewer !== null) list = list.filter((m) => m.reviewers.some((r) => String(r.user.id) === reviewer));
      const approvedBy = q.getAll('approved_by_ids[]');
      if (approvedBy.length > 0) list = list.filter((m) => approvedBy.every((id) => m.approvals.some((a) => String(a.user.id) === id)));
      if (q.get('scope') === null && reviewer === null && approvedBy.length === 0) {
        // GitLab's default scope for /merge_requests is created_by_me.
        list = list.filter((m) => m.author.id === world.viewer.id);
      }
      const visible = list.filter((m) => world.projects.find((x) => x.id === m.projectId)?.readable === true);
      const pg = offsetPage(url, filterMrs(url, visible).map((m) => mrJson(world, m)), world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }

    const projectMatch = /^\/projects\/(\d+)(\/.*)?$/.exec(p);
    if (projectMatch === null) return record(glError(404, '404 Not Found'));
    const project = world.projects.find((x) => x.id === Number(projectMatch[1]));
    if (project === undefined || !project.readable) return record(glError(404, '404 Project Not Found'));
    const rest = projectMatch[2] ?? '';

    if (rest === '') return record(json(projectJson(project)));
    if (rest === '/languages') return record(json(project.languages));
    if (rest === '/repository/branches') {
      const branches = Object.entries(project.branches)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, tip]) => {
          const c = world.commits.find((x) => x.sha === tip);
          return { name, merged: false, protected: name === project.defaultBranch, default: name === project.defaultBranch, developers_can_push: false, developers_can_merge: false, can_push: true, web_url: `${GL_ROOT}/${fullPath(project)}/-/tree/${name}`, commit: c === undefined ? { id: tip } : commitJson(c, false) };
        });
      const pg = offsetPage(url, branches, world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    if (rest === '/repository/commits') {
      for (const forbidden of ['since', 'until']) if (url.searchParams.has(forbidden)) violations.push(`GET ${path} commits with ${forbidden}`);
      const ref = url.searchParams.get('ref_name');
      if (ref === null) violations.push(`GET ${path} commits without ref_name`);
      const tip = ref === null ? project.branches[project.defaultBranch] : (project.branches[ref] ?? (/^[0-9a-f]{40}$/.test(ref) ? ref : undefined));
      if (tip === undefined) return record(glError(404, '404 Ref Not Found'));
      const pg = offsetPage(url, reachable(world, tip).map((c) => commitJson(c, url.searchParams.get('with_stats') === 'true')), world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    const commitMatch = /^\/repository\/commits\/([0-9a-f]{40})$/.exec(rest);
    if (commitMatch !== null) {
      const c = world.commits.find((x) => x.sha === commitMatch[1]);
      return record(c === undefined ? glError(404, '404 Commit Not Found') : json(commitJson(c, url.searchParams.get('stats') !== 'false')));
    }
    if (rest === '/merge_requests') {
      const list = world.mergeRequests.filter((m) => m.projectId === project.id);
      const pg = offsetPage(url, filterMrs(url, list).map((m) => mrJson(world, m)), world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    const mrMatch = /^\/merge_requests\/(\d+)(\/[a-z_]+)?$/.exec(rest);
    if (mrMatch === null) return record(glError(404, '404 Not Found'));
    const mr = world.mergeRequests.find((m) => m.projectId === project.id && m.iid === Number(mrMatch[1]));
    if (mr === undefined) return record(glError(404, '404 Not found'));
    const sub = mrMatch[2] ?? '';
    if (sub === '') return record(json(mrJson(world, mr)));
    if (sub === '/commits') {
      const items = mr.commits.map((s) => world.commits.find((c) => c.sha === s)).filter((c): c is GlWorldCommit => c !== undefined);
      const pg = offsetPage(url, items.map((c) => commitJson(c, false)), world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    if (sub === '/approvals') {
      if (world.edition === 'ce') {
        // The Free-tier answer: who approved, without `approved_at` and without the rule fields.
        return record(
          json({
            id: mr.id,
            iid: mr.iid,
            project_id: mr.projectId,
            title: `Synthetic merge request ${mr.iid}`,
            state: mr.state,
            created_at: mr.createdAt,
            updated_at: mr.updatedAt,
            merge_status: 'can_be_merged',
            approved: mr.approvals.length > 0,
            approved_by: mr.approvals.map((a) => ({ user: userJson(a.user) })),
            user_has_approved: mr.approvals.some((a) => a.user.id === world.viewer.id),
            user_can_approve: false,
          }),
        );
      }
      return record(
        json({
          id: mr.id,
          iid: mr.iid,
          project_id: mr.projectId,
          title: `Synthetic merge request ${mr.iid}`,
          state: mr.state,
          created_at: mr.createdAt,
          updated_at: mr.updatedAt,
          merge_status: 'can_be_merged',
          approved: mr.approvals.length > 0,
          approvals_required: 0,
          approvals_left: 0,
          require_password_to_approve: false,
          approved_by: mr.approvals.map((a) => ({ user: userJson(a.user), approved_at: a.at })),
          suggested_approvers: [],
          approvers: [],
          approver_groups: [],
          user_has_approved: mr.approvals.some((a) => a.user.id === world.viewer.id),
          user_can_approve: false,
          approval_rules_left: [],
          has_approval_rules: false,
          merge_request_approvers_available: true,
          multiple_approval_rules_available: true,
        }),
      );
    }
    if (sub === '/reviewers') {
      return record(json(mr.reviewers.map((r) => ({ user: userJson(r.user), state: r.state, created_at: mr.createdAt }))));
    }
    if (sub === '/discussions') {
      const pg = offsetPage(url, discussionsJson(mr), world.pageCap);
      return record(json(pg.items, 200, pg.headers));
    }
    return record(glError(404, '404 Not Found'));
  });
  return server;
}
