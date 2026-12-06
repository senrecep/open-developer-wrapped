import { MiniHeatmap } from "../charts";
import { Figure } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 11: the recap card with Replay and Print. There is no Share and no image download. */
export function SummaryScreen({ screen, headingRef, coverageNote, onReplay }: ScreenProps<"summary">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-fig-grid wr-summary-grid">
        {screen.tiles.map((t) => <Figure key={t.id} label={t.label} figure={t.figure} size="sm" />)}
      </div>
      <MiniHeatmap days={screen.heatmap} caption="Active days across the period" />
      <dl className="wr-summary-facts">
        <div><dt>Archetype</dt><dd>{screen.archetypeName}</dd></div>
        {screen.topLanguage && <div><dt>Top language</dt><dd>{screen.topLanguage}</dd></div>}
      </dl>
      <div className="row wr-summary-actions">
        <button type="button" className="btn secondary" onClick={onReplay}>Replay</button>
        <button type="button" className="btn" onClick={() => window.print()}>Print</button>
      </div>
    </Frame>
  );
}
