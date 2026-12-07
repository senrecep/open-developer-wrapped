import { useEffect, useId, useRef, useState } from "react";
import {
  api,
  errorMessage,
  replacePrompt,
  type AuthMethodView,
  type ConnectionView,
  type InstanceView,
  type ProviderView,
  type ReplacePrompt,
  type TokenConnectRequest,
  type TokenExtraField,
} from "../api-client";
import {
  authMethodPresentation,
  coverageScopeLabel,
  extraFieldPresentation,
  tokenExpiryNote,
  providerLabel,
  webFlowLabel,
  writeScopeAcknowledgement,
  writeScopeWarning,
  type MethodPresentation,
} from "../capability-presentation";
import { safeExternalUrl } from "../components/AppShell";
import type { Async } from "../components/useAsync";
import { ErrorText, onSubmit } from "../ui";
import { Dialog } from "../ui/primitives";
import { connectErrorMessage } from "./connect-error";
import { replacePromptName } from "./connection-labels";
import { DeviceFlow } from "./DeviceFlow";
import { extraFieldValue, tokenConnectBody, tokenExtraFields } from "./token-body";

type Connected = (connection: ConnectionView) => void;

/** Read-only methods first (server order kept within each group); write-capable "full coverage" methods last. */
export function orderMethods(methods: readonly AuthMethodView[]): { readOnly: AuthMethodView[]; readWrite: AuthMethodView[] } {
  return {
    readOnly: methods.filter((m) => m.access === "read_only"),
    readWrite: methods.filter((m) => m.access !== "read_only"),
  };
}

/**
 * The instances to offer for `provider`, primary first. An older server sends none: its single instance is the
 * provider's own method list.
 */
export function instancesOf(provider: ProviderView): InstanceView[] {
  const list = provider.instances ?? [];
  return list.length > 0 ? list : [{ baseUrl: "", label: "", primary: true, authMethods: provider.authMethods }];
}

export function AddConnectionPanel({ providers, onConnected }: { providers: Async<{ providers: ProviderView[] }>; onConnected: Connected }) {
  const selectId = useId();
  const [providerId, setProviderId] = useState("");
  const list = providers.status === "ok" ? providers.value.providers : [];
  const provider = list.find((p) => p.id === providerId) ?? list[0];

  return (
    <section className="instrument panel-section stack" aria-labelledby={`${selectId}-h`}>
      <h2 id={`${selectId}-h`}>Add connection</h2>
      {providers.status === "loading" && <p role="status">Loading code hosts...</p>}
      {providers.status === "error" && <ErrorText message={errorMessage(providers.error)} />}
      {providers.status === "ok" && list.length === 0 && <p className="muted">No code hosts are enabled on this server.</p>}
      {provider && (
        <>
          <div className="field">
            <label htmlFor={selectId}>Code host</label>
            <select id={selectId} value={provider.id} onChange={(e) => setProviderId(e.target.value)}>
              {list.map((p) => (
                <option key={p.id} value={p.id}>{providerLabel(p.id, p.displayName)}</option>
              ))}
            </select>
          </div>
          <InstancePicker key={provider.id} provider={provider} onConnected={onConnected} />
        </>
      )}
    </section>
  );
}

/** With several instances of the provider, which one to connect to; the methods below are that instance's. */
function InstancePicker({ provider, onConnected }: { provider: ProviderView; onConnected: Connected }) {
  const selectId = useId();
  const instances = instancesOf(provider);
  const [baseUrl, setBaseUrl] = useState("");
  const instance = instances.find((i) => i.baseUrl === baseUrl) ?? instances[0];
  if (instance === undefined) return null;
  return (
    <>
      {instances.length > 1 && (
        <div className="field">
          <label htmlFor={selectId}>Instance</label>
          <select id={selectId} value={instance.baseUrl} aria-describedby={`${selectId}-hint`} onChange={(e) => setBaseUrl(e.target.value)}>
            {instances.map((i) => (
              <option key={i.baseUrl} value={i.baseUrl}>{i.label}</option>
            ))}
          </select>
          <p id={`${selectId}-hint`} className="muted">
            This server connects to several {providerLabel(provider.id, provider.displayName)} instances. Browser sign-in, where this server offers it, works on {instances.find((i) => i.primary)?.label ?? instances[0]?.label}{" "}
            only; the other instances take a token.
          </p>
        </div>
      )}
      <MethodList key={instance.baseUrl} provider={provider} instance={instance} onConnected={onConnected} />
    </>
  );
}

