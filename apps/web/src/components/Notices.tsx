import { useCallback, useRef, useState } from "react";

export type NoticeTone = "ok" | "info" | "error";
export interface Notice {
  id: number;
  tone: NoticeTone;
  text: string;
  link?: { href: string; label: string };
}
export type PushNotice = (n: Omit<Notice, "id">) => void;

const MAX_NOTICES = 5;

/** Page-level messages that outlive the component that raised them (e.g. a disconnected connection's card). */
export function useNotices(): [Notice[], PushNotice, (id: number) => void] {
  const [notices, setNotices] = useState<Notice[]>([]);
  const next = useRef(1);
  const push = useCallback<PushNotice>((n) => {
    const id = next.current++;
    setNotices((prev) => [{ ...n, id }, ...prev].slice(0, MAX_NOTICES));
  }, []);
  const dismiss = useCallback((id: number) => setNotices((prev) => prev.filter((n) => n.id !== id)), []);
  return [notices, push, dismiss];
}

export function NoticeList({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: number) => void }) {
  return (
    <div className="notices" aria-live="polite">
      {notices.map((n) => (
        <div key={n.id} className={`notice ${n.tone}`} role={n.tone === "error" ? "alert" : "status"}>
          <p>
            {n.text}
            {n.link && (
              <>
                {" "}
                <a href={n.link.href} target="_blank" rel="noopener noreferrer">{n.link.label}</a>
              </>
            )}
          </p>
          <button type="button" className="btn link" aria-label="Dismiss message" onClick={() => onDismiss(n.id)}>Dismiss</button>
        </div>
      ))}
    </div>
  );
}
