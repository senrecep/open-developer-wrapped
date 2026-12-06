import { Figure } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 2: the headline volume. The lead figure (commits or pull requests) is drawn large. */
export function TotalActivityScreen({ screen, headingRef, coverageNote }: ScreenProps<"total_activity">) {
  const commitsLead = screen.lead === "commits";
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <Figure label={commitsLead ? "Commits" : "Pull requests opened"} figure={commitsLead ? screen.commits : screen.prsOpened} size="lg" />
      <div className="wr-fig-grid">
        <Figure label="Active days" figure={screen.activeDays} />
        <Figure label={commitsLead ? "Pull requests opened" : "Commits"} figure={commitsLead ? screen.prsOpened : screen.commits} />
        <Figure label="Reviews" figure={screen.reviews} />
      </div>
    </Frame>
  );
}
