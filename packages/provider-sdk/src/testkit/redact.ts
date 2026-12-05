// Redaction for recorded fixtures (report §11.7, §16): fixtures committed to the repo carry synthetic identities only.
// Two passes per exchange: collect logins and repository names, then rewrite every string, number and header.
// Mappings live in the RedactionContext so one recording session stays consistent across exchanges.
import type { FixtureExchange, FixtureRequest, FixtureResponse } from './exchange.js';

export interface RedactionContext {
  /** lowercase login -> octocat-N */
  readonly logins: Map<string, string>;
  /** lowercase email -> userN@example.invalid */
  readonly emails: Map<string, string>;
  /** original numeric id -> 10000+N */
  readonly numericIds: Map<number, number>;
  /** original string node id -> NODE_N */
  readonly nodeIds: Map<string, string>;
  /** lowercase repository name -> repo-N */
  readonly repoNames: Map<string, string>;
  /** person display name -> User N */
  readonly personNames: Map<string, string>;
}

export function createRedactionContext(): RedactionContext {
  return {
    logins: new Map(),
    emails: new Map(),
    numericIds: new Map(),
    nodeIds: new Map(),
    repoNames: new Map(),
    personNames: new Map(),
  };
}

const DROPPED_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-github-request-id',
  'x-request-id',
  'x-gitlab-meta',
  'cf-ray',
  'x-amz-cf-id',
]);
/** String values only: `owner` as a string is a login (e.g. GraphQL variables); as an object it is walked. */
const LOGIN_KEYS = new Set(['login', 'username', 'owner', 'owner_login', 'author_login']);
const FULL_NAME_KEYS = new Set(['full_name', 'fullName', 'nameWithOwner', 'path_with_namespace']);
const FREE_TEXT_KEYS = new Set([
  'message',
  'messageHeadline',
  'messageBody',
  'title',
  'body',
  'bodyText',
  'description',
  'bio',
  'company',
  'location',
  'blog',
  'twitter_username',
  'twitterUsername',
  'websiteUrl',
]);
const PERSON_NAME_KEYS = new Set(['name', 'displayName', 'display_name', 'author_name', 'committer_name']);
const BROWSER_URL_KEY = /^(html_?url|web_?url|htmlUrl|webUrl|url)$/i;
const AVATAR_KEY = /^avatar_?url$/i;
const NUMERIC_ID_KEY = /^(id|databaseId)$|_id$|Id$/;
const NODE_ID_KEY = /^(node_id|nodeId|id)$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|ATATT[A-Za-z0-9_=-]{16,})/g;
const CONVENTIONAL_RE = /^([a-z]+)(?:\([^)]*\))?(!?):\s/;
const TRAILER_RE = /^([A-Za-z][A-Za-z-]*):\s+(.*)$/;
const LOREM = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua';

type Json = unknown;

// ---------- mapping helpers ----------

function mapLogin(ctx: RedactionContext, login: string): string {
  const k = login.toLowerCase();
  let v = ctx.logins.get(k);
  if (v === undefined) {
    v = `octocat-${ctx.logins.size + 1}`;
    ctx.logins.set(k, v);
  }
  return v;
}

function mapEmail(ctx: RedactionContext, email: string): string {
  const k = email.toLowerCase();
  if (k.endsWith('@example.invalid') || k.endsWith('@example.com')) return email;
  let v = ctx.emails.get(k);
  if (v === undefined) {
    v = `user${ctx.emails.size + 1}@example.invalid`;
    ctx.emails.set(k, v);
  }
  return v;
}

function mapRepoName(ctx: RedactionContext, name: string): string {
  const k = name.toLowerCase();
  let v = ctx.repoNames.get(k);
  if (v === undefined) {
    v = `repo-${ctx.repoNames.size + 1}`;
    ctx.repoNames.set(k, v);
  }
  return v;
}

function mapNumericId(ctx: RedactionContext, id: number): number {
  let v = ctx.numericIds.get(id);
  if (v === undefined) {
    v = 10000 + ctx.numericIds.size + 1;
    ctx.numericIds.set(id, v);
  }
  return v;
}

function mapNodeId(ctx: RedactionContext, id: string): string {
  let v = ctx.nodeIds.get(id);
  if (v === undefined) {
    v = `NODE_${ctx.nodeIds.size + 1}`;
    ctx.nodeIds.set(id, v);
  }
  return v;
}

function mapPersonName(ctx: RedactionContext, name: string): string {
  let v = ctx.personNames.get(name);
  if (v === undefined) {
    v = `User ${ctx.personNames.size + 1}`;
    ctx.personNames.set(name, v);
  }
  return v;
}

