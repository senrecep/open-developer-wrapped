import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import {
  cardAccessibleLabel,
  CARD_THEMES,
  DEFAULT_CARD_THEME,
  DEFAULT_SHARE_OPTIONS,
  renderShareCardSvg,
  SHARE_SIZES,
  shareChecklist,
  sharePeriodText,
  type CardTheme,
  type ShareOptions,
  type ShareResponse,
  type ShareSize,
  type ShareViewModel,
} from "@odw/reports/share";
import { track } from "../analytics";
import { api, ApiError, errorMessage } from "../api-client";
import { attachmentFilename } from "../api-client/download";
import { cardPngUrl, normalizeReveal, shareQueryString } from "../api-client/share-query";
import { providerLabel } from "../capability-presentation";
import { isUnauthorized } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { PublishControl } from "../public/PublishControl";
import { Banner, Button, ErrorState, LoadingState, Skeleton, Tabs } from "../ui/primitives";
import { buildStaticSharePage, downloadBlob, embedCardFonts, htmlFilename, pngBlobToDataUri, pngFilename, svgDataUri, svgFilename } from "./export";
import "./share.css";

// /wrapped/:reportId/share: the share composer (report §11.5). The share view is built on the server from the stored
// Wrapped with the chosen options; private repository names reach the card only when the owner ticks them here. The
// preview is the card SVG; the PNG is rendered by the server from the same view and options; the SVG and static page
// downloads are made on this device. Nothing is published unless the owner uses the public link control.

const SIZE_TABS: { size: ShareSize; label: string }[] = [
  { size: "story", label: "Story" },
  { size: "square", label: "Square" },
  { size: "landscape", label: "Wide" },
];

const THEME_LABELS: Record<CardTheme, string> = { paper: "Paper", night: "Night", survey: "Survey" };

const ACTIVITY_CHOICES: { value: ShareOptions["activity"]; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "show", label: "Show" },
  { value: "hide", label: "Hide" },
];

const isShareSize = (v: string): v is ShareSize => Object.hasOwn(SHARE_SIZES, v);

export function ShareScreen() {
  const { reportId = "" } = useParams();
  return <ShareComposer key={reportId} reportId={reportId} />;
}

type Load = { status: "loading" } | { status: "ok" } | { status: "error"; error: unknown };
type Busy = null | "png" | "html";

