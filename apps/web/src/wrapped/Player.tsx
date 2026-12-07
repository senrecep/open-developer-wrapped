import type { WrappedViewModel } from "@odw/reports";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { internalHref } from "../dashboard/format";
import { ChevronLeftIcon, ChevronRightIcon } from "../ui/icons";
import { EmptyState } from "../ui/primitives";
import { announcement, applyAction, clampIndex, keyAction, shownScreens } from "./model";
import { ScreenView } from "./screens";
import "./wrapped.css";

function editable(target: EventTarget | null): { tag: string; editable: boolean } {
  if (!(target instanceof HTMLElement)) return { tag: "", editable: false };
  return { tag: target.tagName.toLowerCase(), editable: target.isContentEditable };
}

/**
 * The story player for a Wrapped or monthly view model. It only ever reaches slots with state 'shown', in order.
 * ArrowRight/Space go forward, ArrowLeft back, Home/End jump, Escape leaves to `exitTo`. There is no autoplay: a
 * screen changes only on a key press or a button press. Each change moves focus to the screen's h1 and announces
 * "Screen n of m: title" in a polite live region.
 */
export function Player({ view, exitTo, exitLabel, shareTo }: { view: WrappedViewModel; exitTo: string; exitLabel: string; shareTo?: string | undefined }) {
  const navigate = useNavigate();
  const screens = useMemo(() => shownScreens(view), [view]);
  const count = screens.length;
  const [pos, setPos] = useState(0);
  const [live, setLive] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Focus moves only after a user-driven change, never on the first render (the page heading stays the entry point).
  const moved = useRef(false);
  const posRef = useRef(0);
  posRef.current = pos;

  const go = useCallback(
    (next: number) => {
      const target = clampIndex(next, count);
      moved.current = true;
      setPos(target);
      const title = screens[target]?.title ?? "";
      setLive(announcement(target, count, title));
    },
    [count, screens],
  );

  useEffect(() => {
    setPos((p) => clampIndex(p, count));
  }, [count]);

  useEffect(() => {
    if (!moved.current) return;
    headingRef.current?.focus();
  }, [pos]);

  useEffect(() => {
    if (count === 0) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const t = editable(e.target);
      const action = keyAction({ key: e.key, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, targetTag: t.tag, targetEditable: t.editable });
      if (!action) return;
      e.preventDefault();
      if (action === "exit") {
        navigate(exitTo);
        return;
      }
      const next = applyAction(action, posRef.current, count);
      if (next !== posRef.current) go(next);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, exitTo, go, navigate]);

  if (view.status === "no_data" || count === 0) {
    const cta = view.noData ? internalHref(view.noData.cta.href) : "/connections";
    return (
      <section className="wr-sheet wr-empty" data-wrapped="" data-status="no_data" aria-labelledby="wr-empty-title">
        <h1 id="wr-empty-title" className="wr-title">{view.noData?.title ?? "Nothing to show yet"}</h1>
        <EmptyState title="No readings for this period" action={<Link className="btn" to={cta ?? "/connections"}>Connect a provider</Link>}>
          <p>{view.noData?.body ?? "There is no activity in this period yet."}</p>
        </EmptyState>
        <p className="wr-exit"><Link className="wr-link" to={exitTo}>{exitLabel}</Link></p>
      </section>
    );
  }

  const screen = screens[clampIndex(pos, count)];
  if (!screen) return null;
  const coverageNote = view.coverage.note;

  return (
    <div className="wr-player" data-wrapped="" data-kind={view.kind} data-status={view.status}>
      <div className="wr-sheet wr-stage" key={screen.id} data-pos={pos}>
        <ScreenView screen={screen} headingRef={headingRef} coverageNote={coverageNote} onReplay={() => go(0)} shareTo={shareTo} />
      </div>
      {/* The period is in every sheet's title; only the quiet-period note sits under the sheet. */}
      {view.quietYear && (
        <p className="wr-period">
          <span className="wr-badge">A quiet period</span>
        </p>
      )}
      <div className="wr-controls">
        <button type="button" className="btn secondary wr-nav-btn" onClick={() => go(pos - 1)} disabled={pos === 0}>
          <ChevronLeftIcon size={20} />
          <span>Previous</span>
        </button>
        <nav className="wr-progress" aria-label="Story progress">
          <ol>
            {screens.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  className={i === pos ? "wr-dot wr-dot-current" : i < pos ? "wr-dot wr-dot-seen" : "wr-dot"}
                  aria-current={i === pos ? "step" : undefined}
                  aria-label={`Screen ${i + 1} of ${count}: ${s.title}`}
                  onClick={() => go(i)}
                >
                  <span aria-hidden="true">{i + 1}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
        <button type="button" className="btn wr-nav-btn" onClick={() => go(pos + 1)} disabled={pos === count - 1}>
          <span>Next</span>
          <ChevronRightIcon size={20} />
        </button>
      </div>
      <p className="wr-hint">Arrow keys or Space move between screens; Home and End jump; Escape leaves.</p>
      <div className="sr-only" aria-live="polite" aria-atomic="true" data-live-region="">{live}</div>
      <p className="wr-exit"><Link className="wr-link" to={exitTo}>{exitLabel}</Link></p>
    </div>
  );
}
