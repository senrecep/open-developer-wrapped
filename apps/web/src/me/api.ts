// The signed-in public user's own claimed report and account (P2). Same-origin, cookie session; every route is
// scoped by the server to the session's own user and own sign-in account, so no request names an account.
import type { LookupViewModel } from "@odw/reports";
import { ApiError, apiRequest } from "../api-client";
import { attachmentFilename } from "../api-client/download";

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
}

export interface ClaimState {
  /** The session account has a sign-in account of the lookup provider. */
  linked: boolean;
  claim: { login: string; createdAt: string } | null;
  reports: ClaimedReportSummary[];
  /** `self`: the user opted out of the public lookup; `other`: blocked by the operator or a subject request. */
  lookupBlock: "self" | "other" | null;
  years: { min: number; max: number };
}

export interface ClaimedReport extends ClaimedReportSummary {
  report: LookupViewModel;
}

export const meApi = {
  claimState: () => apiRequest<ClaimState>("GET", "/api/me/claim"),
  report: (year: number) => apiRequest<ClaimedReport>("GET", `/api/me/report/${year}`),
  claim: () => apiRequest<{ claimed: true; copied: number }>("POST", "/api/me/claim", {}),
  unclaim: () => apiRequest<{ unclaimed: boolean }>("POST", "/api/me/unclaim", {}),
  refresh: (year: number) => apiRequest<ClaimedReport>("POST", `/api/me/report/${year}/refresh`, {}),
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
  sign_in_again: "Your sign-in no longer allows reading your account. Sign out and sign in again, then retry.",
  account_changed: "The provider no longer knows your account under the name stored with your claim. If you renamed it, lift your opt-out from the public lookup if you set one, look yourself up under the new name once, then claim again.",
  rate_limited: "Too many refreshes. Wait a little and try again.",
  unavailable: "The provider cannot be reached right now. Try again later.",
  operator_block: "Your account was removed from the public lookup by the administrator. Only they can lift it.",
  own_token_report: "This copy was read with your own sign-in and can count activity your public profile does not show, so it cannot be published.",
  fresh_sign_in_required: "For your safety, sign in again before this step.",
  confirm_required: "Type the confirmation phrase exactly.",
  audit_unavailable: "This instance cannot record the change right now, so nothing changed. Try again later.",
});

export function meErrorText(e: unknown): string {
  if (e instanceof ApiError) return ERRORS[e.code] ?? (e.status === 429 ? (ERRORS["rate_limited"] as string) : "Something went wrong. Nothing changed. Try again.");
  return "Could not reach the server. Check your connection and try again.";
}
