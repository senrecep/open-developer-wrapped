import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { DEFAULT_SHARE_OPTIONS, type ShareOptions, type ShareResponse, type ShareSize } from "@odw/reports/share";
import { api, ApiError, errorMessage, type Me } from "../api-client";
import { normalizeReveal, shareQueryString } from "../api-client/share-query";
import { providerLabel } from "../capability-presentation";
import { AppHeader, isUnauthorized, SessionGate } from "../components/AppShell";
import { ErrorText } from "../ui";
import { layoutShareCard } from "./card-layout";
import { buildStaticSharePage, downloadBlob, htmlFilename, pngFilename, svgToPngBlob } from "./export";
import { ShareCard } from "./ShareCard";
import { cardToSvg } from "./svg";
import { checklistItems } from "./texts";
import "./share.css";

// /wrapped/:reportId/share: the share composer (report §11.5). The card is built on the server from the stored Wrapped
// with the chosen options; private repository names reach the card only when the owner ticks them here. The preview
// is the exported image: the same nodes feed the on-screen SVG, the PNG and the static page.

const SIZE_CHOICES: { size: ShareSize; label: string }[] = [
  { size: "story", label: "Story 1080×1920" },
  { size: "landscape", label: "Landscape 1200×630" },
  { size: "square", label: "Square 1080×1080" },
];

const ACTIVITY_CHOICES: { value: ShareOptions["activity"]; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "show", label: "Show" },
  { value: "hide", label: "Hide" },
];

export function ShareScreen() {
  const { reportId = "" } = useParams();
  return <SessionGate>{(me) => <ShareComposer key={reportId} me={me} reportId={reportId} />}</SessionGate>;
}

type Load = { status: "loading" } | { status: "ok" } | { status: "error"; error: unknown };

