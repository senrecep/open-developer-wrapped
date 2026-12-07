import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import type {
  AliasView,
  AuthMethodView,
  ConnectionView,
  CoverageReport,
  DeviceStartResponse,
  MonthlyReportResponse,
  OptInView,
  ProviderView,
  ProvidersResponse,
  ReattributeResult,
  RepoGroup,
  RepoListItem,
  ReposResponse,
  RunView,
  ShareResponse,
  SyncOverview,
  WrappedListResponse,
  WrappedReportResponse,
  WrappedViewModel,
} from "../src/api-client";
import { SHARE_REPORT_ID, SHARE_RESPONSES } from "./fixtures/share-wrapped";
import { wrappedFull } from "./fixtures/wrapped-full";
import { wrappedMonthly } from "./fixtures/wrapped-monthly";
import { admin, authStatePath, completeSetupWizard } from "./helpers";

// ---------------------------------------------------------------------------------------------------------------
// Fixtures. All data is synthetic and lives in e2e/fixtures/*.json; provider and method ids come only from there.
// Instants are written as "@now+<seconds>s" / "@now-<seconds>s" and stamped relative to the moment they are served.
// ---------------------------------------------------------------------------------------------------------------

const FIXTURE_DIR = join(import.meta.dirname, "fixtures");

export function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8")) as T;
}

const NOW_STAMP = /^@now([+-]\d+)s$/;

export function stamp<T>(value: T, now: number = Date.now()): T {
  if (typeof value === "string") {
    const m = NOW_STAMP.exec(value);
    return (m ? new Date(now + Number(m[1]) * 1000).toISOString() : value) as T;
  }
  if (Array.isArray(value)) return value.map((v: unknown) => stamp(v, now)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stamp(v, now)])) as T;
  }
  return value;
}

interface ConnectionsFixture {
  connections: ConnectionView[];
  createdByMethod: Record<string, ConnectionView>;
  /** A connection with resolved capabilities and an opt-in (P4), not in the default list. */
  withOptIn: ConnectionView;
  /** GET /api/connections/:id/opt-ins answers by connection id. */
  optIns: Record<string, OptInView[]>;
}
interface DeviceFixture { start: DeviceStartResponse }

/** The provider under test and its methods, picked by contract fields (never by hard-coded ids). */
export function providerFixture(): {
  provider: ProviderView;
  readOnlyToken: AuthMethodView;
  writeToken: AuthMethodView;
  oauth: AuthMethodView;
} {
  const { providers } = readFixture<ProvidersResponse>("providers");
  const provider = providers[0];
  if (!provider) throw new Error("providers fixture is empty");
  const find = (pred: (m: AuthMethodView) => boolean, what: string) => {
    const m = provider.authMethods.find(pred);
    if (!m) throw new Error(`providers fixture has no ${what} method`);
    return m;
  };
  return {
    provider,
    readOnlyToken: find((m) => m.kind === "token" && m.access === "read_only", "read-only token"),
    writeToken: find((m) => m.kind === "token" && m.access === "read_write", "read-write token"),
    oauth: find((m) => m.kind === "oauth", "oauth"),
  };
}

/** The connection with resolved capabilities and a line-stats opt-in, freshly stamped. */
export function optInConnection(): ConnectionView {
  return stamp(readFixture<ConnectionsFixture>("connections").withOptIn);
}

export function initialConnections(): ConnectionView[] {
  return stamp(readFixture<ConnectionsFixture>("connections").connections);
}

// ---------------------------------------------------------------------------------------------------------------
// Mock API
// ---------------------------------------------------------------------------------------------------------------

export interface MockRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  body: unknown;
  at: number;
}
/**
 * A mock answer: JSON by default; `raw` sends a body with its own content type instead (a file download), and
 * `headers` adds response headers (Retry-After, Content-Disposition).
 */
export interface MockReply { status?: number; json: unknown; headers?: Record<string, string>; raw?: { contentType: string; body: string | Buffer } }
/** Return a reply to answer, or `undefined` to fall through to the next handler / the default behaviour. */
export type MockHandler = (req: MockRequest) => MockReply | undefined;

export interface SeenRequest { method: string; url: string; body: string | null }

