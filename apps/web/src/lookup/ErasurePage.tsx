// /privacy/erasure (only with the public lookup on): how a person takes their account out of this instance. Self
// service through sign-in when sign-in is on, otherwise (and always as well) the operator's contact from
// ODW_OPERATOR_CONTACT, or a neutral text when the operator set none. Static: no request, no analytics event.
import { Link } from "react-router";
import { readSignInMarker } from "../me/model";
import { LookupHeader } from "./LookupScreens";
import { readLookupPrivacy } from "./model";

const PRIVACY = readLookupPrivacy();
const SIGN_IN = readSignInMarker();

export function ErasurePage() {
  const contact = PRIVACY.operatorContact;
  return (
    <div className="public-page lookup-page" data-lookup-state="erasure">
      <LookupHeader />
      <section className="public-hero">
        <h1 className="public-name">Remove your data</h1>
        <p>
          This instance shows a yearly summary of a developer's public activity to anyone who looks up their username, and keeps a copy for a
          limited time. You can take your account out of it.
        </p>
      </section>
      {SIGN_IN.enabled && (
        <section className="stack me-section" aria-labelledby="erasure-self">
          <h2 id="erasure-self">Do it yourself</h2>
          <p>
            Sign in with the account you want to remove, then open <Link to="/me">your account</Link> and choose <strong>Remove me from the public lookup</strong>.
            Lookups of your account then answer "not found", and the copies stored here are deleted. The removal stays in place, also if you later
            delete your account.
          </p>
          <p>
            To delete everything this instance keeps about your sign-in (your account, sessions, claim, generated reports and published pages), open
            the settings of your account and choose <strong>Delete my account</strong>.
          </p>
        </section>
      )}
      <section className="stack me-section" aria-labelledby="erasure-operator">
        <h2 id="erasure-operator">Ask the operator</h2>
        {contact !== null ? (
          <p>
            {SIGN_IN.enabled ? "If you cannot sign in, or want" : "To have"} your account removed by the operator of this instance, write to{" "}
            <a href={contact.href} rel="noopener noreferrer" data-erasure-contact={contact.kind}>
              {contact.value}
            </a>
            . Name the provider and the username or profile link of the account. The operator may ask you to show that the account is yours.
          </p>
        ) : (
          <p data-erasure-contact="none">
            {SIGN_IN.enabled ? "If you cannot sign in, contact" : "Contact"} the operator of this instance through the channel where you found it, and name the
            provider and the username or profile link of the account. This instance has not published a contact address.
          </p>
        )}
      </section>
      <section className="stack me-section" aria-labelledby="erasure-limits">
        <h2 id="erasure-limits">What stays</h2>
        <ul>
          <li>The account id stays on the block list, so the account is not read again.</li>
          <li>A cache in front of this instance may serve a copy for up to 10 minutes.</li>
          <li>Security records and backups are kept for a limited time and then deleted.</li>
        </ul>
        {PRIVACY.privacyUrl !== null && (
          <p>
            Details are in the <a href={PRIVACY.privacyUrl} rel="noopener noreferrer">privacy policy</a>.
          </p>
        )}
      </section>
      <footer className="public-footer">
        <p>
          <Link to="/lookup">Back to the lookup</Link>
        </p>
      </footer>
    </div>
  );
}
