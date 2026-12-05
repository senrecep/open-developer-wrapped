import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio, parseHex, relativeLuminance, themeTokens } from "./contrast";

describe("contrast math", () => {
  it("parses short and long hex", () => {
    expect(parseHex("#fff")).toEqual([255, 255, 255]);
    expect(parseHex("#1a2B3c")).toEqual([26, 43, 60]);
    expect(parseHex("red")).toBeNull();
  });
  it("matches the WCAG reference values", () => {
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(contrastRatio("#abc", "#abc")).toBe(1);
    expect(() => contrastRatio("nope", "#fff")).toThrow();
  });
  it("reads light tokens and dark overrides", () => {
    const css = ":root { --a: #fff; --b: #000; }\n@media (prefers-color-scheme: dark) { :root { --a: #111; } }";
    expect(themeTokens(css)).toEqual({ light: { "--a": "#fff", "--b": "#000" }, dark: { "--a": "#111", "--b": "#000" } });
  });
});

describe("theme tokens", () => {
  const { light, dark } = themeTokens(readFileSync(join(import.meta.dirname, "tokens.css"), "utf8"));
  const themes = { light, dark };

  for (const [name, t] of Object.entries(themes)) {
    describe(name, () => {
      it("keeps every heatmap level at >= 3:1 against the empty cell and the card surface", () => {
        for (const level of [1, 2, 3, 4]) {
          const color = t[`--heat-${level}`];
          expect(color, `--heat-${level}`).toBeDefined();
          expect(contrastRatio(color!, t["--heat-0"]!), `--heat-${level} vs --heat-0`).toBeGreaterThanOrEqual(3);
          expect(contrastRatio(color!, t["--surface"]!), `--heat-${level} vs --surface`).toBeGreaterThanOrEqual(3);
        }
      });
      it("orders heatmap levels by luminance so more activity always reads as stronger", () => {
        const lum = [0, 1, 2, 3, 4].map((l) => relativeLuminance(parseHex(t[`--heat-${l}`]!)!));
        const sorted = [...lum].sort((a, b) => (name === "light" ? b - a : a - b));
        expect(lum).toEqual(sorted);
      });
      it("keeps text colours at >= 4.5:1 on the surfaces they are used on", () => {
        for (const fg of ["--text", "--muted", "--accent", "--ok", "--warn", "--danger"]) {
          for (const bg of ["--surface", "--bg"]) {
            expect(contrastRatio(t[fg]!, t[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        expect(contrastRatio(t["--text"]!, t["--warn-bg"]!), "--text on --warn-bg").toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t["--warn"]!, t["--warn-bg"]!), "--warn on --warn-bg").toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t["--text"]!, t["--hatch-b"]!), "--text on the hatch stripe").toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t["--muted"]!, t["--hatch-b"]!), "--muted on the hatch stripe").toBeGreaterThanOrEqual(4.5);
      });
      it("keeps chart marks at >= 3:1 against the surface", () => {
        for (const mark of ["--chart-bar", "--cat-1", "--cat-2", "--cat-3", "--cat-4"]) {
          expect(contrastRatio(t[mark]!, t["--surface"]!), mark).toBeGreaterThanOrEqual(3);
        }
      });
    });
  }
});