/** Paths owned by the P2-P6 screens. Everything under them is answered here; nothing reaches the real server. */
const MOCKED_PATH = /^\/api\/(providers|connections|sync|identity|dashboard|repos|wrapped|reports|share|account|publications|public)(\/|$)/;
/** A 1x1 transparent PNG: the default answer for the share card image, enough for an <img> to load. */
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
/** The confirmation phrase of POST /api/account/delete-everything. */
export const DELETE_PHRASE = "DELETE EVERYTHING";
/** The instance a disconnected connection belonged to (documentation domain; the server reports it on DELETE). */
const MOCK_INSTANCE_BASE_URL = "https://code.example.com";
const YEAR_MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

const SCOPES = new Set(["all_branches", "default_branch"]);
const GROUP_KINDS = new Set(["mirror_set", "lineage", "custom"]);
const EMAIL_SHAPE = /^[^\s@<>]+@[^\s@<>]+$/;

const err = (status: number, code: string, details: Record<string, string | null> = {}): MockReply => ({ status, json: { ...details, error: code } });
const ownerKey = (v: string | null | undefined) => (v === null || v === undefined ? null : v.toLowerCase());

export class MockApi {
  readonly calls: MockRequest[] = [];
  /** Every request the browser context made (any URL), with its body: used by the token-hygiene assertions. */
  readonly seen: SeenRequest[] = [];
  readonly unhandled: string[] = [];
  readonly foreign: string[] = [];
  readonly consoleProblems: string[] = [];

  providers: ProvidersResponse = readFixture<ProvidersResponse>("providers");
  connections: ConnectionView[] = initialConnections();
  aliases: AliasView[] = readFixture<{ aliases: AliasView[] }>("aliases").aliases;
  sync: SyncOverview = stamp(readFixture<SyncOverview>("sync"));
  coverage: Record<string, CoverageReport> = stamp(readFixture<Record<string, CoverageReport>>("coverage"));
  /** GET /api/dashboard answer; the empty instance by default, specs swap in dashboard-mixed. */
  dashboard: unknown = stamp(readFixture<unknown>("dashboard-empty"));
  repos: ReposResponse = stamp(readFixture<ReposResponse>("repos"));
  /** GET /api/connections/:id/opt-ins answers (PUT updates them). */
  optIns: Record<string, OptInView[]> = structuredClone(readFixture<ConnectionsFixture>("connections").optIns);
  /** GET /api/wrapped answer. */
  wrappedList: WrappedListResponse = { reports: [], availableYears: [2025, 2024], defaultYear: 2025 };
  /** GET /api/wrapped/:id answers by id; unknown ids get 404 not_found. */
  wrappedReports: Record<string, WrappedReportResponse> = {};
  /** The view a POST /api/wrapped snapshot stores. */
  wrappedCreatedView: WrappedViewModel = wrappedFull;
  /** GET /api/reports/monthly/:yyyy-mm views by month; other past months get `monthlyDefault`. */
  monthly: Record<string, WrappedViewModel> = {};
  monthlyDefault: WrappedViewModel = wrappedMonthly;
  /** What every identity mutation reports as its attribution recompute. */
  reattribution: ReattributeResult = { attributed: 42, unattributed: 0, promoted: 3, statsJobsEnqueued: 2 };
  /**
   * Share answers (P6) per report id, keyed by the normalized query string ("" for the defaults). A query with no
   * entry is recorded as unhandled (the test fails) and answered 400 invalid_options.
   */
  shareResponses: Record<string, Record<string, ShareResponse>> = { [SHARE_REPORT_ID]: SHARE_RESPONSES };
  /** The JSON document POST /api/account/export answers with, and the file name it offers. */
  exportDocument: unknown = { format: "odw-export", version: 1, exportedAt: "2026-01-02T10:00:00.000Z", migrationCount: 1, tables: {} };
  exportFilename = "odw-export-2026-01-02.json";
  /** `backupsRemain` of a successful delete-everything. */
  backupsRemain = true;

  private readonly overrides: { method: string; path: string | RegExp; handler: MockHandler }[] = [];
  private runSeq = 0;
  private groupSeq = 0;
  private aliasSeq = 0;
  private wrappedSeq = 0;

  constructor(private readonly origin: string) {}

  /** Register a handler that takes precedence over the defaults (latest registration wins). */
  on(method: string, path: string | RegExp, handler: MockHandler): void {
    this.overrides.unshift({ method, path, handler });
  }

  callsTo(method: string, path: string | RegExp): MockRequest[] {
    return this.calls.filter((c) => c.method === method && matches(path, c.path));
  }

