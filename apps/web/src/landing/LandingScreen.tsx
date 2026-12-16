// `/` for a signed-out visitor of a hosted instance (ODW_PUBLIC_LOOKUP=on): a reading slip whose first line is the
// lookup. Self-hosted instances (no lookup marker) never render it; `/` stays the owner's dashboard behind /login.
import { type FormEvent, useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { track } from "../analytics";
import { lookupProviderIds, lookupProviderRules, providerLabel } from "../capability-presentation";
import { ThemeMenu } from "../components/shell/ThemeMenu";
import { canonicalLookupLogin, lookupReportPath, readLookupPrivacy, readLookupProviders } from "../lookup/model";
import { readSignInMarker } from "../me/model";
import { Button } from "../ui/primitives";
import { SAMPLE_DAYS, SAMPLE_WEEKS, sampleYear } from "./sample";
import "../public/public.css";
import "./landing.css";

const CELL = 11;
const STEP = 14;

/** The synthetic year, drawn once; it fills week by week on load (CSS only, still when motion is reduced). */
function SampleStrip() {
  const { levels, record } = useMemo(() => sampleYear(), []);
  return (
    <figure className="landing-sample">
      <svg
        className="landing-strip"
        viewBox={`0 0 ${SAMPLE_WEEKS * STEP - (STEP - CELL)} ${SAMPLE_DAYS * STEP - (STEP - CELL)}`}
        role="img"
        aria-label="Sample contribution calendar for a generated year, not a real account"
      >
        {levels.map((week, w) =>
          week.map((level, d) => (
            <rect
              key={`${w}-${d}`}
              x={w * STEP}
              y={d * STEP}
              width={CELL}
              height={CELL}
              className={w === record.week && d === record.day ? "landing-cell is-record" : `landing-cell l${level}`}
            />
          )),
        )}
      </svg>
      <figcaption className="landing-sample-caption">
        <span className="landing-sample-tag">Sample</span>
        <span>A generated year, not a real account. The red day is its busiest.</span>
      </figcaption>
    </figure>
  );
}

function LookupLine() {
  const providers = useMemo(() => lookupProviderIds(readLookupProviders()), []);
  const [provider, setProvider] = useState(providers[0] ?? "");
  const [login, setLogin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rules = lookupProviderRules(provider);
  const navigate = useNavigate();
  const providerId = useId();
  const loginId = useId();
  const errorId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const canonical = canonicalLookupLogin(login, rules?.isLogin);
    if (canonical === null) {
      setError(`Enter a username: ${rules?.loginHint ?? "letters, digits and single hyphens, up to 39 characters"}.`);
      return;
    }
    setError(null);
    track("lookup_submit");
    // The report page runs the bot check itself when the instance uses one.
    navigate(lookupReportPath(provider, canonical, new Date().getUTCFullYear()));
  };

  return (
    <form className="landing-line" onSubmit={submit} noValidate aria-describedby={error !== null ? errorId : undefined}>
      {providers.length > 1 && (
        <div className="landing-line-field landing-line-host">
          <label htmlFor={providerId}>Code host</label>
          <select
            id={providerId}
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
              setError(null);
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
      <div className="landing-line-field landing-line-login">
        <label htmlFor={loginId}>{providerLabel(provider)} username</label>
        <input
          id={loginId}
          name="login"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={40}
          placeholder="octocat"
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          aria-invalid={error !== null}
          {...(error !== null ? { "aria-errormessage": errorId } : {})}
        />
      </div>
      <Button type="submit" className="landing-line-go">
        Read the year
      </Button>
      {error !== null && (
        <p id={errorId} className="landing-line-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function LandingScreen() {
  const privacy = useMemo(() => readLookupPrivacy(), []);
  const signIn = useMemo(() => readSignInMarker(), []);

  useEffect(() => {
    document.title = "Open Developer Wrapped";
    track("landing_view");
  }, []);

  const hosts = signIn.providers.map((p) => p.name).join(" or ");

  return (
    <div className="landing" data-landing="">
      <header className="public-header">
        <Link to="/" className="wordmark-static landing-wordmark">
          <span className="wordmark-mark" aria-hidden="true">
            ODW
          </span>
          <span className="wordmark-name">Open Developer Wrapped</span>
        </Link>
        <div className="public-header-theme">
          <ThemeMenu side="bottom" triggerClassName="btn quiet" />
        </div>
      </header>

      <section className="landing-slip" aria-labelledby="landing-title">
        <div className="landing-slip-text">
          <h1 id="landing-title" className="landing-title">
            Read the public record of a developer's year.
          </h1>
          <p className="landing-lede">
            Enter a username. This instance reads what the code host already publishes for that account and writes it
            up as one year. Where it could read only part, it says so.
          </p>
          <LookupLine />
          <p className="landing-line-note">Public data only. No account needed.</p>
        </div>
        <SampleStrip />
      </section>

      <section className="landing-readings" aria-labelledby="landing-readings-title">
        <h2 id="landing-readings-title" className="landing-h2">
          What a lookup reads
        </h2>
        <dl className="landing-rows">
          <div className="landing-row">
            <dt>Reads</dt>
            <dd>The public totals and public events the code host publishes for the account: contributions, pull requests and repositories.</dd>
          </div>
          <div className="landing-row is-hatched">
            <dt>Does not read</dt>
            <dd>Code, commit messages, or anything inside a private repository. Private work shows only as a count, when the host publishes one.</dd>
          </div>
          <div className="landing-row is-partial">
            <dt>Partial</dt>
            <dd>A figure read only in part is marked partial and counts as a lower bound, never as the whole.</dd>
          </div>
          <div className="landing-row">
            <dt>Never</dt>
            <dd>Ranks, scores or compares people.</dd>
          </div>
          <div className="landing-row">
            <dt>Keeps</dt>
            <dd>
              A lookup of this year is kept up to 24 hours, one of a past year up to 30 days. <Link to="/privacy/erasure">Remove my data</Link>
            </dd>
          </div>
        </dl>
      </section>

      {signIn.enabled && (
        <section className="landing-own" aria-labelledby="landing-own-title">
          <h2 id="landing-own-title" className="landing-h2">
            Your own year
          </h2>
          <p className="landing-own-text">
            {signIn.claims
              ? `Sign in with ${hosts} to keep your report, refresh it with your own read-only sign-in, and choose whether to publish it.`
              : `Sign in with ${hosts} to see your own report, refreshed with your own read-only sign-in.`}
          </p>
          <Link to="/login" className="btn secondary">
            Sign in
          </Link>
        </section>
      )}

      <footer className="landing-footer">
        <ul className="landing-footer-links">
          {privacy.privacyUrl !== null && (
            <li>
              <a href={privacy.privacyUrl} rel="noopener">
                Privacy policy
              </a>
            </li>
          )}
          <li>
            <Link to="/privacy/erasure">Remove my data</Link>
          </li>
          {privacy.operatorContact !== null && (
            <li>
              <a href={privacy.operatorContact.href} rel="noopener">
                Contact
              </a>
            </li>
          )}
          <li>
            <Link to="/login">Owner sign-in</Link>
          </li>
        </ul>
      </footer>
    </div>
  );
}
