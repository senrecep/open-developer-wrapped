import type { TileModel, TileState } from "@odw/reports";
import { describe, expect, it } from "vitest";
import { formatHours, formatPercent, internalHref, readable, tileDescription } from "./format";

function tile(state: TileState): TileModel {
  return { id: "reviews_given", label: "Reviews given", state, detail: null, aboutHref: "/about-data#reviews" };
}

describe("formatHours", () => {
  it("uses minutes, hours or days by size", () => {
    expect(formatHours(0.5)).toBe("30 minutes");
    expect(formatHours(1)).toBe("1 hour");
    expect(formatHours(5.46)).toBe("5.5 hours");
    expect(formatHours(72)).toBe("3 days");
  });
  it("says unknown for impossible durations", () => {
    expect(formatHours(-1)).toBe("Unknown");
    expect(formatHours(Number.NaN)).toBe("Unknown");
  });
});

describe("formatPercent", () => {
  it("rounds to whole percent but keeps tiny shares visible", () => {
    expect(formatPercent(0.257).replace(/\s/g, "")).toBe("26%");
    expect(formatPercent(0.004).replace(/\s/g, "")).toBe("0.4%");
    expect(formatPercent(0).replace(/\s/g, "")).toBe("0%");
  });
});

describe("readable", () => {
  it("turns codes into words and keeps prose", () => {
    expect(readable("access_lost")).toBe("Access lost");
    expect(readable("repo.too-large")).toBe("Repo too large");
    expect(readable("Already a sentence.")).toBe("Already a sentence.");
  });
});

describe("internalHref", () => {
  it("only lets same-app paths through", () => {
    expect(internalHref("/identity")).toBe("/identity");
    expect(internalHref("/about-data#reviews")).toBe("/about-data#reviews");
    expect(internalHref("")).toBeNull();
    expect(internalHref(null)).toBeNull();
    expect(internalHref("//evil.example.com")).toBeNull();
    expect(internalHref("javascript:alert(1)")).toBeNull();
    expect(internalHref("https://example.com/")).toBeNull();
  });
});

describe("tileDescription", () => {
  it("states every tile state in words", () => {
    expect(tileDescription(tile({ kind: "value", value: 1234, display: "1,234" }))).toBe("Reviews given: 1,234");
    expect(tileDescription(tile({ kind: "zero" }))).toBe("Reviews given: 0, none in this period");
    expect(
      tileDescription(tile({ kind: "partial", lowerBound: 12, display: "≥ 12", missingRepos: [{ fullName: "example-org/a", reason: "access_lost" }] })),
    ).toContain("at least 12, partial data (1 repository missing)");
    expect(tileDescription(tile({ kind: "not_collected", reason: "not_synced_yet", cta: { label: "Run a sync", href: "/sync" } }))).toBe(
      "Reviews given: not collected. Not synced yet.",
    );
    expect(tileDescription(tile({ kind: "identity_unresolved", cta: { label: "Confirm your emails", href: "/identity" } }))).toContain(
      "email confirmation",
    );
  });
  it("names the providers and the reason for an unavailable number, without a number", () => {
    const text = tileDescription(
      tile({ kind: "unavailable", reason: "insufficient_permission", providerIds: ["provider-a"], caveat: "Ask an owner to approve the app.", aboutHref: "/about-data#reviews" }),
      new Map([["provider-a", "Example Host"]]),
    );
    expect(text).toBe("Reviews given: Not available on Example Host. The connection lacks the permission needed to read this data. Ask an owner to approve the app.");
    expect(text).not.toMatch(/\d/);
  });
  it("humanizes unknown reason codes", () => {
    const text = tileDescription(tile({ kind: "unavailable", reason: "brand_new_reason", providerIds: [], caveat: null, aboutHref: "/about-data#reviews" }));
    expect(text).toBe("Reviews given: Not available on this code host. Brand new reason.");
  });
});
