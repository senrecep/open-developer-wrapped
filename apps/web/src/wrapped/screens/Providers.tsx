import { providerLabel, providerListLabel } from "../../capability-presentation";
import { ProviderBadge } from "../../capability-presentation/ProviderBadge";
import { OverlapBar } from "../charts";
import { Figure, Insight } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 9: activity per code host, with names and marks resolved only through capability-presentation. */
export function ProvidersScreen({ screen, headingRef, coverageNote }: ScreenProps<"providers">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <ul className="wr-provider-list">
        {screen.providers.map((p) => (
          <li key={p.providerId} className="wr-provider" data-provider-id={p.providerId}>
            <div className="row-start">
              <ProviderBadge providerId={p.providerId} size={36} />
              <h2 className="wr-provider-name">{providerLabel(p.providerId)}</h2>
            </div>
            <div className="wr-fig-grid">
              <Figure label="Commits" figure={p.commits} size="sm" />
              <Figure label="Pull requests" figure={p.prs} size="sm" />
              <Figure label="Reviews" figure={p.reviews} size="sm" />
            </div>
            {p.footnotes.length > 0 && (
              <ul className="wr-notes">
                {p.footnotes.map((f, i) => <li key={`f-${i}`}>{f}</li>)}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {screen.venn.length > 0 && (
        <OverlapBar
          segments={screen.venn.map((v) => ({ key: v.providerIds.join("+"), label: v.providerIds.length > 1 ? `On ${providerListLabel(v.providerIds)}` : `Only on ${providerListLabel(v.providerIds)}`, commits: v.commits }))}
          caption="Commits by the code hosts they appear on"
          note={screen.vennNote}
        />
      )}
      {screen.insight && <Insight insight={screen.insight} />}
    </Frame>
  );
}