function ShareComposer({ reportId }: { reportId: string }) {
  const ids = { activity: useId(), checklist: useId(), theme: useId(), dims: useId() };
  const [options, setOptions] = useState<ShareOptions>(DEFAULT_SHARE_OPTIONS);
  const [size, setSize] = useState<ShareSize>("story");
  const [theme, setTheme] = useState<CardTheme>(DEFAULT_CARD_THEME);
  const [data, setData] = useState<ShareResponse | null>(null);
  // The composer list (private repository names) of the last good answer, so the controls stay while a request runs.
  const [composer, setComposer] = useState<ShareResponse["composer"] | null>(null);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [exportError, setExportError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [retry, setRetry] = useState(0);
  const seq = useRef(0);
  const query = shareQueryString(options);

  // Latest wins: a slower answer to an older option set never replaces a newer one. The previous preview stays on
  // screen while the next one loads (downloads are disabled meanwhile); a failed request clears it.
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
    // `query` is the normalized form of `options`: the same option set never fetches twice, and a size or theme
    // change (not part of the query) only draws the card again.
  }, [reportId, query, retry]);

  const vm = data?.share ?? null;
  // One generation time per loaded view, so switching size or theme does not change the footer date under the owner.
  const generatedAt = useMemo(() => new Date().toISOString(), [vm]);
  // The card's faces load once, on demand; until then the preview stays busy. A failed load draws with fallbacks.
  const [fontCss, setFontCss] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    import("./card-fonts").then(
      (m) => live && setFontCss(m.CARD_FONT_CSS),
      () => live && setFontCss(""),
    );
    return () => {
      live = false;
    };
  }, []);
  const svg = useMemo(
    () =>
      vm && fontCss !== null ? embedCardFonts(renderShareCardSvg(vm, { size, theme, providerLabel: (k) => providerLabel(k), generatedAt }), fontCss) : null,
    [vm, size, theme, generatedAt, fontCss],
  );

  if (load.status === "error" && isUnauthorized(load.error)) return <Navigate to="/login" replace />;

  const set = <K extends keyof ShareOptions>(key: K, value: ShareOptions[K]) => {
    setExportError(null);
    setOptions((o) => ({ ...o, [key]: value }));
  };
  const toggleReveal = (ordinal: number, on: boolean) => {
    setExportError(null);
    setOptions((o) => ({ ...o, revealPrivateOrdinals: normalizeReveal(on ? [...o.revealPrivateOrdinals, ordinal] : o.revealPrivateOrdinals.filter((n) => n !== ordinal)) }));
  };

  const ready = load.status === "ok" && vm !== null && svg !== null;

  /** The server's PNG of the current card, with the file name it offers (or ours when it offers none). */
  async function fetchPng(view: ShareViewModel): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch(cardPngUrl(reportId, options, size, theme), { credentials: "same-origin" });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => ({}));
      const code = typeof body === "object" && body !== null && "error" in body ? String((body as { error: unknown }).error) : "request_failed";
      throw new ApiError(res.status, code);
    }
    const blob = await res.blob();
    if (blob.type !== "" && blob.type !== "image/png") throw new ApiError(500, "request_failed");
    return { blob, filename: attachmentFilename(res.headers.get("content-disposition"), pngFilename(view, size)) };
  }

  async function run(kind: Exclude<Busy, null>, task: (view: ShareViewModel) => Promise<void>) {
    if (!vm || busy) return;
    track("share_click");
    setBusy(kind);
    setExportError(null);
    try {
      await task(vm);
    } catch (e) {
      setExportError(`The image could not be downloaded. ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  }

  const downloadPng = () =>
    run("png", async (view) => {
      const png = await fetchPng(view);
      downloadBlob(png.blob, png.filename);
    });

  const downloadHtml = () =>
    run("html", async (view) => {
      const png = await fetchPng(view);
      const html = buildStaticSharePage(view, await pngBlobToDataUri(png.blob), size);
      downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), htmlFilename(view));
    });

  function downloadSvg() {
    if (!vm || !svg) return;
    track("share_click");
    setExportError(null);
    downloadBlob(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), svgFilename(vm, size));
  }

  const backTo = `/wrapped/${encodeURIComponent(reportId)}`;
  const privateRepos = composer?.privateRepos ?? [];
  const period = vm ? sharePeriodText(vm.period) : null;
  const { width, height } = SHARE_SIZES[size];
  const firstLoad = load.status === "loading" && data === null;

  const preview = (
    <figure className="share-figure">
      <div className={`share-preview share-preview-${size}`} data-share-preview="" aria-busy={load.status === "loading" || fontCss === null}>
        {svg && vm ? (
          <img
            className="share-card"
            src={svgDataUri(svg)}
            alt={cardAccessibleLabel(vm)}
            width={width}
            height={height}
            data-share-card={size}
            data-share-theme={theme}
            aria-describedby={ids.dims}
          />
        ) : firstLoad ? (
          <Skeleton lines={6} />
        ) : (
          <p className="muted share-controls">No preview.</p>
        )}
      </div>
      <figcaption id={ids.dims} className="share-dims muted num share-controls">{`${width} × ${height} px`}</figcaption>
    </figure>
  );

  return (
    <div className="share-root stack" data-share-root="">
      <div className="share-controls">
        <PageHeader
          title={period ? `Share ${period}` : "Share Wrapped"}
          meta={<Link className="tap" to={backTo}>Back to this Wrapped</Link>}
        />
      </div>
      <p className="muted share-controls share-intro">
        Choose what the image shows. Private repository names stay hidden unless you tick them below. Nothing is
        published unless you create a public link.
      </p>
      <div role="status" className="share-controls share-status">
        {load.status === "loading" && !firstLoad ? "Updating the preview..." : ""}
      </div>
      {firstLoad && <LoadingState label="Loading the share card..." />}
      {load.status === "error" && <ShareProblem error={load.error} backTo={backTo} onRetry={() => setRetry((n) => n + 1)} />}
      {vm?.quiet && (
        <div className="share-controls">
          <Banner tone="info" title="A quiet period">
            <p>There was little activity in this period, so the card says so instead of showing empty figures.</p>
          </Banner>
        </div>
      )}
      <div className="share-layout">
        <form className="stack share-controls share-options" aria-label="Share options" onSubmit={(e) => e.preventDefault()}>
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
          <div className="share-controls share-picker">
            <fieldset className="share-themes" aria-describedby={ids.theme}>
              <legend>Card theme</legend>
              <div className="row-start">
                {CARD_THEMES.map((t) => (
                  <label key={t} className="check share-theme">
                    <input type="radio" name="share-theme" value={t} checked={theme === t} onChange={() => setTheme(t)} />
                    <span className={`share-swatch share-swatch-${t}`} aria-hidden="true" />
                    <span>{THEME_LABELS[t]}</span>
                  </label>
                ))}
              </div>
              <p id={ids.theme} className="muted share-hint">The theme changes the image only, not this page.</p>
            </fieldset>
          </div>
          <Tabs
            label="Image size"
            value={size}
            onValueChange={(v) => {
              if (isShareSize(v)) setSize(v);
            }}
            tabs={SIZE_TABS.map((t) => ({ value: t.size, label: t.label, content: t.size === size ? preview : null }))}
          />
          <div className="row-start share-controls share-actions">
            <Button disabled={!ready || busy !== null} loading={busy === "png"} onClick={() => void downloadPng()}>
              Download PNG
            </Button>
            <Button variant="secondary" disabled={!ready || busy !== null} onClick={downloadSvg}>
              Download SVG
            </Button>
            <Button variant="secondary" disabled={!ready || busy !== null} loading={busy === "html"} onClick={() => void downloadHtml()}>
              Download HTML
            </Button>
            <Button variant="quiet" disabled={!ready} onClick={() => window.print()}>
              Print / Save as PDF
            </Button>
          </div>
          <p className="muted share-controls share-hint">
            The PNG is drawn by this server from the options above. The SVG and the HTML page are saved from this
            browser; the HTML page holds the PNG and a list of the figures, and loads nothing.
          </p>
          {exportError && (
            <div className="share-controls">
              <Banner tone="error">
                <p>{exportError}</p>
              </Banner>
            </div>
          )}
          {vm && (
            <section className="stack share-controls share-checklist" aria-labelledby={ids.checklist} data-share-checklist="">
              <h2 id={ids.checklist}>What's in this image</h2>
              <ul>
                {shareChecklist(vm).map((line) => <li key={line}>{line}</li>)}
              </ul>
            </section>
          )}
          <div className="share-controls share-publish" data-share-publish="">
            <PublishControl reportId={reportId} options={options} />
          </div>
        </div>
      </div>
    </div>
  );
}

function ShareProblem({ error, backTo, onRetry }: { error: unknown; backTo: string; onRetry: () => void }) {
  const code = error instanceof ApiError ? error.code : null;
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div className="share-problem">
        <ErrorState title="This Wrapped was not found. It may have been deleted.">
          <p><Link className="tap" to="/wrapped">Back to Wrapped</Link></p>
        </ErrorState>
      </div>
    );
  }
  if (code === "snapshot_stale" || code === "snapshot_unreadable") {
    return (
      <div className="share-problem" data-share-stale="">
        <ErrorState title={errorMessage(error)}>
          <p><Link className="tap" to="/wrapped">Create a fresh Wrapped</Link></p>
        </ErrorState>
      </div>
    );
  }
  return (
    <div className="share-problem">
      <ErrorState title={errorMessage(error)} retry={onRetry}>
        <p><Link className="tap" to={backTo}>Back to this Wrapped</Link></p>
      </ErrorState>
    </div>
  );
}
