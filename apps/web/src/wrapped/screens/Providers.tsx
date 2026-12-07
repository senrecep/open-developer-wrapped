import { providerLabel, providerListLabel } from "../../capability-presentation";
import { ProviderBadge } from "../../capability-presentation/ProviderBadge";
import { OverlapBar } from "../charts";
import { Figure, Insights, RuledReadings } from "../Figure";
import { Frame, type ScreenProps } from "./Frame";

/** Screen 9: activity per code host, with names and marks resolved only through capability-presentation. */
export function ProvidersScreen({ screen, headingRef, coverageNote }: ScreenProps<"providers">) {
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <ul className="wr-provider-list">
        {screen.providers.map((p) => (
          <li key={p.providerId} className="wr-provider" data-provider-id={p.providerId}>
            <div className="wr-provider-head">
              <ProviderBadge providerId={p.providerId} size={36} />
              <h2 className="wr-provider-name">{providerLabel(p.providerId)}</h2>
            </div>
            <RuledReadings>
              {[
                <Figure key="commits" label="Commits" figure={p.commits} />,
                <Figure key="prs" label="Pull requests" figure={p.prs} />,
                <Figure key="reviews" label="Reviews" figure={p.reviews} />,
              ]}
            </RuledReadings>
            {/* Plain captions under this host's readings, not numbered footnotes: no figure carries a marker for them. */}
            {p.footnotes.map((f, i) => <p key={`f-${i}`} className="wr-fig-note">{f}</p>)}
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
      {screen.insight && <Insights list={[screen.insight]} />}
    </Frame>
  );
}
