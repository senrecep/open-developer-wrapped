import { Frame, type ScreenProps } from "./Frame";

const STATUS: Record<string, string> = {
  matched: "Matched",
  not_met: "Not met",
  insufficient_data: "Not enough data",
  capability_unavailable: "Not available on your code hosts",
};

function metricText(m: { key: string; value: number | null; threshold: number; comparator: ">=" | "<=" }): string {
  const value = m.value === null ? "not available" : String(Math.round(m.value * 100) / 100);
  return `${m.key}: ${value} (needs ${m.comparator === ">=" ? "at least" : "at most"} ${m.threshold})`;
}

/** Screen 10: the archetype card, why it matched, the runners-up and every rule that was checked. */
export function ArchetypeScreen({ screen, headingRef, coverageNote }: ScreenProps<"archetype">) {
  const a = screen.archetype;
  return (
    <Frame screen={screen} headingRef={headingRef} coverageNote={coverageNote}>
      <div className="wr-card-flip" data-archetype={a.id}>
        <p className="wr-kicker">You are</p>
        <p className="wr-archetype-name">{a.name}</p>
        <p>{a.because}</p>
        {a.fallbackNote && <p className="wr-fig-note">{a.fallbackNote}</p>}
      </div>
      {a.runnersUp.length > 0 && (
        <div>
          <h2 className="wr-h2">Runners-up</h2>
          <ul className="wr-runners">
            {a.runnersUp.map((r) => <li key={r.id}><strong>{r.name}</strong>: {r.because}</li>)}
          </ul>
        </div>
      )}
      {a.evaluations.length > 0 && (
        <details className="wr-details">
          <summary className="tap">How this was decided</summary>
          <ul className="wr-evals">
            {a.evaluations.map((e) => (
              <li key={e.id}>
                <strong>{e.name}</strong>: {STATUS[e.status] ?? e.status}
                {e.metrics.length > 0 && (
                  <ul>
                    {e.metrics.map((m) => <li key={m.key} className="muted">{metricText(m)}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Frame>
  );
}
