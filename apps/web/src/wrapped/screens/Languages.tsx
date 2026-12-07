import { LanguageBand } from "../charts";
import { Insights } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 7: language mix as one band with a legend; marked approximate when it comes from repository languages. */
export function LanguagesScreen({ screen, headingRef, coverageNote }: ScreenProps<"languages">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      {screen.languages.length > 0 && <LanguageBand items={screen.languages} caption={screen.caption} />}
      <p className="wr-fig-detail">
        {screen.caption} {screen.approximate && <span className="wr-badge">Approximate</span>}
      </p>
      {screen.basisNote && <p className="wr-fig-note">{screen.basisNote}</p>}
      <Insights list={screen.insights} />
    </Frame>
  );
}
