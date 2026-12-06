import type { KpiId } from "@odw/reports";
import { describe, expect, it } from "vitest";
import { ABOUT_ANCHORS, resolveAboutAnchor } from "./anchors";

// Every KPI id, checked for exhaustiveness against the reports contract at compile time.
const KPI_IDS: Record<KpiId, true> = {
  commits: true,
  active_days: true,
  current_streak: true,
  longest_streak: true,
  active_repos: true,
  prs_merged: true,
  reviews_given: true,
  lines_changed: true,
};

describe("about-data anchors", () => {
  it("keeps the sixteen documented section ids", () => {
    expect(ABOUT_ANCHORS.map((a) => a.id)).toEqual([
      "commits", "active-days", "streaks", "current-streak", "repos", "pull-requests", "reviews", "lines",
      "languages", "coverage", "contributions", "identity", "scope", "exclusions", "timezone", "date-kind",
    ]);
  });

  it("has no anchor that points at two sections", () => {
    const all = ABOUT_ANCHORS.flatMap((a) => [a.id, ...a.aliases]);
    expect(new Set(all).size).toBe(all.length);
  });

  it("resolves the anchor the dashboard producer builds for every KPI", () => {
    for (const id of Object.keys(KPI_IDS)) {
      expect(resolveAboutAnchor(`#${id.replace(/_/g, "-")}`), id).not.toBeNull();
    }
    expect(resolveAboutAnchor("#reviews-given")).toBe("reviews");
    expect(resolveAboutAnchor("#longest-streak")).toBe("streaks");
    expect(resolveAboutAnchor("#prs-merged")).toBe("pull-requests");
    // Co-authored commits are explained in the commits section.
    expect(resolveAboutAnchor("#co-authored")).toBe("commits");
    expect(resolveAboutAnchor("#co-authored-commits")).toBe("commits");
  });

  it("accepts ids with or without '#', encoded or in another case, and rejects the rest", () => {
    expect(resolveAboutAnchor("coverage")).toBe("coverage");
    expect(resolveAboutAnchor("#Coverage")).toBe("coverage");
    expect(resolveAboutAnchor("#%61ctive-days")).toBe("active-days");
    expect(resolveAboutAnchor("")).toBeNull();
    expect(resolveAboutAnchor("#")).toBeNull();
    expect(resolveAboutAnchor("#nope")).toBeNull();
    expect(resolveAboutAnchor("#%E0%A4%A")).toBeNull();
  });
});
