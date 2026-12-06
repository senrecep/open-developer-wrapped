import type { WrappedScreen } from "@odw/reports";
import type { Ref } from "react";
import { ArchetypeScreen } from "./Archetype";
import { BusiestDayScreen } from "./BusiestDay";
import { BusiestMonthScreen } from "./BusiestMonth";
import { LanguagesScreen } from "./Languages";
import { LongestStreakScreen } from "./LongestStreak";
import { ProvidersScreen } from "./Providers";
import { PullRequestsScreen } from "./PullRequests";
import { SummaryScreen } from "./Summary";
import { TopReposScreen } from "./TopRepos";
import { TotalActivityScreen } from "./TotalActivity";
import { WelcomeScreen } from "./Welcome";

/** Renders the component for a screen id; the switch is exhaustive over WrappedScreenId. */
export function ScreenView({ screen, headingRef, coverageNote, onReplay, shareTo }: { screen: WrappedScreen; headingRef: Ref<HTMLHeadingElement>; coverageNote: string | null; onReplay: () => void; shareTo?: string | undefined }) {
  const common = { headingRef, coverageNote, onReplay, shareTo };
  switch (screen.id) {
    case "welcome":
      return <WelcomeScreen screen={screen} {...common} />;
    case "total_activity":
      return <TotalActivityScreen screen={screen} {...common} />;
    case "busiest_month":
      return <BusiestMonthScreen screen={screen} {...common} />;
    case "busiest_day":
      return <BusiestDayScreen screen={screen} {...common} />;
    case "longest_streak":
      return <LongestStreakScreen screen={screen} {...common} />;
    case "top_repos":
      return <TopReposScreen screen={screen} {...common} />;
    case "languages":
      return <LanguagesScreen screen={screen} {...common} />;
    case "pull_requests":
      return <PullRequestsScreen screen={screen} {...common} />;
    case "providers":
      return <ProvidersScreen screen={screen} {...common} />;
    case "archetype":
      return <ArchetypeScreen screen={screen} {...common} />;
    case "summary":
      return <SummaryScreen screen={screen} {...common} />;
  }
}
