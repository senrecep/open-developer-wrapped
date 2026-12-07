import type { ReactNode } from "react";
import { ShareBar } from "../charts";
import { Figure, Insights } from "../Figure";
import { figureSentence, figureText, shareText } from "../model";
import { Frame, type ScreenProps } from "./Frame";

/**
 * Screen 6: where the work went, as one ruled row per repository (rank, name, share bar and commit count on a single
 * line) or as one repository when a single one dominates. The list's label names the count once, not on every row.
 */
export function TopReposScreen({ screen, headingRef, coverageNote }: ScreenProps<"top_repos">) {
  const [first] = screen.repos;
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      {screen.variant === "single" && first ? (
        <div className="wr-single">
          <p className="wr-lead">{first.label}</p>
          <Figure label="Commits" figure={first.commits} size="lg" />
          <p className="wr-fig-detail">{shareText(first.share)} of your commits</p>
        </div>
      ) : (
        <div className="wr-repos">
          <p className="wr-fig-label" id="wr-repos-label">Commits by repository</p>
          <ol className="wr-repo-list" aria-labelledby="wr-repos-label">
            {screen.repos.map((r, i) => {
              const missing = r.commits.kind === "unavailable" || r.commits.kind === "not_collected";
              return (
                <li key={`${i}-${r.label}`} className="wr-repo" data-figure={r.commits.kind}>
                  <span className="wr-rank" aria-hidden="true">{i + 1}</span>
                  <span className="wr-repo-name">{repoNameBreaks(r.label)}</span>
                  <ShareBar share={r.share} label={r.label} />
                  <span className={missing ? "wr-repo-count wr-repo-na" : "wr-repo-count"} aria-hidden="true">{figureText(r.commits)}</span>
                  <span className="sr-only">{figureSentence("Commits", r.commits)}</span>
                  {r.commits.kind === "lower_bound" && r.commits.note.trim() !== "" && <span className="wr-repo-note">{r.commits.note}</span>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {screen.insight && <Insights list={[screen.insight]} />}
    </Frame>
  );
}

/** Lets a long "owner/name" label break after its slash instead of mid-word on a narrow screen. */
function repoNameBreaks(label: string): ReactNode {
  const slash = label.indexOf("/");
  if (slash < 0 || slash === label.length - 1) return label;
  return (
    <>
      {label.slice(0, slash + 1)}
      <wbr />
      {label.slice(slash + 1)}
    </>
  );
}
