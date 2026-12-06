// Request guard (§9.5, §11.7): origin pinning, route allow-list, query rules, persisted GraphQL documents and
// same-origin redirects. Every request goes through it, pagination URLs included (paginators call `send`).
import type { AllowedRoute, AllowedRouteCategory, ProviderManifest, QueryRules } from '../contract.js';
import type { HttpClient, HttpRequest, HttpResponse, TransportObserver } from '../infra.js';
import { isReadOnlyGraphqlDocument } from './graphql-document.js';
import { RouteDeniedError } from './route-denied.js';

const CREDENTIAL_PARAMS = new Set(['token', 'access_token', 'private_token']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

export interface RequestPolicy {
  manifest: ProviderManifest;
  baseUrl: URL;
  categories: readonly AllowedRouteCategory[];
  graphqlDocuments?: Readonly<Record<string, string>>;
}

/**
 * One transport attempt of an outbound request as seen by the guard (report §11.6 outbound audit log, P6). It carries
 * no token, header, query value or concrete path: only the method, the host, the matched allow-list pattern, its
 * category, the attempt's status, duration and number.
 */
export interface OutboundAuditEntry {
  method: HttpRequest['method'];
  host: string;
  /** The `pathPattern` of the matched `allowedRoutes` entry, e.g. `/repos/{owner}/{repo}/commits`. */
  routeId: string;
  category: AllowedRouteCategory;
  /** The attempt's response status, or null when it produced none (network error, timeout, abort). */
  status: number | null;
  durationMs: number;
  /** 1-based attempt number within one request handed to the transport; each redirect hop counts from 1 again. */
  attempt: number;
}

export interface GuardedHttpClientOptions extends RequestPolicy {
  inner: HttpClient;
  /**
   * Called once per transport attempt: the guard hands `inner.send` a TransportObserver and records every attempt it
   * reports, transport-level retries included, as its own entry (attempt 1, 2, ...). When the inner client reports no
   * attempt at all (a client that ignores the observer), the guard records exactly one entry with attempt 1 from its
   * own timing. Each followed redirect is a separate request with its own attempts. Errors thrown by the callback are
   * swallowed.
   */
  audit?: (entry: OutboundAuditEntry) => void;
  /** Milliseconds for `durationMs` (default `performance.now`). */
  now?: () => number;
}

interface CompiledRoute {
  route: AllowedRoute;
  side: 'api' | 'auth';
  segments: Array<RegExp | string>;
  query: Map<string, { re: RegExp; required: boolean; repeatable: boolean }>;
}

interface CompiledPolicy {
  apiOrigin: string;
  apiPrefix: string;
  authOrigin: string | null;
  authPrefix: string;
  routes: CompiledRoute[];
  graphqlDocuments: Readonly<Record<string, string>>;
  readOnlyCache: Map<string, boolean>;
}

/**
 * Wraps a transport with the request guard. Before `inner.send`, each request must pass {@link assertRequestAllowed}
 * for the given categories. 301/302/303/307/308 responses are followed at most 3 times, only when the `Location` URL
 * passes the same checks; otherwise `redirect_denied`. A caller's `observer` receives every attempt the inner transport
 * reports, for each hop.
 */
export function createGuardedHttpClient(o: GuardedHttpClientOptions): HttpClient {
  const policy = compilePolicy(o);
  const { inner, audit } = o;
  const now = o.now ?? (() => performance.now());

  async function sendOnce(req: HttpRequest, route: AllowedRoute, signal: AbortSignal, outer?: TransportObserver): Promise<HttpResponse> {
    if (audit === undefined) return inner.send(req, signal, outer);
    const record = (attempt: number, status: number | null, durationMs: number): void => {
      try {
        audit({ method: req.method, host: req.url.host, routeId: route.pathPattern, category: route.category, status, durationMs, attempt });
      } catch {
        // The audit log never breaks a request.
      }
    };
    const started = now();
    let reported = 0;
    let settled = false;
    const observer: TransportObserver = {
      onAttempt(a) {
        // A report after `inner.send` settled cannot be told apart from a fabricated one: ignore it.
        if (settled) return;
        reported += 1;
        const status = typeof a.status === 'number' && Number.isFinite(a.status) ? a.status : null;
        const durationMs = Number.isFinite(a.durationMs) ? Math.max(0, Math.round(a.durationMs)) : 0;
        record(reported, status, durationMs);
        if (outer === undefined) return;
        try {
          outer.onAttempt(a);
        } catch {
          // A caller's observer never breaks a request either.
        }
      },
    };
    let status: number | null = null;
    try {
      const res = await inner.send(req, signal, observer);
      status = res.status;
      return res;
    } finally {
      settled = true;
      // Fallback for a transport that does not report attempts: one entry, so the request is still audited.
      if (reported === 0) record(1, status, Math.max(0, Math.round(now() - started)));
    }
  }

  return {
    async send(req: HttpRequest, signal: AbortSignal, observer?: TransportObserver): Promise<HttpResponse> {
      let current = req;
      let res = await sendOnce(current, check(policy, req), signal, observer);
      for (let hops = 0; REDIRECT_STATUSES.has(res.status); hops++) {
        const location = res.headers['location'];
        if (location === undefined || location === '') return res;
        if (hops >= MAX_REDIRECTS) throw new RouteDeniedError('redirect_denied');
        let next: HttpRequest;
        let route: AllowedRoute;
        try {
          next = redirectRequest(current, res.status, new URL(location, current.url));
          route = check(policy, next);
        } catch {
          throw new RouteDeniedError('redirect_denied');
        }
        current = next;
        res = await sendOnce(current, route, signal, observer);
      }
      return res;
    },
  };
}

/** Throws RouteDeniedError unless the request is allowed by the policy (same checks as the guarded client). */
export function assertRequestAllowed(policy: RequestPolicy, req: HttpRequest): void {
  check(compilePolicy(policy), req);
}

function redirectRequest(prev: HttpRequest, status: number, url: URL): HttpRequest {
  const keepMethod = status === 307 || status === 308 || prev.method === 'GET' || prev.method === 'HEAD';
  if (keepMethod) {
    const next: HttpRequest = { method: prev.method, url, headers: { ...prev.headers } };
    if (prev.body !== undefined) next.body = prev.body;
    return next;
  }
  const headers = { ...prev.headers };
  delete headers['content-type'];
  delete headers['content-length'];
  return { method: 'GET', url, headers };
}

// ---------- compilation ----------

function trimPrefix(pathname: string): string {
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

function compilePolicy(o: RequestPolicy): CompiledPolicy {
  let authOrigin: string | null = null;
  let authPrefix = '';
  if (o.manifest.authOrigin !== undefined) {
    const u = new URL(o.manifest.authOrigin);
    authOrigin = u.origin;
    authPrefix = trimPrefix(u.pathname);
  }
  const allowed = new Set(o.categories);
  const routes: CompiledRoute[] = [];
  for (const route of o.manifest.allowedRoutes) {
    if (!allowed.has(route.category)) continue;
    const side = (route.category === 'token' || route.category === 'revoke') && route.origin === 'auth' ? 'auth' : 'api';
    if (side === 'auth' && authOrigin === null) {
      throw new Error(`manifest route ${route.method} ${route.pathPattern} uses origin 'auth' but the manifest has no authOrigin`);
    }
    routes.push({
      route,
      side,
      segments: compilePath(route.pathPattern),
      query: compileQuery(route.category === 'graphql_read' ? undefined : route.query),
    });
  }
  return {
    apiOrigin: o.baseUrl.origin,
    apiPrefix: trimPrefix(o.baseUrl.pathname),
    authOrigin,
    authPrefix,
    routes,
    graphqlDocuments: o.graphqlDocuments ?? {},
    readOnlyCache: new Map(),
  };
}

const PARAM_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compilePath(pattern: string): Array<RegExp | string> {
  if (!pattern.startsWith('/')) throw new Error(`pathPattern must start with '/': ${pattern}`);
  return pattern
    .slice(1)
    .split('/')
    .map((seg) => {
      if (!seg.includes('{')) return seg;
      let src = '';
      let last = 0;
      for (const m of seg.matchAll(PARAM_RE)) {
        src += escapeRegExp(seg.slice(last, m.index)) + '([^/]+)';
        last = m.index + m[0].length;
      }
      const rest = seg.slice(last);
      if (rest.includes('{') || rest.includes('}')) throw new Error(`invalid pathPattern segment: ${seg}`);
      return new RegExp(`^${src}${escapeRegExp(rest)}$`);
    });
}

function compileQuery(rules: QueryRules | undefined): CompiledRoute['query'] {
  const out: CompiledRoute['query'] = new Map();
  for (const [name, rule] of Object.entries(rules ?? {})) {
    out.set(name, { re: new RegExp(`^(?:${rule.pattern})$`), required: rule.required === true, repeatable: rule.repeatable === true });
  }
  return out;
}

// ---------- checks ----------

/** A `{name}` value: no encoded slash or backslash, no NUL, not a dot segment. */
function isSafeParam(raw: string): boolean {
  if (raw.length === 0) return false;
  if (/%(2f|5c|00)/i.test(raw) || raw.includes('\\')) return false;
  return !/^(?:\.|%2e){1,2}$/i.test(raw);
}

function pathMatches(segments: Array<RegExp | string>, rel: string): boolean {
  if (!rel.startsWith('/')) return false;
  const parts = rel.slice(1).split('/');
  if (parts.length !== segments.length) return false;
  for (let i = 0; i < parts.length; i++) {
    const seg = segments[i] as RegExp | string;
    const part = parts[i] as string;
    if (typeof seg === 'string') {
      if (seg !== part) return false;
      continue;
    }
    const m = seg.exec(part);
    if (m === null) return false;
    for (const value of m.slice(1)) if (!isSafeParam(value ?? '')) return false;
  }
  return true;
}

function queryMatches(rules: CompiledRoute['query'], params: URLSearchParams): boolean {
  const names = new Set(params.keys());
  for (const name of names) {
    const rule = rules.get(name);
    if (rule === undefined) return false;
    const values = params.getAll(name);
    if (values.length > 1 && !rule.repeatable) return false;
    if (!values.every((v) => rule.re.test(v))) return false;
  }
  for (const [name, rule] of rules) if (rule.required && !names.has(name)) return false;
  return true;
}

/** Checks `req` against the policy; returns the matched allow-list route or throws RouteDeniedError. */
function check(p: CompiledPolicy, req: HttpRequest): AllowedRoute {
  const url = req.url;
  // 1. origin pinning (userinfo is never allowed)
  if (url.username !== '' || url.password !== '') throw new RouteDeniedError('host_mismatch');
  const onApi = url.origin === p.apiOrigin;
  const onAuth = p.authOrigin !== null && url.origin === p.authOrigin;
  if (!onApi && !onAuth) throw new RouteDeniedError('host_mismatch');
  if (url.hash !== '') throw new RouteDeniedError('query_not_allowed');

  // 2. credentials never travel in a query string, whatever the rules say
  const params = url.searchParams;
  for (const name of params.keys()) {
    if (CREDENTIAL_PARAMS.has(name.toLowerCase())) throw new RouteDeniedError('credential_in_query');
  }

  // 3. method + path against the allowed routes
  const candidates = p.routes.filter((r) => {
    if (r.route.method !== req.method) return false;
    const prefix = r.side === 'api' ? p.apiPrefix : p.authPrefix;
    if (r.side === 'api' ? !onApi : !onAuth) return false;
    if (!url.pathname.startsWith(prefix)) return false;
    return pathMatches(r.segments, url.pathname.slice(prefix.length));
  });
  if (candidates.length === 0) throw new RouteDeniedError('route_not_allowed');
  if ((req.method === 'GET' || req.method === 'HEAD') && req.body !== undefined) throw new RouteDeniedError('route_not_allowed');

  // 4. query rules (default-deny) and, for GraphQL, the persisted document
  const queryOk = candidates.filter((r) => queryMatches(r.query, params));
  if (queryOk.length === 0) throw new RouteDeniedError('query_not_allowed');
  const plain = queryOk.find((r) => r.route.category !== 'graphql_read');
  if (plain !== undefined) return plain.route;
  const graphqlRoutes = queryOk.map((r) => r.route).filter((r) => r.category === 'graphql_read');
  const matched = graphqlRoutes.find((r) => graphqlBodyAllowed(p, r.persistedQueryIds, req.body));
  if (matched === undefined) throw new RouteDeniedError('graphql_document_not_allowed');
  return matched;
}

function graphqlBodyAllowed(p: CompiledPolicy, ids: readonly string[], body: string | undefined): boolean {
  if (body === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (key !== 'query' && key !== 'variables') return false;
  const { query, variables } = obj;
  if (typeof query !== 'string') return false;
  if (variables !== undefined && variables !== null && (typeof variables !== 'object' || Array.isArray(variables))) return false;
  for (const id of ids) {
    if (!Object.hasOwn(p.graphqlDocuments, id)) continue;
    const doc = p.graphqlDocuments[id];
    if (doc !== query) continue;
    let ro = p.readOnlyCache.get(doc);
    if (ro === undefined) {
      ro = isReadOnlyGraphqlDocument(doc);
      p.readOnlyCache.set(doc, ro);
    }
    if (ro) return true;
  }
  return false;
}
