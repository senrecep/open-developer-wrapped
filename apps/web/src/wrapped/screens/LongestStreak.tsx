import { MiniHeatmap } from "../charts";
import { CountUp, FigureText, Insights } from "../Figure";
import { LOWER_BOUND_PREFIX, longestStreakStampText, numberTarget } from "../model";
import { Frame, type ScreenProps } from "./Frame";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function daysText(days: number): string {
  return `${integer.format(days)} ${days === 1 ? "day" : "days"}`;
}

/** Screen 5: the longest run of active days (a personal record), shown as "≥" when it may extend past the data. */
export function LongestStreakScreen({ screen, headingRef, coverageNote }: ScreenProps<"longest_streak">) {
  const atLeast = screen.mayBeLonger;
  const number = atLeast ? `${LOWER_BOUND_PREFIX} ${integer.format(screen.days)}` : integer.format(screen.days);
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote} stamp={longestStreakStampText(screen.days, screen.startLabel, screen.endLabel, atLeast)}>
      <div className="wr-fig wr-fig-lg" data-figure={atLeast ? "lower_bound" : "value"}>
        <p className="wr-fig-label">
          Longest streak {atLeast && <span className="wr-badge">Partial</span>}
        </p>
        <p className="wr-fig-value"><CountUp target={numberTarget(screen.days, atLeast)} text={number} unit={screen.days === 1 ? "day" : "days"} /></p>
        <p className="wr-fig-detail">{screen.startLabel} to {screen.endLabel}</p>
        {screen.continuesFromPreviousPeriod && <p className="wr-fig-note">This streak started before the period began.</p>}
        {atLeast && <p className="wr-fig-note">It may be longer: activity outside the synced data is not counted.</p>}
      </div>
      {screen.current && (
        <ul className="wr-ruled">
          <li>
            <div className="wr-fig wr-fig-sm">
              <p className="wr-fig-label">Current streak, since {screen.current.startLabel}</p>
              <p className="wr-fig-value"><FigureText text={daysText(screen.current.days)} /></p>
            </div>
          </li>
        </ul>
      )}
      <MiniHeatmap days={screen.heatmap} caption="Active days across the period" />
      {screen.insight && <Insights list={[screen.insight]} />}
    </Frame>
  );
}
