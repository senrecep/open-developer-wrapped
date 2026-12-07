import { describe, expect, it } from "vitest";
import { publicEmbedPath, publicPagePath, publicPageUrlFrom } from "./public";

const SLUG = "AbCdEfGhIjKlMnOpQrSt_-";

describe("public page path builders", () => {
  it("builds the page path", () => {
    expect(publicPagePath(SLUG)).toBe(`/p/${SLUG}`);
  });

  it("builds embed paths in the server's format: size always, theme only when not paper", () => {
    // Same literals as publicUrls() in apps/server/src/read-model/public.test.ts.
    expect(publicEmbedPath(SLUG, "png", "landscape")).toBe(`/embed/${SLUG}/card.png?size=landscape`);
    expect(publicEmbedPath(SLUG, "png", "landscape", "paper")).toBe(`/embed/${SLUG}/card.png?size=landscape`);
    expect(publicEmbedPath(SLUG, "svg", "story", "night")).toBe(`/embed/${SLUG}/card.svg?size=story&theme=night`);
    expect(publicEmbedPath(SLUG, "svg", "square", "survey")).toBe(`/embed/${SLUG}/card.svg?size=square&theme=survey`);
  });

  it("percent-encodes a slug that is not URL-safe instead of breaking out of the path", () => {
    expect(publicPagePath("a/b?c#d")).toBe("/p/a%2Fb%3Fc%23d");
    expect(publicEmbedPath("../x", "svg", "square")).toBe("/embed/..%2Fx/card.svg?size=square");
  });

  it("takes the page origin from the server-built card URL", () => {
    expect(publicPageUrlFrom(`https://wrapped.example.invalid/embed/${SLUG}/card.png?size=landscape`, SLUG)).toBe(
      `https://wrapped.example.invalid/p/${SLUG}`,
    );
    expect(publicPageUrlFrom(`http://localhost:3000/embed/${SLUG}/card.png`, SLUG)).toBe(`http://localhost:3000/p/${SLUG}`);
    expect(publicPageUrlFrom("/embed/x/card.png", SLUG)).toBeNull();
    expect(publicPageUrlFrom("javascript:alert(1)", SLUG)).toBeNull();
  });
});
