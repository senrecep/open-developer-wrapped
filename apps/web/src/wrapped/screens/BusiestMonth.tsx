import { BarChart } from "../charts";
import { Figure, Insight } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 3: the busiest month with a bar per month (the peak bar is highlighted and named in the table). */
export function BusiestMonthScreen({ screen, headingRef, coverageNote }: ScreenProps<"busiest_month">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <p className="wr-lead">{screen.monthLabel}</p>
      <Figure label="Contributions that month" figure={screen.count} size="lg" />
      {screen.bars.length > 0 && (
        <BarChart
          data={screen.bars.map((b) => ({ key: b.month, label: b.label, value: b.value, peak: b.peak }))}
          caption="Contributions per month"
          labelEvery={screen.bars.length > 12 ? 2 : 1}
        />
      )}
      {screen.insight && <Insight insight={screen.insight} />}
    </Frame>
  );
}