function MethodList({ provider, instance, onConnected }: { provider: ProviderView; instance: InstanceView; onConnected: Connected }) {
  const { readOnly, readWrite } = orderMethods(instance.authMethods);
  return (
    <div className="stack">
      {readOnly.length === 0 && <p className="muted">No read-only sign-in method is available for this code host.</p>}
      {readOnly.map((m) => <MethodCard key={m.id} provider={provider} instance={instance} method={m} onConnected={onConnected} />)}
      {readWrite.length > 0 && (
        <details className="optin">
          <summary>Full coverage (opt-in, grants write access)</summary>
          <div className="stack">
            <p className="muted">
              Only choose this if the read-only methods above cannot reach repositories you need. The credential can write to your repositories,
              so the connection keeps a permanent warning until you disconnect it.
            </p>
            {readWrite.map((m) => <MethodCard key={m.id} provider={provider} instance={instance} method={m} onConnected={onConnected} />)}
          </div>
        </details>
      )}
    </div>
  );
}

function MethodCard({ provider, instance, method, onConnected }: { provider: ProviderView; instance: InstanceView; method: AuthMethodView; onConnected: Connected }) {
  const titleId = useId();
  const p = authMethodPresentation(provider.id, method.id, method);
  const name = providerLabel(provider.id, provider.displayName);
  return (
    <article className="method stack" data-method-id={method.id} aria-labelledby={titleId}>
      <div className="row">
        <h3 id={titleId}>{p.title}</h3>
        <span className="row-start">
          <span className={`badge ${method.access === "read_only" ? "ok" : "danger"}`}>{method.access === "read_only" ? "Read-only" : "Read and write"}</span>
        </span>
      </div>
      <p>{p.summary}</p>
      <p className="muted">Coverage: {coverageScopeLabel(method.coverage)}</p>
      {method.requiredScopes.length > 0 && (
        <p>
          Required permissions:{" "}
          {method.requiredScopes.map((s, i) => (
            <span key={s}>{i > 0 && ", "}<code>{s}</code></span>
          ))}
        </p>
      )}
      {!method.available ? (
        <p className="muted" role="note">Unavailable: {p.unavailableHint}</p>
      ) : method.kind === "token" ? (
        <TokenForm provider={provider} providerName={name} instance={instance} method={method} presentation={p} onConnected={onConnected} />
      ) : (
        <OAuthMethod provider={provider} providerName={name} method={method} onConnected={onConnected} />
      )}
    </article>
  );
}

function WriteAck({ providerId, checked, onChange }: { providerId: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="stack">
      <p className="banner warning" role="note">{writeScopeWarning(providerId)}</p>
      <label className="check">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {writeScopeAcknowledgement(providerId)}
      </label>
    </div>
  );
}

/**
 * Token entry. The input is uncontrolled and has no `name`: the token is never held in React state, never written to
 * the DOM `value` attribute, never put in a URL or web storage, and the field is emptied as soon as it is submitted.
 */
