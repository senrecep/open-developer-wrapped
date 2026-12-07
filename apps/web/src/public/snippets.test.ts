import { describe, expect, it } from "vitest";
import { embedAlt, escapeHtmlAttr, htmlSnippet, imageUrlSnippet, markdownSnippet, markdownUrl } from "./snippets";

const PAGE = "https://wrapped.example.invalid/p/AbCdEfGhIjKlMnOpQrSt_-";
const PNG = "https://wrapped.example.invalid/embed/AbCdEfGhIjKlMnOpQrSt_-/card.png?size=landscape";
const T = { pageUrl: PAGE, imageUrl: PNG, alt: embedAlt("Test Developer", "2026") };

describe("embed snippets", () => {
  it("builds the README markdown", () => {
    expect(markdownSnippet(T)).toBe(`[![Open Developer Wrapped](${PNG})](${PAGE})`);
  });

  it("builds the HTML embed with the 1200x630 size and the alt text", () => {
    expect(htmlSnippet(T)).toBe(
      `<a href="${PAGE}"><img src="${PNG}" width="1200" height="630" alt="Developer Wrapped card for Test Developer, 2026"></a>`,
    );
  });

  it("escapes query ampersands in HTML attributes", () => {
    const png = `${PNG}&theme=night`;
    expect(htmlSnippet({ ...T, imageUrl: png })).toContain(`src="${PNG}&amp;theme=night"`);
  });

  it("gives the bare image URL", () => {
    expect(imageUrlSnippet(T)).toBe(PNG);
    expect(imageUrlSnippet({ ...T, imageUrl: "javascript:alert(1)" })).toBe("");
  });

  it("cannot break out of the HTML attribute or open a tag through the alt text", () => {
    const html = htmlSnippet({ ...T, alt: embedAlt(`"><script>alert(1)</script>`, "2026") });
    expect(html).not.toContain("<script>");
    expect(html).toContain("alt=\"Developer Wrapped card for &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;, 2026\"");
    expect(escapeHtmlAttr(`a&b<'"`)).toBe("a&amp;b&lt;&#39;&quot;");
  });

  it("refuses non-http(s) URLs", () => {
    expect(htmlSnippet({ ...T, pageUrl: "javascript:alert(1)", imageUrl: "data:image/png;base64,AA" })).toBe(
      `<a href="#"><img src="#" width="1200" height="630" alt="${T.alt}"></a>`,
    );
    expect(markdownUrl("javascript:alert(1)")).toBe("#");
  });

  it("percent-encodes characters that would end a markdown destination", () => {
    expect(markdownUrl("https://x.example.invalid/a b(c)<d>[e]")).toBe("https://x.example.invalid/a%20b%28c%29%3Cd%3E%5Be%5D");
    const md = markdownSnippet({ ...T, pageUrl: "https://x.example.invalid/p/a)](https://evil.example.invalid" });
    expect(md).toBe(`[![Open Developer Wrapped](${PNG})](https://x.example.invalid/p/a%29%5D%28https://evil.example.invalid)`);
    // Exactly one link destination closes the snippet.
    expect(md.match(/\)\]\(/g)).toHaveLength(1);
  });
});
