import { describe, expect, it } from "vitest";
import { SHARE_SIZES, type ShareSize } from "@odw/reports/share";
import { providerLabel } from "../capability-presentation";
import { layoutShareCard } from "./card-layout";
import { SHARE_VMS } from "./fixtures/share-view-models";
import { cardToSvg, escapeXml, SVG_NS } from "./svg";

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
const label = (k: Parameters<typeof providerLabel>[0]) => providerLabel(k);

function unescape(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

describe("cardToSvg", () => {
  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    for (const size of SIZES) {
      it(`${variant} / ${size}: same texts as the layout, presentation attributes only`, () => {
        const nodes = layoutShareCard(vm, size, label);
        const svg = cardToSvg(nodes, size);
        const { width, height } = SHARE_SIZES[size];
        expect(svg.startsWith(`<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="`)).toBe(true);
        expect(svg).toContain(`font-family="system-ui, -apple-system, &#39;Segoe UI&#39;, Roboto, sans-serif"`);
        const svgTexts = [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => unescape(m[1] ?? ""));
        expect(svgTexts).toEqual(nodes.flatMap((n) => (n.type === "text" ? [n.text] : [])));
        for (const banned of ["style", "<image", "href", "foreignObject", "<script", "url("]) expect(svg).not.toContain(banned);
        expect(svg.replace(`xmlns="${SVG_NS}"`, "")).not.toMatch(/https?:/);
        expect(svg.match(/<svg /g)).toHaveLength(1);
      });
    }
  }

  it("escapes markup in names", () => {
    const svg = cardToSvg(layoutShareCard(SHARE_VMS["markup"]!, "square", label), "square");
    expect(svg).toContain("Q&amp;A &lt;b&gt;&quot;Bot&quot;&lt;/b&gt; &#39;x&#39;");
    expect(svg).toContain("octo-org/a&amp;b&lt;c&gt;");
    expect(svg).not.toContain("<b>");
    expect(svg).not.toContain("a&b");
  });

  it("escapeXml covers the five XML specials", () => {
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(escapeXml("plain")).toBe("plain");
  });

  it("replaces a fill that is not a hex colour", () => {
    const svg = cardToSvg([{ type: "rect", x: 0, y: 0, w: 1, h: 1, fill: 'red" onload="x' }], "square");
    expect(svg).toContain('fill="#000000"');
    expect(svg).not.toContain("onload");
  });
});
