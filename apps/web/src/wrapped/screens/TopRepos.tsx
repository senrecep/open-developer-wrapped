import { ShareBar } from "../charts";
import { Figure, Insight } from "../Figure";
import { shareText } from "../model";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 6: where the work went, as a ranked list or as one repository when a single one dominates. */
export function TopReposScreen({ screen, headingRef, coverageNote }: ScreenProps<"top_repos">) {
  const [first] = screen.repos;
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      {screen.variant === "single" && first ? (
        <div className="wr-single">
          <p className="wr-lead">{first.label}</p>
          <Figure label="Commits" figure={first.commits} size="lg" />
          <p className="muted">{shareText(first.share)} of your commits</p>
        </div>
      ) : (
        <ol className="wr-repo-list">
          {screen.repos.map((r, i) => (
            <li key={`${i}-${r.label}`} className="wr-repo">
              <p className="wr-repo-name"><span className="wr-rank" aria-hidden="true">{i + 1}</span> {r.label}</p>
              <ShareBar share={r.share} label={r.label} />
              <Figure label="Commits" figure={r.commits} size="sm" />
            </li>
          ))}
        </ol>
      )}
      {screen.insight && <Insight insight={screen.insight} />}
    </Frame>
  );
}
