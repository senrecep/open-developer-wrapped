import { providerListLabel } from "../../capability-presentation";
import { Frame, type ScreenProps } from "./Frame";

/**
 * Screen 1: who and what this Wrapped covers, in words: no avatar, no picture, no host badges. The greeting is the
 * lead; scope and sources are the record's header, a ruled label/value list like every other sheet's readings.
 */
export function WelcomeScreen({ screen, headingRef, coverageNote }: ScreenProps<"welcome">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-welcome">
        <p className="wr-lead wr-welcome-lead">{screen.heading}</p>
        <dl className="wr-log">
          <div>
            <dt>Scope</dt>
            <dd>{screen.scopeLabel}</dd>
          </div>
          {screen.providerIds.length > 0 && (
            <div>
              <dt>From</dt>
              <dd>{providerListLabel(screen.providerIds)}</dd>
            </div>
          )}
        </dl>
      </div>
      {screen.coverageNote && <p className="wr-fig-note">{screen.coverageNote}</p>}
    </Frame>
  );
}
