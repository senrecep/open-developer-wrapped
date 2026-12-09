// The signed-in public user's own claimed report and account (P2). Same-origin, cookie session; every route is
// scoped by the server to the session's own user and own sign-in account, so no request names an account.
import type { LookupViewModel } from "@odw/reports";
import { ApiError, apiRequest } from "../api-client";
import { attachmentFilename } from "../api-client/download";
import { waitText } from "../lookup/model";

export interface Publication {
  slug: string;
  path: string;
  publishedAt: string | null;
}

export interface ClaimedReportSummary {
  year: number;
  /** `lookup`: copied from the public lookup cache; `own_token`: refreshed with the user's own read-only sign-in. */
  source: "lookup" | "own_token";
  fetchedAt: string;
  publication: Publication | null;
  /** Present only with an own-token-only lane on (P4): true when this copy is that lane's, generated again instead of refreshed. */
  generate?: boolean;
}

/** The action a report row offers: an own-token-only lane's copy is generated again, any other copy is refreshed. */
export function rowAction(r: Pick<ClaimedReportSummary, "generate">): "generate" | "refresh" {
  return r.generate === true ? "generate" : "refresh";
}

export interface ClaimState {
  /** The session account has a sign-in account of the lookup provider. */
  linked: boolean;
  claim: { login: string; createdAt: string } | null;
  reports: ClaimedReportSummary[];
  /** `self`: the user opted out of the public lookup; `other`: blocked by the operator or a subject request. */
  lookupBlock: "self" | "other" | null;
  years: { min: number; max: number };
  /**
   * Present only when the instance runs an own-token-only lane (P4, Bitbucket): non-null when the session account has a
   * sign-in account of that lane, whose report is generated in the background with the user's own sign-in.
   */
  ownLane?: { generate: true } | null;
}

/** A background report job (P4): running, done (the stored copy) or failed with a /me error code. */
export type ReportJob =
  | { status: "running"; year: number }
  | ({ status: "done" } & ClaimedReport)
  | { status: "failed"; year: number; error: string; retryAfterSeconds?: number };

export interface ClaimedReport extends ClaimedReportSummary {
  report: LookupViewModel;
}

export const meApi = {
  claimState: () => apiRequest<ClaimState>("GET", "/api/me/claim"),
  report: (year: number) => apiRequest<ClaimedReport>("GET", `/api/me/report/${year}`),
  claim: () => apiRequest<{ claimed: true; copied: number }>("POST", "/api/me/claim", {}),
  unclaim: () => apiRequest<{ unclaimed: boolean }>("POST", "/api/me/unclaim", {}),
  refresh: (year: number) => apiRequest<ClaimedReport>("POST", `/api/me/report/${year}/refresh`, {}),
  generate: (year: number) => apiRequest<{ jobId: string }>("POST", `/api/me/report/${year}/generate`, {}),
  reportJob: (jobId: string) => apiRequest<ReportJob>("GET", `/api/me/report-jobs/${encodeURIComponent(jobId)}`),
  publish: (year: number) => apiRequest<{ slug: string; path: string }>("POST", `/api/me/report/${year}/publish`, {}),
  unpublish: (year: number) => apiRequest<{ unpublished: boolean }>("POST", `/api/me/report/${year}/unpublish`, {}),
  lookupBlock: () => apiRequest<{ lookupBlock: "self" | "other" | null }>("POST", "/api/me/lookup-block", {}),
  lookupUnblock: () => apiRequest<{ lookupBlock: null }>("POST", "/api/me/lookup-unblock", {}),
  revokeOtherSessions: () => apiRequest<{ revoked: number }>("POST", "/api/me/sessions/revoke-others", {}),
  deleteAccount: (confirm: string) => apiRequest<{ status: "deleted" }>("POST", "/api/me/delete", { confirm }),
  async exportAccount(): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch("/api/me/export", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) {
      const data: unknown = await res.json().catch(() => ({}));
      const code = typeof data === "object" && data !== null && "error" in data ? String((data as { error: unknown }).error) : "request_failed";
      throw new ApiError(res.status, code);
    }
    return { blob: await res.blob(), filename: attachmentFilename(res.headers.get("content-disposition"), "odw-account.json") };
  },
};

/** Starts the OAuth round trip: the server answers the provider's authorize URL, and the browser goes there. */
export async function startSocialSignIn(provider: string, callbackURL: string): Promise<void> {
  const res = await fetch("/api/auth/sign-in/social", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, callbackURL, errorCallbackURL: "/login" }),
  });
  const data: unknown = await res.json().catch(() => null);
  const url = typeof data === "object" && data !== null && "url" in data ? (data as { url: unknown }).url : null;
  if (!res.ok || typeof url !== "string") {
    // Only the one code the screen has a message for is kept; anything else from the body is dropped.
    const setupPending = res.status === 403 && typeof data === "object" && data !== null && "code" in data && (data as { code: unknown }).code === "OWNER_SETUP_PENDING";
    throw new ApiError(res.status, setupPending ? "OWNER_SETUP_PENDING" : "sign_in_unavailable");
  }
  window.location.assign(url);
}

