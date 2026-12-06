// Partial persona: incomplete coverage. Lower bounds ("≥"), unavailable figures (hatched, never 0), a not-collected
// figure with its call to action, and skipped screens.
import type { WrappedViewModel } from "@odw/reports";
import { about, atLeast, heatmap, insight, monthBars, shown, skipped, unavailable, value, weekdayBars } from "./wrapped-common";

export const wrappedPartial = {
  schemaVersion: 1,
  kind: "wrapped",
  period: { start: "2025-01-01", end: "2025-12-31", label: "2025", kind: "year" },
  throughDate: "2025-12-31",
  quietYear: false,
  status: "ready",
  noData: null,
  coverage: { ratio: 0.62, blocking: false, note: "Some repositories could not be read, so totals are lower bounds." },
  insights: [],
  yoy: null,
  screens: [
    shown({ id: "welcome", index: 0, title: "Your 2025 in code", ariaSummary: "Wrapped for 2025 with partial coverage.", about: about("coverage"), notes: [], heading: "Here is what we could see of 2025, octo-partial.", initials: "OP", scopeLabel: "Accessible repositories only", providerIds: ["github", "bitbucket"], coverageNote: "62% of your repositories were readable." }),
    shown({ id: "total_activity", index: 1, title: "Total activity", ariaSummary: "At least 640 commits; reviews are not available.", about: about("commits"), notes: [], lead: "commits", commits: atLeast(640, "Some repositories could not be read."), activeDays: atLeast(131, "Counted from readable repositories."), prsOpened: value(44), reviews: unavailable("This code host does not report reviews for this kind of account.", ["bitbucket"]) }),
    shown({ id: "busiest_month", index: 2, title: "Busiest month", ariaSummary: "June was the busiest month with at least 92 contributions.", about: about("contributions"), notes: [], monthLabel: "June", count: atLeast(92, "Some repositories could not be read."), bars: monthBars(2025, [40, 52, 48, 61, 70, 92, 33, 20, 58, 64, 60, 42]), insight: null }),
    shown({ id: "busiest_day", index: 3, title: "Busiest day", ariaSummary: "Your busiest day was 11 June with 17 contributions; hours are hidden.", about: about("timezone"), notes: [], dateLabel: "Wednesday, 11 June", count: value(17), weekdays: weekdayBars([10, 120, 130, 140, 125, 95, 20]), hours: null, hoursHiddenReason: "Commit times are hidden because your time zone is not set.", insights: [] }),
    shown({ id: "longest_streak", index: 4, title: "Longest streak", ariaSummary: "Your longest streak was at least 9 days.", about: about("streaks"), notes: [], days: 9, startLabel: "1 January", endLabel: "9 January", continuesFromPreviousPeriod: true, mayBeLonger: true, current: null, heatmap: heatmap("2025-01-01", 365, 0.8), insight: null }),
    shown({ id: "top_repos", index: 5, title: "Top repositories", ariaSummary: "Your top repository was sample-org/billing with at least 210 commits.", about: about("repos"), notes: [], variant: "list", repos: [{ label: "sample-org/billing", commits: atLeast(210, "History was cut short."), share: 0.33 }, { label: "sample-org/ledger", commits: value(150), share: 0.23 }], insight: null }),
    shown({ id: "languages", index: 6, title: "Languages", ariaSummary: "Approximate: Kotlin 55%, Java 30%, other 15%.", about: about("languages"), notes: [], languages: [{ name: "Kotlin", share: 0.55 }, { name: "Java", share: 0.3 }, { name: "Other", share: 0.15 }], caption: "Share of repository languages", approximate: true, basisNote: "Line stats were not collected, so this uses each repository's main language.", insights: [] }),
    shown({ id: "pull_requests", index: 7, title: "Pull requests", ariaSummary: "44 pull requests opened; merged count not collected.", about: about("pull-requests"), notes: [], opened: value(44), merged: { kind: "not_collected", display: "Not collected", reason: "out_of_scope", cta: { label: "", href: "" } }, medianTimeToMerge: null, lifetimeHiddenReason: "Merge times need pull request history, which is outside what this account can see.", biggest: null, insights: [] }),
    shown({ id: "providers", index: 8, title: "Across code hosts", ariaSummary: "Commits on two code hosts; reviews on one are not available.", about: about("coverage"), notes: [], providers: [{ providerId: "github", commits: atLeast(500, "Some repositories could not be read."), prs: value(30), reviews: value(21), footnotes: [] }, { providerId: "bitbucket", commits: value(140), prs: value(14), reviews: unavailable("Reviews are not reported for this account type.", ["bitbucket"]), footnotes: [] }], venn: [{ providerIds: ["github"], commits: 500 }, { providerIds: ["bitbucket"], commits: 140 }], vennNote: "In the data that could be collected: these counts can change, and commits can move between groups, once the missing data is collected.", insight: insight("top_provider", "Most of what we could see happened on {provider}.", { providerId: "github" }) }),
    skipped("archetype", 9, "coverage_blocking", "Coverage is too low to pick an archetype."),
    shown({ id: "summary", index: 10, title: "Your 2025", ariaSummary: "Summary with partial coverage.", about: about("coverage"), notes: [], tiles: [{ id: "commits", label: "Commits", figure: atLeast(640, "Some repositories could not be read.") }, { id: "reviews", label: "Reviews", figure: unavailable("Not reported by one code host.", ["bitbucket"]) }, { id: "lines", label: "Lines changed", figure: { kind: "not_collected", display: "Not collected", reason: "expensive_opt_in", cta: { label: "Turn on line stats", href: "/connections" } } }], heatmap: heatmap("2025-01-01", 365, 0.8), topLanguage: "Kotlin", archetypeName: "Not decided" }),
  ],
} satisfies WrappedViewModel;
