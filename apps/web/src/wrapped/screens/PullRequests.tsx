import { Figure, FigureText, Insights, RuledReadings } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Screen 8: pull requests opened (the giant reading), merged, the median time to merge and the biggest one. */
export function PullRequestsScreen({ screen, headingRef, coverageNote }: ScreenProps<"pull_requests">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <Figure label="Pull requests opened" figure={screen.opened} size="lg" />
      <RuledReadings>
        {[
          <Figure key="merged" label="Merged" figure={screen.merged} />,
          screen.medianTimeToMerge ? (
            <div key="median" className="wr-fig wr-fig-sm" data-figure="text">
              <p className="wr-fig-label">Median time to merge</p>
              <p className="wr-fig-value"><FigureText text={screen.medianTimeToMerge} /></p>
            </div>
          ) : null,
          screen.biggest ? (
            <div key="biggest" className="wr-fig wr-fig-sm" data-figure="text">
              <p className="wr-fig-label">Biggest: {screen.biggest.label}</p>
              <p className="wr-fig-value">{integer.format(screen.biggest.value)}<span className="wr-unit">{screen.biggest.measure === "lines" ? "lines changed" : "commits"}</span></p>
            </div>
          ) : null,
        ]}
      </RuledReadings>
      {!screen.medianTimeToMerge && screen.lifetimeHiddenReason && <p className="wr-hatch wr-hidden-reason">{screen.lifetimeHiddenReason}</p>}
      <Insights list={screen.insights} />
    </Frame>
  );
}
