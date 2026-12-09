import { describe, expect, it } from "vitest";
import { fetchLookup, lookupApiPath, type LookupFetch } from "./lookup";

const REPORT = { lane: "aggregate", account: { login: "octocat", profileUrl: "https://example.com/octocat" } };

function reply(status: number, body: unknown, headers: Record<string, string> = {}): { fetch: LookupFetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), json: async () => body };
    },
  };
}

describe("fetchLookup", () => {
  it("sends the token in a header only, without credentials, and returns the report", async () => {
    const r = reply(200, { stale: true, report: REPORT });
    const out = await fetchLookup("p", "octocat", 2025, "XXXX.DUMMY.TOKEN.XXXX", r.fetch);
    expect(out).toEqual({ kind: "ok", stale: true, report: REPORT });
    expect(r.calls[0]?.url).toBe("/api/lookup/p/octocat?year=2025");
    expect(r.calls[0]?.url).not.toContain("TOKEN");
    expect(r.calls[0]?.init.credentials).toBe("omit");
    expect((r.calls[0]?.init.headers as Record<string, string>)["x-turnstile-token"]).toBe("XXXX.DUMMY.TOKEN.XXXX");
    const none = reply(200, { stale: false, report: REPORT });
    await fetchLookup("p", "octocat", null, null, none.fetch);
    expect(none.calls[0]?.url).toBe("/api/lookup/p/octocat");
    expect(none.calls[0]?.init.headers).not.toHaveProperty("x-turnstile-token");
  });

  it("maps every answer to a state, never throws", async () => {
    const cases: Array<[number, unknown, Record<string, string>, unknown]> = [
      [400, { error: "invalid_login" }, {}, { kind: "invalid" }],
      [403, { error: "challenge_required" }, {}, { kind: "challenge_required" }],
      [403, { error: "challenge_failed" }, {}, { kind: "challenge_failed" }],
      [404, { error: "not_found" }, {}, { kind: "not_found" }],
      [422, { error: "organization" }, {}, { kind: "organization" }],
      [429, { error: "too_many_requests" }, { "retry-after": "42" }, { kind: "rate_limited", retryAfterSeconds: 42 }],
      [503, { error: "unavailable" }, { "retry-after": "60" }, { kind: "unavailable", retryAfterSeconds: 60 }],
      [502, null, {}, { kind: "unavailable", retryAfterSeconds: null }],
      [200, { unexpected: true }, {}, { kind: "unavailable", retryAfterSeconds: null }],
    ];
    for (const [status, body, headers, expected] of cases) expect(await fetchLookup("p", "octocat", null, null, reply(status, body, headers).fetch), String(status)).toEqual(expected);
    expect(await fetchLookup("p", "octocat", null, null, () => Promise.reject(new Error("offline")))).toEqual({ kind: "network" });
  });

  it("encodes path segments", () => {
    expect(lookupApiPath("p q", "a/b", null)).toBe("/api/lookup/p%20q/a%2Fb");
  });
});
