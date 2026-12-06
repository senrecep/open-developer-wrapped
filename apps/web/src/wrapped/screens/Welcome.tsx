import { ProviderBadge } from "../../capability-presentation/ProviderBadge";
import { providerListLabel } from "../../capability-presentation";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 1: who and what this Wrapped covers. The avatar is initials only; no picture is ever loaded. */
export function WelcomeScreen({ screen, headingRef, coverageNote }: ScreenProps<"welcome">) {
  const initials = screen.initials.trim().slice(0, 3) || "?";
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-welcome">
        <svg className="wr-avatar" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label={`Initials ${initials}`} focusable="false">
          <circle className="wr-avatar-bg" cx="48" cy="48" r="47" />
          <text className="wr-avatar-text" x="48" y="58" textAnchor="middle">{initials}</text>
        </svg>
        <p className="wr-lead">{screen.heading}</p>
        <p className="muted">{screen.scopeLabel}</p>
      </div>
      {screen.providerIds.length > 0 && (
        <div className="wr-badges">
          <p className="muted">From {providerListLabel(screen.providerIds)}</p>
          <ul className="wr-badge-list" aria-label="Code hosts">
            {screen.providerIds.map((id) => <li key={id}><ProviderBadge providerId={id} /></li>)}
          </ul>
        </div>
      )}
      {screen.coverageNote && <p className="wr-fig-note">{screen.coverageNote}</p>}
    </Frame>
  );
}
