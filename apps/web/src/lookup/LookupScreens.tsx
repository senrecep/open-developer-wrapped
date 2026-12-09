// Public lookup pages (ODW_PUBLIC_LOOKUP=on): /lookup (the form) and /lookup/:provider/:login (one account's year).
// They exist only when the server marks the page (see model.ts). The report shows the allow-listed LookupViewModel
// as the provider's own public totals: named as such, partial where the provider listed only some, nothing ranked.
import type { LookupViewModel } from "@odw/reports";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { track } from "../analytics";
import { fetchLookup, type LookupAnswer } from "../api-client/lookup";
import { LOOKUP_PROVIDER_IDS, providerLabel } from "../capability-presentation";
import { ThemeMenu } from "../components/shell/ThemeMenu";
import {
  Banner,
  Button,
  EmptyState,
  ErrorState,
  Footnote,
  FootnoteList,
  FootnoteRef,
  InstrumentPanel,
  LoadingState,
  Reading,
  ReadingRow,
  RuledTable,
  Skeleton,
} from "../ui/primitives";
import {
  canonicalLookupLogin,
  dayText,
  lastDayText,
  lookupReportPath,
  lookupYearParam,
  lookupYears,
  monthText,
  readLookupMarker,
  unavailableMetricLabel,
  waitText,
} from "./model";
import { TurnstileWidget } from "./Turnstile";
import "./lookup.css";

const NUMBER = new Intl.NumberFormat("en-US");
const SITE_TITLE = "Open Developer Wrapped";

// A token from the form is handed to the report page in memory (never in the URL or the history state), once.
let handoff: { path: string; token: string } | null = null;
function takeHandoff(path: string): string | null {
  const h = handoff;
  handoff = null;
  return h !== null && h.path === path ? h.token : null;
}

function LookupHeader() {
  return (
    <header className="public-header">
      <Link to="/lookup" className="wordmark-static lookup-wordmark">
        <span className="wordmark-mark" aria-hidden="true">
          ODW
        </span>
        <span className="wordmark-name">Open Developer Wrapped</span>
      </Link>
      <div className="public-header-theme">
        <ThemeMenu side="bottom" triggerClassName="btn quiet" />
      </div>
    </header>
  );
}

/**
 * What the fast report is, said on the form and under every report. `ownToken`: a claimed copy the account holder
 * refreshed with their own sign-in, which may count more than the public profile shows (it is never published).
 */
function LaneNote({ ownToken = false }: { ownToken?: boolean }) {
  if (ownToken) {
    return (
      <p className="lookup-lane-note">
        A fast report from the totals the provider returned to your own sign-in. It can count activity your public profile
        does not show, so it stays private to you and cannot be published. It is not a full sync of commits, it ranks no
        one, and private work appears only as a count.
      </p>
    );
  }
  return (
    <p className="lookup-lane-note">
      A fast report from the public totals the provider publishes for an account. It is not a full sync of commits, it
      ranks no one, and private work appears only as a count.
    </p>
  );
}

