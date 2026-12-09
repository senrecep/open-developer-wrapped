// A signed-in public user's pages (P2): /me (the own claimed report, publish, the lookup opt-out), /me/report/:year
// (the private view), /me/settings (what is stored, export, sign out elsewhere, delete) and /u/:slug (a published
// report, no session). Mounted only when the server marks the page with odw-sign-in; /me/report and /u also need
// claims on. Every request is scoped by the server to the session's own account.
import { useCallback, useEffect, useId, useState } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { ApiError, authClient } from "../api-client";
import { LookupReport } from "../lookup/LookupScreens";
import "../lookup/lookup.css";
import "../public/public.css";
import { EmbedTabs } from "../public/EmbedTabs";
import { embedAlt } from "../public/snippets";
import { downloadBlob } from "../share/export";
import { Banner, Button, EmptyState, ErrorState, InstrumentPanel, LoadingState } from "../ui/primitives";
import { fetchUserPage, generateOwnReport, meApi, meErrorText, rowAction, startSocialSignIn, type ClaimedReport, type ClaimState, type UserPageAnswer } from "./api";
import { readSignInMarker, SELF_DELETE_PHRASE } from "./model";

const dateText = (iso: string | null) => (iso === null ? "" : new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));

function MeHeader() {
  return (
    <header className="public-header">
      <Link to="/me" className="wordmark-static lookup-wordmark">
        <span className="wordmark-mark" aria-hidden="true">
          ODW
        </span>
        <span className="wordmark-name">Open Developer Wrapped</span>
      </Link>
      <nav className="me-nav" aria-label="Account">
        <Link className="btn quiet" to="/me">
          Your report
        </Link>
        <Link className="btn quiet" to="/me/settings">
          Settings
        </Link>
        <SignOutButton />
      </nav>
    </header>
  );
}

function SignOutButton() {
  const navigate = useNavigate();
  return (
    <Button
      variant="quiet"
      onClick={() => {
        void authClient.signOut().finally(() => navigate("/login", { replace: true }));
      }}
    >
      Sign out
    </Button>
  );
}

type Load<T> = { status: "loading" } | { status: "ok"; value: T } | { status: "signed_out" } | { status: "error"; message: string };

