import { describe, expect, it } from 'vitest';
import { SHARE_SIZES, type ShareProviderKey, type ShareSize } from '../index.js';
import { SHARE_VMS } from './fixtures/share-view-models.js';
import { layoutShareCard, type CardRenderOptions } from './layout.js';
import { cardToSvg, escapeXml, SVG_NS } from './svg.js';
import { DEFAULT_CARD_THEME, type CardTheme } from './themes.js';

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
/** Synthetic provider labels: the card prints whatever the caller's presentation table returns. */
const label = (k: ShareProviderKey): string => `Provider ${String(k).toUpperCase()}`;
const opts = (size: ShareSize, theme: CardTheme = DEFAULT_CARD_THEME): CardRenderOptions => ({ size, theme, providerLabel: label, generatedAt: '2026-01-01T00:00:00.000Z' });

function unescape(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

describe("cardToSvg", () => {
  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    for (const size of SIZES) {
      it(`${variant} / ${size}: same texts as the layout, presentation attributes only`, () => {
        const nodes = layoutShareCard(vm, opts(size));
        const svg = cardToSvg(nodes, size, "paper");
        const { width, height } = SHARE_SIZES[size];
        expect(svg.startsWith(`<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="`)).toBe(true);
        expect(svg).toContain(`font-family="&#39;IBM Plex Sans&#39;, system-ui, -apple-system, &#39;Segoe UI&#39;, Roboto, sans-serif"`);
        const svgTexts = [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) => unescape(m[1] ?? ""));
        expect(svgTexts).toEqual(nodes.flatMap((n) => (n.type === "text" ? [n.text] : [])));
        for (const banned of ["style", "<image", "href", "foreignObject", "<script", "url("]) expect(svg).not.toContain(banned);
        expect(svg.replace(`xmlns="${SVG_NS}"`, "")).not.toMatch(/https?:/);
        expect(svg.match(/<svg /g)).toHaveLength(1);
      });
    }
  }

  it("escapes markup in names", () => {
    const svg = cardToSvg(layoutShareCard(SHARE_VMS["markup"]!, opts("story")), "story", "paper");
    expect(svg).toContain("Q&amp;A &lt;b&gt;&quot;Bot&quot;&lt;/b&gt; &#39;x&#39;");
    expect(svg).toContain("octo-org/a&amp;b&lt;c&gt;");
    expect(svg).not.toContain("<b>");
    expect(svg).not.toContain("a&b");
  });

  it("escapeXml covers the five XML specials", () => {
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(escapeXml("plain")).toBe("plain");
  });

  it("escapeXml drops characters XML 1.0 cannot carry, so a name can never break the SVG (WP-3)", () => {
    expect(escapeXml("a\u0000b\u0001c\u0008d\u000Be\u000Cf\u001Fg\uFFFEh\uFFFFi")).toBe("abcdefghi");
    expect(escapeXml("tab\tlf\ncr\r")).toBe("tab\tlf\ncr\r");
    expect(escapeXml("lone \uD83D high, lone \uDE00 low")).toBe("lone  high, lone  low");
    expect(escapeXml("pair \uD83D\uDE00 ok")).toBe("pair \uD83D\uDE00 ok");
    const svg = cardToSvg([{ type: "text", x: 1, y: 20, size: 12, weight: 400, anchor: "start", fill: "#ffffff", text: "repo\u0007name\uD800" }], "square", "paper");
    expect(svg).toContain(">reponame</text>");
    expect(svg).toContain('aria-label="reponame"');
    expect(svg).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });

  it("uses the whole string of a clipped text in the accessible label (WP-4)", () => {
    const svg = cardToSvg([{ type: "text", x: 1, y: 20, size: 12, weight: 400, anchor: "start", fill: "#ffffff", text: "very-long\u2026", label: "very-long-name" }], "square", "paper");
    expect(svg).toContain(">very-long\u2026</text>");
    expect(svg).toContain('aria-label="very-long-name"');
  });

  it("names the mono and display faces on their text nodes, with generic fallbacks", () => {
    const svg = cardToSvg(layoutShareCard(SHARE_VMS["default"]!, opts("story")), "story", "paper");
    expect(svg).toContain(`font-family="&#39;IBM Plex Mono&#39;, ui-monospace, Menlo, Consolas, monospace" fill="#1d3557">1,234</text>`);
    expect(svg).toMatch(/font-family="&#39;Fraunces&#39;, Georgia, &#39;Times New Roman&#39;, serif" fill="#[0-9a-f]{6}">ODW<\/text>/);
    expect(svg).toMatch(/<text [^>]*font-weight="500"[^>]*>Commits<\/text>/);
    expect(svg).not.toMatch(/<text [^>]*font-family[^>]*>Commits<\/text>/);
  });

  it("serializes lines and outline paths with presentation attributes", () => {
    const svg = cardToSvg(
      [
        { type: "line", x1: 0, y1: 1.25, x2: 10, y2: 1.25, stroke: "#123456", width: 1.5 },
        { type: "path", d: "M1 2H30V40H1Z", fill: "none", stroke: "#d1495b", strokeWidth: 3 },
      ],
      "square",
      "paper",
    );
    expect(svg).toContain('<line x1="0" y1="1.3" x2="10" y2="1.3" stroke="#123456" stroke-width="1.5"/>');
    expect(svg).toContain('<path d="M1 2H30V40H1Z" fill="none" stroke="#d1495b" stroke-width="3"/>');
  });

  it("drops path data that is not absolute M/L/H/V/Z and colours that are not hex", () => {
    const svg = cardToSvg(
      [
        { type: "path", d: 'M0 0" onload="x', fill: "none" },
        { type: "path", d: "M0 0 C1 1 2 2 3 3", fill: "#000000" },
        { type: "line", x1: 0, y1: 0, x2: 1, y2: 1, stroke: "url(#x)", width: 1 },
        { type: "text", x: 1, y: 20, size: 12, weight: 700 as never, anchor: "start", fill: "#ffffff", text: "t", font: "cursive" as never },
      ],
      "square",
      "paper",
    );
    expect(svg).not.toContain("<path");
    expect(svg).not.toContain("onload");
    expect(svg).not.toContain("url(");
    expect(svg).toContain('stroke="#000000"');
    expect(svg).toContain('font-weight="400"');
    expect(svg).not.toContain("cursive");
  });

  it("replaces a fill that is not a hex colour", () => {
    const svg = cardToSvg([{ type: "rect", x: 0, y: 0, w: 1, h: 1, fill: 'red" onload="x' }], "square", "paper");
    expect(svg).toContain('fill="#000000"');
    expect(svg).not.toContain("onload");
  });
});
