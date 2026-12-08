import { LanguageBand } from "../charts";
import { Insights } from "../Figure";
import { languageNotes } from "../model";
import { Frame, type ScreenProps } from "./Frame";

/**
 * Screen 7: language mix as one band with a legend in whole percents (top languages, "Other languages", then "Unknown
 * language"); marked approximate when it comes from repository languages. The unknown-language note arrives in
 * screen.notes, so the Frame shows it with the other footnotes; an older snapshot without it gets the same wording
 * (languageNotes).
 */
export function LanguagesScreen({ screen, headingRef, coverageNote }: ScreenProps<"languages">) {
  return (
    <Frame screen={{ ...screen, notes: languageNotes(screen.languages, screen.notes) }} headingRef={headingRef} coverageNote={coverageNote}>
      {screen.languages.length > 0 && <LanguageBand items={screen.languages} caption={screen.caption} />}
      <p className="wr-fig-detail">
        {screen.caption} {screen.approximate && <span className="wr-badge">Approximate</span>}
      </p>
      {screen.basisNote && <p className="wr-fig-note">{screen.basisNote}</p>}
      <Insights list={screen.insights} />
    </Frame>
  );
}
