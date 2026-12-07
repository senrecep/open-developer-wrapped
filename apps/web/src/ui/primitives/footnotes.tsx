import type { ReactNode } from "react";

const refId = (id: string) => `fnref-${id}`;
const noteId = (id: string) => `fn-${id}`;

/** A numbered superscript that jumps to its footnote; the footnote links back here. */
export function FootnoteRef({ id, n }: { id: string; n: number }) {
  return (
    <sup className="fn-ref">
      <a id={refId(id)} href={`#${noteId(id)}`} aria-label={`Footnote ${n}`}>
        {n}
      </a>
    </sup>
  );
}

/** One footnote; render inside <FootnoteList>. */
export function Footnote({ id, n, children }: { id: string; n: number; children: ReactNode }) {
  return (
    <li id={noteId(id)} className="fn" value={n}>
      <span className="fn-n num" aria-hidden="true">{n}</span>
      <span className="fn-text">{children}</span>{" "}
      <a className="fn-back" href={`#${refId(id)}`} aria-label={`Back to reference ${n}`}>
        back
      </a>
    </li>
  );
}

export function FootnoteList({ label = "Notes", children }: { label?: string; children: ReactNode }) {
  return (
    <ol className="fn-list" aria-label={label}>
      {children}
    </ol>
  );
}
