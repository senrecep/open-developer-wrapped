import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import type {
  AliasView,
  AuthMethodView,
  ConnectionView,
  CoverageReport,
  DeviceStartResponse,
  ProviderView,
  ProvidersResponse,
  RunView,
  SyncOverview,
} from "../src/api-client";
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

interface ConnectionsFixture { connections: ConnectionView[]; createdByMethod: Record<string, ConnectionView> }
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
export interface MockReply { status?: number; json: unknown }
/** Return a reply to answer, or `undefined` to fall through to the next handler / the default behaviour. */
export type MockHandler = (req: MockRequest) => MockReply | undefined;

export interface SeenRequest { method: string; url: string; body: string | null }

/** Paths owned by the P2 screens. Everything under them is answered here; nothing reaches the real server. */
const MOCKED_PATH = /^\/api\/(providers|connections|sync|identity)(\/|$)/;

const err = (status: number, code: string): MockReply => ({ status, json: { error: code } });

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

  private readonly overrides: { method: string; path: string | RegExp; handler: MockHandler }[] = [];
  private runSeq = 0;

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
    await context.route(
      (url) => url.origin !== this.origin,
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
    await route.fulfill({ status: reply.status ?? 200, contentType: "application/json", body: JSON.stringify(reply.json) });
  }

  private defaultReply(req: MockRequest): MockReply | undefined {
    const { method, path } = req;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/providers") return { json: this.providers };
    if (method === "GET" && path === "/api/connections") return { json: { connections: this.connections } };
    if (method === "POST" && path === "/api/connections/token") return this.connectToken(req.body);
    if (method === "POST" && path === "/api/connections/device/start") return { json: this.deviceStart() };
    if (method === "POST" && path === "/api/connections/device/poll") return { json: { status: "pending" } };
    if (method === "GET" && (m = /^\/api\/connections\/([^/]+)\/coverage$/.exec(path))) {
      const report = this.coverage[decodeURIComponent(m[1] ?? "")];
      return report ? { json: report } : err(404, "not_found");
    }
    if (method === "POST" && (m = /^\/api\/connections\/([^/]+)\/sync$/.exec(path))) return this.syncNow(decodeURIComponent(m[1] ?? ""));
    if (method === "DELETE" && (m = /^\/api\/connections\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const data = req.search.get("data");
      if (data !== "keep" && data !== "delete") return err(400, "invalid_body");
      if (!this.connections.some((c) => c.id === id)) return err(404, "not_found");
      this.connections = this.connections.filter((c) => c.id !== id);
      return { json: { revoke: "revoked", dataDeleted: data === "delete" } };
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
    if (method === "POST" && path === "/api/identity/aliases/confirm-all") {
      let confirmed = 0;
      this.aliases = this.aliases.map((a) => (a.status === "suggested" ? (confirmed++, { ...a, status: "confirmed" }) : a));
      return { json: { confirmed } };
    }
    if (method === "POST" && (m = /^\/api\/identity\/aliases\/([^/]+)\/(confirm|reject)$/.exec(path))) {
      const id = decodeURIComponent(m[1] ?? "");
      const status = m[2] === "confirm" ? "confirmed" : "rejected";
      const alias = this.aliases.find((a) => a.id === id);
      if (!alias) return err(404, "not_found");
      this.aliases = this.aliases.map((a) => (a.id === id ? { ...a, status } : a));
      return { json: { alias: { ...alias, status } } };
    }
    return undefined;
  }

  private connectToken(body: unknown): MockReply {
    if (body === null || typeof body !== "object") return err(400, "invalid_body");
    const b = body as Record<string, unknown>;
    const provider = this.providers.providers.find((p) => p.id === b["provider"]);
    const method = provider?.authMethods.find((m) => m.id === b["authMethodId"]);
    if (!provider || !method || method.kind !== "token" || typeof b["token"] !== "string" || b["token"] === "") return err(400, "invalid_body");
    if (method.access !== "read_only" && b["acknowledgeWriteScope"] !== true) return err(422, "write_scope_not_acknowledged");
    const connection = this.created(method.id);
    if (this.connections.some((c) => c.id === connection.id)) return err(409, "already_connected");
    this.connections = [...this.connections, connection];
    return { status: 201, json: { connection } };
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
