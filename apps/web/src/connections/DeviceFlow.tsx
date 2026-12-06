import { useEffect, useRef, useState } from "react";
import { api, ApiError, type AuthMethodView, type ConnectionView, type DeviceStartResponse, type ProviderView } from "../api-client";
import { safeExternalUrl } from "../components/AppShell";
import { relativeTime } from "../components/time";
import { connectErrorMessage } from "./connect-error";

/** RFC 8628 §3.5: on `slow_down` the polling interval grows by 5 seconds. */
export const SLOW_DOWN_STEP_MS = 5_000;

type Phase =
  | { k: "idle" }
  | { k: "starting" }
  | { k: "polling"; flow: DeviceStartResponse }
  | { k: "ended"; tone: "ok" | "error"; message: string };

/**
 * Device authorization: shows the user code and verification URI, then polls /device/poll every `intervalSec`
 * (longer after each `slow_down`). Polling stops on complete, expired, denied, a non-retryable error, the code's expiry,
 * "Stop", or unmount. The device code itself stays on the server; the browser only sees `flowId` and the user code.
 */
export function DeviceFlow({ provider, providerName, method, disabled, onConnected }: {
  provider: ProviderView;
  providerName: string;
  method: AuthMethodView;
  disabled: boolean;
  onConnected: (c: ConnectionView) => void;
}) {
  const [phase, setPhase] = useState<Phase>({ k: "idle" });
  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  });

  const flow = phase.k === "polling" ? phase.flow : null;

  useEffect(() => {
    if (!flow) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let intervalMs = Math.max(1, Number.isFinite(flow.intervalSec) ? flow.intervalSec : 5) * 1000;
    const expiresAt = Date.parse(flow.expiresAt);
    const end = (tone: "ok" | "error", message: string) => {
      if (live) setPhase({ k: "ended", tone, message });
    };
    const schedule = () => {
      if (live) timer = setTimeout(() => void poll(), intervalMs);
    };
    const poll = async () => {
      if (!live) return;
      if (Number.isFinite(expiresAt) && Date.now() >= expiresAt) return end("error", "The code expired before it was approved. Start again.");
      try {
        const res = await api.devicePoll(flow.flowId);
        if (!live) return;
        switch (res.status) {
          case "pending":
            return schedule();
          case "slow_down":
            intervalMs += SLOW_DOWN_STEP_MS;
            return schedule();
          case "expired":
            return end("error", "The code expired before it was approved. Start again.");
          case "denied":
            return end("error", `Access was denied on ${providerName}.`);
          case "complete":
            end("ok", `Connected as ${res.connection.login}.`);
            onConnectedRef.current(res.connection);
            return;
          default:
            return end("error", "Unexpected response from the server. Start again.");
        }
      } catch (e) {
        if (!live) return;
        // Transient failures (network, 5xx, 429) keep polling until the code expires; anything else ends the flow.
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) return end("error", connectErrorMessage(provider.id, e));
        schedule();
      }
    };
    schedule();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [flow, provider.id, providerName]);

  async function start() {
    setPhase({ k: "starting" });
    try {
      const started = await api.deviceStart({ provider: provider.id, authMethodId: method.id });
      setPhase({ k: "polling", flow: started });
    } catch (e) {
      setPhase({ k: "ended", tone: "error", message: connectErrorMessage(provider.id, e) });
    }
  }

  if (phase.k === "polling") {
    const uri = safeExternalUrl(phase.flow.verificationUri);
    return (
      <div className="stack device" aria-label="Device sign-in">
        <p>
          Open {uri ? <a href={uri} target="_blank" rel="noopener noreferrer">{phase.flow.verificationUri}</a> : "the verification page"} and
          enter this code:
        </p>
        <code className="block usercode" aria-label="Device code">{phase.flow.userCode}</code>
        <p role="status" className="muted">
          Waiting for approval on {providerName}. The code expires {relativeTime(phase.flow.expiresAt)}.
        </p>
        <button type="button" className="btn secondary" onClick={() => setPhase({ k: "idle" })}>Stop</button>
      </div>
    );
  }

  return (
    <div className="stack">
      {phase.k === "ended" && (
        <p role={phase.tone === "error" ? "alert" : "status"} className={phase.tone === "error" ? "error" : "success"}>{phase.message}</p>
      )}
      <p>
        <button type="button" className="btn secondary" disabled={disabled || phase.k === "starting"} onClick={() => void start()}>
          {phase.k === "ended" ? "Start again with a device code" : "Sign in with a device code"}
        </button>
      </p>
    </div>
  );
}
