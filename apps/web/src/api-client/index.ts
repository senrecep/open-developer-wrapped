import { createAuthClient } from "better-auth/react";
import { passkeyClient } from "@better-auth/passkey/client";
// Type-only: the dashboard view model is built on the server; no analytics or reports code ships to the browser.
import type { DashboardViewModel, RepoScope, WrappedViewModel } from "@odw/reports";
// Type-only as well: the share view model is built on the server from a stored Wrapped (report §11.5).
import type { ShareOptions, ShareResponse } from "@odw/reports/share";
import { attachmentFilename, exportFallbackFilename, retryAfterSeconds } from "./download";
import { shareQueryString } from "./share-query";
import type { CreationOptionsJSON, RegistrationResponseJSON } from "../account/webauthn";

export type { DashboardViewModel, RepoScope, ShareOptions, ShareResponse, WrappedViewModel };

/** Retry-After of the last 429 from `/api/auth/*`, in seconds (null when absent or unparsable). */
let lastRetryAfterSeconds: number | null = null;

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
export function tooManyAttemptsMessage(seconds: number | null, base = "Too many sign-in attempts."): string {
  if (seconds === null || seconds <= 0) return `${base} Please wait a few minutes and try again.`;
  if (seconds < 60) return `${base} Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`;
  const minutes = Math.ceil(seconds / 60);
  return `${base} Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** Shown when a sign-in request rejects (network down, server unreachable) instead of answering. */
export const SIGN_IN_UNREACHABLE = "Could not reach the server. Check your connection and try again.";

/** Message for a failed Better Auth sign-in result: the lockout text on 429 (Retry-After aware), else `fallback`. */
export function signInErrorMessage(error: { status?: number } | null | undefined, fallback: string): string {
  return error?.status === 429 ? tooManyAttemptsMessage(lastRetryAfterSeconds) : fallback;
}

export class ApiError extends Error {
  /**
   * `retryAfterSeconds`: the Retry-After of a 429 answer, in seconds (null when absent or unparsable). `details`: the
   * string fields of the error body besides `error` (for example the connection a 409 would replace).
   */
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds: number | null = null,
    readonly details: Readonly<Record<string, string | null>> = {},
  ) {
    super(code);
  }
}

/** The replace prompt carried by a 409 token-connect answer, or null for any other error. */
export function replacePrompt(e: unknown): ReplacePrompt | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  if (e.code !== "would_replace" && e.code !== "legacy_owner_choice") return null;
  const { connectionId, label, login, resourceOwner } = e.details;
  if (typeof connectionId !== "string" || typeof login !== "string") return null;
  return {
    kind: e.code,
    connectionId,
    label: typeof label === "string" ? label : null,
    login,
    resourceOwner: typeof resourceOwner === "string" ? resourceOwner : null,
  };
}

function requestInit(method: string, body?: unknown): RequestInit {
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

async function errorFrom(res: Response): Promise<ApiError> {
  const data: unknown = await res.json().catch(() => ({}));
  const code = typeof data === "object" && data !== null && "error" in data ? String((data as { error: unknown }).error) : "request_failed";
  const details: Record<string, string | null> = {};
  if (typeof data === "object" && data !== null) {
    for (const [k, v] of Object.entries(data)) if (k !== "error" && (typeof v === "string" || v === null)) details[k] = v;
  }
  return new ApiError(res.status, code, res.status === 429 ? retryAfterSeconds(res.headers) : null, details);
}

/** The shared JSON request helper (same-origin, cookie session). Exported for sibling api modules. */
export async function apiRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, requestInit(method, body));
  if (!res.ok) throw await errorFrom(res);
  const data: unknown = await res.json().catch(() => ({}));
  return data as T;
}

/** A downloaded attachment: the body as a Blob and the file name to save it under. */
export interface Attachment { blob: Blob; filename: string }

/** POST that answers with a file (Content-Disposition attachment) instead of JSON. */
const request = apiRequest;
async function requestAttachment(path: string, body: unknown, fallbackName: string): Promise<Attachment> {
  const res = await fetch(path, requestInit("POST", body));
  if (!res.ok) throw await errorFrom(res);
  const blob = await res.blob();
  return { blob, filename: attachmentFilename(res.headers.get("content-disposition"), fallbackName) };
}

/** `passkeyAvailable`: at least one passkey is enrolled (a deliberate one-bit disclosure; docs/security.md). */
export interface SetupStatus { adminExists: boolean; setupComplete: boolean; keyBackupConfirmed: boolean; passkeyAvailable: boolean }
export interface KeyInfo { keyId: string; source: "file" | "env"; path: string | null; backupConfirmed: boolean }
export interface Me { user: { id: string; name: string; email: string }; timezone: string | null }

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
  /** Token methods (P4): label of the secret input, extra plain fields the method needs, and the token expiry rule. */
  tokenLabel?: string;
  extraFields?: TokenExtraField[];
  expiry?: TokenExpiryRule;
}

/** Extra plain (non-secret) fields a token method needs besides the token; sent in the token connect body. */
export type TokenExtraField = "email" | "username" | "resourceOwner";
export type TokenExpiryRule = "mandatory" | "optional" | "none";

/**
 * One instance of a provider this server serves (P8-A31): github.com and a GitHub Enterprise Server, or several GitLab
 * instances. An extra (non-primary) instance offers token methods only.
 */
export interface InstanceView {
  /** Send it as `instanceBaseUrl` to connect to this instance. */
  baseUrl: string;
  /** Host (and path) to show, e.g. `github.com`. */
  label: string;
  primary: boolean;
  authMethods: AuthMethodView[];
}

export interface ProviderView {
  id: string;
  displayName: string;
  /** The primary instance's methods. */
  authMethods: AuthMethodView[];
  /** Every instance, primary first; absent on older servers (one instance). */
  instances?: InstanceView[];
}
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
  /** The instance root the connection belongs to; absent on older servers. */
  instanceBaseUrl?: string;
  /** Host (and path) of that instance, e.g. `github.com`; absent on older servers. */
  instanceLabel?: string;
  /** The user's name for the connection (PATCH /api/connections/:id); null or absent when it has none. */
  label?: string | null;
  authMethodId: string;
  status: ConnectionStatus;
  writeCapable: boolean;
  scopes: string[];
  tokenExpiresAt: string | null;
  createdAt: string;
  lastRun: RunView | null;
  activeRun: RunView | null;
  /** Stored capability resolution (P4); null before the first check, absent on older servers. */
  capabilities?: CapabilitiesView | null;
  /** GitHub fine-grained tokens: the user or organization the token was created for; null or absent otherwise. */
  resourceOwner?: string | null;
}

// Capability wire shapes (report §7.1), re-declared so the web app does not depend on the server's packages (R5).
export type CapabilitySupportView = "native" | "computed" | "partial" | "unavailable";
export interface CapabilityOptInView { requestsPerItem: number; requestsPerHour: number; skipMergeCommits: boolean }
export interface CapabilityStateView {
  support: CapabilitySupportView | (string & {});
  reason?: string;
  costHint?: "cheap" | "per_item" | "expensive" | (string & {});
  display: { label: string; caveat?: string };
  optIn?: CapabilityOptInView;
}
export interface CapabilitySemanticsView {
  commitDateKind: "author" | "committer" | "unknown" | (string & {});
  commitWalk?: string;
  prListing?: string;
  languageMeasure?: string;
  calendarLabel?: string;
  calendarCaveat?: string;
  dateCaveat?: string;
}
export interface CapabilitiesView { states: Record<string, CapabilityStateView>; semantics: CapabilitySemanticsView }

/** One opt-in capability of a connection with its cost preview (GET/PUT /api/connections/:id/opt-ins). */
export interface OptInView {
  capability: string;
  enabled: boolean;
  pendingItems: number;
  requestsPerItem: number;
  requestsPerHour: number;
  estimatedHours: number;
}
export interface OptInsResponse { optIns: OptInView[] }

export interface ConnectionsResponse { connections: ConnectionView[] }

export interface TokenConnectRequest {
  provider: string;
  authMethodId: string;
  token: string;
  acknowledgeWriteScope?: boolean;
  /** The instance to connect to (an `InstanceView.baseUrl`); omitted for the primary instance. */
  instanceBaseUrl?: string;
  /** Sent exactly when the method's `extraFields` lists the field (the server rejects the others). */
  username?: string;
  email?: string;
  /** GitHub fine-grained tokens: the user or organization the token was created for. */
  resourceOwner?: string;
  /**
   * Answer to a 409 `would_replace` or `legacy_owner_choice`: `replace` swaps the existing connection's credential (its
   * synced data stays), `add` keeps it and creates a new connection.
   */
  confirm?: "replace" | "add";
}

/** Details of a 409 `would_replace` / `legacy_owner_choice` answer to a token connect. */
export interface ReplacePrompt {
  kind: "would_replace" | "legacy_owner_choice";
  connectionId: string;
  label: string | null;
  login: string;
  /** The connection's fine-grained resource owner; null for a connection from before owners were recorded. */
  resourceOwner: string | null;
}

export interface DeviceStartResponse { flowId: string; userCode: string; verificationUri: string; expiresAt: string; intervalSec: number }
export type DevicePollResponse =
  | { status: "pending" | "slow_down" | "expired" | "denied" }
  | { status: "complete"; connection: ConnectionView };

/**
 * What happened to the credential at the code host when a connection was disconnected. `skipped_instance_changed`:
 * the connection belongs to a different instance than the one the server is configured for, so it sent nothing.
 * `no_credentials`: no credential was stored any more (a refused refresh or a purge deleted it), so there was nothing
 * to revoke with; the grant may still exist at the code host.
 */
export type DisconnectRevoke = "revoked" | "not_supported" | "failed" | "skipped_instance_changed" | "no_credentials";
/** The same union under its earlier name. */
export type RevokeResult = DisconnectRevoke;
/** `instanceBaseUrl` is the instance the connection belongs to, as stored on the server (not necessarily a web root). */
/** `walCheckpoint: "pending"`: the rows are deleted, but another reader kept their old pages on disk for now. */
export interface DisconnectResponse { revoke: DisconnectRevoke; dataDeleted: boolean; instanceBaseUrl: string; walCheckpoint?: "pending" }

/** `{}` for the plain 204; `walCheckpoint: "pending"` when the snapshot is deleted but its old pages are still on disk. */
export interface DeleteWrappedResponse { walCheckpoint?: "pending" }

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
  stream: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** The server sends an object of scalars (`{}` when there is none); a string or null is tolerated. */
  detail: Readonly<Record<string, string | number | boolean>> | string | null;
}

export interface RateLimitView { connectionId: string; bucket: string; remaining: number; resetAt: string | null }

export interface SyncOverview { runs: RunView[]; jobs: JobView[]; issues: IssueView[]; rateLimits: RateLimitView[] }

export interface CoverageReport {
  connectionId: string;
  authMethodId: string;
  writeCapable: boolean;
  generatedAt: string | null;
  reachableCount: number;
  excludedCount: number;
  unreachable: { fullName: string; reason: string; source: string }[];
  restricted: { year: number; count: number }[];
}

export type AliasStatus = "suggested" | "confirmed" | "rejected";
export interface AliasView {
  id: string;
  kind: string;
  value: string;
  status: AliasStatus | (string & {});
  source: string;
  connectionId: string | null;
  /** Number of stored commit observations whose author matches this alias (absent on older servers). */
  evidenceCount?: number;
}
export interface AliasesResponse { aliases: AliasView[] }

/**
 * Result of the server's immediate recompute after an identity change (report §10.4). Re-declared here because
 * apps/web must not import @odw/sync (dependency rule R5).
 */
export interface ReattributeResult { attributed: number; unattributed: number; promoted: number; statsJobsEnqueued: number }
/** Every identity mutation answers with its alias(es) plus the recompute result. */
export interface IdentityMutationResponse { reattribution?: ReattributeResult; alias?: AliasView; aliases?: AliasView[]; confirmed?: number }

// ---------------------------------------------------------------------------------------------------------------
// Dashboard and repositories (P3)
// ---------------------------------------------------------------------------------------------------------------

export { dashboardQueryString, type DashboardQuery, type DashboardScopeParam } from "./query";
import { dashboardQueryString, type DashboardQuery } from "./query";

export type RepoAccessState = "accessible" | "lost" | "deleted";
export type ExclusionMode = "sha_set" | "this_copy_only";
export type RepoGroupKind = "mirror_set" | "lineage" | "custom";

export interface RepoListItem {
  id: string;
  fullName: string;
  connectionId: string;
  providerId: string;
  accessState: RepoAccessState;
  excluded: boolean;
  scope: RepoScope;
  scopeSource: "default" | "override";
  filtered: boolean;
  isFork: boolean | null;
  groupIds: string[];
  lastSyncedAt: string | null;
}
export interface RepoGroup { id: string; name: string; kind: RepoGroupKind; repositoryIds: string[] }
export interface ReposResponse { defaultScope: RepoScope; exclusionMode: ExclusionMode; repos: RepoListItem[]; groups: RepoGroup[] }
/** `scope: null` clears the per-repo override (the repo follows the default scope again). */
export interface RepoPatch { scope?: RepoScope | null; excluded?: boolean }
export interface RepoSettingsPatch { defaultScope?: RepoScope; exclusionMode?: ExclusionMode }
export interface CreateGroupRequest { name: string; kind: RepoGroupKind; repositoryIds: string[] }

// ---------------------------------------------------------------------------------------------------------------
// Wrapped and monthly reports (P5). Admin-only, JSON; the view model is built on the server (type-only import above).
// ---------------------------------------------------------------------------------------------------------------

/** POST /api/wrapped body: the same semantics as the GET /api/dashboard query keys. */
export interface CreateWrappedRequest {
  year?: number;
  from?: string;
  to?: string;
  scope?: string;
  connections?: string[];
  basis?: string;
  activity?: string;
}
export interface WrappedListItem { id: string; kind: "wrapped"; periodLabel: string; periodStart: string; periodEnd: string; createdAt: string }
export interface WrappedListResponse { reports: WrappedListItem[]; availableYears: number[]; defaultYear: number | null }
export type WrappedStaleReason = "data_changed" | "schema_changed";
export interface WrappedReportResponse {
  meta: { id: string; kind: "wrapped" | "monthly"; createdAt: string; config: CreateWrappedRequest };
  view: WrappedViewModel;
  stale: { stale: boolean; reason: WrappedStaleReason | null };
}
export interface MonthlyReportResponse { view: WrappedViewModel }

// ---------------------------------------------------------------------------------------------------------------
// Account data (P6): export and delete everything, both behind password re-entry (report §11.6)
// ---------------------------------------------------------------------------------------------------------------

/** The phrase the delete-everything request must carry (typed by the user, sent verbatim). */
export const DELETE_EVERYTHING_PHRASE = "DELETE EVERYTHING";
export interface DeleteEverythingResponse { status: "deleted"; backupsRemain: boolean }

// Account security (/settings/security). Every change sends the password in the POST body; enrollment's second step
// sends the single-use step-up token the first step returned.
export interface PasskeySummary { id: string; name: string; createdAt: string | null }
export interface AccountSecurity { passkeys: PasskeySummary[]; otherSessions: number }
export interface PasskeyOptionsResponse { options: CreationOptionsJSON; stepUpToken: string; expiresInSeconds: number }

const enc = encodeURIComponent;

export const api = {
  setupStatus: () => request<SetupStatus>("GET", "/api/setup/status"),
  createAdmin: (b: { setupToken: string; name: string; email: string; password: string }) => request<{ ok: true }>("POST", "/api/setup/admin", b),
  keyInfo: () => request<KeyInfo>("GET", "/api/setup/key"),
  confirmBackup: () => request<{ ok: true }>("POST", "/api/setup/key/confirm-backup"),
  completeSetup: (timezone: string) => request<{ ok: true }>("POST", "/api/setup/complete", { timezone }),
  me: () => request<Me>("GET", "/api/me"),
  dashboard: (query: DashboardQuery) => request<DashboardViewModel>("GET", `/api/dashboard${dashboardQueryString(query)}`),
  repos: {
    list: () => request<ReposResponse>("GET", "/api/repos"),
    patch: (id: string, patch: RepoPatch) => request<RepoListItem>("PATCH", `/api/repos/${enc(id)}`, patch),
    settings: (patch: RepoSettingsPatch) => request<ReposResponse>("PUT", "/api/repos/settings", patch),
    createGroup: (b: CreateGroupRequest) => request<RepoGroup>("POST", "/api/repos/groups", b),
    deleteGroup: (id: string) => request<unknown>("DELETE", `/api/repos/groups/${enc(id)}`),
  },

  createWrapped: (b: CreateWrappedRequest) => request<{ id: string }>("POST", "/api/wrapped", b),
  listWrapped: () => request<WrappedListResponse>("GET", "/api/wrapped"),
  getWrapped: (id: string) => request<WrappedReportResponse>("GET", `/api/wrapped/${enc(id)}`),
  deleteWrapped: (id: string) => request<DeleteWrappedResponse>("DELETE", `/api/wrapped/${enc(id)}`),
  /** Live (not stored) monthly report; `yyyyMm` is "YYYY-MM". */
  getMonthly: (yyyyMm: string) => request<MonthlyReportResponse>("GET", `/api/reports/monthly/${enc(yyyyMm)}`),
  /** Share view model of a stored Wrapped; only options that differ from the §11.5 defaults are sent. */
  getShare: (reportId: string, options: ShareOptions) => request<ShareResponse>("GET", `/api/share/${enc(reportId)}${shareQueryString(options)}`),

  account: {
    /** The password travels only in this request body; callers clear their field when the promise settles. */
    exportData: (password: string) => requestAttachment("/api/account/export", { password }, exportFallbackFilename(new Date())),
    deleteEverything: (password: string) =>
      request<DeleteEverythingResponse>("POST", "/api/account/delete-everything", { password, confirm: DELETE_EVERYTHING_PHRASE }),
    security: () => request<AccountSecurity>("GET", "/api/account/security"),
    /** Signs out every other session; the server answers with a fresh cookie for this browser. */
    changePassword: (currentPassword: string, newPassword: string) =>
      request<{ ok: true }>("POST", "/api/account/password", { currentPassword, newPassword }),
    revokeOtherSessions: (password: string) => request<{ revoked: number }>("POST", "/api/account/sessions/revoke-others", { password }),
    passkeyOptions: (password: string) => request<PasskeyOptionsResponse>("POST", "/api/account/passkeys/options", { password }),
    registerPasskey: (b: { stepUpToken: string; name: string; response: RegistrationResponseJSON }) =>
      request<{ passkey: PasskeySummary }>("POST", "/api/account/passkeys", b),
    deletePasskey: (id: string, password: string) => request<{ ok: true }>("POST", "/api/account/passkeys/delete", { id, password }),
  },

  providers: () => request<ProvidersResponse>("GET", "/api/providers"),
  connections: () => request<ConnectionsResponse>("GET", "/api/connections"),
  /**
   * The token travels only in this request body. Callers must not keep it after the promise settles, except to resubmit
   * the same body with `confirm` while a 409 replace question is on screen.
   */
  connectToken: (b: TokenConnectRequest) => request<{ connection: ConnectionView }>("POST", "/api/connections/token", b),
  deviceStart: (b: { provider: string; authMethodId: string; instanceBaseUrl?: string }) => request<DeviceStartResponse>("POST", "/api/connections/device/start", b),
  devicePoll: (flowId: string) => request<DevicePollResponse>("POST", "/api/connections/device/poll", { flowId }),
  /** Full-page navigation target for the OAuth web flow (the server redirects to the provider). */
  /** Web-flow start: a browser navigation (the server redirects to the provider), not a fetch. */
  oauthStartUrl: (provider: string, authMethodId: string) =>
    `/api/connections/oauth/${enc(provider)}/start?authMethodId=${enc(authMethodId)}`,
  /** `{ label: "Work" }` names the connection, `{ label: null }` clears its name. */
  renameConnection: (id: string, label: string | null) => request<{ connection: ConnectionView }>("PATCH", `/api/connections/${enc(id)}`, { label }),
  disconnect: (id: string, data: "keep" | "delete") => request<DisconnectResponse>("DELETE", `/api/connections/${enc(id)}?data=${data}`),
  syncNow: (id: string) => request<SyncRequestResponse>("POST", `/api/connections/${enc(id)}/sync`),
  cancelRun: (runId: string) => request<CancelRunResponse>("POST", `/api/sync/runs/${enc(runId)}/cancel`),
  sync: (connectionId?: string) => request<SyncOverview>("GET", connectionId ? `/api/sync?connectionId=${enc(connectionId)}` : "/api/sync"),
  coverage: (id: string) => request<CoverageReport>("GET", `/api/connections/${enc(id)}/coverage`),
  getOptIns: (connectionId: string) => request<OptInsResponse>("GET", `/api/connections/${enc(connectionId)}/opt-ins`),
  /** Enabling also requests a sync of the connection (server side). */
  setOptIn: (connectionId: string, capability: string, enabled: boolean) =>
    request<OptInView>("PUT", `/api/connections/${enc(connectionId)}/opt-ins/${enc(capability)}`, { enabled }),
  aliases: () => request<AliasesResponse>("GET", "/api/identity/aliases"),
  confirmAlias: (id: string) => request<IdentityMutationResponse>("POST", `/api/identity/aliases/${enc(id)}/confirm`),
  rejectAlias: (id: string) => request<IdentityMutationResponse>("POST", `/api/identity/aliases/${enc(id)}/reject`),
  confirmAllAliases: () => request<IdentityMutationResponse>("POST", "/api/identity/aliases/confirm-all"),
  identity: {
    /** Adds an email the user owns as a confirmed alias (source 'manual'); the server recomputes attribution at once. */
    addEmail: (email: string) => request<IdentityMutationResponse>("POST", "/api/identity/aliases", { kind: "email", email }),
  },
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
  unknown_resource_owner: "No user or organization with that name exists on the code host. Check the resource owner and try again.",
  would_replace: "This token belongs to an account that is already connected. Confirm to replace that connection's token.",
  legacy_owner_choice: "This account is already connected with a fine-grained token. Choose whether to replace it or add a new connection.",
  pending_approval: "The token is waiting for organization approval. Only public resources are visible until it is approved.",
  provider_unavailable: "The code host could not be reached. Try again later.",
  provider_not_configured: "This sign-in method is not configured on this server.",
  method_unavailable: "This sign-in method is not configured on this server.",
  instance_version_too_old: "This server's provider instance is older than the minimum version ODW supports.",
  unknown_instance: "This server is not configured for that code host instance. Reload the page and pick one from the list.",
  // Device and web flows (also the ?error= code on the OAuth return URL).
  flow_not_found: "The sign-in flow expired. Start again.",
  flow_expired: "The sign-in flow expired. Start again.",
  expired_token: "The sign-in code expired. Start again.",
  access_denied: "Access was denied on the code host.",
  denied: "Access was denied on the code host.",
  state_mismatch: "The sign-in response did not match this browser session. Start again.",
  invalid_state: "The sign-in response did not match this browser session. Start again.",
  oauth_failed: "Signing in with the code host failed. Try again.",
  missing_field: "A required field is missing or invalid. Check every field of this method and try again.",
  not_opt_in: "This data has no opt-in setting on this connection. Reload the page.",
  // Sync.
  run_not_found: "That sync run no longer exists.",
  connection_not_found: "That connection no longer exists.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  // Dashboard, repositories and identity (P3).
  invalid_query: "The dashboard filters were not understood. Reset the filters and try again.",
  forbidden: "Only the administrator can change this.",
  payload_too_large: "The request was too large.",
  alias_exists: "This email is already in your list of aliases.",
  already_exists: "This email is already in your list of aliases.",
  duplicate_alias: "This email is already in your list of aliases.",
  conflict: "This change conflicts with the current data. Reload the page and try again.",
  invalid_email: "Enter a valid email address.",
  invalid_alias: "Enter a valid email address.",
  group_too_small: "A group needs at least two repositories.",
  repo_not_found: "That repository no longer exists. Reload the page.",
  group_not_found: "That group no longer exists. Reload the page.",
  repository_not_found: "That repository no longer exists. Reload the page.",
  group_conflict: "One of these repositories is already in a group of this kind. Remove it from that group first.",
  // Wrapped and monthly reports (P5).
  future_period: "That month has not happened yet.",
  invalid_period: "That period was not understood.",
  // Share (P6).
  snapshot_stale: "This Wrapped no longer matches your data. Create a fresh Wrapped to share it.",
  snapshot_unreadable: "This Wrapped could not be read by this version of the app. Create a fresh Wrapped to share it.",
  invalid_options: "These share options were not understood. Reload the page and try again.",
  // Account data (P6).
  reauth_failed: "The password is not correct.",
  confirm_required: "Type DELETE EVERYTHING to confirm.",
  sync_running: "A sync is running. Wait for it to finish, or cancel it on the Sync screen, then try again.",
  maintenance_running: "A backup or maintenance task is running. Try again in a few minutes.",
  export_running: "An export is still downloading. Wait for it to finish, or cancel the download, then try again.",
  audit_unavailable: "The server could not record this action in its audit log, so it did nothing. Try again in a moment.",
  // Account security (1.0 settings).
  password_unchanged: "The new password must differ from the current one.",
  password_change_failed: "The password could not be changed. Try again.",
  step_up_required: "The confirmation expired or was already used. Enter your password and try again.",
  passkey_registration_failed: "The server could not verify this passkey. Try again.",
  wipe_incomplete:
    "All data was deleted, but another process still had the database open, so the file could not be fully rewritten. Restart the server to finish erasing.",
};

/** Known error code → message. Unknown codes are never rendered raw (an `?error=` query value is user-controlled). */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError && e.status === 429 && e.code === "too_many_attempts" && e.retryAfterSeconds !== null) return tooManyAttemptsMessage(e.retryAfterSeconds);
  if (e instanceof ApiError) return Object.hasOwn(ERROR_MESSAGES, e.code) ? (ERROR_MESSAGES[e.code] as string) : `Request failed (${e.status}).`;
  return "Something went wrong. Please try again.";
}

/** Message for an error code that arrived outside a response (the OAuth return's `?error=` parameter). */
export function errorCodeMessage(code: string): string {
  return Object.hasOwn(ERROR_MESSAGES, code) ? (ERROR_MESSAGES[code] as string) : "Connecting failed. Please try again.";
}