/** /lookup: a username, a year, the bot check when the instance uses one. */
export function LookupFormPage() {
  const marker = useMemo(() => readLookupMarker(), []);
  const provider = LOOKUP_PROVIDER_IDS[0] ?? "";
  const navigate = useNavigate();
  const loginId = useId();
  const yearId = useId();
  const errorId = useId();
  const years = useMemo(() => lookupYears(), []);
  const [login, setLogin] = useState("");
  const [year, setYear] = useState(years[0] ?? new Date().getUTCFullYear());
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = `Look up a developer's year · ${SITE_TITLE}`;
    track("landing_view");
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const canonical = canonicalLookupLogin(login);
    if (canonical === null) {
      setError("Enter a username: letters, digits and single hyphens, up to 39 characters.");
      return;
    }
    if (marker.siteKey !== null && token === null) {
      setError("Complete the bot check first.");
      return;
    }
    setError(null);
    track("lookup_submit");
    const path = lookupReportPath(provider, canonical, year);
    if (token !== null) handoff = { path, token };
    navigate(path);
  };

  return (
    <div className="public-page lookup-page" data-lookup-state="form">
      <LookupHeader />
      <section className="public-hero">
        <h1 className="public-name">Look up a developer's year</h1>
        <LaneNote />
      </section>
      <form className="lookup-form" onSubmit={submit} noValidate aria-describedby={error !== null ? errorId : undefined}>
        <div className="field">
          <label htmlFor={loginId}>{providerLabel(provider)} username</label>
          <input
            id={loginId}
            name="login"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={40}
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            aria-invalid={error !== null && canonicalLookupLogin(login) === null}
            {...(error !== null ? { "aria-errormessage": errorId } : {})}
          />
        </div>
        <div className="field">
          <label htmlFor={yearId}>Year</label>
          <select id={yearId} name="year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>
        {marker.siteKey !== null && <TurnstileWidget siteKey={marker.siteKey} onToken={setToken} resetKey={0} />}
        {error !== null && (
          <p id={errorId} className="lookup-error" role="alert">
            {error}
          </p>
        )}
        <div className="lookup-actions">
          <Button type="submit">Look up</Button>
        </div>
      </form>
      <footer className="public-footer">
        <p>Only public data is read. Lookups are cached for a few hours and kept no longer than a month.</p>
      </footer>
    </div>
  );
}

type View = { status: "loading" } | { status: "done"; answer: LookupAnswer };

