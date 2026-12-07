import { providerListLabel } from "../../capability-presentation";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 1: who and what this Wrapped covers, in words: no avatar, no picture, no host badges. */
export function WelcomeScreen({ screen, headingRef, coverageNote }: ScreenProps<"welcome">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-welcome">
        <p className="wr-lead">{screen.heading}</p>
        <p className="wr-fig-detail">{screen.scopeLabel}</p>
      </div>
      {screen.providerIds.length > 0 && <p className="wr-fig-detail">From {providerListLabel(screen.providerIds)}</p>}
      {screen.coverageNote && <p className="wr-fig-note">{screen.coverageNote}</p>}
    </Frame>
  );
}
