import { BarChart } from "../charts";
import { Figure, Insights } from "../Figure";
import { busiestMonthStampText } from "../model";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 3: the busiest month with a bar per month; the peak bar is the record, drawn in record red and stamped. */
export function BusiestMonthScreen({ screen, headingRef, coverageNote }: ScreenProps<"busiest_month">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote} stamp={busiestMonthStampText(screen.bars, screen.count)}>
      <p className="wr-lead">{screen.monthLabel}</p>
      <Figure label="Commits that month" figure={screen.count} size="lg" />
      {screen.bars.length > 0 && (
        <BarChart
          data={screen.bars.map((b) => ({ key: b.month, label: b.label, value: b.value, record: b.peak }))}
          caption="Commits per month"
          labelEvery={screen.bars.length > 12 ? 2 : 1}
        />
      )}
      {screen.insight && <Insights list={[screen.insight]} />}
    </Frame>
  );
}
