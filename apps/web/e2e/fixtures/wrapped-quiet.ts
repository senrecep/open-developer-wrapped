// Quiet persona: a light year on one code host; several screens are skipped and must never be reachable.
import type { WrappedViewModel } from "@odw/reports";
import { about, heatmap, insight, monthBars, shown, skipped, value } from "./wrapped-common";

export const wrappedQuiet = {
  schemaVersion: 2,
  kind: "wrapped",
  period: { start: "2025-01-01", end: "2025-12-31", label: "2025", kind: "year" },
  throughDate: "2025-12-31",
  quietYear: true,
  status: "ready",
  noData: null,
  coverage: { ratio: 1, blocking: false, note: null },
  insights: [],
  yoy: null,
  screens: [
    shown({ id: "welcome", index: 0, title: "Your 2025 in code", ariaSummary: "A quiet 2025 on one code host.", about: about("scope"), notes: [], heading: "A quieter year, octo-quiet.", initials: "OQ", scopeLabel: "All repositories, default branches", providerIds: ["github"], coverageNote: null }),
    shown({ id: "total_activity", index: 1, title: "Total activity", ariaSummary: "37 commits on 19 active days.", about: about("commits"), notes: ["Quiet years count too."], lead: "commits", commits: value(37), activeDays: value(19), prsOpened: value(0), reviews: value(2) }),
    shown({ id: "busiest_month", index: 2, title: "Busiest month", ariaSummary: "May was the busiest month with 9 contributions.", about: about("contributions"), notes: [], monthLabel: "May", count: value(9), bars: monthBars(2025, [2, 1, 3, 4, 9, 3, 0, 0, 5, 4, 3, 3]), insight: null }),
    skipped("busiest_day", 3, "below_threshold", "Too few active days for a meaningful busiest day."),
    shown({ id: "longest_streak", index: 4, title: "Longest streak", ariaSummary: "Your longest streak was 3 days.", about: about("streaks"), notes: [], days: 3, startLabel: "12 May", endLabel: "14 May", continuesFromPreviousPeriod: false, mayBeLonger: false, current: null, heatmap: heatmap("2025-01-01", 365, 0.5), insight: null }),
    shown({ id: "top_repos", index: 5, title: "Top repository", ariaSummary: "All of your commits went to octo-quiet/notes.", about: about("repos"), notes: [], variant: "single", repos: [{ label: "octo-quiet/notes", commits: value(37), share: 1 }], insight: insight("top_repo", "Every commit this year went to one repository.") }),
    skipped("languages", 6, "below_threshold", "Not enough changed lines to show a language mix."),
    skipped("pull_requests", 7, "no_pull_requests", "No pull requests in this period."),
    skipped("providers", 8, "single_provider", "Only one code host is connected."),
    shown({ id: "archetype", index: 9, title: "Your archetype", ariaSummary: "You are The Builder.", about: about("commits"), notes: [], archetype: { id: "builder", name: "The Builder", because: "No single pattern stood out, so you get the classic.", fallbackNote: "Most rules need more activity to decide.", runnersUp: [], evaluations: [{ id: "streak_keeper", name: "The Streak Keeper", status: "insufficient_data", metrics: [{ key: "longest streak in days", value: 3, threshold: 14, comparator: ">=" }] }] } }),
    shown({ id: "summary", index: 10, title: "Your 2025", ariaSummary: "Summary: 37 commits on 19 active days.", about: about("commits"), notes: [], tiles: [{ id: "commits", label: "Commits", figure: value(37) }, { id: "active_days", label: "Active days", figure: value(19) }], heatmap: heatmap("2025-01-01", 365, 0.5), topLanguage: null, archetypeName: "The Builder" }),
  ],
} satisfies WrappedViewModel;