function TokenForm({ provider, providerName, instance, method, presentation, onConnected }: {
  provider: ProviderView;
  providerName: string;
  instance: InstanceView;
  method: AuthMethodView;
  presentation: MethodPresentation;
  onConnected: Connected;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [hasToken, setHasToken] = useState(false);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A 409 answer asks whether the token replaces an existing connection. The submitted body (token included) is held
  // only while that question is on screen, then dropped whatever the answer.
  const [prompt, setPrompt] = useState<ReplacePrompt | null>(null);
  const pendingRef = useRef<TokenConnectRequest | null>(null);
  const refocusRef = useRef(false);
  const needsAck = method.access !== "read_only";
  const createUrl = safeExternalUrl(method.createUrl);
  const fields = tokenExtraFields(method);
  const fieldText = (f: TokenExtraField) => extraFieldPresentation(provider.id, method.id, f);
  // Extra fields are plain account identifiers (not secrets), so they stay in state and survive a failed submit.
  const [extra, setExtra] = useState<Partial<Record<TokenExtraField, string>>>({});
  const extraValid = fields.every((f) => extraFieldValue(extra[f] ?? "", fieldText(f).inputType) !== null);
  const expiryNote = tokenExpiryNote(method.expiry);

  // Clear on unmount too (e.g. switching provider), so a typed token never lingers in a detached node.
  useEffect(() => {
    const input = inputRef.current;
    return () => {
      if (input) input.value = "";
      pendingRef.current = null;
    };
  }, []);

  async function send(body: TokenConnectRequest) {
    setBusy(true);
    setError(null);
    setPrompt(null);
    pendingRef.current = null;
    try {
      const res = await api.connectToken(body);
      setAck(false);
      onConnected(res.connection);
    } catch (e) {
      const ask = body.confirm === undefined ? replacePrompt(e) : null;
      if (ask !== null) {
        pendingRef.current = body;
        setPrompt(ask);
      } else {
        setError(connectErrorMessage(provider.id, e));
      }
    } finally {
      setBusy(false);
    }
  }

  function answer(confirm: "replace" | "add" | null) {
    const body = pendingRef.current;
    pendingRef.current = null;
    setPrompt(null);
    // Connect is disabled once the token field is emptied, so focus goes back to the token field, not the button.
    refocusRef.current = true;
    if (body !== null && confirm !== null) void send({ ...body, confirm });
  }

  // Runs after the dialog's own effect has closed it (child effects run first).
  useEffect(() => {
    if (prompt !== null || !refocusRef.current) return;
    refocusRef.current = false;
    inputRef.current?.focus();
  }, [prompt]);

  async function submit() {
    const input = inputRef.current;
    if (!input) return;
    const token = input.value.trim();
    input.value = "";
    setHasToken(false);
    if (token === "" || (needsAck && !ack)) return;
    // The primary instance is the default: only another instance is named in the body.
    const base = { provider: provider.id, authMethodId: method.id, token, ...(instance.primary ? {} : { instanceBaseUrl: instance.baseUrl }) };
    const body = tokenConnectBody(needsAck ? { ...base, acknowledgeWriteScope: true } : base, fields, extra, (f) => fieldText(f).inputType);
    if (body === null) {
      setError("Fill in every field above before connecting.");
      return;
    }
    await send(body);
  }

  return (
    <form className="stack" method="post" autoComplete="off" onSubmit={onSubmit(submit)}>
      {presentation.steps.length > 0 && (
        <ol className="steps">
          {presentation.steps.map((s) => <li key={s}>{s}</li>)}
        </ol>
      )}
      {createUrl && (
        <p>
          <a href={createUrl} target="_blank" rel="noopener noreferrer">Create a token on {providerName}</a>
        </p>
      )}
      {expiryNote && <p className="muted">{expiryNote}</p>}
      <div className="field">
        <label htmlFor={inputId}>{method.tokenLabel?.trim() || "Access token"}</label>
        <input
          id={inputId}
          ref={inputRef}
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          required
          onChange={(e) => setHasToken(e.target.value.trim() !== "")}
        />
      </div>
      {fields.map((f) => (
        <ExtraField key={f} id={`${inputId}-${f}`} text={fieldText(f)} value={extra[f] ?? ""} onChange={(v) => setExtra((prev) => ({ ...prev, [f]: v }))} />
      ))}
      {needsAck && <WriteAck providerId={provider.id} checked={ack} onChange={setAck} />}
      <ErrorText message={error} />
      <ReplaceQuestion prompt={prompt} busy={busy} onAnswer={answer} />
      <button type="submit" className="btn" disabled={busy || prompt !== null || !hasToken || !extraValid || (needsAck && !ack)}>{busy ? "Connecting..." : "Connect"}</button>
    </form>
  );
}

/**
 * The 409 question of a token connect, as a native modal dialog: the token belongs to an account that already has a
 * connection. Replacing keeps that connection (and its synced data) and swaps its token; for a fine-grained connection
 * from before resource owners were recorded, adding creates a new connection beside it instead. While it is open the
 * form behind it is inert, so the body that is resubmitted is the one on screen; Escape cancels.
 */
function ReplaceQuestion({ prompt, busy, onAnswer }: {
  prompt: ReplacePrompt | null;
  busy: boolean;
  onAnswer: (confirm: "replace" | "add" | null) => void;
}) {
  const legacy = prompt?.kind === "legacy_owner_choice";
  const name = prompt === null ? "" : replacePromptName(prompt);
  return (
    <Dialog
      open={prompt !== null}
      onClose={() => onAnswer(null)}
      title={legacy ? "Replace the token or add a connection?" : "Replace this connection's token?"}
      actions={
        <>
          <button type="button" className="btn" disabled={busy} onClick={() => onAnswer("replace")}>
            {legacy ? `Replace ${name}'s token` : "Replace token"}
          </button>
          {legacy && (
            <button type="button" className="btn" disabled={busy} onClick={() => onAnswer("add")}>Add as a new connection</button>
          )}
          <button type="button" className="btn secondary" disabled={busy} onClick={() => onAnswer(null)}>Cancel</button>
        </>
      }
    >
      {prompt !== null && (
        <p>
          {legacy
            ? `${name} is already connected with a fine-grained token that has no resource owner on record, so it may hold another owner's token. Replace that token with this one (its synced data stays with that connection), or add this token as a new connection to keep them apart?`
            : `This token replaces the credential of ${name}. Its synced data stays.`}
        </p>
      )}
    </Dialog>
  );
}

function ExtraField({ id, text, value, onChange }: {
  id: string;
  text: { label: string; hint: string; inputType: "email" | "text" };
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{text.label}</label>
      <input
        id={id}
        type={text.inputType}
        value={value}
        maxLength={254}
        required
        autoComplete={text.inputType === "email" ? "email" : "username"}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.value)}
      />
      <p id={`${id}-hint`} className="muted">{text.hint}</p>
    </div>
  );
}

function OAuthMethod({ provider, providerName, method, onConnected }: {
  provider: ProviderView;
  providerName: string;
  method: AuthMethodView;
  onConnected: Connected;
}) {
  const [ack, setAck] = useState(false);
  const needsAck = method.access !== "read_only";
  const flows = method.flows ?? [];
  const blocked = needsAck && !ack;
  return (
    <div className="stack">
      {needsAck && <WriteAck providerId={provider.id} checked={ack} onChange={setAck} />}
      {flows.includes("web") && (
        <p>
          {blocked ? (
            <button type="button" className="btn" disabled>{webFlowLabel(provider.id)}</button>
          ) : (
            <a className="btn" href={api.oauthStartUrl(provider.id, method.id)}>{webFlowLabel(provider.id)}</a>
          )}
        </p>
      )}
      {flows.includes("device") && (
        <DeviceFlow provider={provider} providerName={providerName} method={method} disabled={blocked} onConnected={onConnected} />
      )}
      {flows.length === 0 && <p className="muted">This method has no sign-in flow this browser can use.</p>}
    </div>
  );
}
