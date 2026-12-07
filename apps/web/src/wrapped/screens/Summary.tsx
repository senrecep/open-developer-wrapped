import { Link } from "react-router";
import { Button } from "../../ui/primitives";
import { MiniHeatmap } from "../charts";
import { Figure, RuledReadings } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/**
 * Screen 11: the recap sheet with Replay and Print, and for a stored snapshot a link to the share composer. The
 * player itself offers no image download: share images are made only in the composer, from the redacted share view.
 */
export function SummaryScreen({ screen, headingRef, coverageNote, onReplay, shareTo }: ScreenProps<"summary">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-summary-readings">
        <RuledReadings>{screen.tiles.map((t) => <Figure key={t.id} label={t.label} figure={t.figure} />)}</RuledReadings>
      </div>
      <MiniHeatmap days={screen.heatmap} caption="Active days across the period" />
      <dl className="wr-summary-facts">
        <div><dt>Archetype</dt><dd>{screen.archetypeName}</dd></div>
        {screen.topLanguage && <div><dt>Top language</dt><dd>{screen.topLanguage}</dd></div>}
      </dl>
      <div className="wr-summary-actions">
        <Button variant="secondary" onClick={onReplay}>Replay</Button>
        <Button variant="secondary" onClick={() => window.print()}>Print</Button>
        {shareTo !== undefined && <Link className="btn" to={shareTo}>Share</Link>}
      </div>
    </Frame>
  );
}
