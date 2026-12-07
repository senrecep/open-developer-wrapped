import type { DashboardViewModel } from "@odw/reports";
import { Link } from "react-router";
import { issueLabel, reviewStateLabel } from "../capability-presentation";
import { Funnel } from "../components/charts/Funnel";
import { PunchCard } from "../components/charts/PunchCard";
import { Band, InstrumentPanel, type BandTone } from "../ui/primitives";
import { formatCount, formatHours } from "./format";
import { SectionView } from "./SectionView";
import { useWidth } from "./useWidth";

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

function WhenYouWork({ model }: { model: DashboardViewModel }) {
  const [ref, width] = useWidth<HTMLDivElement>(600);
  return (
    <InstrumentPanel id="when" title="When you work" meta="weekday × hour">
      <div ref={ref} className="punch-container">
        <SectionView section={model.punchCard}>
          {(p) => (
            <>
              <PunchCard title="Activity by weekday and hour" weekdays={p.weekdays} cells={p.cells} max={p.max} width={width} />
              {model.dateKindCaveat?.text && <p className="muted section-caption">{model.dateKindCaveat.text}</p>}
            </>
          )}
        </SectionView>
      </div>
    </InstrumentPanel>
  );
}

/** Review submissions by outcome; accepts the older bare list of states as well. */
const REVIEW_TONES: readonly BandTone[] = ["cat-1", "cat-2", "cat-3", "cat-4", "cat-5", "cat-6", "cat-7"];

/** Review submissions as one ruled band with a legend and the sum line ("30 + 8 + 12 = 50"). */
function ReviewBand({ byState }: { byState: ReadonlyArray<{ state: string; count: number }> }) {
  const segments = byState
    .filter((r) => r.count > 0)
    .map((r, i) => ({ key: r.state, label: reviewStateLabel(r.state), value: r.count, tone: REVIEW_TONES[i % REVIEW_TONES.length] ?? ("cat-1" as const) }));
  const total = segments.reduce((a, s) => a + s.value, 0);
  return (
    <Band
      ariaLabel={`Review submissions by outcome: ${segments.map((s) => `${s.label} ${formatCount(s.value)}`).join(", ")}; ${formatCount(total)} in all`}
      segments={segments}
      total={total}
      formatValue={formatCount}
    />
  );
}

function ReviewsPanel({ section }: { section: DashboardViewModel["reviewDonut"] }) {
  return (
    <InstrumentPanel id="reviews" title="Review submissions by outcome">
      <SectionView section={section}>
        {(raw) => {
          const data = Array.isArray(raw)
            ? { byState: raw as Array<{ state: string; count: number }>, total: (raw as Array<{ count: number }>).reduce((a, r) => a + r.count, 0), prsReviewed: null }
            : raw;
          if (data.byState.every((r) => r.count <= 0)) return <p className="muted empty-section">No reviews in this period.</p>;
          return (
            <>
              <ReviewBand byState={data.byState} />
              <p className="section-caption" data-review-reconciliation="">
                {data.prsReviewed === null
                  ? `${plural(data.total, "review submission", "review submissions")}`
                  : `${plural(data.total, "review", "reviews")} on ${plural(data.prsReviewed, "pull request", "pull requests")}`}
              </p>
              <p className="muted section-caption">
                One pull request can get several submissions (a comment, then an approval).{" "}
                <Link to="/about-data#reviews">How reviews are counted</Link>
              </p>
            </>
          );
        }}
      </SectionView>
    </InstrumentPanel>
  );
}

/** Charts below the headline: when you work, pull requests, reviews, plus sync issues. */
export function BelowFold({ model }: { model: DashboardViewModel }) {
  return (
    <>
      <WhenYouWork model={model} />
      <div className="overview-two">
        <InstrumentPanel id="pull-requests" title="Pull requests">
          <SectionView section={model.prFunnel}>
            {(f) => (
              <>
                <Funnel
                  title="Pull request outcomes"
                  steps={[
                    { key: "opened", label: "Opened", value: f.opened },
                    { key: "merged", label: "Merged", value: f.merged },
                    { key: "closed", label: "Closed unmerged", value: f.closed },
                    { key: "open", label: "Still open", value: f.open },
                    { key: "draft", label: "Drafts", value: f.draft },
                  ]}
                />
                {f.mergedDateUnknown > 0 && (
                  <p className="muted section-caption">
                    {formatCount(f.mergedDateUnknown)} merged {f.mergedDateUnknown === 1 ? "pull request has" : "pull requests have"} no known merge date and
                    {f.mergedDateUnknown === 1 ? " is" : " are"} counted as merged without a date.
                  </p>
                )}
              </>
            )}
          </SectionView>
        </InstrumentPanel>
        <InstrumentPanel id="pr-lifetime" title="Pull request lifetime">
          <SectionView section={model.prLifetime}>
            {(l) => (
              <dl className="facts">
                <dt>Median, open to close</dt>
                <dd className="big-number">{formatHours(l.medianHours)}</dd>
                <dt>Slowest tenth take longer than</dt>
                <dd className="big-number">{formatHours(l.p90Hours)}</dd>
              </dl>
            )}
          </SectionView>
        </InstrumentPanel>
      </div>
      <ReviewsPanel section={model.reviewDonut} />
    </>
  );
}

export function SyncIssues({ issues }: { issues: DashboardViewModel["syncIssues"] }) {
  if (issues.length === 0) return null;
  return (
    <details className="issues">
      <summary>Sync issues ({formatCount(issues.length)})</summary>
      <ul className="notes">
        {issues.map((i) => (
          <li key={`${i.code}-${i.fullName ?? ""}`}>
            {issueLabel(i.code)}
            {i.fullName && <> in <code>{i.fullName}</code></>}
            {i.count > 1 && <> ({formatCount(i.count)} times)</>}
          </li>
        ))}
      </ul>
      <p><Link className="tap" to="/sync">Open sync status</Link></p>
    </details>
  );
}
