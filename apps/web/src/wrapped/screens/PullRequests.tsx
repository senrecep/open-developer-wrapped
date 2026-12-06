import { Figure, Insights } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Screen 8: pull requests opened and merged, the median time to merge and the biggest one. */
export function PullRequestsScreen({ screen, headingRef, coverageNote }: ScreenProps<"pull_requests">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-fig-grid">
        <Figure label="Opened" figure={screen.opened} size="lg" />
        <Figure label="Merged" figure={screen.merged} size="lg" />
      </div>
      {screen.medianTimeToMerge ? (
        <p>Median time to merge: <strong>{screen.medianTimeToMerge}</strong></p>
      ) : (
        screen.lifetimeHiddenReason && <p className="wr-hatch wr-hidden-reason">{screen.lifetimeHiddenReason}</p>
      )}
      {screen.biggest && (
        <p>
          Biggest: <strong>{screen.biggest.label}</strong>{" "}
          <span className="muted">({integer.format(screen.biggest.value)} {screen.biggest.measure === "lines" ? "lines changed" : "commits"})</span>
        </p>
      )}
      <Insights list={screen.insights} />
    </Frame>
  );
}
