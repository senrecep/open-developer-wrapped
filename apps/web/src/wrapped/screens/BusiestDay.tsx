import { BarChart } from "../charts";
import { Figure, Insights } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 4: the busiest day, the weekday rhythm and (when commit times are known) the hours of the day. */
export function BusiestDayScreen({ screen, headingRef, coverageNote }: ScreenProps<"busiest_day">) {
  const peakWeekday = Math.max(0, ...screen.weekdays.map((w) => w.value));
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <p className="wr-lead">{screen.dateLabel}</p>
      <Figure label="Contributions that day" figure={screen.count} size="lg" />
      {screen.weekdays.length > 0 && (
        <BarChart
          data={screen.weekdays.map((w) => ({ key: `wd-${w.weekday}`, label: w.label, value: w.value, peak: w.value > 0 && w.value === peakWeekday }))}
          caption="Contributions per weekday"
          height={90}
        />
      )}
      {screen.hours ? (
        <BarChart
          data={screen.hours.map((h) => ({ key: `h-${h.hour}`, label: String(h.hour).padStart(2, "0"), value: h.value }))}
          caption="Commits per hour of the day"
          labelEvery={6}
          height={70}
        />
      ) : (
        screen.hoursHiddenReason && <p className="wr-hatch wr-hidden-reason">{screen.hoursHiddenReason}</p>
      )}
      <Insights list={screen.insights} />
    </Frame>
  );
}
