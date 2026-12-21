// Public lookup pages (ODW_PUBLIC_LOOKUP=on): /lookup (the form) and /lookup/:provider/:login (one account's year).
// They exist only when the server marks the page (see model.ts). The report shows the allow-listed LookupViewModel
// as the provider's own public totals: named as such, partial where the provider listed only some, nothing ranked.
import type { LookupViewModel } from "@odw/reports";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { track } from "../analytics";
import { fetchLookup, type LookupAnswer } from "../api-client/lookup";
import { lookupProviderIds, lookupProviderRules, providerLabel } from "../capability-presentation";
import { HeatLegend, Heatmap } from "../components/charts/Heatmap";
import { MonthlyChart } from "../components/charts/MonthlyChart";
import { ThemeMenu } from "../components/shell/ThemeMenu";
import { useWidth } from "../dashboard/useWidth";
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
  longestRun,
  lookupCalendarWeeks,
  lookupMonthlyPoints,
  lookupReportPath,
  lookupYearParam,
  lookupYears,
  monthText,
  readLookupMarker,
  readLookupProviders,
  repoCoverageBadge,
  unavailableMetricLabel,
  waitText,
} from "./model";
import { TurnstileWidget } from "./Turnstile";
import "../public/public.css";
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

export function LookupHeader() {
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
function LaneNote({ ownToken = false, events = false }: { ownToken?: boolean; events?: boolean }) {
  if (events) {
    return (
      <p className="lookup-lane-note" data-lookup-basis="events">
        {ownToken
          ? "A fast report counted from the events the provider returned to your own sign-in. It can count activity your public profile does not show, so it stays private to you and cannot be published."
          : "A fast report counted from the public events the provider shows for an account."}{" "}
        Every figure is approximate: an event feed is not the provider's own total. It is not a full sync of commits and
        it ranks no one.
      </p>
    );
  }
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
  // The lanes the server serves, in its order; one lane (the default) shows no provider choice.
  const providers = useMemo(() => lookupProviderIds(readLookupProviders()), []);
  const [provider, setProvider] = useState(providers[0] ?? "");
  const rules = lookupProviderRules(provider);
  const navigate = useNavigate();
  const providerId = useId();
  const loginId = useId();
  const yearId = useId();
  const errorId = useId();
  const years = useMemo(() => lookupYears(new Date(), rules?.minYear), [rules]);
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
    const canonical = canonicalLookupLogin(login, rules?.isLogin);
    if (canonical === null) {
      setError(`Enter a username: ${rules?.loginHint ?? "letters, digits and single hyphens, up to 39 characters"}.`);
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
        {providers.length > 1 && (
          <p className="lookup-lane-note">Where a provider has no public totals, the report is counted from its public events and is approximate.</p>
        )}
      </section>
      <form className="lookup-form" onSubmit={submit} noValidate aria-describedby={error !== null ? errorId : undefined}>
        {providers.length > 1 && (
          <div className="field">
            <label htmlFor={providerId}>Code host</label>
            <select
              id={providerId}
              name="provider"
              value={provider}
              onChange={(e) => {
                const next = e.target.value;
                const min = lookupProviderRules(next)?.minYear;
                setProvider(next);
                setError(null);
                if (min !== undefined && year < min) setYear(new Date().getUTCFullYear());
              }}
            >
              {providers.map((id) => (
                <option key={id} value={id}>
                  {providerLabel(id)}
                </option>
              ))}
            </select>
          </div>
        )}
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
            aria-invalid={error !== null && canonicalLookupLogin(login, rules?.isLogin) === null}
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
        <p>
          Only public data is read. Lookups are cached for a few hours and kept no longer than a month. <Link to="/privacy/erasure">Remove my data</Link>
        </p>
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
  const providers = useMemo(() => lookupProviderIds(readLookupProviders()), []);
  const rules = lookupProviderRules(provider);
  const yearRaw = params.get("year");
  const year = lookupYearParam(yearRaw, new Date(), rules?.minYear);
  const login = canonicalLookupLogin(rawLogin, rules?.isLogin);
  const known = rules !== null && providers.includes(provider);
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
  if (report.basis !== undefined) return <EventsReport report={report} basis={report.basis} stale={stale} ownToken={ownToken} />;
  if (report.repoCoverage !== undefined) return <RepoReport report={report} coverage={report.repoCoverage} stale={stale} />;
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
        <LookupCalendar report={report} dataStart={report.period.start} />
      </InstrumentPanel>

      <LookupMonthly report={report} dataStart={report.period.start} title="Contributions by month" valueLabel="Contributions" />

      <InstrumentPanel title={`${name}'s own counts`} meta={<span className="num">{report.year}</span>}>
        <ReadingRow label={`${name}'s counts`}>
          <Reading label="Commits" value={count(p.commits.value)} state={state(p.commits.value)} />
          <Reading label="Pull requests" value={count(p.pullRequests.value)} state={state(p.pullRequests.value)} />
          <Reading label="Reviews" value={count(p.reviews.value)} state={state(p.reviews.value)} />
          <Reading label="Issues" value={count(p.issues.value)} state={state(p.issues.value)} />
          {report.privateContributions !== null && (
            <Reading label="Private contributions" value={count(report.privateContributions)} detail="count only" state={state(report.privateContributions)} />
          )}
        </ReadingRow>
      </InstrumentPanel>

      <div className="lookup-top-repos">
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
          Read from {name} on <time dateTime={report.fetchedAt}>{fetched}</time> · public data only · <Link to="/lookup">New lookup</Link> · <Link to="/privacy/erasure">Remove my data</Link>
        </p>
      </footer>
    </article>
  );
}

/** The year's calendar as a heatmap: the busiest day outlined and the longest run bracketed (when it matches the reading). */
function LookupCalendar({ report, dataStart }: { report: LookupViewModel; dataStart: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(960);
  const c = report.contributions;
  const weeks = useMemo(() => lookupCalendarWeeks(report.year, c.daily, dataStart, report.period.endExclusive), [report, c.daily, dataStart]);
  const run = useMemo(() => longestRun(c.daily), [c.daily]);
  const streak = run !== null && run.days > 1 && run.days === c.longestStreak ? run : null;
  return (
    <div className="daily lookup-calendar">
      <div className="heatmap-container" ref={ref}>
        <Heatmap model={{ source: "contributions", calendarLabel: c.label, caveat: null, weeks }} width={width} recordDate={c.busiestDay?.date ?? null} streak={streak} />
      </div>
      <div className="daily-foot">
        <HeatLegend />
      </div>
    </div>
  );
}

/** Twelve monthly bars with the mean of the elapsed months as "normal"; months still to come are hatched. */
function LookupMonthly({ report, dataStart, title, valueLabel }: { report: LookupViewModel; dataStart: string; title: string; valueLabel: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(720);
  const m = useMemo(() => lookupMonthlyPoints(report.year, report.contributions.byMonth, dataStart, report.period.endExclusive), [report, dataStart]);
  return (
    <InstrumentPanel title={title}>
      <div className="monthly-container" ref={ref}>
        <MonthlyChart title={title} points={m.points} normal={m.normal} width={width} valueLabel={valueLabel} />
      </div>
    </InstrumentPanel>
  );
}

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * A report counted from the provider's public event feed (`basis.kind === "events"`): every figure is labelled
 * approximate, a cut-short feed reads "at least", a year past the provider's event retention says "No data", never 0,
 * and neither a private count nor a repository list is drawn (the feed has neither).
 */
function EventsReport({ report, basis, stale, ownToken }: { report: LookupViewModel; basis: NonNullable<LookupViewModel["basis"]>; stale: boolean; ownToken: boolean }) {
  const c = report.contributions;
  const p = report.providerCounts;
  const name = report.providerName;
  const fetched = dayText(report.fetchedAt);
  const through = report.period.complete ? null : lastDayText(report.period.endExclusive);
  const count = (n: number) => NUMBER.format(n);
  const state = (n: number) => (n === 0 ? ("zero" as const) : basis.partial ? ("partial" as const) : ("value" as const));
  const labels = basis.countLabels;
  const noDataTitle = `No data (${basis.retentionLabel})`;

  return (
    <article
      className="public-page lookup-page"
      data-lookup-state="ok"
      data-stale={stale ? "true" : "false"}
      data-lookup-basis="events"
      data-lookup-nodata={basis.noData ? "true" : "false"}
    >
      <LookupHeader />
      <section className="public-hero" aria-labelledby="lookup-name">
        <h1 id="lookup-name" className="public-name">
          {report.account.login}
        </h1>
        <p className="public-lede">
          {basis.noData ? (
            <>
              {noDataTitle} for {report.year}
            </>
          ) : (
            <>
              {basis.partial ? "At least" : "About"} {count(c.total)} public {c.total === 1 ? "event" : "events"} in {report.year} (approximate)
              {through !== null && <span className="lookup-through"> (through {through})</span>}
            </>
          )}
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
      <Banner tone="info" title="Fast report · public events">
        <LaneNote ownToken={ownToken} events />
        {basis.partial && !basis.noData && (
          <p className="lookup-partial" data-lookup-partial="">
            {name} returned more events than one lookup reads, so the feed was cut short: every figure is a lower bound.
          </p>
        )}
        {basis.coverageStart !== null && !basis.noData && (
          <p className="lookup-coverage" data-lookup-coverage="">
            Events before {dayText(basis.coverageStart)} are not kept any more ({basis.retentionLabel}); the report starts there.
          </p>
        )}
      </Banner>

      {basis.noData ? (
        <EmptyState title={noDataTitle}>
          <p>
            {name} no longer keeps events for {report.year}, so there is nothing to count. This is not a count of zero.
          </p>
        </EmptyState>
      ) : (
        <>
          <InstrumentPanel
            title="Public events"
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
            <ReadingRow label="Event readings">
              <Reading
                label={c.label}
                value={count(c.total)}
                detail="approximate"
                state={state(c.total)}
                {...(c.caveat !== null ? { footnoteRef: <FootnoteRef id="lookup-calendar" n={1} /> } : {})}
              />
              <Reading label="Active days" value={count(c.activeDays)} unit={c.activeDays === 1 ? "day" : "days"} state={state(c.activeDays)} />
              <Reading label="Longest run of active days" value={count(c.longestStreak)} unit={c.longestStreak === 1 ? "day" : "days"} state={state(c.longestStreak)} />
              {c.busiestDay !== null ? (
                <Reading label="Busiest day" value={count(c.busiestDay.count)} detail={dayText(c.busiestDay.date)} state={state(c.busiestDay.count)} />
              ) : (
                <Reading label="Busiest day" value="0" state="zero" />
              )}
            </ReadingRow>
            <LookupCalendar report={report} dataStart={basis.coverageStart ?? report.period.start} />
          </InstrumentPanel>

          <LookupMonthly report={report} dataStart={basis.coverageStart ?? report.period.start} title="Public events by month" valueLabel="Events" />

          <InstrumentPanel title="Counted from public events" meta={<span className="num">{report.year}</span>}>
            <ReadingRow label="Counts from public events">
              <Reading label={capitalize(labels.commits[1])} value={count(p.commits.value)} detail="approximate" state={state(p.commits.value)} />
              <Reading label={capitalize(labels.pullRequests[1])} value={count(p.pullRequests.value)} detail="approximate" state={state(p.pullRequests.value)} />
              <Reading label={capitalize(labels.reviews[1])} value={count(p.reviews.value)} detail="approximate" state={state(p.reviews.value)} />
              <Reading label={capitalize(labels.issues[1])} value={count(p.issues.value)} detail="approximate" state={state(p.issues.value)} />
            </ReadingRow>
          </InstrumentPanel>
        </>
      )}

      <InstrumentPanel title="Not in a fast report">
        <p>The public event feed does not carry these, and a lookup does not sync the account's history:</p>
        <ul className="lookup-unavailable">
          {report.unavailable.map((m) => (
            <li key={m}>{unavailableMetricLabel(m)}</li>
          ))}
        </ul>
      </InstrumentPanel>

      <footer className="public-footer">
        <p>
          Read from {name} on <time dateTime={report.fetchedAt}>{fetched}</time> · public events only · <Link to="/lookup">New lookup</Link> · <Link to="/privacy/erasure">Remove my data</Link>
        </p>
      </footer>
    </article>
  );
}

/**
 * A report counted repository by repository from the account holder's own sign-in (`repoCoverage.kind === "repos"`,
 * Bitbucket, P4). It is only ever an own-token copy on /me: every figure carries the coverage badge ("partial: N/M
 * repos" when the repository cap, the request ceiling or the time budget cut it short), commits read as a lower bound
 * ("at least"), there is no contribution calendar and nothing is ranked.
 */
function RepoReport({ report, coverage, stale }: { report: LookupViewModel; coverage: NonNullable<LookupViewModel["repoCoverage"]>; stale: boolean }) {
  const c = report.contributions;
  const p = report.providerCounts;
  const name = report.providerName;
  const repos = report.topRepositories;
  const fetched = dayText(report.fetchedAt);
  const through = report.period.complete ? null : lastDayText(report.period.endExclusive);
  const count = (n: number) => NUMBER.format(n);
  const badgeText = repoCoverageBadge(coverage);
  const badge = (
    <span className="lookup-coverage-badge" data-lookup-coverage-badge={coverage.partial ? "partial" : "complete"}>
      {badgeText}
    </span>
  );
  // Commits are always a lower bound; pull requests are one when the read was cut short.
  const lower = (n: number) => (n === 0 ? ("zero" as const) : ("partial" as const));
  const prState = (n: number) => (n === 0 ? ("zero" as const) : coverage.partial ? ("partial" as const) : ("value" as const));
  const labels = coverage.countLabels;

  return (
    <article
      className="public-page lookup-page"
      data-lookup-state="ok"
      data-stale={stale ? "true" : "false"}
      data-lookup-basis="repos"
      data-lookup-partial-repos={coverage.partial ? "true" : "false"}
    >
      <LookupHeader />
      <section className="public-hero" aria-labelledby="lookup-name">
        <h1 id="lookup-name" className="public-name">
          {report.account.login}
        </h1>
        <p className="public-lede">
          At least {count(p.commits.value)} {p.commits.value === 1 ? labels.commits[0] : labels.commits[1]} in {report.year}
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
      <Banner tone="info" title="Fast report · your repositories">
        <p className="lookup-lane-note" data-lookup-basis="repos">
          A fast report counted from the repositories your own {name} sign-in can read. It can count activity your public
          profile does not show, so it stays private to you and cannot be published. There is no lookup by username for{" "}
          {name}. It is not a full sync of commits and it ranks no one.
        </p>
        {coverage.partial ? (
          <p className="lookup-partial" data-lookup-partial="">
            Read {count(coverage.repositoriesRead)} of {count(coverage.repositoriesTotal)} repositories: one report reads a
            limited number of repositories and requests, so every figure is a lower bound.
          </p>
        ) : (
          <p className="lookup-coverage" data-lookup-coverage="">
            Read all {count(coverage.repositoriesTotal)} {coverage.repositoriesTotal === 1 ? "repository" : "repositories"} with activity in {report.year}.
          </p>
        )}
        <p className="lookup-coverage">Commits are a lower bound: a commit counts in the year of the date {name} gives it.</p>
      </Banner>

      <InstrumentPanel title="Counted from your repositories" meta={<span className="num">{report.year}</span>}>
        <ReadingRow label="Counts from your repositories">
          <Reading label={capitalize(labels.commits[1])} value={count(p.commits.value)} detail={<>at least · {badge}</>} state={lower(p.commits.value)} />
          <Reading label={capitalize(labels.pullRequests[1])} value={count(p.pullRequests.value)} detail={badge} state={prState(p.pullRequests.value)} />
          <Reading label="Active days" value={count(c.activeDays)} unit={c.activeDays === 1 ? "day" : "days"} detail={badge} state={lower(c.activeDays)} />
          <Reading label="Longest run of active days" value={count(c.longestStreak)} unit={c.longestStreak === 1 ? "day" : "days"} detail={badge} state={lower(c.longestStreak)} />
        </ReadingRow>
      </InstrumentPanel>

      <div className="public-tables lookup-tables">
        <RuledTable
          caption={`${capitalize(labels.commits[1])} by month (${badgeText})`}
          captionVisible
          columns={[
            { key: "month", header: "Month" },
            { key: "count", header: "Commits (at least)", numeric: true },
          ]}
          rows={c.byMonth.map((m) => ({ month: monthText(m.month), count: count(m.count) }))}
          rowKey={(_, i) => i}
        />
        {repos.items.length > 0 ? (
          <RuledTable
            caption={`Repositories read (${badgeText})`}
            captionVisible
            columns={[
              { key: "name", header: "Repository" },
              { key: "commits", header: "Commits (at least)", numeric: true },
            ]}
            rows={repos.items.map((r) => ({ name: r.name, commits: count(r.commits) }))}
            rowKey={(_, i) => i}
          />
        ) : (
          <EmptyState title="No repositories with commits read" />
        )}
      </div>

      <InstrumentPanel title="Not in a fast report">
        <p>{name} has no contribution calendar, and this report does not count these:</p>
        <ul className="lookup-unavailable">
          {report.unavailable.map((m) => (
            <li key={m}>{unavailableMetricLabel(m)}</li>
          ))}
        </ul>
      </InstrumentPanel>

      <footer className="public-footer">
        <p>
          Read from {name} on <time dateTime={report.fetchedAt}>{fetched}</time> · your own sign-in · private to you
        </p>
      </footer>
    </article>
  );
}
