/**
 * Sections of /about-data and the other anchors that lead to them. The section ids are the stable public anchors;
 * the aliases are the ones the dashboard producer derives from KPI ids (`/about-data#<kpi id with dashes>`), so a
 * tile's "how it is counted" link always lands on a section.
 */
export const ABOUT_ANCHORS = [
  { id: "commits", aliases: ["co-authored", "co-authored-commits"] },
  { id: "active-days", aliases: [] },
  { id: "streaks", aliases: ["longest-streak"] },
  { id: "current-streak", aliases: [] },
  { id: "repos", aliases: ["active-repos"] },
  { id: "pull-requests", aliases: ["prs-merged", "prs-opened"] },
  { id: "reviews", aliases: ["reviews-given"] },
  { id: "lines", aliases: ["lines-changed"] },
  { id: "languages", aliases: [] },
  { id: "coverage", aliases: [] },
  { id: "contributions", aliases: [] },
  { id: "identity", aliases: [] },
  { id: "scope", aliases: [] },
  { id: "exclusions", aliases: [] },
  { id: "timezone", aliases: [] },
  { id: "date-kind", aliases: [] },
] as const satisfies ReadonlyArray<{ id: string; aliases: readonly string[] }>;

export type AboutSectionId = (typeof ABOUT_ANCHORS)[number]["id"];

/** The section a URL fragment (with or without `#`, possibly percent-encoded) points at, or null. */
export function resolveAboutAnchor(hash: string): AboutSectionId | null {
  let raw = hash.replace(/^#/, "");
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  for (const a of ABOUT_ANCHORS) {
    if (a.id === key || (a.aliases as readonly string[]).includes(key)) return a.id;
  }
  return null;
}