function ShareComposer({ me, reportId }: { me: Me; reportId: string }) {
  const ids = { size: useId(), activity: useId(), checklist: useId(), title: useId() };
  const [options, setOptions] = useState<ShareOptions>(DEFAULT_SHARE_OPTIONS);
  const [size, setSize] = useState<ShareSize>("story");
  const [data, setData] = useState<ShareResponse | null>(null);
  // The composer list (private repository names) of the last good answer, so the controls stay while a request runs.
  const [composer, setComposer] = useState<ShareResponse["composer"] | null>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);
  const query = shareQueryString(options);

  // Latest wins: a slower answer to an older option set never replaces a newer one. The previous preview stays on
  // screen while the next one loads (export is disabled meanwhile); a failed request clears it.
  useEffect(() => {
    const mine = ++seq.current;
    setLoad({ status: "loading" });
    api.getShare(reportId, options).then(
      (res) => {
        if (mine !== seq.current) return;
        setData(res);
        setComposer(res.composer);
        setLoad({ status: "ok" });
      },
      (error: unknown) => {
        if (mine !== seq.current) return;
        setData(null);
        setLoad({ status: "error", error });
      },
    );
    // `query` is the normalized form of `options`: the same option set never fetches twice, and a size change
    // (not part of the query) only lays the card out again.
  }, [reportId, query]);

  const vm = data?.share ?? null;
  const nodes = useMemo(() => (vm ? layoutShareCard(vm, size, (k) => providerLabel(k)) : null), [vm, size]);

  if (load.status === "error" && isUnauthorized(load.error)) return <Navigate to="/login" replace />;

  const set = <K extends keyof ShareOptions>(key: K, value: ShareOptions[K]) => {
    setExportError(null);
    setOptions((o) => ({ ...o, [key]: value }));
  };
  const toggleReveal = (ordinal: number, on: boolean) => {
    setExportError(null);
    setOptions((o) => ({ ...o, revealPrivateOrdinals: normalizeReveal(on ? [...o.revealPrivateOrdinals, ordinal] : o.revealPrivateOrdinals.filter((n) => n !== ordinal)) }));
  };

  const ready = load.status === "ok" && vm !== null && nodes !== null && !exporting;

  async function downloadPng() {
    if (!vm || !nodes) return;
    setExporting(true);
    setExportError(null);
    try {
      const blob = await svgToPngBlob(cardToSvg(nodes, size), size);
      downloadBlob(blob, pngFilename(vm, size));
    } catch {
      setExportError("The image could not be created in this browser. Try the static share page or Print instead.");
    } finally {
      setExporting(false);
    }
  }

  function exportPage() {
    if (!vm || !nodes) return;
    setExportError(null);
    const html = buildStaticSharePage(vm, cardToSvg(nodes, size));
    downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), htmlFilename(vm));
  }

  const backTo = `/wrapped/${encodeURIComponent(reportId)}`;
  const privateRepos = composer?.privateRepos ?? [];

  return (
    <>
      <AppHeader me={me} />
      <section className="card stack share-root" aria-labelledby={ids.title} data-share-root="">
        <div className="row share-controls">
          <h1 id={ids.title}>Share this Wrapped</h1>
          <Link className="tap" to={backTo}>Back to this Wrapped</Link>
        </div>
        <p className="muted share-controls">
          Choose what the image shows. Private repository names stay hidden unless you tick them below. The image is made
          on this device and nothing is uploaded.
        </p>
        <p role="status" className="share-controls share-status">
          {load.status === "loading" ? (data ? "Updating the preview..." : "Loading...") : ""}
        </p>
        {load.status === "error" && <ShareProblem error={load.error} backTo={backTo} />}
        <div className="share-layout">
          <form className="stack share-controls" aria-label="Share options" onSubmit={(e) => e.preventDefault()}>
            <fieldset className="stack">
              <legend id={ids.size}>Image size</legend>
              {SIZE_CHOICES.map((c) => (
                <label key={c.size} className="check">
                  <input type="radio" name="share-size" value={c.size} checked={size === c.size} onChange={() => setSize(c.size)} />
                  <span>{c.label}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className="stack">
              <legend>What to show</legend>
              <label className="check">
                <input type="checkbox" checked={options.hidePublicNames} onChange={(e) => set("hidePublicNames", e.target.checked)} />
                <span>Hide public repository names</span>
              </label>
              {privateRepos.length > 0 && (
                <label className="check">
                  <input type="checkbox" checked={options.revealPrivateOrgs} onChange={(e) => set("revealPrivateOrgs", e.target.checked)} />
                  <span>Show organisation of private repositories</span>
                </label>
              )}
              <label className="check">
                <input type="checkbox" checked={options.roundCounts} onChange={(e) => set("roundCounts", e.target.checked)} />
                <span>Round counts</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={options.initials} onChange={(e) => set("initials", e.target.checked)} />
                <span>Use initials instead of name</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={options.hideProviders} onChange={(e) => set("hideProviders", e.target.checked)} />
                <span>Hide provider split</span>
              </label>
            </fieldset>
            <fieldset className="stack" aria-describedby={composer?.hasPrivateActivity ? ids.activity : undefined}>
              <legend>Activity pattern</legend>
              {ACTIVITY_CHOICES.map((c) => (
                <label key={c.value} className="check">
                  <input type="radio" name="share-activity" value={c.value} checked={options.activity === c.value} onChange={() => set("activity", c.value)} />
                  <span>{c.label}</span>
                </label>
              ))}
              {composer?.hasPrivateActivity && (
                <p id={ids.activity} className="muted">
                  Private repositories contributed to your activity pattern, so Auto leaves it out. Show puts it on the
                  image anyway.
                </p>
              )}
            </fieldset>
            {privateRepos.length > 0 && (
              <fieldset className="stack" data-share-reveal="">
                <legend>Private repositories</legend>
                <p className="muted">Each one appears as "Private repo #n" unless you choose to show its name.</p>
                {privateRepos.map((r) => (
                  <label key={r.ordinal} className="check">
                    <input type="checkbox" checked={options.revealPrivateOrdinals.includes(r.ordinal)} onChange={(e) => toggleReveal(r.ordinal, e.target.checked)} />
                    <span>{`Show name of Private repo #${r.ordinal} (${r.fullName})`}</span>
                  </label>
                ))}
              </fieldset>
            )}
          </form>
          <div className="stack share-output">
            <div className="share-preview" data-share-preview="" aria-busy={load.status === "loading"}>
              {nodes ? <ShareCard nodes={nodes} size={size} /> : load.status === "loading" ? null : <p className="muted share-controls">No preview.</p>}
            </div>
            <div className="row-start share-controls share-actions">
              <button type="button" className="btn" disabled={!ready} onClick={() => void downloadPng()}>
                {exporting ? "Creating image..." : "Download PNG"}
              </button>
              <button type="button" className="btn secondary" disabled={!ready} onClick={exportPage}>Export static share page</button>
              <button type="button" className="btn secondary" disabled={!ready} onClick={() => window.print()}>Print / Save as PDF</button>
            </div>
            <ErrorText message={exportError} />
            {vm && (
              <section className="stack share-controls share-checklist" aria-labelledby={ids.checklist} data-share-checklist="">
                <h2 id={ids.checklist}>What's in this image</h2>
                <ul>
                  {checklistItems(vm).map((line) => <li key={line}>{line}</li>)}
                </ul>
              </section>
            )}
          </div>
        </div>
      </section>
    </>
  );
}

function ShareProblem({ error, backTo }: { error: unknown; backTo: string }) {
  const code = error instanceof ApiError ? error.code : null;
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div role="alert" className="stack share-problem">
        <p className="error">This Wrapped was not found. It may have been deleted.</p>
        <p><Link className="tap" to="/wrapped">Back to Wrapped</Link></p>
      </div>
    );
  }
  if (code === "snapshot_stale" || code === "snapshot_unreadable") {
    return (
      <div role="alert" className="stack share-problem" data-share-stale="">
        <p className="error">{errorMessage(error)}</p>
        <p><Link className="tap" to="/wrapped">Create a fresh Wrapped</Link></p>
      </div>
    );
  }
  return (
    <div role="alert" className="stack share-problem">
      <p className="error">{errorMessage(error)}</p>
      <p><Link className="tap" to={backTo}>Back to this Wrapped</Link></p>
    </div>
  );
}