function mapFullName(ctx: RedactionContext, full: string): string {
  const slash = full.indexOf('/');
  if (slash <= 0 || slash === full.length - 1) return full;
  const owners = full.slice(0, full.lastIndexOf('/')).split('/').map((o) => mapLogin(ctx, o));
  return `${owners.join('/')}/${mapRepoName(ctx, full.slice(full.lastIndexOf('/') + 1))}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------- pass 1: collect identities ----------

function collect(ctx: RedactionContext, value: Json): void {
  if (Array.isArray(value)) {
    for (const v of value) collect(ctx, v);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v !== '') {
      if (LOGIN_KEYS.has(k)) mapLogin(ctx, v);
      else if (FULL_NAME_KEYS.has(k)) mapFullName(ctx, v);
    } else if (typeof v === 'number') {
      if (NUMERIC_ID_KEY.test(k) && Number.isInteger(v)) mapNumericId(ctx, v);
    } else {
      collect(ctx, v);
    }
  }
}

// ---------- pass 2: rewrite ----------

/** Replaces tokens, emails, known `owner/name` pairs and known logins (whole words) inside free-form text. */
function scrubText(ctx: RedactionContext, s: string): string {
  let out = s.replace(TOKEN_RE, '[REDACTED]');
  out = out.replace(EMAIL_RE, (m) => mapEmail(ctx, m));
  const logins = [...ctx.logins.keys()].sort((a, b) => b.length - a.length);
  const repos = [...ctx.repoNames.keys()].sort((a, b) => b.length - a.length);
  for (const login of logins) {
    for (const repo of repos) {
      const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(login)}/${escapeRegExp(repo)}(?![A-Za-z0-9_-])`, 'gi');
      out = out.replace(re, `${ctx.logins.get(login) as string}/${ctx.repoNames.get(repo) as string}`);
    }
  }
  for (const login of logins) {
    const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(login)}(?![A-Za-z0-9_-])`, 'gi');
    out = out.replace(re, ctx.logins.get(login) as string);
  }
  return out;
}

/** Rewrites path segments (logins, repository names after an owner), query values and optionally the host. */
function scrubUrl(ctx: RedactionContext, raw: string, browserHost: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return scrubText(ctx, raw);
  }
  url.username = '';
  url.password = '';
  const segments = url.pathname.split('/');
  const mapped = segments.map((seg, i) => {
    const decoded = safeDecode(seg);
    const lower = decoded.toLowerCase();
    if (ctx.logins.has(lower)) return ctx.logins.get(lower) as string;
    const prev = safeDecode(segments[i - 1] ?? '').toLowerCase();
    const prevIsOwner = ctx.logins.has(prev) || [...ctx.logins.values()].includes(prev);
    if (prevIsOwner && ctx.repoNames.has(lower)) return ctx.repoNames.get(lower) as string;
    if (/^\d{4,}$/.test(decoded) && ctx.numericIds.has(Number(decoded))) return String(ctx.numericIds.get(Number(decoded)));
    if (EMAIL_RE.test(decoded)) {
      EMAIL_RE.lastIndex = 0;
      return encodeURIComponent(scrubText(ctx, decoded));
    }
    return seg;
  });
  url.pathname = mapped.join('/');
  const params = new URLSearchParams();
  for (const [k, v] of url.searchParams) params.append(k, scrubText(ctx, v));
  url.search = params.toString();
  url.hash = '';
  if (browserHost) url.host = 'example.com';
  return url.href;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function loremOf(length: number): string {
  if (length === 0) return '';
  if (length <= 24) return 'lorem ipsum';
  if (length <= 72) return 'lorem ipsum dolor sit amet';
  return LOREM;
}

/** Free text: lorem by length class; commit messages keep the conventional type, subject/body split and trailer keys. */
function loremText(ctx: RedactionContext, s: string): string {
  const [subject = '', ...restParts] = s.split(/\r?\n\r?\n/);
  const conventional = CONVENTIONAL_RE.exec(subject);
  const prefix = conventional === null ? '' : `${conventional[1] as string}${conventional[2] as string}: `;
  const outSubject = prefix + loremOf(subject.length - prefix.length);
  if (restParts.length === 0) return outSubject;
  const paragraphs = restParts.map((p) => {
    const lines = p.split(/\r?\n/);
    if (lines.every((l) => TRAILER_RE.test(l))) {
      return lines
        .map((l) => {
          const m = TRAILER_RE.exec(l) as RegExpExecArray;
          const email = (m[2] as string).match(EMAIL_RE)?.[0];
          return `${m[1] as string}: ${email === undefined ? 'redacted' : `Redacted <${mapEmail(ctx, email)}>`}`;
        })
        .join('\n');
    }
    return loremOf(p.length);
  });
  return [outSubject, ...paragraphs].join('\n\n');
}

function isPersonObject(parent: Record<string, unknown>): boolean {
  return 'email' in parent || 'login' in parent || 'username' in parent || 'avatar_url' in parent;
}

function rewrite(ctx: RedactionContext, value: Json, key: string | undefined, parent: Record<string, unknown> | undefined): Json {
  if (Array.isArray(value)) return value.map((v) => rewrite(ctx, v, key, parent));
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = rewrite(ctx, v, k, obj);
    return out;
  }
  if (typeof value === 'number') {
    if (key !== undefined && NUMERIC_ID_KEY.test(key) && Number.isInteger(value)) return mapNumericId(ctx, value);
    return value;
  }
  if (typeof value !== 'string' || key === undefined) return typeof value === 'string' ? scrubText(ctx, value) : value;
  if (value === '') return value;
  if (FREE_TEXT_KEYS.has(key)) return loremText(ctx, value);
  if (PERSON_NAME_KEYS.has(key) && parent !== undefined && isPersonObject(parent)) {
    return mapPersonName(ctx, value);
  }
  if (LOGIN_KEYS.has(key)) return mapLogin(ctx, value);
  if (FULL_NAME_KEYS.has(key)) return mapFullName(ctx, value);
  if (key === 'name' && parent !== undefined && ([...FULL_NAME_KEYS].some((k) => k in parent) || typeof parent['owner'] === 'string')) {
    return mapRepoName(ctx, value);
  }
  if (AVATAR_KEY.test(key)) {
    const login = parent?.['login'];
    const n = typeof login === 'string' ? mapLogin(ctx, login).slice('octocat-'.length) : '0';
    return `https://avatars.example.com/u/${n}`;
  }
  if (NODE_ID_KEY.test(key) && !SHA_RE.test(value) && !/^\d+$/.test(value) && /^[A-Za-z0-9_=+/-]{6,}$/.test(value)) {
    return mapNodeId(ctx, value);
  }
  if (/^https?:\/\//i.test(value)) return scrubUrl(ctx, value, BROWSER_URL_KEY.test(key) && !/^url$/i.test(key));
  if (ctx.nodeIds.has(value)) return ctx.nodeIds.get(value) as string;
  return scrubText(ctx, value);
}

