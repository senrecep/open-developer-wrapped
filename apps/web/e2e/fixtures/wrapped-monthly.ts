// Monthly persona: the live monthly report for one month, rendered by the same player.
import type { WrappedViewModel } from "@odw/reports";
import { about, heatmap, insight, shown, skipped, value, weekdayBars } from "./wrapped-common";

export const wrappedMonthly = {
  schemaVersion: 1,
  kind: "monthly",
  period: { start: "2026-03-01", end: "2026-03-31", label: "March 2026", kind: "month" },
  throughDate: "2026-03-31",
  quietYear: false,
  status: "ready",
  noData: null,
  coverage: { ratio: 1, blocking: false, note: null },
  insights: [],
  yoy: null,
  screens: [
    shown({ id: "welcome", index: 0, title: "Your March 2026", ariaSummary: "Monthly report for March 2026.", about: about("scope"), notes: [], heading: "March 2026 at a glance.", initials: "OS", scopeLabel: "All repositories, default branches", providerIds: ["github"], coverageNote: null }),
    shown({ id: "total_activity", index: 1, title: "Total activity", ariaSummary: "104 commits on 18 active days.", about: about("commits"), notes: [], lead: "commits", commits: value(104), activeDays: value(18), prsOpened: value(9), reviews: value(14) }),
    skipped("busiest_month", 2, "period_too_short", "A single month has no busiest month."),
    shown({ id: "busiest_day", index: 3, title: "Busiest day", ariaSummary: "Your busiest day was 17 March with 12 contributions.", about: about("contributions"), notes: [], dateLabel: "Tuesday, 17 March", count: value(12), weekdays: weekdayBars([1, 22, 25, 20, 18, 15, 3]), hours: null, hoursHiddenReason: "Commit times are hidden because your time zone is not set.", insights: [] }),
    shown({ id: "longest_streak", index: 4, title: "Longest streak", ariaSummary: "Your longest streak was 6 days.", about: about("streaks"), notes: [], days: 6, startLabel: "16 March", endLabel: "21 March", continuesFromPreviousPeriod: false, mayBeLonger: false, current: null, heatmap: heatmap("2026-03-01", 31), insight: null }),
    shown({ id: "top_repos", index: 5, title: "Top repository", ariaSummary: "Your top repository was sample-org/api-gateway.", about: about("repos"), notes: [], variant: "single", repos: [{ label: "sample-org/api-gateway", commits: value(71), share: 0.68 }], insight: null }),
    skipped("languages", 6, "below_threshold", "Not enough changed lines this month."),
    shown({ id: "pull_requests", index: 7, title: "Pull requests", ariaSummary: "9 opened, 8 merged.", about: about("pull-requests"), notes: [], opened: value(9), merged: value(8), medianTimeToMerge: "4 hours", lifetimeHiddenReason: null, biggest: null, insights: [insight("fast_merges", "Most pull requests merged the same day.")] }),
    skipped("providers", 8, "single_provider", "Only one code host is connected."),
    skipped("archetype", 9, "period_too_short", "Archetypes need a full year."),
    shown({ id: "summary", index: 10, title: "Your March 2026", ariaSummary: "Summary: 104 commits on 18 active days.", about: about("commits"), notes: [], tiles: [{ id: "commits", label: "Commits", figure: value(104) }, { id: "active_days", label: "Active days", figure: value(18) }], heatmap: heatmap("2026-03-01", 31), topLanguage: null, archetypeName: "Not decided" }),
  ],
} satisfies WrappedViewModel;
