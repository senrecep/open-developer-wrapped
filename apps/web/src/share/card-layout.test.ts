import { describe, expect, it } from "vitest";
import { SHARE_SIZES, shareTextInventory, type ShareSize, type ShareViewModel } from "@odw/reports/share";
import { providerLabel } from "../capability-presentation";
import { clipText, ELLIPSIS, fitSize, layoutShareCard, MIN_FONT, textWidth, weekdayOf, type CardNode } from "./card-layout";
import { SHARE_VMS } from "./fixtures/share-view-models";

const SIZES = Object.keys(SHARE_SIZES) as ShareSize[];
const label = (k: Parameters<typeof providerLabel>[0]) => providerLabel(k);

function texts(nodes: CardNode[]): string[] {
  return nodes.flatMap((n) => (n.type === "text" ? [n.text] : []));
}

function allowed(vm: ShareViewModel): Set<string> {
  const set = new Set<string>(shareTextInventory(vm));
  for (const p of vm.providers ?? []) set.add(label(p.provider));
  return set;
}

describe("layoutShareCard", () => {
  for (const [variant, vm] of Object.entries(SHARE_VMS)) {
    for (const size of SIZES) {
      describe(`${variant} / ${size}`, () => {
        const nodes = layoutShareCard(vm, size, label);
        const { width, height } = SHARE_SIZES[size];

        it("prints only strings from the share text inventory or a provider label", () => {
          const inventory = allowed(vm);
          // A clipped node draws a prefix of an inventory string plus an ellipsis and keeps the whole string in `label`.
          const outside = nodes.flatMap((n) => (n.type === "text" ? [n.label ?? n.text] : [])).filter((t) => !inventory.has(t));
          expect(outside).toEqual([]);
          // Only user-controlled strings are ever cut: a fixed string of the text table is printed whole.
          const fixed = new Set(shareTextInventory({ ...vm, identity: { kind: "initials", text: "" as never }, topRepos: [], languages: [] }));
          for (const n of nodes) {
            if (n.type === "text" && n.label !== undefined) {
              expect(n.text.endsWith(ELLIPSIS)).toBe(true);
              expect(n.label.startsWith(n.text.slice(0, -1))).toBe(true);
              expect(fixed.has(n.label), n.label).toBe(false);
            }
          }
        });

        it("keeps every node inside the card", () => {
          for (const n of nodes) {
            if (n.type === "rect") {
              expect(n.x).toBeGreaterThanOrEqual(0);
              expect(n.y).toBeGreaterThanOrEqual(0);
              expect(n.x + n.w).toBeLessThanOrEqual(width + 0.5);
              expect(n.y + n.h).toBeLessThanOrEqual(height + 0.5);
            } else if (n.type === "circle") {
              expect(n.cx - n.r).toBeGreaterThanOrEqual(0);
              expect(n.cy + n.r).toBeLessThanOrEqual(height);
            } else {
              expect(n.y).toBeLessThanOrEqual(height);
              expect(n.y - n.size).toBeGreaterThanOrEqual(0);
              expect(n.size).toBeGreaterThanOrEqual(MIN_FONT);
              const w = textWidth(n.text, n.size, n.weight);
              const left = n.anchor === "start" ? n.x : n.anchor === "end" ? n.x - w : n.x - w / 2;
              // Long strings shrink, and are clipped with an ellipsis at MIN_FONT, so every text fits the card (WP-4).
              expect(left).toBeGreaterThanOrEqual(-0.5);
              expect(left + w).toBeLessThanOrEqual(width + 0.5);
            }
          }
        });

        it("uses fixed hex colours only", () => {
          for (const n of nodes) expect(n.fill).toMatch(/^#[0-9a-f]{6}$/);
        });

        it("starts with the background and ends with the footer", () => {
          expect(nodes[0]).toEqual({ type: "rect", x: 0, y: 0, w: width, h: height, fill: expect.any(String) });
          const last = texts(nodes).at(-1);
          expect(last).toBe("Made with Open Developer Wrapped");
        });
      });
    }
  }

  it("never prints a private repository name that was not revealed", () => {
    for (const size of SIZES) {
      const t = texts(layoutShareCard(SHARE_VMS["default"]!, size, label));
      expect(t).toContain("Private repo #1");
      expect(t.some((x) => x.includes("secret"))).toBe(false);
      const revealed = texts(layoutShareCard(SHARE_VMS["allRevealed"]!, size, label));
      expect(revealed).toContain("secret-1");
    }
  });

  it("shows the title, period, identity and archetype", () => {
    const t = texts(layoutShareCard(SHARE_VMS["default"]!, "story", label));
    expect(t.slice(0, 2)).toEqual(["Developer Wrapped", "2025"]);
    expect(t).toContain("Octo Cat");
    expect(t).toContain("OC");
    expect(t).toContain("Steady Builder");
    expect(t).toContain("1,234");
    expect(t).toContain("64+");
  });

  it("draws the monogram as a circle, never an image", () => {
    const nodes = layoutShareCard(SHARE_VMS["initials"]!, "square", label);
    expect(nodes.some((n) => n.type === "circle")).toBe(true);
    expect(texts(nodes).filter((t) => t === "OC")).toHaveLength(2);
    expect(texts(nodes)).not.toContain("Octo Cat");
  });

  it("leaves out the provider split when providers are null", () => {
    const shown = texts(layoutShareCard(SHARE_VMS["default"]!, "story", label));
    expect(shown).toContain("Providers");
    const hidden = texts(layoutShareCard(SHARE_VMS["providersHidden"]!, "story", label));
    expect(hidden).not.toContain("Providers");
    for (const p of SHARE_VMS["default"]!.providers ?? []) expect(hidden).not.toContain(label(p.provider));
  });

  it("draws the heatmap and hour bars only when activity is present", () => {
    const hidden = layoutShareCard(SHARE_VMS["default"]!, "story", label);
    expect(texts(hidden)).not.toContain("Activity");
    expect(texts(hidden)).not.toContain("By hour");
    const shown = layoutShareCard(SHARE_VMS["activityShown"]!, "story", label);
    expect(texts(shown)).toEqual(expect.arrayContaining(["Activity", "By hour", "0", "6", "12", "18"]));
    expect(shown.filter((n) => n.type === "rect").length - hidden.filter((n) => n.type === "rect").length).toBeGreaterThanOrEqual(365);
  });

  it("adds the quiet note for a quiet report", () => {
    expect(texts(layoutShareCard(SHARE_VMS["quiet"]!, "landscape", label))).toContain("A quiet year");
    expect(texts(layoutShareCard(SHARE_VMS["default"]!, "landscape", label))).not.toContain("A quiet year");
  });

  it("shrinks long strings first and clips them only at MIN_FONT, keeping the whole string in the label", () => {
    const vm = SHARE_VMS["longNames"]!;
    const full = "an-organisation-with-a-long-name/a-repository-with-an-even-longer-name-x";
    const story = layoutShareCard(vm, "story", label).find((n) => n.type === "text" && n.text.startsWith("an-organisation"));
    expect(story?.type === "text" && story.text).toBe(full);
    const landscape = layoutShareCard(vm, "landscape", label).find((n) => n.type === "text" && n.text.startsWith("an-organisation"));
    expect(landscape?.type === "text" && landscape.size).toBe(MIN_FONT);
    expect(landscape?.type === "text" && landscape.label).toBe(full);
  });

  it("never cuts a fixed label, even when the card lays out at full scale (WP-4)", () => {
    const d = SHARE_VMS["default"]!;
    const sparse = { ...d, topRepos: [], languages: [], archetype: null, providers: null, redaction: { ...d.redaction, activityHidden: true, activityHiddenReason: "option" as const } };
    for (const size of SIZES) {
      const nodes = layoutShareCard(sparse, size, label);
      expect(nodes.filter((n) => n.type === "text" && n.label !== undefined)).toEqual([]);
      expect(texts(nodes)).toContain("Longest streak (days)");
    }
  });

  it("clips a repository name too long for MIN_FONT with an ellipsis instead of overlapping the commit count (WP-4)", () => {
    const base = SHARE_VMS["longNames"]!;
    const longName = `${"an-organisation-with-a-really-long-name-".repeat(6)}/${"a-repository-".repeat(12)}end`;
    const vm = { ...base, topRepos: [{ ...base.topRepos[0]!, name: { kind: "public" as const, name: longName as never } }] };
    for (const size of ["landscape", "square", "story"] as const) {
      const nodes = layoutShareCard(vm, size, label);
      const { width } = SHARE_SIZES[size];
      const repo = nodes.find((n): n is Extract<CardNode, { type: "text" }> => n.type === "text" && n.label === longName);
      expect(repo, size).toBeDefined();
      if (repo === undefined) continue;
      expect(repo.text.endsWith(ELLIPSIS)).toBe(true);
      expect(longName.startsWith(repo.text.slice(0, -1))).toBe(true);
      expect(repo.size).toBe(MIN_FONT);
      const commits = nodes.find((n): n is Extract<CardNode, { type: "text" }> => n.type === "text" && n.anchor === "end" && n.y === repo.y);
      expect(commits, size).toBeDefined();
      if (commits === undefined) continue;
      const repoRight = repo.x + textWidth(repo.text, repo.size, repo.weight);
      const commitsLeft = commits.x - textWidth(commits.text, commits.size, commits.weight);
      expect(repoRight).toBeLessThanOrEqual(commitsLeft);
      expect(repoRight).toBeLessThanOrEqual(width);
    }
  });

  it("is deterministic", () => {
    expect(layoutShareCard(SHARE_VMS["activityShown"]!, "story", label)).toEqual(layoutShareCard(SHARE_VMS["activityShown"]!, "story", label));
  });
});

describe("helpers", () => {
  it("clipText keeps text that fits and cuts the rest at a code point with an ellipsis", () => {
    expect(clipText("abc", 12, 1000)).toBe("abc");
    const cut = clipText("a".repeat(200), 12, 100);
    expect(cut.endsWith(ELLIPSIS)).toBe(true);
    expect(textWidth(cut, 12)).toBeLessThanOrEqual(100);
    expect(clipText("\u{1F600}".repeat(50), 12, 40)).toMatch(/^(\u{1F600})+\u2026$/u);
    expect(clipText("abcdef", 12, 1)).toBe("");
  });

  it("fitSize keeps the size when the text fits and never goes below MIN_FONT", () => {
    expect(fitSize("abc", 40, 1000)).toBe(40);
    expect(fitSize("a".repeat(200), 40, 100)).toBe(MIN_FONT);
    const s = fitSize("abcdefghij", 40, 150);
    expect(s).toBeLessThan(40);
    expect(textWidth("abcdefghij", s)).toBeLessThanOrEqual(150);
  });

  it("weekdayOf reads a share date in UTC", () => {
    expect(weekdayOf({ year: 2025, month: 1, day: 1 })).toBe(3);
    expect(weekdayOf({ year: 2024, month: 12, day: 29 })).toBe(0);
  });
});