function rewriteHeaders(ctx: RedactionContext, headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_HEADERS.has(lower)) continue;
    if (lower === 'link') {
      out[lower] = value.replace(/<([^>]*)>/g, (_m, u: string) => `<${scrubUrl(ctx, u, false)}>`);
    } else {
      out[lower] = scrubText(ctx, value);
    }
  }
  return out;
}

/**
 * Returns a redacted copy of one exchange. Logins become `octocat-N`, emails `userN@example.invalid`, numeric ids
 * `10000+N`, node ids `NODE_N`, repository names `repo-N`, avatars and browser URLs move to example.com, free text
 * (messages, titles, bodies, descriptions) becomes lorem by length class, token-shaped strings become `[REDACTED]`,
 * and authorization, cookie and request-id headers are dropped. The API origin of URLs is kept so fixtures match.
 */
export function redactExchange(ex: FixtureExchange, ctx: RedactionContext): FixtureExchange {
  collect(ctx, ex.response.body);
  collect(ctx, ex.request.graphql?.variables);

  const request: FixtureRequest = { method: ex.request.method, url: scrubUrl(ctx, ex.request.url, false) };
  if (ex.request.graphql !== undefined) {
    request.graphql =
      ex.request.graphql.variables === undefined
        ? { documentId: ex.request.graphql.documentId }
        : {
            documentId: ex.request.graphql.documentId,
            variables: rewrite(ctx, ex.request.graphql.variables, undefined, undefined) as Record<string, unknown>,
          };
  }
  if (ex.request.bodyText !== undefined) request.bodyText = scrubText(ctx, ex.request.bodyText);

  const response: FixtureResponse = { status: ex.response.status };
  const headers = rewriteHeaders(ctx, ex.response.headers);
  if (headers !== undefined) response.headers = headers;
  if (ex.response.body !== undefined) response.body = rewrite(ctx, ex.response.body, undefined, undefined);
  if (ex.response.bodyText !== undefined) response.bodyText = scrubText(ctx, ex.response.bodyText);
  return { request, response };
}
