import { describe, expect, it } from "vitest";
import { CARD_THEMES, DEFAULT_SHARE_OPTIONS, isCardTheme, parseShareOptions, SHARE_SIZES, type ShareOptions, type ShareSize } from "@odw/reports/share";
import { cardPngUrl, normalizeReveal, shareQueryString } from "./share-query";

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

describe("cardPngUrl", () => {
  it("always sends size and theme first, then only the non-default options", () => {
    expect(cardPngUrl("wr-1", DEFAULT_SHARE_OPTIONS, "story", "paper")).toBe("/api/share/wr-1/card.png?size=story&theme=paper");
    expect(cardPngUrl("wr-1", opts({ revealPrivateOrdinals: [2, 1], activity: "show" }), "landscape", "night")).toBe(
      "/api/share/wr-1/card.png?size=landscape&theme=night&reveal=1,2&activity=show",
    );
  });

  it("encodes the report id as one path segment", () => {
    expect(cardPngUrl("a/b?c", DEFAULT_SHARE_OPTIONS, "square", "survey")).toBe("/api/share/a%2Fb%3Fc/card.png?size=square&theme=survey");
  });

  it("round-trips every size and theme through the server parsers, with no repeated key", () => {
    const o = opts({ hidePublicNames: true, roundCounts: true, revealPrivateOrdinals: [3] });
    for (const size of Object.keys(SHARE_SIZES) as ShareSize[]) {
      for (const theme of CARD_THEMES) {
        const params = new URLSearchParams(cardPngUrl("r", o, size, theme).split("?")[1]);
        const keys = [...params.keys()];
        expect(new Set(keys).size).toBe(keys.length);
        const { size: s, theme: t, ...rest } = Object.fromEntries(params);
        expect(s).toBe(size);
        expect(isCardTheme(t)).toBe(true);
        expect(t).toBe(theme);
        expect(parseShareOptions(rest)).toEqual(o);
      }
    }
  });
});