/** How often a background report job is polled, and for how long at most before the page gives up on it. */
export const REPORT_JOB_POLL_MS = 1500;
export const REPORT_JOB_MAX_POLLS = 120;

/**
 * Starts a background report of `year` (P4) and polls its job until it is done; a failed job throws an ApiError with
 * the job's error code, so the page says the same as for any /me error. `onPoll` is told each time the job is running.
 */
export async function generateOwnReport(
  year: number,
  opts: { sleep?: (ms: number) => Promise<void>; onPoll?: () => void } = {},
): Promise<ClaimedReport> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { jobId } = await meApi.generate(year);
  for (let i = 0; i < REPORT_JOB_MAX_POLLS; i++) {
    await sleep(REPORT_JOB_POLL_MS);
    let job: ReportJob;
    try {
      job = await meApi.reportJob(jobId);
    } catch (e) {
      // A job this page started is gone (the server restarted, or it expired): it will never answer, so say to start again.
      if (e instanceof ApiError && e.status === 404) throw new ApiError(404, "report_job_lost");
      throw e;
    }
    if (job.status === "done") return job;
    if (job.status === "failed") throw new ApiError(job.error === "rate_limited" ? 429 : job.error === "busy" ? 503 : 409, job.error, job.retryAfterSeconds ?? null);
    opts.onPoll?.();
  }
  // The job may still finish on the server and store the copy: this is no failure, the page says to come back.
  throw new ApiError(504, "report_still_running");
}

export type UserPageAnswer = { kind: "ok"; report: LookupViewModel } | { kind: "not_found" } | { kind: "error" };

/** GET /api/u/:slug: a published report, no cookie sent. */
export async function fetchUserPage(slug: string): Promise<UserPageAnswer> {
  try {
    const res = await fetch(`/api/u/${encodeURIComponent(slug)}`, { credentials: "omit", headers: { accept: "application/json" } });
    if (res.status === 404) return { kind: "not_found" };
    if (!res.ok) return { kind: "error" };
    const body: unknown = await res.json();
    const r = body as { lane?: unknown; account?: unknown };
    return typeof body === "object" && body !== null && r.lane === "aggregate" && typeof r.account === "object" ? { kind: "ok", report: body as LookupViewModel } : { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}

/** Human text for an error code a /me route answers with. Closed map, generic fallback. */
const ERRORS: Readonly<Record<string, string>> = Object.freeze({
  no_report: "There is no public report of your account yet. Look up your own username once, then claim it here.",
  no_linked_account: "This account has no sign-in account of the lookup provider, so there is no report to claim.",
  claim_conflict: "Another account on this instance has already claimed this report.",
  not_claimed: "Claim your report first.",
  unclaimed: "You removed your claim while the report was being read, so it was not stored.",
  sign_in_again: "Your sign-in no longer allows reading your account. Sign out and sign in again, then retry.",
  account_changed: "The provider no longer knows your account under the name stored with your claim. If you renamed it, lift your opt-out from the public lookup if you set one, look yourself up under the new name once, then claim again.",
  rate_limited: "Too many refreshes. Wait a little and try again.",
  unavailable: "The provider cannot be reached right now. Try again later.",
  busy: "Busy, try again in a few seconds.",
  report_job_lost: "The server lost track of this report while reading it. Start it again.",
  report_still_running: "Your report is still being read. Reload this page in a minute to see it.",
  operator_block: "Your account was removed from the public lookup by the administrator. Only they can lift it.",
  own_token_report: "This copy was read with your own sign-in and can count activity your public profile does not show, so it cannot be published.",
  fresh_sign_in_required: "For your safety, sign in again before this step.",
  confirm_required: "Type the confirmation phrase exactly.",
  audit_unavailable: "This instance cannot record the change right now, so nothing changed. Try again later.",
});

/**
 * `lane`: `generate` for an own-token-only lane's background report (P4), whose refusal names the wait; the GitHub and
 * GitLab refresh keeps its general rate-limit text.
 */
export function meErrorText(e: unknown, lane: "refresh" | "generate" = "refresh"): string {
  // A generate refusal that says how long to wait (Retry-After, or the failed job's `retryAfterSeconds`) names the wait.
  if (lane === "generate" && e instanceof ApiError && e.code === "rate_limited" && e.retryAfterSeconds !== null && e.retryAfterSeconds > 0) {
    return `Too many refreshes. Wait ${waitText(e.retryAfterSeconds)} and try again.`;
  }
  if (e instanceof ApiError) return ERRORS[e.code] ?? (e.status === 429 ? (ERRORS["rate_limited"] as string) : "Something went wrong. Nothing changed. Try again.");
  return "Could not reach the server. Check your connection and try again.";
}
