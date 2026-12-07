import type { DashboardViewModel } from "@odw/reports";
import { Link } from "react-router";
import { coverageCaveatLabel, coverageReasonLabel } from "../capability-presentation";
import { Banner } from "../ui/primitives";
import { coverageCaveatRepos, dateKindNoticeText, formatCount, formatPercent } from "./format";
import { ratioFraction } from "./layout";

/**
 * One ochre status line for everything that makes the readings less than whole: unread repositories and stale data
 * share it, with the detail behind Details. Filtered-mode caveats follow as a note banner. Nothing when all is well.
 */
export function CoverageBanner({ coverage, stale = false }: { coverage: DashboardViewModel["coverage"]; stale?: boolean }) {
  return (
    <>
      <CoverageProblems coverage={coverage} stale={stale} />
      <CoverageCaveats coverage={coverage} />
    </>
  );
}

/** "Coverage 96%" for the readings panel meta, or null when unknown. */
export function coverageMeta(coverage: DashboardViewModel["coverage"]): string | null {
  const ratio = ratioFraction(coverage.ratio);
  return ratio === null ? null : `${formatPercent(ratio)} of known repositories read`;
}

/** One line (what happened and how much was read), with the repositories and links behind a Details disclosure. */
function CoverageProblems({ coverage, stale }: { coverage: DashboardViewModel["coverage"]; stale: boolean }) {
  const ratio = ratioFraction(coverage.ratio);
  const problems = coverage.failingRepos.length > 0 || coverage.blocking;
  if (!problems && !stale) return null;
  const headline = coverage.blocking ? "Coverage is too low to trust these numbers" : "Some repositories could not be read";
  const staleText = "Stale: data may be out of date.";
  return (
    <div data-coverage-problems={problems ? "" : undefined} data-status-line="">
      <Banner tone="warning">
        <p className="coverage-line">
          {problems ? (
            <>
              <strong>{headline}.</strong>
              {ratio !== null && <> {formatPercent(ratio)} read; partial numbers are marked ≥.</>}
            </>
          ) : (
            <strong>{staleText}</strong>
          )}
          {problems && stale && <span className="coverage-stale"> {staleText}</span>}
        </p>
        <details className="disclosure coverage-details">
          <summary>Details</summary>
          {stale && <p>The last sync is older than expected, so recent work may be missing. Sync again from Connections.</p>}
          {problems && ratio !== null && <p>Coverage: {formatPercent(ratio)} of known repositories were read. Numbers that depend on the missing ones are marked partial.</p>}
          {coverage.failingRepos.length > 0 && (
            <ul className="notes">
              {coverage.failingRepos.map((r) => (
                <li key={r.fullName}><code>{r.fullName}</code>: {coverageReasonLabel(r.reason)}</li>
              ))}
            </ul>
          )}
          <p className="banner-links">
            <Link className="tap" to="/connections">Review connections and coverage</Link>
            {problems && <Link className="tap" to="/about-data#coverage">How coverage is measured</Link>}
          </p>
        </details>
      </Banner>
    </div>
  );
}

/** Repositories that were read, but only in part (filtered mode); listed so the reduced coverage is never hidden. */
function CoverageCaveats({ coverage }: { coverage: DashboardViewModel["coverage"] }) {
  const repos = coverageCaveatRepos(coverage);
  if (repos.length === 0) return null;
  return (
    <div data-coverage-caveats="">
      <Banner tone="info">
        <p>
          {repos.length === 1 ? "1 repository is" : `${formatCount(repos.length)} repositories are`} read with a caveat.{" "}
          <Link to="/about-data#coverage">How coverage is measured</Link>
        </p>
        <ul className="notes">
          {repos.map((r) => (
            <li key={`${r.fullName}:${r.caveat}`}><code>{r.fullName}</code>: {coverageCaveatLabel(r.caveat)}</li>
          ))}
        </ul>
      </Banner>
    </div>
  );
}

/**
 * Derived from the model on every render (not pushed through useNotices, which would repeat it on each refetch); the
 * link stays in the app. An older server without the field renders nothing.
 */
export function DateKindNotice({ caveat }: { caveat: DashboardViewModel["dateKindCaveat"] | undefined }) {
  const text = dateKindNoticeText(caveat);
  if (text === null) return null;
  return (
    <Banner tone="info">
      <p>
        {text} <Link to="/about-data#date-kind">Which dates are used</Link>
      </p>
    </Banner>
  );
}
