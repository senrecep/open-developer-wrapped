// Import from "api-client/lookup" (not re-exported by index.ts: the lookup pages do not load the app's client).
// GET /api/lookup/:provider/:login (ODW_PUBLIC_LOOKUP=on). No session, no cookie: the answer is the allow-listed
// LookupViewModel. The Turnstile token, when there is one, travels in the X-Turnstile-Token header only (never in
// the URL, so it is not logged or kept in history); it is single use.
import type { LookupViewModel } from "@odw/reports";
import { retryAfterSeconds } from "./download";

export type LookupAnswer =
  | { kind: "ok"; stale: boolean; report: LookupViewModel }
  | { kind: "not_found" }
  | { kind: "organization" }
  | { kind: "challenge_required" }
  | { kind: "challenge_failed" }
  | { kind: "invalid" }
  | { kind: "rate_limited"; retryAfterSeconds: number | null }
  | { kind: "unavailable"; retryAfterSeconds: number | null }
  | { kind: "network" };

export type LookupFetch = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "ok" | "headers" | "json">>;

export function lookupApiPath(provider: string, login: string, year: number | null): string {
  const base = `/api/lookup/${encodeURIComponent(provider)}/${encodeURIComponent(login)}`;
  return year === null ? base : `${base}?year=${year}`;
}

function isReport(v: unknown): v is { stale: boolean; report: LookupViewModel } {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { stale?: unknown; report?: { lane?: unknown; account?: unknown } };
  return typeof o.stale === "boolean" && typeof o.report === "object" && o.report !== null && o.report.lane === "aggregate" && typeof o.report.account === "object";
}

/** One lookup. Never throws: every outcome, a network failure included, is a LookupAnswer. */
export async function fetchLookup(
  provider: string,
  login: string,
  year: number | null,
  token: string | null,
  doFetch: LookupFetch = (url, init) => fetch(url, init),
): Promise<LookupAnswer> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (token !== null) headers["x-turnstile-token"] = token;
  let res: Awaited<ReturnType<LookupFetch>>;
  try {
    res = await doFetch(lookupApiPath(provider, login, year), { method: "GET", credentials: "omit", headers });
  } catch {
    return { kind: "network" };
  }
  const body: unknown = await res.json().catch(() => null);
  const code = typeof body === "object" && body !== null && "error" in body ? String((body as { error: unknown }).error) : null;
  if (res.ok) return isReport(body) ? { kind: "ok", stale: body.stale, report: body.report } : { kind: "unavailable", retryAfterSeconds: null };
  switch (res.status) {
    case 400:
      return { kind: "invalid" };
    case 403:
      return code === "challenge_failed" ? { kind: "challenge_failed" } : { kind: "challenge_required" };
    case 404:
      return { kind: "not_found" };
    case 422:
      return { kind: "organization" };
    case 429:
      return { kind: "rate_limited", retryAfterSeconds: retryAfterSeconds(res.headers) };
    default:
      return { kind: "unavailable", retryAfterSeconds: retryAfterSeconds(res.headers) };
  }
}
