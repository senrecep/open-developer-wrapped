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
  it("reads the light block, both dark blocks, and resolves aliases per theme", () => {
    const css = [
      ":root { --a: #fff; --b: #000; --alias: var(--a); }",
      '@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --a: #111; } }',
      ':root[data-theme="dark"] { --a: #222; }',
      "@media (prefers-reduced-motion: reduce) { :root { --a: #333; } }",
    ].join("\n");
    expect(themeTokens(css)).toEqual({
      light: { "--a": "#fff", "--b": "#000", "--alias": "#fff" },
      dark: { "--a": "#111", "--b": "#000", "--alias": "#111" },
      darkForced: { "--a": "#222", "--b": "#000", "--alias": "#222" },
    });
  });
});

const css = readFileSync(join(import.meta.dirname, "tokens.css"), "utf8");
const { light, dark, darkForced } = themeTokens(css);

describe("theme blocks", () => {
  it("keeps the OS-dark block and the pinned-dark block identical", () => {
    expect(darkForced).toEqual(dark);
  });
  it("declares color-scheme per theme", () => {
    expect(css).toMatch(/:root\s*\{\s*color-scheme:\s*light;/);
    expect(css).toMatch(/:root:not\(\[data-theme="light"\]\)\s*\{\s*color-scheme:\s*dark;/);
    expect(css).toMatch(/:root\[data-theme="dark"\]\s*\{\s*color-scheme:\s*dark;/);
  });
  it("keeps every legacy alias defined", () => {
    const legacy = [
      "--bg", "--surface", "--text", "--muted", "--border", "--accent", "--danger", "--ok", "--warn", "--warn-bg",
      "--focus", "--heat-0", "--heat-1", "--heat-2", "--heat-3", "--heat-4", "--hatch-a", "--hatch-b",
      "--chart-bar", "--chart-grid", "--cat-1", "--cat-2", "--cat-3", "--cat-4",
    ];
    for (const t of [light, dark]) for (const name of legacy) expect(t[name], name).toMatch(/^#[0-9a-f]{6}$/i);
  });
  it("zeroes motion durations under reduced motion", () => {
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{\s*--dur-1:\s*0ms;\s*--dur-2:\s*0ms;\s*--dur-3:\s*0ms;/);
  });
});

const AA_TEXT = 4.5;
const AA_NON_TEXT = 3;
/** Adjacent ramp steps must stay apart; the ramp is never the only carrier of a value (cells have labels/table). */
const RAMP_STEP = 1.3;

for (const [name, t] of Object.entries({ light, dark })) {
  describe(`${name} theme`, () => {
    const c = (fg: string, bg: string) => contrastRatio(t[fg]!, t[bg]!);

    it("keeps body, secondary and semantic text >= 4.5:1 on paper and paper-solid", () => {
      for (const fg of ["--ink", "--ink-2", "--blue", "--record-ink", "--partial-ink", "--danger-ink", "--ok-ink"]) {
        for (const bg of ["--paper", "--paper-solid"]) {
          expect(c(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(AA_TEXT);
        }
      }
    });
    it("keeps text >= 4.5:1 on the partial wash and the 'other' fill", () => {
      for (const fg of ["--ink", "--ink-2", "--partial-ink"]) {
        expect(c(fg, "--partial-bg"), `${fg} on --partial-bg`).toBeGreaterThanOrEqual(AA_TEXT);
      }
      for (const fg of ["--ink", "--ink-2"]) expect(c(fg, "--other"), `${fg} on --other`).toBeGreaterThanOrEqual(AA_TEXT);
    });
    it("keeps rail text >= 4.5:1 on navy, and the inverted active item readable", () => {
      expect(c("--rail-ink", "--navy")).toBeGreaterThanOrEqual(AA_TEXT);
      expect(c("--rail-ink-2", "--navy")).toBeGreaterThanOrEqual(AA_TEXT);
      expect(c("--navy", "--rail-ink"), "active item: navy on rail-ink").toBeGreaterThanOrEqual(AA_TEXT);
    });
    it("keeps links (--blue / --accent) >= 4.5:1 and primary button text >= 4.5:1", () => {
      expect(c("--accent", "--paper")).toBeGreaterThanOrEqual(AA_TEXT);
      expect(c("--accent-contrast", "--accent"), "button label on --accent").toBeGreaterThanOrEqual(AA_TEXT);
    });
    it("keeps the focus ring >= 3:1 against paper, paper-solid and navy", () => {
      expect(c("--focus", "--paper")).toBeGreaterThanOrEqual(AA_NON_TEXT);
      expect(c("--focus", "--paper-solid")).toBeGreaterThanOrEqual(AA_NON_TEXT);
      expect(c("--focus-on-navy", "--navy"), "halo on navy").toBeGreaterThanOrEqual(AA_NON_TEXT);
    });
    it("keeps graphic marks (record, partial, survey, rule, series) >= 3:1 on paper-solid", () => {
      for (const mark of ["--record", "--partial", "--survey", "--rule", "--chart-bar"]) {
        expect(c(mark, "--paper-solid"), mark).toBeGreaterThanOrEqual(AA_NON_TEXT);
        expect(c(mark, "--paper"), mark).toBeGreaterThanOrEqual(AA_NON_TEXT);
      }
      for (let i = 1; i <= 7; i++) {
        expect(c(`--cat-${i}`, "--paper-solid"), `--cat-${i}`).toBeGreaterThanOrEqual(AA_NON_TEXT);
      }
    });
    it("keeps the ramp monotonic, adjacent steps apart, and level 4 >= 3:1 against level 0 and the ground", () => {
      const lum = [0, 1, 2, 3, 4].map((l) => relativeLuminance(parseHex(t[`--ramp-${l}`]!)!));
      const sorted = [...lum].sort((a, b) => (name === "light" ? b - a : a - b));
      expect(lum).toEqual(sorted);
      for (let l = 0; l < 4; l++) {
        expect(c(`--ramp-${l}`, `--ramp-${l + 1}`), `ramp ${l} vs ${l + 1}`).toBeGreaterThanOrEqual(RAMP_STEP);
      }
      expect(c("--ramp-4", "--ramp-0")).toBeGreaterThanOrEqual(AA_NON_TEXT);
      expect(c("--ramp-4", "--paper-solid")).toBeGreaterThanOrEqual(AA_NON_TEXT);
      for (let l = 0; l <= 4; l++) expect(t[`--heat-${l}`]).toBe(t[`--ramp-${l}`]);
    });
    it("keeps form-control borders (--rule) >= 3:1 on paper", () => {
      expect(c("--rule", "--paper")).toBeGreaterThanOrEqual(AA_NON_TEXT);
    });
  });
}