  /** The connection the server would create for `methodId` (from fixtures/connections.json), freshly stamped. */
  created(methodId: string): ConnectionView {
    const c = readFixture<ConnectionsFixture>("connections").createdByMethod[methodId];
    if (!c) throw new Error(`connections fixture has no createdByMethod entry for ${methodId}`);
    return stamp(c);
  }

  deviceStart(): DeviceStartResponse {
    return stamp(readFixture<DeviceFixture>("device").start);
  }

  async install(context: BrowserContext, page: Page): Promise<void> {
    context.on("request", (r) => this.seen.push({ method: r.method(), url: r.url(), body: r.postData() }));
    // Anything leaving the app's own origin (a provider host, a CDN, ...) is blocked and fails the test.
    // blob: and data: URLs are made by the page itself (the share PNG export) and never leave the browser.
    await context.route(
      (url) => url.origin !== this.origin && url.protocol !== "blob:" && url.protocol !== "data:",
      (route) => {
        this.foreign.push(route.request().url());
        return route.abort("blockedbyclient");
      },
    );
    await page.route(
      (url) => url.origin === this.origin && MOCKED_PATH.test(url.pathname),
      (route) => this.handle(route),
    );
    page.on("console", (m) => {
      if (m.type() === "error" && /Content Security Policy|Refused to/i.test(m.text())) this.consoleProblems.push(m.text());
    });
    page.on("pageerror", (e) => this.consoleProblems.push(`pageerror: ${e.message}`));
    // Some CSP refusals (a blocked inline style set through the CSSOM, a font) never reach the console in every engine;
    // the securitypolicyviolation event always fires, so it is reported as a console error the listener above catches.
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        console.error(`Refused by Content Security Policy: ${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
      });
    });
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const raw = request.postData();
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const req: MockRequest = { method: request.method(), path: url.pathname, search: url.searchParams, body, at: Date.now() };
    this.calls.push(req);
    let reply: MockReply | undefined;
    for (const o of this.overrides) {
      if (o.method === req.method && matches(o.path, req.path)) {
        reply = o.handler(req);
        if (reply) break;
      }
    }
    reply ??= this.defaultReply(req);
    if (!reply) {
      this.unhandled.push(`${req.method} ${req.path}${url.search}`);
      reply = err(501, "unhandled_in_mock");
    }
    const status = reply.status ?? 200;
    const headers = reply.headers ?? {};
    if (status === 204) await route.fulfill({ status, headers });
    else if (reply.raw) await route.fulfill({ status, headers, contentType: reply.raw.contentType, body: reply.raw.body });
    else await route.fulfill({ status, headers, contentType: "application/json", body: JSON.stringify(reply.json) });
  }

  private defaultReply(req: MockRequest): MockReply | undefined {
    const { method, path } = req;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/providers") return { json: this.providers };
    const wrapped = this.wrappedReply(req);
    if (wrapped) return wrapped;
    if (method === "GET" && (m = /^\/api\/share\/([^/]+)$/.exec(path))) return this.shareReply(decodeURIComponent(m[1] ?? ""), req);
    if (method === "GET" && /^\/api\/share\/[^/]+\/card\.png$/.test(path)) {
      return { json: null, headers: { "Cache-Control": "no-store" }, raw: { contentType: "image/png", body: TINY_PNG } };
    }
    // Publishing (a later slice): nothing is published unless a test overrides these.
    if (method === "GET" && /^\/api\/publications\/[^/]+$/.test(path)) return { json: { publication: null } };
    if ((method === "PUT" || method === "DELETE") && /^\/api\/publications\/[^/]+$/.test(path)) return err(404, "not_found");
    if (method === "GET" && /^\/api\/public\/[^/]+$/.test(path)) return err(404, "not_found");
    if (method === "POST" && path === "/api/account/export") return this.exportReply(req.body);
    if (method === "POST" && path === "/api/account/delete-everything") return this.deleteEverythingReply(req.body);
    if (method === "GET" && (m = /^\/api\/connections\/([^/]+)\/opt-ins$/.exec(path))) {
      const list = this.optIns[decodeURIComponent(m[1] ?? "")];
      return list ? { json: { optIns: list } } : err(404, "not_found");
    }
    if (method === "PUT" && (m = /^\/api\/connections\/([^/]+)\/opt-ins\/([^/]+)$/.exec(path))) {
      return this.setOptIn(decodeURIComponent(m[1] ?? ""), decodeURIComponent(m[2] ?? ""), req.body);
    }
    if (method === "GET" && path === "/api/connections") return { json: { connections: this.connections } };
    if (method === "POST" && path === "/api/connections/token") return this.connectToken(req.body);
    if (method === "POST" && path === "/api/connections/device/start") return { json: this.deviceStart() };
    if (method === "POST" && path === "/api/connections/device/poll") return { json: { status: "pending" } };
    if (method === "GET" && (m = /^\/api\/connections\/([^/]+)\/coverage$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const report = this.coverage[id];
      if (report) return { json: report };
      const conn = this.connections.find((c) => c.id === id);
      if (!conn) return err(404, "not_found");
      // Like the server: a connection whose coverage was never checked gets an empty report with no check time.
      return { json: { connectionId: id, authMethodId: conn.authMethodId, writeCapable: conn.writeCapable, generatedAt: null, reachableCount: 0, excludedCount: 0, unreachable: [], restricted: [] } };
    }
    if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/sync$/.exec(path))) return this.syncNow(decodeURIComponent(m[1] ?? ""));
    if (method === "PATCH" && (m = /^\/api\/connections\/([^/]+)$/.exec(path))) return this.rename(decodeURIComponent(m[1] ?? ""), req.body);
    if (method === "DELETE" && (m = /^\/api\/connections\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const data = req.search.get("data");
      if (data !== "keep" && data !== "delete") return err(400, "invalid_body");
      if (!this.connections.some((c) => c.id === id)) return err(404, "not_found");
      this.connections = this.connections.filter((c) => c.id !== id);
      return { json: { revoke: "revoked", dataDeleted: data === "delete", instanceBaseUrl: MOCK_INSTANCE_BASE_URL } };
    }
    if (method === "POST" && (m = /^\/api\/sync\/runs\/([^/]+)\/cancel$/.exec(path))) return this.cancel(decodeURIComponent(m[1] ?? ""));
    if (method === "GET" && path === "/api/sync") {
      const id = req.search.get("connectionId");
      if (!id) return { json: this.sync };
      const runs = this.sync.runs.filter((r) => r.connectionId === id);
      const runIds = new Set(runs.map((r) => r.runId));
      return {
        json: {
          runs,
          jobs: this.sync.jobs.filter((j) => runIds.has(j.runId)),
          issues: this.sync.issues.filter((i) => i.connectionId === id),
          rateLimits: this.sync.rateLimits.filter((l) => l.connectionId === id),
        },
      };
    }
    if (method === "GET" && path === "/api/identity/aliases") return { json: { aliases: this.aliases } };
    if (method === "POST" && path === "/api/identity/aliases") return this.addAlias(req.body);
    if (method === "POST" && path === "/api/identity/aliases/confirm-all") {
      let confirmed = 0;
      this.aliases = this.aliases.map((a) => (a.status === "suggested" ? (confirmed++, { ...a, status: "confirmed" }) : a));
      return { json: { confirmed, aliases: this.aliases, reattribution: this.reattribution } };
    }
    if (method === "POST" && (m = /^\/api\/identity\/aliases\/([^/]+)\/(confirm|reject)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const status = m[2] === "confirm" ? "confirmed" : "rejected";
      const alias = this.aliases.find((a) => a.id === id);
      if (!alias) return err(404, "not_found");
      this.aliases = this.aliases.map((a) => (a.id === id ? { ...a, status } : a));
      return { json: { alias: { ...alias, status }, reattribution: this.reattribution } };
    }
    if (method === "GET" && path === "/api/dashboard") return { json: this.dashboard };
    if (method === "GET" && path === "/api/repos") return { json: this.repos };
    if (method === "PUT" && path === "/api/repos/settings") return this.repoSettings(req.body);
    if (method === "POST" && path === "/api/repos/groups") return this.createGroup(req.body);
    if (method === "DELETE" && (m = /^\/api\/repos\/groups\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      if (!this.repos.groups.some((g) => g.id === id)) return err(404, "not_found");
      this.repos = {
        ...this.repos,
        groups: this.repos.groups.filter((g) => g.id !== id),
        repos: this.repos.repos.map((r) => ({ ...r, groupIds: r.groupIds.filter((g) => g !== id) })),
      };
      return { status: 204, json: null };
    }
    if (method === "PATCH" && (m = /^\/api\/repos\/([^/]+)$/.exec(path))) return this.patchRepo(decodeURIComponent(m[1] ?? ""), req.body);
    return undefined;
  }

  private addAlias(body: unknown): MockReply {
    const b = (body ?? {}) as Record<string, unknown>;
    const email = typeof b["email"] === "string" ? b["email"].trim() : "";
    if (b["kind"] !== "email" || !EMAIL_SHAPE.test(email)) return err(400, "invalid_alias");
    if (this.aliases.some((a) => a.kind === "email" && a.value.toLowerCase() === email.toLowerCase())) return err(409, "alias_exists");
    const alias: AliasView = { id: `alias-new-${++this.aliasSeq}`, kind: "email", value: email, status: "confirmed", source: "manual", connectionId: null, evidenceCount: 0 };
    this.aliases = [...this.aliases, alias];
    return { status: 201, json: { alias, reattribution: this.reattribution } };
  }

  private patchRepo(id: string, body: unknown): MockReply {
    const repo = this.repos.repos.find((r) => r.id === id);
    if (!repo) return err(404, "not_found");
    const b = (body ?? {}) as Record<string, unknown>;
    const keys = Object.keys(b);
    if (keys.length === 0 || keys.some((k) => k !== "scope" && k !== "excluded")) return err(400, "invalid_body");
    let next: RepoListItem = { ...repo };
    if ("scope" in b) {
      if (b["scope"] === null) next = { ...next, scope: this.repos.defaultScope, scopeSource: "default" };
      else if (typeof b["scope"] === "string" && SCOPES.has(b["scope"])) next = { ...next, scope: b["scope"] as RepoListItem["scope"], scopeSource: "override" };
      else return err(400, "invalid_body");
    }
    if ("excluded" in b) {
      if (typeof b["excluded"] !== "boolean") return err(400, "invalid_body");
      next = { ...next, excluded: b["excluded"] };
    }
    this.repos = { ...this.repos, repos: this.repos.repos.map((r) => (r.id === id ? next : r)) };
    return { json: next };
  }

  private repoSettings(body: unknown): MockReply {
    const b = (body ?? {}) as Record<string, unknown>;
    let next = { ...this.repos };
    if ("defaultScope" in b) {
      if (typeof b["defaultScope"] !== "string" || !SCOPES.has(b["defaultScope"])) return err(400, "invalid_body");
      const scope = b["defaultScope"] as ReposResponse["defaultScope"];
      next = { ...next, defaultScope: scope, repos: next.repos.map((r) => (r.scopeSource === "default" ? { ...r, scope } : r)) };
    }
    if ("exclusionMode" in b) {
      if (b["exclusionMode"] !== "sha_set" && b["exclusionMode"] !== "this_copy_only") return err(400, "invalid_body");
      next = { ...next, exclusionMode: b["exclusionMode"] };
    }
    this.repos = next;
    return { json: next };
  }

  private createGroup(body: unknown): MockReply {
    const b = (body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b["repositoryIds"]) ? (b["repositoryIds"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (typeof b["name"] !== "string" || b["name"].trim() === "" || typeof b["kind"] !== "string" || !GROUP_KINDS.has(b["kind"])) return err(400, "invalid_body");
    // Like the server: ids are deduplicated, fewer than two distinct ones is a malformed body, and a repository can
    // be in only one group of each non-custom kind.
    if (ids.length < 2) return err(400, "invalid_body");
    if (ids.some((id) => !this.repos.repos.some((r) => r.id === id))) return err(404, "repository_not_found");
    if (new Set(ids).size < 2) return err(400, "invalid_body");
    if (b["kind"] !== "custom" && this.repos.groups.some((g) => g.kind === b["kind"] && g.repositoryIds.some((id) => ids.includes(id)))) {
      return err(409, "group_conflict");
    }
    const group: RepoGroup = { id: `group-new-${++this.groupSeq}`, name: b["name"].trim(), kind: b["kind"] as RepoGroup["kind"], repositoryIds: [...new Set(ids)] };
    this.repos = {
      ...this.repos,
      groups: [...this.repos.groups, group],
      repos: this.repos.repos.map((r) => (group.repositoryIds.includes(r.id) ? { ...r, groupIds: [...r.groupIds, group.id] } : r)),
    };
    return { status: 201, json: group };
  }

  /** Wrapped snapshots (K3): list, create, read (404 for unknown ids), delete, and the live monthly report. */
  private wrappedReply(req: MockRequest): MockReply | undefined {
    const { method, path } = req;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/wrapped") return { json: this.wrappedList };
    if (method === "POST" && path === "/api/wrapped") {
      const b = req.body;
      if (b === null || typeof b !== "object") return err(400, "invalid_body");
      const year = (b as Record<string, unknown>)["year"];
      if (year !== undefined && (typeof year !== "number" || !this.wrappedList.availableYears.includes(year))) return err(400, "invalid_body");
      this.wrappedSeq += 1;
      const id = `wr-new-${this.wrappedSeq}`;
      const view = this.wrappedCreatedView;
      const createdAt = new Date().toISOString();
      this.wrappedReports[id] = { meta: { id, kind: "wrapped", createdAt, config: b as WrappedReportResponse["meta"]["config"] }, view, stale: { stale: false, reason: null } };
      this.wrappedList = {
        ...this.wrappedList,
        reports: [{ id, kind: "wrapped", periodLabel: view.period.label, periodStart: view.period.start, periodEnd: view.period.end, createdAt }, ...this.wrappedList.reports],
      };
      return { status: 201, json: { id } };
    }
    if ((m = /^\/api\/wrapped\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const report = this.wrappedReports[id];
      if (method === "GET") return report ? { json: report } : err(404, "not_found");
      if (method === "DELETE") {
        if (!report && !this.wrappedList.reports.some((r) => r.id === id)) return err(404, "not_found");
        delete this.wrappedReports[id];
        this.wrappedList = { ...this.wrappedList, reports: this.wrappedList.reports.filter((r) => r.id !== id) };
        return { status: 204, json: null };
      }
    }
    if (method === "GET" && (m = /^\/api\/reports\/monthly\/([^/]+)$/.exec(path))) {
      const raw = decodeURIComponent(m[1] ?? "");
      const ym = YEAR_MONTH.exec(raw);
      if (!ym) return err(400, "invalid_period");
      const now = new Date();
      const asked = Number(ym[1]) * 12 + Number(ym[2]);
      if (asked > now.getUTCFullYear() * 12 + now.getUTCMonth() + 1) return err(400, "future_period");
      const view = this.monthly[raw] ?? this.monthlyDefault;
      const reply: MonthlyReportResponse = { view };
      return { json: reply };
    }
    return undefined;
  }

  /** GET /api/share/:id (P6). Unknown report: 404; a query the test did not provide: unhandled and 400. */
  private shareReply(id: string, req: MockRequest): MockReply {
    const answers = this.shareResponses[id];
    if (!answers) return err(404, "not_found");
    const query = normalizeQuery(req.search);
    const answer = answers[query];
    if (answer) return { json: answer };
    this.unhandled.push(`GET ${req.path}?${query} (no share fixture for this query)`);
    return err(400, "invalid_options");
  }

  private exportReply(body: unknown): MockReply {
    const password = (body as Record<string, unknown> | null)?.["password"];
    if (typeof password !== "string" || password === "") return err(400, "invalid_body");
    if (password !== admin.password) return err(401, "reauth_failed");
    return {
      json: null,
      headers: { "content-disposition": `attachment; filename="${this.exportFilename}"`, "cache-control": "no-store" },
      raw: { contentType: "application/json", body: JSON.stringify(this.exportDocument) },
    };
  }

  private deleteEverythingReply(body: unknown): MockReply {
    const b = (body ?? {}) as Record<string, unknown>;
    // Same order as the server: body shape, then the password, then the phrase.
    if (typeof b["password"] !== "string" || b["password"] === "") return err(400, "invalid_body");
    if (b["confirm"] !== undefined && typeof b["confirm"] !== "string") return err(400, "invalid_body");
    if (b["password"] !== admin.password) return err(401, "reauth_failed");
    if (b["confirm"] !== DELETE_PHRASE) return err(400, "confirm_required");
    return { json: { status: "deleted", backupsRemain: this.backupsRemain } };
  }

  private setOptIn(connectionId: string, capability: string, body: unknown): MockReply {
    const list = this.optIns[connectionId];
    const current = list?.find((o) => o.capability === capability);
    if (!list || !current) return err(404, "not_found");
    const enabled = body !== null && typeof body === "object" ? (body as Record<string, unknown>)["enabled"] : undefined;
    if (typeof enabled !== "boolean") return err(400, "invalid_body");
    const next: OptInView = { ...current, enabled };
    this.optIns[connectionId] = list.map((o) => (o.capability === capability ? next : o));
    return { json: next };
  }

  private connectToken(body: unknown): MockReply {
    if (body === null || typeof body !== "object") return err(400, "invalid_body");
    const b = body as Record<string, unknown>;
    const provider = this.providers.providers.find((p) => p.id === b["provider"]);
    const method = provider?.authMethods.find((m) => m.id === b["authMethodId"]);
    if (!provider || !method || method.kind !== "token" || typeof b["token"] !== "string" || b["token"] === "") return err(400, "invalid_body");
    if (method.access !== "read_only" && b["acknowledgeWriteScope"] !== true) return err(422, "write_scope_not_acknowledged");
    for (const f of method.extraFields ?? []) if (typeof b[f] !== "string" || b[f] === "") return err(400, "invalid_body");
    const confirm = b["confirm"];
    if (confirm !== undefined && confirm !== "replace" && confirm !== "add") return err(400, "invalid_body");
    const owner = typeof b["resourceOwner"] === "string" ? b["resourceOwner"].trim() : null;
    const fresh = this.created(method.id);
    // Like the server: a token for an account that already has a connection with the same credential scope (same
    // resource owner) replaces that connection's token only after a confirm; a fine-grained connection from before
    // resource owners were recorded is either upgraded (replace) or kept beside a new one (add).
    const ask = (code: string, c: ConnectionView) => err(409, code, { connectionId: c.id, label: c.label ?? null, login: c.login, resourceOwner: c.resourceOwner ?? null });
    const sameAccount = this.connections.filter((c) => c.provider === fresh.provider && c.login === fresh.login && c.authMethodId === method.id);
    const same = sameAccount.find((c) => ownerKey(c.resourceOwner) === ownerKey(owner));
    const legacy = owner === null ? undefined : sameAccount.find((c) => ownerKey(c.resourceOwner) === null);
    let replaced: ConnectionView | undefined;
    if (same) {
      if (same.status !== "needs_reauth" && same.status !== "disabled" && confirm !== "replace") return ask("would_replace", same);
      replaced = same;
    } else if (legacy && confirm !== "add") {
      if (confirm !== "replace") return ask("legacy_owner_choice", legacy);
      replaced = legacy;
    }
    if (replaced) {
      const connection: ConnectionView = { ...replaced, status: "active", resourceOwner: owner };
      this.connections = this.connections.map((c) => (c.id === connection.id ? connection : c));
      return { status: 201, json: { connection } };
    }
    const taken = this.connections.some((c) => c.id === fresh.id);
    const connection: ConnectionView = { ...fresh, ...(owner === null ? {} : { resourceOwner: owner }), ...(taken && owner !== null ? { id: `${fresh.id}-${owner.toLowerCase()}` } : {}) };
    if (this.connections.some((c) => c.id === connection.id)) return err(409, "already_connected");
    this.connections = [...this.connections, connection];
    return { status: 201, json: { connection } };
  }

  /** PATCH /api/connections/:id: names a connection or clears its name, as the server validates it. */
  private rename(id: string, body: unknown): MockReply {
    if (body === null || typeof body !== "object" || Array.isArray(body)) return err(400, "invalid_body");
    const b = body as Record<string, unknown>;
    const keys = Object.keys(b);
    if (keys.length !== 1 || keys[0] !== "label") return err(400, "invalid_body");
    const raw = b["label"];
    if (raw !== null && typeof raw !== "string") return err(400, "invalid_body");
    const label = raw === null ? null : raw.trim();
    if (label !== null && (label === "" || label.length > 64 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label))) return err(400, "invalid_body");
    const current = this.connections.find((c) => c.id === id);
    if (!current) return err(404, "connection_not_found");
    const connection: ConnectionView = { ...current, label };
    this.connections = this.connections.map((c) => (c.id === id ? connection : c));
    return { json: { connection } };
  }

  private syncNow(id: string): MockReply {
    const c = this.connections.find((x) => x.id === id);
    if (!c) return err(404, "not_found");
    if (c.activeRun) return { status: 202, json: { runId: c.activeRun.runId, deduped: true } };
    const run: RunView = {
      runId: `run-new-${++this.runSeq}`,
      connectionId: id,
      trigger: "manual",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: null,
      jobCounts: { queued: 1, running: 0, waiting: 0, retry_scheduled: 0, succeeded: 0, partial: 0, failed: 0, blocked_auth: 0, cancelled: 0 },
      waitingUntil: null,
    };
    this.connections = this.connections.map((x) => (x.id === id ? { ...x, activeRun: run } : x));
    this.sync = { ...this.sync, runs: [run, ...this.sync.runs] };
    return { status: 202, json: { runId: run.runId, deduped: false } };
  }

  private cancel(runId: string): MockReply {
    const owner = this.connections.find((c) => c.activeRun?.runId === runId);
    const run = owner?.activeRun ?? this.sync.runs.find((r) => r.runId === runId && r.finishedAt === null);
    if (!run) return { json: { cancelled: false } };
    const done: RunView = { ...run, finishedAt: new Date().toISOString(), outcome: "cancelled", waitingUntil: null };
    this.connections = this.connections.map((c) => (c.activeRun?.runId === runId ? { ...c, activeRun: null, lastRun: done } : c));
    this.sync = { ...this.sync, runs: this.sync.runs.map((r) => (r.runId === runId ? done : r)) };
    return { json: { cancelled: true } };
  }
}

function matches(pattern: string | RegExp, path: string): boolean {
  return typeof pattern === "string" ? pattern === path : pattern.test(path);
}

/** A query string in a canonical form: pairs sorted by key, values as sent (commas kept literal). */
export function normalizeQuery(search: URLSearchParams): string {
  return [...search.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

// ---------------------------------------------------------------------------------------------------------------
// Test fixture: one sign-in per worker (the server caps sign-ins per address), a mock per test, and after each
// test: no request the mock could not answer, no request to another origin, no CSP violation or page error.
// ---------------------------------------------------------------------------------------------------------------

export const test = base.extend<{ mock: MockApi }, { authState: Awaited<ReturnType<BrowserContext["storageState"]>> }>({
  authState: [
    async ({ browser }, use, workerInfo) => {
      const baseURL = workerInfo.project.use.baseURL;
      if (!baseURL) throw new Error("baseURL is not configured");
      // Signed in once per test run and shared by every worker: the server caps sign-ins per address, and a worker
      // restarted after a failure must not spend another one.
      const cached = authStatePath();
      if (existsSync(cached)) {
        await use(JSON.parse(readFileSync(cached, "utf8")) as Awaited<ReturnType<BrowserContext["storageState"]>>);
        return;
      }
      const context = await browser.newContext({ baseURL });
      const page = await context.newPage();
      const status = (await (await page.request.get("/api/setup/status")).json()) as { adminExists: boolean };
      if (!status.adminExists) {
        await completeSetupWizard(page);
      } else {
        await page.goto("/login");
        await page.getByLabel("Email").fill(admin.email);
        await page.getByLabel("Password").fill(admin.password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
      }
      const state = await context.storageState({ path: cached });
      await context.close();
      await use(state);
    },
    { scope: "worker" },
  ],
  storageState: async ({ authState }, use) => {
    await use(authState);
  },
  // Automatic: every test in a spec that uses this `test` runs against the mock, whether or not it names `mock`.
  mock: [
    async ({ page, context, baseURL }, use) => {
      if (!baseURL) throw new Error("baseURL is not configured");
      const mock = new MockApi(new URL(baseURL).origin);
      await mock.install(context, page);
      await use(mock);
      expect(mock.unhandled, "requests the mock did not answer").toEqual([]);
      expect(mock.foreign, "requests to another origin").toEqual([]);
      expect(mock.consoleProblems, "CSP violations or page errors").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/**
 * The only web fonts the app may register: the three self-hosted families of src/ui/fonts.css. They are served
 * from the app's own origin (font-src 'self'; any foreign request already fails the `mock` fixture).
 */
export const SELF_HOSTED_FONT_FAMILIES = ["Fraunces", "IBM Plex Mono", "IBM Plex Sans"] as const;

/** The distinct font families registered in document.fonts, sorted, quotes stripped. */
export async function documentFontFamilies(page: Page): Promise<string[]> {
  const families = await page.evaluate(() => [...document.fonts].map((f) => f.family.replace(/^["']|["']$/g, "")));
  return [...new Set(families)].sort();
}