/** /lookup/:provider/:login[?year=]: one account's public year. */
export function LookupReportPage() {
  const { provider = "", login: rawLogin = "" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const marker = useMemo(() => readLookupMarker(), []);
  const yearRaw = params.get("year");
  const year = lookupYearParam(yearRaw);
  const login = canonicalLookupLogin(rawLogin);
  const known = LOOKUP_PROVIDER_IDS.includes(provider);
  const path = login !== null && year !== null ? lookupReportPath(provider, login, year) : "";
  const [view, setView] = useState<View>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  const token = useRef<string | null>(null);
  const inflight = useRef<{ key: string; withToken: boolean; answer: Promise<LookupAnswer> } | null>(null);
  // After a token was refused, a new token waits for a click: the widget hands out a token on every mount, and
  // resubmitting it on its own would loop while the server keeps refusing.
  const refused = useRef(false);
  const [heldToken, setHeldToken] = useState(false);

  // A non-canonical login (upper case, "@octocat") becomes the canonical address, as the API would redirect.
  useEffect(() => {
    if (known && login !== null && login !== rawLogin && year !== null) navigate(path, { replace: true });
  }, [known, login, rawLogin, year, path, navigate]);

  useEffect(() => {
    if (!known) return setView({ status: "done", answer: { kind: "not_found" } });
    if (login === null || year === null) return setView({ status: "done", answer: { kind: "invalid" } });
    if (login !== rawLogin) return;
    let live = true;
    // One request per address and attempt: a re-run of this effect (React's development double run) reuses it, so a
    // single-use bot check token is never sent twice.
    const key = `${path}#${attempt}`;
    if (inflight.current?.key !== key) {
      const t = token.current ?? takeHandoff(path);
      token.current = null;
      inflight.current = { key, withToken: t !== null, answer: fetchLookup(provider, login, yearRaw === null ? null : year, t) };
    }
    const { answer, withToken } = inflight.current;
    setView({ status: "loading" });
    void answer.then((a) => {
      if (!live) return;
      refused.current = a.kind === "challenge_failed";
      setView({ status: "done", answer: a });
      if (withToken) setResetKey((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [known, provider, login, rawLogin, year, yearRaw, path, attempt]);

  const onToken = useCallback((t: string | null) => {
    if (t === null) {
      setHeldToken(false);
      return;
    }
    token.current = t;
    if (refused.current) setHeldToken(true);
    else setAttempt((n) => n + 1);
  }, []);

  const answer = view.status === "done" ? view.answer : null;
  useEffect(() => {
    if (answer?.kind === "ok") document.title = `${answer.report.account.login} · ${answer.report.year} · ${SITE_TITLE}`;
    else if (answer !== null) document.title = `Lookup · ${SITE_TITLE}`;
  }, [answer]);

  const retry = () => setAttempt((n) => n + 1);
  const again = (
    <Link className="btn secondary" to="/lookup">
      New lookup
    </Link>
  );

  let body;
  if (answer === null) {
    body = (
      <>
        <LoadingState label="Reading public totals..." />
        <Skeleton lines={4} />
      </>
    );
  } else {
    switch (answer.kind) {
      case "ok":
        return <LookupReport report={answer.report} stale={answer.stale} />;
      case "not_found":
        body = (
          <EmptyState title="No report for this name" action={again}>
            <p>There is no public account with this username, or it is not available for lookups.</p>
          </EmptyState>
        );
        break;
      case "organization":
        body = (
          <EmptyState title="This is an organization" action={again}>
            <p>The lookup covers personal accounts only.</p>
          </EmptyState>
        );
        break;
      case "invalid":
        body = (
          <EmptyState title="This address is not a valid lookup" action={again}>
            <p>Check the username and the year.</p>
          </EmptyState>
        );
        break;
      case "challenge_required":
      case "challenge_failed":
        body =
          marker.siteKey === null ? (
            <ErrorState title="This lookup cannot run right now" retry={retry}>
              <p>Try again in a moment.</p>
            </ErrorState>
          ) : (
            <div className="lookup-challenge-step">
              <h2 className="lookup-step-title">{answer.kind === "challenge_failed" ? "The bot check did not pass" : "One check before the lookup"}</h2>
              <p>A new lookup asks the provider for fresh numbers, so it needs a quick bot check.</p>
              <TurnstileWidget siteKey={marker.siteKey} onToken={onToken} resetKey={resetKey} />
              {answer.kind === "challenge_failed" && (
                <div className="lookup-actions">
                  <Button
                    disabled={!heldToken}
                    onClick={() => {
                      setHeldToken(false);
                      retry();
                    }}
                  >
                    Try again
                  </Button>
                </div>
              )}
            </div>
          );
        break;
      case "rate_limited":
        body = (
          <ErrorState title="Too many lookups" retry={retry}>
            <p>Wait {waitText(answer.retryAfterSeconds)}, then try again.</p>
          </ErrorState>
        );
        break;
      case "unavailable":
        body = (
          <ErrorState title="Lookups are paused" retry={retry}>
            <p>The provider cannot be reached or this instance reached its limit. Try again in {waitText(answer.retryAfterSeconds)}.</p>
          </ErrorState>
        );
        break;
      case "network":
        body = (
          <ErrorState title="This page could not load" retry={retry}>
            <p>Check your connection and try again.</p>
          </ErrorState>
        );
        break;
    }
  }
  return (
    <div className="public-page lookup-page" data-lookup-state={answer?.kind ?? "loading"}>
      <LookupHeader />
      <h1 className="public-name lookup-title">{login ?? "Lookup"}</h1>
      {body}
    </div>
  );
}

export function LookupReport({ report, stale, ownToken = false }: { report: LookupViewModel; stale: boolean; ownToken?: boolean }) {
  const c = report.contributions;
  const p = report.providerCounts;
  const name = report.providerName;
  const repos = report.topRepositories;
  const fetched = dayText(report.fetchedAt);
  const through = report.period.complete ? null : lastDayText(report.period.endExclusive);
  const listedPartial = repos.lowerBound;
  const count = (n: number) => NUMBER.format(n);
  const state = (n: number) => (n === 0 ? ("zero" as const) : ("value" as const));

  return (
    <article className="public-page lookup-page" data-lookup-state="ok" data-stale={stale ? "true" : "false"}>
      <LookupHeader />
      <section className="public-hero" aria-labelledby="lookup-name">
        <h1 id="lookup-name" className="public-name">
          {report.account.login}
        </h1>
        <p className="public-lede">
          {count(c.total)} {c.total === 1 ? "contribution" : "contributions"} in {report.year}
          {through !== null && <span className="lookup-through"> (through {through})</span>}
        </p>
        <p className="lookup-profile">
          <a href={report.account.profileUrl} rel="noopener noreferrer nofollow" target="_blank" onClick={() => track("outbound_click", "provider")}>
            Profile on {name}
          </a>
        </p>
      </section>

      {stale && (
        <Banner tone="warning" title="Saved copy" data-lookup-stale="">
          <p>
            These numbers were read on <time dateTime={report.fetchedAt}>{fetched}</time>. A fresh read is not possible right now.
          </p>
        </Banner>
      )}
      <Banner tone="info" title="Fast report">
        <LaneNote ownToken={ownToken} />
      </Banner>

      <InstrumentPanel
        title="Contribution calendar"
        meta={<span className="num">{report.year}</span>}
        footnotes={
          c.caveat !== null && (
            <FootnoteList>
              <Footnote id="lookup-calendar" n={1}>
                {c.caveat}
              </Footnote>
            </FootnoteList>
          )
        }
      >
        <ReadingRow label="Calendar readings">
          <Reading
            label={c.label}
            value={count(c.total)}
            state={state(c.total)}
            {...(c.caveat !== null ? { footnoteRef: <FootnoteRef id="lookup-calendar" n={1} /> } : {})}
          />
          <Reading label="Active days" value={count(c.activeDays)} unit={c.activeDays === 1 ? "day" : "days"} state={state(c.activeDays)} />
          <Reading label="Longest run of active days" value={count(c.longestStreak)} unit={c.longestStreak === 1 ? "day" : "days"} state={state(c.longestStreak)} />
          {c.busiestDay !== null ? (
            <Reading label="Busiest day" value={count(c.busiestDay.count)} detail={dayText(c.busiestDay.date)} state="value" />
          ) : (
            <Reading label="Busiest day" value="0" state="zero" />
          )}
        </ReadingRow>
      </InstrumentPanel>

      <InstrumentPanel title={`${name}'s own counts`} meta={<span className="num">{report.year}</span>}>
        <ReadingRow label={`${name}'s counts`}>
          <Reading label="Commits" value={count(p.commits.value)} state={state(p.commits.value)} />
          <Reading label="Pull requests" value={count(p.pullRequests.value)} state={state(p.pullRequests.value)} />
          <Reading label="Reviews" value={count(p.reviews.value)} state={state(p.reviews.value)} />
          <Reading label="Issues" value={count(p.issues.value)} state={state(p.issues.value)} />
          <Reading label="Private contributions" value={count(report.privateContributions)} detail="count only" state={state(report.privateContributions)} />
        </ReadingRow>
      </InstrumentPanel>

      <div className="public-tables lookup-tables">
        <RuledTable
          caption="Contributions by month"
          captionVisible
          columns={[
            { key: "month", header: "Month" },
            { key: "count", header: "Contributions", numeric: true },
          ]}
          rows={c.byMonth.map((m) => ({ month: monthText(m.month), count: count(m.count) }))}
          rowKey={(_, i) => i}
        />
        {repos.items.length > 0 ? (
          <div className="lookup-repos">
            <RuledTable
              caption="Public repositories with the most commits"
              captionVisible
              columns={[
                { key: "name", header: "Repository" },
                { key: "commits", header: "Commits", numeric: true },
                { key: "language", header: "Language" },
              ]}
              rows={repos.items.map((r) => ({ name: r.name, commits: count(r.commits), language: r.language ?? "Not stated" }))}
              rowKey={(_, i) => i}
            />
            {listedPartial && (
              <p className="lookup-partial" data-lookup-partial="">
                {name} listed {count(repos.items.length)} of {count(repos.repositoriesWithCommits)} repositories with commits; the others are not shown.
              </p>
            )}
          </div>
        ) : (
          <EmptyState title="No public repositories with commits" />
        )}
      </div>

      <InstrumentPanel title="Not in a fast report">
        <p>These need a full sync of the account's history, which a lookup does not do:</p>
        <ul className="lookup-unavailable">
          {report.unavailable.map((m) => (
            <li key={m}>{unavailableMetricLabel(m)}</li>
          ))}
        </ul>
      </InstrumentPanel>

      <footer className="public-footer">
        <p>
          Read from {name} on <time dateTime={report.fetchedAt}>{fetched}</time> · public data only · <Link to="/lookup">New lookup</Link>
        </p>
      </footer>
    </article>
  );
}
