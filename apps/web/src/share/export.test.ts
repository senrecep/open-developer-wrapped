import { describe, expect, it } from "vitest";
import { providerLabel } from "../capability-presentation";
import { layoutShareCard } from "./card-layout";
import { buildStaticSharePage, htmlFilename, pngFilename, STATIC_PAGE_CSP } from "./export";
import { SHARE_VMS } from "./fixtures/share-view-models";
import { cardToSvg, SVG_NS } from "./svg";
import { periodSlug } from "./texts";

const label = (k: Parameters<typeof providerLabel>[0]) => providerLabel(k);

describe("buildStaticSharePage", () => {
  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    it(`${variant}: exact CSP, no script, no URL but the SVG namespace`, () => {
      const svg = cardToSvg(layoutShareCard(vm, "landscape", label), "landscape");
      const html = buildStaticSharePage(vm, svg);
      expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`);
      expect(STATIC_PAGE_CSP).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
      expect(html).toContain('<meta name="referrer" content="no-referrer">');
      expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
      expect(html.toLowerCase()).not.toContain("<script");
      expect(html).not.toMatch(/\son[a-z]+=/i);
      expect(html.split(SVG_NS).join("")).not.toMatch(/https?:|\/\/[a-z]|url\(|@import|src=|href=/i);
      expect(html).toContain(svg);
      expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    });
  }

  it("titles the page with the card title and period", () => {
    expect(buildStaticSharePage(SHARE_VMS["default"]!, "<svg></svg>")).toContain("<title>Developer Wrapped 2025</title>");
    expect(buildStaticSharePage(SHARE_VMS["monthEmpty"]!, "<svg></svg>")).toContain("<title>Developer Wrapped March 2025</title>");
  });
});

describe("file names", () => {
  it("use the period, never a name", () => {
    expect(pngFilename(SHARE_VMS["default"]!, "story")).toBe("odw-wrapped-2025-story.png");
    expect(htmlFilename(SHARE_VMS["default"]!)).toBe("odw-wrapped-2025.html");
    expect(pngFilename(SHARE_VMS["monthEmpty"]!, "square")).toBe("odw-wrapped-2025-03-square.png");
    expect(htmlFilename(SHARE_VMS["longNames"]!)).toBe("odw-wrapped-2025-01-01_2025-06-30.html");
  });

  it("periodSlug pads and sanitizes", () => {
    expect(periodSlug({ kind: "month", start: { year: 2025, month: 3, day: 1 }, end: { year: 2025, month: 3, day: 31 } })).toBe("2025-03");
    expect(periodSlug({ kind: "custom", start: { year: 2025, month: 1, day: 5 }, end: { year: 2025, month: 2, day: 9 } })).toBe("2025-01-05_2025-02-09");
  });
});
