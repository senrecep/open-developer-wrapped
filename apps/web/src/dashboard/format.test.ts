import type { TileModel, TileState } from "@odw/reports";
import { describe, expect, it } from "vitest";
import { coAuthoredTileView, coverageCaveatRepos, dateKindNoticeText, formatHours, formatPercent, internalHref, readable, tileDescription } from "./format";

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

describe("dateKindNoticeText", () => {
  const text = "Some commits come from a provider that does not say which date it reports; their times may be off.";

  it("is null without a caveat, including an older server that omits the field", () => {
    expect(dateKindNoticeText(null)).toBeNull();
    expect(dateKindNoticeText(undefined)).toBeNull();
    expect(dateKindNoticeText({ count: 0, text, providerIds: [] })).toBeNull();
  });

  it("states the count, the providers and the caveat text", () => {
    expect(dateKindNoticeText({ count: 1, text, providerIds: ["prov-alpha"] })).toBe(`1 commit from Prov alpha has a date of unknown kind. ${text}`);
    const names = new Map([["prov-alpha", "Alpha Code"], ["prov-beta", "Beta Code"]]);
    expect(dateKindNoticeText({ count: 2, text, providerIds: ["prov-alpha", "prov-beta"] }, names)).toBe(
      `2 commits from Alpha Code and Beta Code have a date of unknown kind. ${text}`,
    );
  });

  it("omits the provider list when no provider declared the unknown date kind", () => {
    expect(dateKindNoticeText({ count: 3, text, providerIds: [] })).toBe(`3 commits have a date of unknown kind. ${text}`);
  });
});

describe("coAuthoredTileView (P8)", () => {
  const tileOf = (state: unknown) => ({
    id: "co_authored",
    label: "Co-authored commits",
    note: "not included in totals",
    state,
    detail: "trailers read in 3 of 4 repositories",
    aboutHref: "/about-data#co-authored",
  });

  it("passes a well-formed tile through with its note and detail", () => {
    const view = coAuthoredTileView({ coAuthored: tileOf({ kind: "value", value: 7, display: "7" }) } as never);
    expect(view).toEqual({
      id: "co_authored",
      label: "Co-authored commits",
      note: "not included in totals",
      state: { kind: "value", value: 7, display: "7" },
      detail: "trailers read in 3 of 4 repositories",
      aboutHref: "/about-data#co-authored",
    });
    expect(tileDescription(view!)).toBe("Co-authored commits: 7");
  });

  it("shows nothing for an older server or a malformed tile", () => {
    expect(coAuthoredTileView({})).toBeNull();
    expect(coAuthoredTileView({ coAuthored: null } as never)).toBeNull();
    expect(coAuthoredTileView({ coAuthored: { ...tileOf({ kind: "zero" }), id: "commits" } } as never)).toBeNull();
    expect(coAuthoredTileView({ coAuthored: tileOf(null) } as never)).toBeNull();
    // A partial lower bound would read as a total; the co-authored count is never one.
    expect(coAuthoredTileView({ coAuthored: tileOf({ kind: "partial", lowerBound: 1, display: "≥ 1", missingRepos: [] }) } as never)).toBeNull();
    expect(coAuthoredTileView({ coAuthored: { ...tileOf({ kind: "zero" }), label: 3 } } as never)).toBeNull();
  });

  it("keeps every allowed state and drops a missing note or detail", () => {
    for (const kind of ["zero", "not_collected", "identity_unresolved", "unavailable"]) {
      expect(coAuthoredTileView({ coAuthored: tileOf({ kind }) } as never)?.state.kind).toBe(kind);
    }
    const bare = coAuthoredTileView({ coAuthored: { ...tileOf({ kind: "zero" }), note: undefined, detail: undefined } } as never);
    expect(bare).not.toHaveProperty("note");
    expect(bare?.detail).toBeNull();
  });
});

describe("coverageCaveatRepos (P8)", () => {
  const base = { ratio: 1, blocking: false, failingRepos: [] };

  it("is empty for an older server or an empty list", () => {
    expect(coverageCaveatRepos(base)).toEqual([]);
    expect(coverageCaveatRepos({ ...base, caveatRepos: [] })).toEqual([]);
  });

  it("lists filtered repositories once each and skips malformed entries", () => {
    const caveatRepos = [
      { fullName: "octo-org/monorepo", caveat: "filtered_mode" },
      { fullName: "octo-org/monorepo", caveat: "filtered_mode" },
      { fullName: 42, caveat: "filtered_mode" },
      null,
      { fullName: "octo-org/kernel", caveat: "filtered_mode" },
    ] as never;
    expect(coverageCaveatRepos({ ...base, caveatRepos })).toEqual([
      { fullName: "octo-org/monorepo", caveat: "filtered_mode" },
      { fullName: "octo-org/kernel", caveat: "filtered_mode" },
    ]);
  });
});
