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
export interface Dashboard { state: "empty"; connections: unknown[] }

export const api = {
  setupStatus: () => request<SetupStatus>("GET", "/api/setup/status"),
  createAdmin: (b: { setupToken: string; name: string; email: string; password: string }) => request<{ ok: true }>("POST", "/api/setup/admin", b),
  keyInfo: () => request<KeyInfo>("GET", "/api/setup/key"),
  confirmBackup: () => request<{ ok: true }>("POST", "/api/setup/key/confirm-backup"),
  completeSetup: (timezone: string) => request<{ ok: true }>("POST", "/api/setup/complete", { timezone }),
  me: () => request<Me>("GET", "/api/me"),
  dashboard: () => request<Dashboard>("GET", "/api/dashboard"),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const map: Record<string, string> = {
      admin_exists: "An admin account already exists.",
      invalid_setup_token: "The setup token is invalid or expired.",
      csrf: "Request rejected (origin mismatch).",
      too_many_attempts: tooManyAttemptsMessage(null),
    };
    return map[e.code] ?? `Request failed (${e.status}).`;
  }
  return "Something went wrong. Please try again.";
}
