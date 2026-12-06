import { describe, expect, it } from "vitest";
import { DEFAULT_SHARE_OPTIONS, parseShareOptions, type ShareOptions } from "@odw/reports/share";
import { normalizeReveal, shareQueryString } from "./share-query";

const opts = (o: Partial<ShareOptions>): ShareOptions => ({ ...DEFAULT_SHARE_OPTIONS, ...o });

function parse(qs: string): ReturnType<typeof parseShareOptions> {
  return parseShareOptions(Object.fromEntries(new URLSearchParams(qs)));
}

describe("shareQueryString", () => {
  it("is empty for the defaults", () => {
    expect(shareQueryString(DEFAULT_SHARE_OPTIONS)).toBe("");
  });

  it("sends only non-default options, in a fixed order", () => {
    expect(shareQueryString(opts({ revealPrivateOrdinals: [3, 1, 3] }))).toBe("?reveal=1,3");
    expect(shareQueryString(opts({ activity: "show" }))).toBe("?activity=show");
    expect(shareQueryString(opts({ activity: "hide", hideProviders: true, initials: true, roundCounts: true, revealPrivateOrgs: true, hidePublicNames: true, revealPrivateOrdinals: [2] }))).toBe(
      "?reveal=2&hidePublic=1&revealOrgs=1&round=1&initials=1&hideProviders=1&activity=hide",
    );
  });

  it("round-trips through the server parser", () => {
    const cases: ShareOptions[] = [
      DEFAULT_SHARE_OPTIONS,
      opts({ revealPrivateOrdinals: [5, 2] }),
      opts({ hidePublicNames: true, activity: "show" }),
      opts({ revealPrivateOrgs: true, roundCounts: true, initials: true, hideProviders: true, activity: "hide" }),
    ];
    for (const c of cases) {
      expect(parse(shareQueryString(c).slice(1))).toEqual({ ...c, revealPrivateOrdinals: normalizeReveal(c.revealPrivateOrdinals) });
    }
  });
});

describe("normalizeReveal", () => {
  it("keeps positive integers, deduplicated and ascending", () => {
    expect(normalizeReveal([3, 1, 3, 0, -2, 1.5, 2])).toEqual([1, 2, 3]);
    expect(normalizeReveal([])).toEqual([]);
  });
});