function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): [Load<T>, () => void] {
  const [state, setState] = useState<Load<T>>({ status: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    fn().then(
      (value) => live && setState({ status: "ok", value }),
      (e: unknown) => live && setState(e instanceof ApiError && e.status === 401 ? { status: "signed_out" } : { status: "error", message: meErrorText(e) }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return [state, useCallback(() => setN((x) => x + 1), [])];
}

/** /me: the signed-in user's home. */
export function MeHomePage() {
  const marker = readSignInMarker();
  const [state, reload] = useLoad<ClaimState | null>(() => (marker.claims ? meApi.claimState() : Promise.resolve(null)), [marker.claims]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "info" | "error"; text: string } | null>(null);

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      setMessage({ tone: "info", text: ok });
      reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return reload();
      setMessage({ tone: "error", text: meErrorText(e) });
    } finally {
      setBusy(false);
    }
  }

  /** P4: a report of an own-token-only lane is generated in the background; the page polls its job until it ends. */
  async function generate(year: number) {
    setBusy(true);
    setMessage({ tone: "info", text: `Reading ${year} from your repositories with your own sign-in. This can take a minute.` });
    try {
      await generateOwnReport(year);
      setMessage({ tone: "info", text: `Your ${year} report is ready. It is private to you.` });
      reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return reload();
      setMessage({ tone: "error", text: meErrorText(e, "generate") });
    } finally {
      setBusy(false);
    }
  }

  let body;
  if (state.status === "signed_out") return <Navigate to="/login" replace />;
  if (state.status === "loading") body = <LoadingState />;
  else if (state.status === "error") body = <ErrorState title="Your report could not load" retry={reload}><p>{state.message}</p></ErrorState>;
  else if (state.value === null) {
    body = (
      <EmptyState title="You are signed in">
        <p>This instance does not offer claimed reports. Your account settings are under Settings.</p>
      </EmptyState>
    );
  } else {
    const s = state.value;
    const ownLane = s.ownLane != null;
    // A Bitbucket-only user (every stored copy is the own-token lane's) has no public lookup entry to opt out of.
    const ownLaneOnly = ownLane && s.claim !== null && s.reports.length > 0 && s.reports.every((r) => r.generate === true);
    body = (
      <>
        {ownLane && <GenerateSection years={s.years} busy={busy} onGenerate={(y) => void generate(y)} />}
        {s.claim === null ? (
          ownLane ? null : (
          <section className="stack me-section" aria-labelledby="me-claim">
            <h2 id="me-claim">Claim your report</h2>
            {s.linked ? (
              <>
                <p>
                  Claiming keeps the public report of the account you signed in with, here, under your account. Only that account can be claimed; it
                  stays private until you publish it.
                </p>
                <div className="lookup-actions">
                  <Button loading={busy} disabled={busy} onClick={() => void act(() => meApi.claim(), "Claimed. The report is private until you publish it.")}>
                    Claim my report
                  </Button>
                </div>
              </>
            ) : (
              <p>This account has no sign-in account of the lookup provider, so there is no report to claim.</p>
            )}
          </section>
          )
        ) : (
          <section className="stack me-section" aria-labelledby="me-reports">
            <h2 id="me-reports">Your report: {s.claim.login}</h2>
            {s.reports.length === 0 ? (
              <p>No year is stored yet.</p>
            ) : (
              <ul className="stack me-reports">
                {s.reports.map((r) => (
                  <li key={r.year} className="me-report" data-year={r.year} data-published={r.publication === null ? "false" : "true"}>
                    <h3>{r.year}</h3>
                    <p>
                      {r.source === "own_token" ? "Refreshed with your own sign-in" : "Copied from the public lookup"} on {dateText(r.fetchedAt)}.{" "}
                      {r.publication === null
                        ? "Private: only you can see it."
                        : s.lookupBlock === "other"
                          ? "Taken down by the administrator: the page is not shown while your account is removed from the public lookup."
                          : "Published: anyone with the link can see it."}
                    </p>
                    <p className="me-report-note">
                      {r.source === "own_token"
                        ? "This copy can count activity your public profile does not show, so it cannot be published."
                        : r.publication === null
                          ? "Refresh reads your year with your own sign-in. The refreshed copy stays private and cannot be published."
                          : "Refresh reads your year with your own sign-in and unpublishes this page: the refreshed copy cannot be published."}
                    </p>
                    {r.publication !== null && (
                      <p>
                        Page: <Link to={r.publication.path}>{`${window.location.origin}${r.publication.path}`}</Link>
                      </p>
                    )}
                    <div className="lookup-actions">
                      <Link className="btn secondary" to={`/me/report/${r.year}`}>
                        View
                      </Link>
                      {rowAction(r) === "generate" ? (
                        <Button variant="secondary" disabled={busy} onClick={() => void generate(r.year)}>
                          Generate again
                        </Button>
                      ) : (
                        <Button variant="secondary" disabled={busy} onClick={() => void act(() => meApi.refresh(r.year), `Refreshed ${r.year} with your own sign-in.`)}>
                          Refresh
                        </Button>
                      )}
                      {r.publication === null ? (
                        r.source === "lookup" && s.lookupBlock !== "other" ? (
                          <Button disabled={busy} onClick={() => void act(() => meApi.publish(r.year), `Published ${r.year}.`)}>
                            Publish
                          </Button>
                        ) : null
                      ) : (
                        <Button variant="secondary" disabled={busy} onClick={() => void act(() => meApi.unpublish(r.year), `Unpublished ${r.year}. The page is gone now.`)}>
                          Unpublish
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <div className="lookup-actions">
              <Button variant="quiet" disabled={busy} onClick={() => void act(() => meApi.unclaim(), "Unclaimed. Your stored copies and pages are removed.")}>
                Unclaim
              </Button>
            </div>
          </section>
        )}
        {s.linked && !ownLaneOnly && (
          <section className="stack me-section" aria-labelledby="me-lookup">
            <h2 id="me-lookup">Public lookup of your account</h2>
            {s.lookupBlock === null && (
              <>
                <p>Anyone can look up your public totals on this instance. You can remove your account from the public lookup.</p>
                <div className="lookup-actions">
                  <Button variant="secondary" disabled={busy} onClick={() => void act(() => meApi.lookupBlock(), "Your account is removed from the public lookup.")}>
                    Remove me from the public lookup
                  </Button>
                </div>
              </>
            )}
            {s.lookupBlock === "self" && (
              <>
                <p>You removed your account from the public lookup. This stays in place even if you delete your account here.</p>
                <div className="lookup-actions">
                  <Button variant="secondary" disabled={busy} onClick={() => void act(() => meApi.lookupUnblock(), "Your account is in the public lookup again.")}>
                    Allow the public lookup again
                  </Button>
                </div>
              </>
            )}
            {s.lookupBlock === "other" && <p>Your account is not available in the public lookup on this instance.</p>}
          </section>
        )}
      </>
    );
  }
  return (
    <div className="public-page lookup-page me-page">
      <MeHeader />
      <h1 className="public-name lookup-title">Your account</h1>
      {message !== null && (
        <Banner tone={message.tone} role={message.tone === "error" ? "alert" : "status"}>
          {message.text}
        </Banner>
      )}
      {body}
    </div>
  );
}

/**
 * P4: the year picker and the button that generates the user's report of an own-token-only lane (Bitbucket) in the
 * background. There is no lookup by username for such a lane: only the signed-in account's own report, read with its
 * own sign-in, and it stays private.
 */
function GenerateSection({ years, busy, onGenerate }: { years: { min: number; max: number }; busy: boolean; onGenerate: (year: number) => void }) {
  const [year, setYear] = useState(years.max);
  const selectId = useId();
  const options: number[] = [];
  for (let y = years.max; y >= years.min; y--) options.push(y);
  return (
    <section className="stack me-section" aria-labelledby="me-generate" data-me-generate="">
      <h2 id="me-generate">Generate your report</h2>
      <p>
        Your report is counted from the repositories your own sign-in can read, in the background. It can count activity your public profile does not
        show, so it stays private to you and cannot be published. Only your own account can be read: there is no lookup by username.
      </p>
      <div className="lookup-actions">
        <label htmlFor={selectId}>Year</label>
        <select id={selectId} value={year} disabled={busy} onChange={(e) => setYear(Number(e.target.value))}>
          {options.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        <Button loading={busy} disabled={busy} onClick={() => onGenerate(year)}>
          Generate report
        </Button>
      </div>
    </section>
  );
}

/** /me/report/:year: the own claimed report, private unless published. */
export function MeReportPage() {
  const { year = "" } = useParams();
  const [state, reload] = useLoad<ClaimedReport>(() => meApi.report(Number(year)), [year]);
  if (state.status === "signed_out") return <Navigate to="/login" replace />;
  if (state.status === "ok") return <LookupReport report={state.value.report} stale={false} ownToken={state.value.source === "own_token"} />;
  return (
    <div className="public-page lookup-page me-page">
      <MeHeader />
      <h1 className="public-name lookup-title">Your report</h1>
      {state.status === "loading" ? (
        <LoadingState />
      ) : (
        <ErrorState title="This report could not load" retry={reload}>
          <p>{state.message}</p>
        </ErrorState>
      )}
    </div>
  );
}

/** /u/:slug: a report its owner published. No session; one answer for every slug that is not live. */
export function UserPage() {
  const { slug = "" } = useParams();
  const [answer, setAnswer] = useState<UserPageAnswer | null>(null);
  useEffect(() => {
    let live = true;
    setAnswer(null);
    void fetchUserPage(slug).then((a) => live && setAnswer(a));
    return () => {
      live = false;
    };
  }, [slug]);
  if (answer?.kind === "ok") {
    const { login } = answer.report.account;
    const period = answer.report.period.complete ? String(answer.report.year) : `${answer.report.year} so far`;
    const alt = embedAlt(`@${login}`, period);
    const cardPath = `/embed/u/${encodeURIComponent(slug)}/card`;
    const origin = window.location.origin;
    return (
      <>
        <LookupReport report={answer.report} stale={false} />
        <section className="public-page lookup-page" data-user-card="">
          <InstrumentPanel title="Share card" meta="Landscape · Paper">
            <a className="public-card-link" href={`${cardPath}.png`} download={`developer-wrapped-${login}-${answer.report.year}.png`}>
              <span className="public-card-frame">
                <img src={`${cardPath}.svg`} alt={alt} loading="lazy" decoding="async" />
              </span>
              <span className="public-card-caption">
                <span>Public totals only</span>
                <span className="public-card-action">Download PNG</span>
              </span>
            </a>
          </InstrumentPanel>
          <InstrumentPanel title="Embed this card" meta="Landscape · Paper">
            <EmbedTabs targets={{ pageUrl: `${origin}/u/${encodeURIComponent(slug)}`, imageUrl: `${origin}${cardPath}.png`, alt }} label="Embed code" />
          </InstrumentPanel>
        </section>
      </>
    );
  }
  return (
    <div className="public-page lookup-page" data-user-page={answer?.kind ?? "loading"}>
      <h1 className="public-name lookup-title">Open Developer Wrapped</h1>
      {answer === null ? (
        <LoadingState />
      ) : answer.kind === "not_found" ? (
        <EmptyState title="This page is not published">
          <p>The link is wrong, or its owner unpublished it.</p>
        </EmptyState>
      ) : (
        <ErrorState title="This page could not load" retry={() => setAnswer(null)}>
          <p>Try again in a moment.</p>
        </ErrorState>
      )}
    </div>
  );
}

/** /me/settings: what is stored, export, sign out elsewhere, delete (with a fresh sign-in when the session is old). */
export function MeSettingsPage() {
  const marker = readSignInMarker();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const reauthed = params.get("reauth") === "1";
  const phraseId = useId();
  const [busy, setBusy] = useState<null | "export" | "revoke" | "delete" | "reauth">(null);
  const [message, setMessage] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [needsReauth, setNeedsReauth] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [signedOut, setSignedOut] = useState(false);

  async function run(kind: "export" | "revoke" | "delete", fn: () => Promise<string | null>) {
    setBusy(kind);
    setMessage(null);
    try {
      const ok = await fn();
      if (ok !== null) setMessage({ tone: "info", text: ok });
    } catch (e) {
      if (e instanceof ApiError && e.code === "fresh_sign_in_required") setNeedsReauth(true);
      else if (e instanceof ApiError && e.status === 401) setSignedOut(true);
      setMessage({ tone: "error", text: meErrorText(e) });
    } finally {
      setBusy(null);
    }
  }

  if (signedOut) return <Navigate to="/login" replace />;
  return (
    <div className="public-page lookup-page me-page">
      <MeHeader />
      <h1 className="public-name lookup-title">Account settings</h1>
      {reauthed && <Banner tone="info" role="status">You signed in again. Repeat the step you started; nothing ran on its own.</Banner>}
      {message !== null && (
        <Banner tone={message.tone} role={message.tone === "error" ? "alert" : "status"}>
          {message.text}
        </Banner>
      )}
      {needsReauth && marker.providers.length > 0 && (
        <div className="stack">
          {marker.providers.length > 1 && <p>Use the provider you signed in with; another one signs you in to a different account.</p>}
          <div className="lookup-actions">
            {marker.providers.map((provider) => (
              <Button
                key={provider.id}
                loading={busy === "reauth"}
                disabled={busy !== null}
                onClick={() => {
                  setBusy("reauth");
                  startSocialSignIn(provider.id, "/me/settings?reauth=1").catch((e: unknown) => {
                    setBusy(null);
                    setMessage({ tone: "error", text: meErrorText(e) });
                  });
                }}
              >
                Sign in again with {provider.name}
              </Button>
            ))}
          </div>
        </div>
      )}
      <section className="stack me-section" aria-labelledby="me-stored">
        <h2 id="me-stored">What this instance stores about you</h2>
        <ul>
          <li>Your account: a display name, the time it was created, and your sign-in sessions.</li>
          <li>Your sign-in with the provider: its account id and a read-only access token, sealed on the server. The token never reaches this page.</li>
          {marker.claims && <li>If you claimed your report: the claim, one stored copy of your report per year (from the public lookup, or read with your own sign-in when you refreshed it), and the address of each page you published.</li>}
          {marker.claims && <li>If you removed your account from the public lookup: that choice, kept by provider account id. It stays after you delete your account here.</li>}
        </ul>
        <p>The export below contains all of it except the token and the session secrets.</p>
        <p>If the operator turned the audit log on, it keeps a record of each action on your account (what, when, the outcome). Deleting your account keeps those records but replaces your account id in them with a placeholder.</p>
      </section>
      <section className="stack me-section" aria-labelledby="me-export">
        <h2 id="me-export">Export</h2>
        <div className="lookup-actions">
          <Button
            variant="secondary"
            loading={busy === "export"}
            disabled={busy !== null}
            onClick={() =>
              void run("export", async () => {
                const file = await meApi.exportAccount();
                downloadBlob(file.blob, file.filename);
                return "Export downloaded.";
              })
            }
          >
            Download my data (JSON)
          </Button>
        </div>
      </section>
      <section className="stack me-section" aria-labelledby="me-sessions">
        <h2 id="me-sessions">Other sessions</h2>
        <div className="lookup-actions">
          <Button
            variant="secondary"
            loading={busy === "revoke"}
            disabled={busy !== null}
            onClick={() => void run("revoke", async () => `Signed out ${(await meApi.revokeOtherSessions()).revoked} other session(s).`)}
          >
            Sign out everywhere else
          </Button>
        </div>
      </section>
      <section className="stack me-section" aria-labelledby="me-delete">
        <h2 id="me-delete">Delete account</h2>
        <p>
          Deleting removes your account, your sign-ins and sessions, your claim, its stored copies and every page you published. A removal from the
          public lookup that you chose stays in place.
        </p>
        <label htmlFor={phraseId}>Type {SELF_DELETE_PHRASE} to confirm</label>
        <input id={phraseId} className="input" autoComplete="off" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <div className="lookup-actions">
          <Button
            variant="danger"
            loading={busy === "delete"}
            disabled={busy !== null || phrase !== SELF_DELETE_PHRASE}
            onClick={() =>
              void run("delete", async () => {
                await meApi.deleteAccount(phrase);
                navigate("/login", { replace: true });
                return null;
              })
            }
          >
            Delete my account
          </Button>
        </div>
      </section>
    </div>
  );
}
