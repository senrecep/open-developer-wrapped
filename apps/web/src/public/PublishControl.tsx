import { useEffect, useRef, useState, type JSX } from "react";
import { type ShareOptions, shareChecklist } from "@odw/reports/share";
import { api, errorMessage } from "../api-client";
import { publicationApi, type PublicationView } from "../api-client/public";
import { shareQueryString } from "../api-client/share-query";
import { Banner, Button, CopyField, Dialog, ErrorState, InstrumentPanel, LoadingState } from "../ui/primitives";
import { EmbedTabs } from "./EmbedTabs";
import "./public.css";

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; publication: PublicationView | null };
type Checklist = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; lines: string[] };
type Confirm = null | "publish" | "update" | "revoke";

const EMBED_ALT = "Developer Wrapped card";

/**
 * Publish / revoke a public link for a report. On mount it only reads the current publication; the share projection
 * that lists what would become public is fetched when the confirm dialog opens.
 */
export function PublishControl({ reportId, options }: { reportId: string; options: ShareOptions }): JSX.Element | null {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [checklist, setChecklist] = useState<Checklist>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const publishRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    setLoad({ status: "loading" });
    publicationApi.get(reportId).then(
      (r) => live && setLoad({ status: "ready", publication: r.publication }),
      (e: unknown) => live && setLoad({ status: "error", message: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [reportId, attempt]);

  // What would become public: the same list as the composer's "What's in this image", for the options in force now.
  useEffect(() => {
    if (confirm !== "publish" && confirm !== "update") return;
    let live = true;
    setChecklist({ status: "loading" });
    api.getShare(reportId, options).then(
      (r) => live && setChecklist({ status: "ready", lines: shareChecklist(r.share) }),
      (e: unknown) => live && setChecklist({ status: "error", message: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [confirm, reportId, options]);

  function close() {
    if (!busy) setConfirm(null);
  }

  async function publish(kind: "publish" | "update") {
    setBusy(true);
    setActionError(null);
    try {
      const r = await publicationApi.publish(reportId, options);
      setLoad({ status: "ready", publication: r.publication });
      setNotice(kind === "publish" ? "Public page published." : "Public page updated to the current options.");
      setConfirm(null);
    } catch (e) {
      setActionError(errorMessage(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    setActionError(null);
    try {
      await publicationApi.revoke(reportId);
      setLoad({ status: "ready", publication: null });
      setNotice("Public page revoked. The link no longer works.");
      setConfirm(null);
      // The panel re-renders without the live controls; keep keyboard focus inside it.
      requestAnimationFrame(() => publishRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    } catch (e) {
      setActionError(errorMessage(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  }

  const publication = load.status === "ready" ? load.publication : null;
  const differs = publication !== null && shareQueryString(publication.options) !== shareQueryString(options);

  return (
    <InstrumentPanel title="Public page" headingLevel={2} meta={publication ? (publication.status === "stale" ? "Stale" : "Live") : load.status === "ready" ? "Not published" : undefined}>
      <div className="publish-control" data-publication={load.status === "ready" ? (publication ? publication.status : "none") : load.status}>
        <p className="copy-status" role="status" aria-live="polite">
          {notice}
        </p>
        {actionError && (
          <Banner tone="error" role="alert" title="That did not work">
            {actionError}
          </Banner>
        )}

        {load.status === "loading" && <LoadingState label="Checking the public page..." />}
        {load.status === "error" && (
          <ErrorState title="Could not check the public page" retry={() => setAttempt((n) => n + 1)}>
            <p>{load.message}</p>
          </ErrorState>
        )}

        {load.status === "ready" && publication === null && (
          <div className="publish-unpublished" ref={publishRef}>
            <p>
              Publish this card as a page anyone with the link can open, without signing in. Only the card&apos;s contents become public; you can
              revoke the link at any time.
            </p>
            <Button variant="primary" onClick={() => setConfirm("publish")}>
              Publish public page
            </Button>
          </div>
        )}

        {publication !== null && (
          <div className="publish-live">
            {publication.status === "stale" && (
              <Banner tone="warning" title="This public page is out of date" role="status">
                The Wrapped behind it changed or can no longer be read, so the link answers &quot;not found&quot; for now. Update it to publish the
                current data again, or revoke it.
              </Banner>
            )}
            <div className="publish-url">
              <CopyField label="Public page URL" value={publication.url} />
              <a className="btn secondary" href={publication.url} target="_blank" rel="noopener noreferrer">
                Open<span className="sr-only"> the public page in a new tab</span>
              </a>
            </div>
            <EmbedTabs targets={{ pageUrl: publication.url, imageUrl: publication.embed.png, alt: EMBED_ALT }} label="Embed code" />
            <div className="publish-actions">
              {(differs || publication.status === "stale") && (
                <Button variant="secondary" onClick={() => setConfirm("update")}>
                  Update to current options
                </Button>
              )}
              <Button variant="danger" onClick={() => setConfirm("revoke")}>
                Revoke
              </Button>
            </div>
            {differs && <p className="publish-hint">The page shows the options from when you published it, not the ones selected above.</p>}
          </div>
        )}
      </div>

      <Dialog
        open={confirm === "publish" || confirm === "update"}
        onClose={close}
        title={confirm === "update" ? "Update the public page?" : "Publish a public page?"}
        actions={
          <>
            <Button variant="secondary" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={checklist.status !== "ready"}
              onClick={() => void publish(confirm === "update" ? "update" : "publish")}
            >
              {confirm === "update" ? "Update" : "Publish"}
            </Button>
          </>
        }
      >
        <p>Anyone with the link will see exactly what this card shows, and can download it in every size and theme:</p>
        {checklist.status === "loading" && <LoadingState label="Reading what the card contains..." />}
        {checklist.status === "error" && (
          <Banner tone="error" role="alert">
            {checklist.message}
          </Banner>
        )}
        {checklist.status === "ready" && (
          <ul className="publish-checklist" aria-label="What will be public">
            {checklist.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )}
        <p>The page is not listed anywhere and asks search engines not to index it.</p>
      </Dialog>

      <Dialog
        open={confirm === "revoke"}
        onClose={close}
        title="Revoke the public page?"
        actions={
          <>
            <Button variant="secondary" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void revoke()}>
              Revoke
            </Button>
          </>
        }
      >
        <p>The link stops working now. Images already embedded elsewhere may keep showing from a cache for up to 5 minutes.</p>
        <p>Publishing again later creates a new link.</p>
      </Dialog>
    </InstrumentPanel>
  );
}
