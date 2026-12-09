// Cloudflare Turnstile for the public lookup. The script is loaded only on a lookup page of an instance whose marker
// carries a site key (the CSP allows challenges.cloudflare.com only then). A token is single use: the widget is reset
// after each one is handed out.
import { useEffect, useRef, useState } from "react";

export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string | undefined;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile !== undefined) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SCRIPT_URL;
    s.async = true;
    s.onload = () => (window.turnstile !== undefined ? resolve(window.turnstile) : reject(new Error("turnstile missing")));
    s.onerror = () => {
      loading = null;
      s.remove();
      reject(new Error("turnstile failed to load"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

export type ChallengeStatus = "loading" | "waiting" | "ready" | "error";

/**
 * The challenge widget. `onToken` receives each token (null when it expires); `resetKey` changes after a token was
 * used, which resets the widget for the next one.
 */
export function TurnstileWidget({ siteKey, onToken, resetKey }: { siteKey: string; onToken: (token: string | null) => void; resetKey: number }) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | undefined>(undefined);
  const api = useRef<TurnstileApi | null>(null);
  const tokenCb = useRef(onToken);
  tokenCb.current = onToken;
  const [status, setStatus] = useState<ChallengeStatus>("loading");

  useEffect(() => {
    let live = true;
    loadTurnstile().then(
      (t) => {
        if (!live || box.current === null) return;
        api.current = t;
        widget.current = t.render(box.current, {
          sitekey: siteKey,
          action: "lookup",
          theme: "auto",
          callback: (token: string) => {
            setStatus("ready");
            tokenCb.current(token);
          },
          "expired-callback": () => {
            setStatus("waiting");
            tokenCb.current(null);
          },
          "error-callback": () => {
            setStatus("error");
            tokenCb.current(null);
          },
        });
        setStatus("waiting");
      },
      () => live && setStatus("error"),
    );
    return () => {
      live = false;
      if (api.current !== null && widget.current !== undefined) api.current.remove(widget.current);
      widget.current = undefined;
    };
  }, [siteKey]);

  useEffect(() => {
    if (resetKey === 0 || api.current === null || widget.current === undefined) return;
    api.current.reset(widget.current);
    setStatus("waiting");
    tokenCb.current(null);
  }, [resetKey]);

  return (
    <div className="lookup-challenge" data-challenge-status={status}>
      <div ref={box} className="lookup-challenge-box" />
      <p className="lookup-challenge-note" role="status">
        {status === "loading" && "Loading the bot check..."}
        {status === "waiting" && "Complete the bot check to continue."}
        {status === "ready" && "Bot check passed."}
        {status === "error" && "The bot check could not load. Allow challenges.cloudflare.com or try again later."}
      </p>
    </div>
  );
}
