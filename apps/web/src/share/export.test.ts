import { describe, expect, it } from "vitest";
import { cardAccessibleLabel, escapeXml, shareTextInventory } from "@odw/reports/share";
import { buildStaticSharePage, cardFontFaceCss, embedCardFonts, htmlFilename, isPngDataUri, periodSlug, pngFilename, sharePageTitle, STATIC_PAGE_CSP, svgDataUri, svgFilename } from "./export";
import { SHARE_VMS } from "./fixtures/share-view-models";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Text content of an HTML string: tags dropped, the few entities escapeXml emits decoded. */
function textNodes(html: string): string[] {
  return [...html.matchAll(/>([^<]+)</g)]
    .map((m) => (m[1] ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&").trim())
    .filter((t) => t !== "");
}

describe("buildStaticSharePage", () => {
  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    it(`${variant}: exact CSP, the PNG as the only image, no script and no URL`, () => {
      const html = buildStaticSharePage(vm, PNG, "landscape");
      expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`);
      expect(STATIC_PAGE_CSP).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
      expect(html).toContain('<meta name="referrer" content="no-referrer">');
      expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
      expect(html.toLowerCase()).not.toContain("<script");
      expect(html.toLowerCase()).not.toContain("<svg");
      expect(html).not.toMatch(/\son[a-z]+=/i);
      expect(html).not.toMatch(/https?:|\/\/[a-z]|url\(|@import|href=/i);
      expect([...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1])).toEqual([PNG]);
      expect(html).toContain(`<img src="${PNG}" width="1200" height="630" alt="${escapeXml(cardAccessibleLabel(vm))}">`);
      expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    });

    it(`${variant}: every visible text is a share text or fixed page chrome`, () => {
      const allowed = new Set([...shareTextInventory(vm), "Figures", sharePageTitle(vm)]);
      const html = buildStaticSharePage(vm, PNG, "story");
      for (const t of textNodes(html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<title>[\s\S]*?<\/title>/, ""))) {
        const parts = t.split(/: | (?=\d+(?:\.\d+)?%$)/);
        const ok = allowed.has(t) || parts.every((p) => allowed.has(p));
        expect(ok, `${variant}: ${JSON.stringify(t)}`).toBe(true);
      }
    });
  }

  it("titles the page with the card title and period", () => {
    expect(buildStaticSharePage(SHARE_VMS["default"]!, PNG, "story")).toContain("<title>Developer Wrapped 2025</title>");
    expect(buildStaticSharePage(SHARE_VMS["monthEmpty"]!, PNG, "story")).toContain("<title>Developer Wrapped March 2025</title>");
  });

  it("refuses anything but a plain base64 PNG data URI", () => {
    const vm = SHARE_VMS["default"]!;
    for (const bad of [
      "",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png,raw",
      'data:image/png;base64,AAAA" onerror="x',
      "data:image/png;base64,AA AA",
      "https://example.test/card.png",
      `${PNG}\n`,
    ]) {
      expect(isPngDataUri(bad)).toBe(false);
      expect(() => buildStaticSharePage(vm, bad, "story")).toThrow();
    }
    expect(isPngDataUri(PNG)).toBe(true);
  });
});

describe("svgDataUri", () => {
  it("percent-encodes the markup so no quote, hash or angle bracket survives", () => {
    const uri = svgDataUri('<svg xmlns="http://www.w3.org/2000/svg"><text># "a" & b</text></svg>');
    expect(uri.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(uri.slice("data:image/svg+xml;charset=utf-8,".length)).not.toMatch(/[<>"'#\s]/);
    expect(decodeURIComponent(uri.split(",").slice(1).join(","))).toContain("<text># \"a\" & b</text>");
  });
});

describe("file names", () => {
  it("use the period, never a name", () => {
    expect(pngFilename(SHARE_VMS["default"]!, "story")).toBe("odw-wrapped-2025-story.png");
    expect(svgFilename(SHARE_VMS["default"]!, "landscape")).toBe("odw-wrapped-2025-landscape.svg");
    expect(htmlFilename(SHARE_VMS["default"]!)).toBe("odw-wrapped-2025.html");
    expect(pngFilename(SHARE_VMS["monthEmpty"]!, "square")).toBe("odw-wrapped-2025-03-square.png");
    expect(htmlFilename(SHARE_VMS["longNames"]!)).toBe("odw-wrapped-2025-01-01_2025-06-30.html");
  });

  it("periodSlug pads and sanitizes", () => {
    expect(periodSlug({ kind: "month", start: { year: 2025, month: 3, day: 1 }, end: { year: 2025, month: 3, day: 31 } })).toBe("2025-03");
    expect(periodSlug({ kind: "custom", start: { year: 2025, month: 1, day: 5 }, end: { year: 2025, month: 2, day: 9 } })).toBe("2025-01-05_2025-02-09");
  });
});

describe("card fonts", () => {
  const WOFF2 = "data:font/woff2;base64,d09GMgABAAAAAA==";
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect x="0" y="0" width="10" height="10" fill="#ffffff"/></svg>';

  it("writes one rule per safe face and drops anything that is not a plain family and a woff2 data URI", () => {
    const css = cardFontFaceCss([
      { family: "Fraunces", weight: 600, src: WOFF2 },
      { family: "Bad'}body{", weight: 400, src: WOFF2 },
      { family: "IBM Plex Sans", weight: 400, src: "https://fonts.example.com/plex.woff2" },
      { family: "IBM Plex Mono", weight: 500, src: "data:font/woff2;base64,AAAA</style>" },
    ]);
    expect(css).toBe(`@font-face{font-family:'Fraunces';font-style:normal;font-weight:600;src:url(${WOFF2}) format('woff2')}`);
  });

  it("appends the faces before </svg>, keeping the ground first, and leaves the SVG alone for empty or unsafe CSS", () => {
    const css = cardFontFaceCss([{ family: "Fraunces", weight: 600, src: WOFF2 }]);
    const out = embedCardFonts(SVG, css);
    expect(out).toMatch(/^<svg [^>]*><rect x="0" y="0"/);
    expect(out.endsWith(`<defs><style>${css}</style></defs></svg>`)).toBe(true);
    expect(out).not.toMatch(/<script|<image|href=|style=/);
    expect(embedCardFonts(SVG, "")).toBe(SVG);
    expect(embedCardFonts(SVG, "a{}</style><script>")).toBe(SVG);
  });
});
