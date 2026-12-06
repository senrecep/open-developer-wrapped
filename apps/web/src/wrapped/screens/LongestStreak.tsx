import { MiniHeatmap } from "../charts";
import { CountUp, Insight } from "../Figure";
import { LOWER_BOUND_PREFIX } from "../model";
import { Frame, type ScreenProps } from "./Frame";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function daysText(days: number): string {
  return `${integer.format(days)} ${days === 1 ? "day" : "days"}`;
}

/** Screen 5: the longest run of active days, shown as "≥" when the streak may extend past the data. */
export function LongestStreakScreen({ screen, headingRef, coverageNote }: ScreenProps<"longest_streak">) {
  const atLeast = screen.mayBeLonger;
  const final = atLeast ? `${LOWER_BOUND_PREFIX} ${daysText(screen.days)}` : daysText(screen.days);
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-fig wr-fig-lg" data-figure={atLeast ? "lower_bound" : "value"}>
        <p className="wr-fig-value"><CountUp value={screen.days} final={final} lowerBound={atLeast} /></p>
        <p className="wr-fig-label">
          Longest streak {atLeast && <span className="wr-badge">Partial</span>}
        </p>
        <p className="muted">{screen.startLabel} to {screen.endLabel}</p>
        {screen.continuesFromPreviousPeriod && <p className="wr-fig-note">This streak started before the period began.</p>}
        {atLeast && <p className="wr-fig-note">It may be longer: activity outside the synced data is not counted.</p>}
      </div>
      {screen.current && (
        <p>Current streak: <strong>{daysText(screen.current.days)}</strong> <span className="muted">since {screen.current.startLabel}</span></p>
      )}
      <MiniHeatmap days={screen.heatmap} caption="Active days across the period" />
      {screen.insight && <Insight insight={screen.insight} />}
    </Frame>
  );
}
