import { createAuthClient } from "better-auth/react";
import { passkeyClient } from "@better-auth/passkey/client";

/** Retry-After of the last 429 from `/api/auth/*`, in seconds (null when absent or unparsable). */
let lastRetryAfterSeconds: number | null = null;

function retryAfterSeconds(headers: Headers): number | null {
  // The server's login lockout sends Retry-After; Better Auth's own request limiter sends X-Retry-After.
  const raw = headers.get("retry-after") ?? headers.get("x-retry-after");
  return raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

// Cookies only (httpOnly session cookie set by the server); nothing is stored in localStorage.
export const authClient = createAuthClient({
  plugins: [passkeyClient()],
  fetchOptions: {
    onError(ctx) {
      if (ctx.response.status === 429) lastRetryAfterSeconds = retryAfterSeconds(ctx.response.headers);
    },
  },
});

/** "Too many attempts" text for a 429, with the wait rounded up to whole seconds or minutes. */
export function tooManyAttemptsMessage(seconds: number | null): string {
  const base = "Too many sign-in attempts.";
  if (seconds === null || seconds <= 0) return `${base} Please wait a few minutes and try again.`;
  if (seconds < 60) return `${base} Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`;
  const minutes = Math.ceil(seconds / 60);
  return `${base} Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** Message for a failed Better Auth sign-in result: the lockout text on 429 (Retry-After aware), else `fallback`. */
export function signInErrorMessage(error: { status?: number } | null | undefined, fallback: string): string {
  return error?.status === 429 ? tooManyAttemptsMessage(lastRetryAfterSeconds) : fallback;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(path, init);
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = typeof data === "object" && data !== null && "error" in data ? String((data as { error: unknown }).error) : "request_failed";
    throw new ApiError(res.status, code);
  }
  return data as T;
}

export interface SetupStatus { adminExists: boolean; setupComplete: boolean; keyBackupConfirmed: boolean }
export interface KeyInfo { keyId: string; source: "file" | "env"; path: string | null; backupConfirmed: boolean }
export interface Me { user: { id: string; name: string; email: string }; timezone: string | null }
export interface Dashboard { state: "empty" | "connected"; connections: unknown[] }

// ---------------------------------------------------------------------------------------------------------------
// Connections and sync (P2). These are the server's JSON shapes; apps/web never imports server packages (R5).
// Provider ids, auth method ids, coverage reasons, alias sources and issue codes are open strings: the UI branches
// only on the closed fields below (kind, access, flows, available, status) and labels the rest through
// capability-presentation.
// ---------------------------------------------------------------------------------------------------------------

export type AuthMethodKind = "oauth" | "token";
export type AuthFlow = "web" | "device";
export type AuthAccess = "read_only" | "read_write";
export type AuthCoverage = "single_owner" | "all_accessible" | "installations";

export interface AuthMethodView {
  id: string;
  kind: AuthMethodKind;
  flows?: AuthFlow[];
  access: AuthAccess;
  coverage: AuthCoverage;
  createUrl?: string;
  requiredScopes: string[];
  available: boolean;
}

export interface ProviderView { id: string; displayName: string; authMethods: AuthMethodView[] }
export interface ProvidersResponse { providers: ProviderView[] }

export type ConnectionStatus = "active" | "needs_reauth" | "pending_approval" | "rate_limited" | "error" | "disabled";
export type RunTrigger = "manual" | "scheduled" | "initial";
export type RunOutcome = "ok" | "partial" | "failed" | "cancelled";
export const JOB_STATES = [
  "queued", "running", "waiting", "retry_scheduled", "succeeded", "partial", "failed", "blocked_auth", "cancelled",
] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface RunView {
  runId: string;
  connectionId: string;
  trigger: RunTrigger;
  startedAt: string;
  finishedAt: string | null;
  outcome: RunOutcome | null;
  jobCounts: Record<JobState, number>;
  waitingUntil: string | null;
}

export interface ConnectionView {
  id: string;
  provider: string;
  login: string;
  authMethodId: string;
  status: ConnectionStatus;
  writeCapable: boolean;
  scopes: string[];
  tokenExpiresAt: string | null;
  createdAt: string;
  lastRun: RunView | null;
  activeRun: RunView | null;
}

export interface ConnectionsResponse { connections: ConnectionView[] }

export interface TokenConnectRequest { provider: string; authMethodId: string; token: string; acknowledgeWriteScope?: boolean }

export interface DeviceStartResponse { flowId: string; userCode: string; verificationUri: string; expiresAt: string; intervalSec: number }
export type DevicePollResponse =
  | { status: "pending" | "slow_down" | "expired" | "denied" }
  | { status: "complete"; connection: ConnectionView };

export type RevokeResult = "revoked" | "not_supported" | "failed";
export interface DisconnectResponse { revoke: RevokeResult; dataDeleted: boolean }

export interface SyncRequestResponse { runId: string; deduped: boolean }
export interface CancelRunResponse { cancelled: boolean }

export interface JobView {
  id: string;
  runId: string;
  type: string;
  state: JobState;
  attempt: number;
  runAfter: string | null;
  repoFullName: string | null;
  lastErrorCode: string | null;
}

export interface IssueView {
  code: string;
  connectionId: string;
  repoFullName: string | null;
  stream: string;
  firstSeenAt: string;
  lastSeenAt: string;
  detail: string | null;
}

export interface RateLimitView { connectionId: string; bucket: string; remaining: number; resetAt: string | null }

export interface SyncOverview { runs: RunView[]; jobs: JobView[]; issues: IssueView[]; rateLimits: RateLimitView[] }

export interface CoverageReport {
  connectionId: string;
  authMethodId: string;
  writeCapable: boolean;
  generatedAt: string;
  reachableCount: number;
  excludedCount: number;
  unreachable: { fullName: string; reason: string; source: string }[];
  restricted: { year: number; count: number }[];
}

export type AliasStatus = "suggested" | "confirmed" | "rejected";
export interface AliasView { id: string; kind: string; value: string; status: AliasStatus | (string & {}); source: string; connectionId: string | null }
export interface AliasesResponse { aliases: AliasView[] }

const enc = encodeURIComponent;

export const api = {
  setupStatus: () => request<SetupStatus>("GET", "/api/setup/status"),
  createAdmin: (b: { setupToken: string; name: string; email: string; password: string }) => request<{ ok: true }>("POST", "/api/setup/admin", b),
  keyInfo: () => request<KeyInfo>("GET", "/api/setup/key"),
  confirmBackup: () => request<{ ok: true }>("POST", "/api/setup/key/confirm-backup"),
  completeSetup: (timezone: string) => request<{ ok: true }>("POST", "/api/setup/complete", { timezone }),
  me: () => request<Me>("GET", "/api/me"),
  dashboard: () => request<Dashboard>("GET", "/api/dashboard"),

  providers: () => request<ProvidersResponse>("GET", "/api/providers"),
  connections: () => request<ConnectionsResponse>("GET", "/api/connections"),
  /** The token travels only in this request body; callers must not keep it after the promise settles. */
  connectToken: (b: TokenConnectRequest) => request<{ connection: ConnectionView }>("POST", "/api/connections/token", b),
  deviceStart: (b: { provider: string; authMethodId: string }) => request<DeviceStartResponse>("POST", "/api/connections/device/start", b),
  devicePoll: (flowId: string) => request<DevicePollResponse>("POST", "/api/connections/device/poll", { flowId }),
  /** Full-page navigation target for the OAuth web flow (the server redirects to the provider). */
  /** Web-flow start: a browser navigation (the server redirects to the provider), not a fetch. */
  oauthStartUrl: (provider: string, authMethodId: string) =>
    `/api/connections/oauth/${enc(provider)}/start?authMethodId=${enc(authMethodId)}`,
  disconnect: (id: string, data: "keep" | "delete") => request<DisconnectResponse>("DELETE", `/api/connections/${enc(id)}?data=${data}`),
  syncNow: (id: string) => request<SyncRequestResponse>("POST", `/api/connections/${enc(id)}/sync`),
  cancelRun: (runId: string) => request<CancelRunResponse>("POST", `/api/sync/runs/${enc(runId)}/cancel`),
  sync: (connectionId?: string) => request<SyncOverview>("GET", connectionId ? `/api/sync?connectionId=${enc(connectionId)}` : "/api/sync"),
  coverage: (id: string) => request<CoverageReport>("GET", `/api/connections/${enc(id)}/coverage`),
  aliases: () => request<AliasesResponse>("GET", "/api/identity/aliases"),
  confirmAlias: (id: string) => request<unknown>("POST", `/api/identity/aliases/${enc(id)}/confirm`),
  rejectAlias: (id: string) => request<unknown>("POST", `/api/identity/aliases/${enc(id)}/reject`),
  confirmAllAliases: () => request<unknown>("POST", "/api/identity/aliases/confirm-all"),
};

const ERROR_MESSAGES: Record<string, string> = {
  admin_exists: "An admin account already exists.",
  invalid_setup_token: "The setup token is invalid or expired.",
  csrf: "Request rejected (origin mismatch).",
  too_many_attempts: tooManyAttemptsMessage(null),
  unauthorized: "Your session has expired. Sign in again.",
  not_found: "Not found. It may have been removed already.",
  unsupported_media_type: "The request was rejected (unsupported content type).",
  invalid_json: "The request was malformed. Reload the page and try again.",
  // Connections (POST /api/connections/token and friends).
  invalid_body: "The request was incomplete or malformed. Check the fields and try again.",
  already_connected: "This account is already connected.",
  connection_disabled: "This connection is disabled. Disconnect it and connect again.",
  connection_check_failed: "The code host rejected the credential check. Check the token and its permissions, then try again.",
  write_scope_not_acknowledged: "This method grants write access. Tick the acknowledgement box to continue.",
  auth_expired: "The token is invalid, expired or revoked.",
  missing_scope: "The token is missing a required read permission. Check the permissions listed for this method.",
  forbidden_scope_present: "The token grants write access, which this read-only method does not allow. Create a read-only token, or choose the full coverage method.",
  pending_approval: "The token is waiting for organization approval. Only public resources are visible until it is approved.",
  provider_unavailable: "The code host could not be reached. Try again later.",
  provider_not_configured: "This sign-in method is not configured on this server.",
  method_unavailable: "This sign-in method is not configured on this server.",
  // Device and web flows (also the ?error= code on the OAuth return URL).
  flow_not_found: "The sign-in flow expired. Start again.",
  flow_expired: "The sign-in flow expired. Start again.",
  expired_token: "The sign-in code expired. Start again.",
  access_denied: "Access was denied on the code host.",
  denied: "Access was denied on the code host.",
  state_mismatch: "The sign-in response did not match this browser session. Start again.",
  invalid_state: "The sign-in response did not match this browser session. Start again.",
  oauth_failed: "Signing in with the code host failed. Try again.",
  // Sync.
  run_not_found: "That sync run no longer exists.",
  connection_not_found: "That connection no longer exists.",
  rate_limited: "Too many requests. Wait a moment and try again.",
};

/** Known error code → message. Unknown codes are never rendered raw (an `?error=` query value is user-controlled). */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return Object.hasOwn(ERROR_MESSAGES, e.code) ? (ERROR_MESSAGES[e.code] as string) : `Request failed (${e.status}).`;
  return "Something went wrong. Please try again.";
}

/** Message for an error code that arrived outside a response (the OAuth return's `?error=` parameter). */
export function errorCodeMessage(code: string): string {
  return Object.hasOwn(ERROR_MESSAGES, code) ? (ERROR_MESSAGES[code] as string) : "Connecting failed. Please try again.";
}
