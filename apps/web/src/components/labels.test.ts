import { describe, expect, it } from "vitest";
import { issueDetailText, jobStateLabel } from "./labels";
import { isPast } from "./time";

describe("jobStateLabel", () => {
  it("keeps the rate-limit label for waiting jobs", () => {
    expect(jobStateLabel("waiting")).toBe("Waiting (rate limit)");
    expect(jobStateLabel("waiting", "rate_limited")).toBe("Waiting (rate limit)");
  });
  it("says the server restarted for a waiting job stopped by a shutdown", () => {
    expect(jobStateLabel("waiting", "stopped")).toBe("Waiting (server restarted)");
  });
  it("ignores the error code for other states", () => {
    expect(jobStateLabel("running", "stopped")).toBe("Running");
  });
});

describe("isPast", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  it("is true only for a valid instant at or before now", () => {
    expect(isPast("2026-01-01T11:40:00Z", now)).toBe(true);
    expect(isPast("2026-01-01T12:10:00Z", now)).toBe(false);
    expect(isPast(null, now)).toBe(false);
    expect(isPast("nope", now)).toBe(false);
  });
});

describe("issueDetailText", () => {
  it("reads the server's detail object as one line", () => {
    expect(issueDetailText({ reason: "page_cap", count: 3, partial: true })).toBe("reason: page_cap, count: 3, partial: true");
  });
  it("renders nothing for an empty object, null or undefined", () => {
    expect(issueDetailText({})).toBe("");
    expect(issueDetailText(null)).toBe("");
    expect(issueDetailText(undefined)).toBe("");
  });
  it("keeps a string and drops nested values", () => {
    expect(issueDetailText("plain")).toBe("plain");
    expect(issueDetailText({ owner: "example-org", nested: { a: 1 } as unknown as string })).toBe("owner: example-org");
  });
});
