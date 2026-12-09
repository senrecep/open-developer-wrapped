import { describe, expect, it, vi } from "vitest";
import { analyticsEnabled, BEACON_PATH, track, type AnalyticsEnv } from "./analytics";

function env(o: { marker?: string | null; dnt?: boolean; sendBeacon?: AnalyticsEnv["sendBeacon"] } = {}) {
  const sendBeacon = vi.fn<(url: string, data: Blob) => boolean>(o.sendBeacon ?? (() => true));
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>(async () => undefined);
  const e: AnalyticsEnv = { marker: () => (o.marker === undefined ? "on" : o.marker), doNotTrack: () => o.dnt === true, sendBeacon, fetch };
  return { e, sendBeacon, fetch };
}

describe("track", () => {
  it("sends nothing without the server's marker (ODW_ANALYTICS_SINK=off)", () => {
    for (const marker of [null, "", "off"]) {
      const { e, sendBeacon, fetch } = env({ marker });
      expect(analyticsEnabled(e)).toBe(false);
      track("login_start", undefined, e);
      expect(sendBeacon).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("sends nothing when the browser asks not to be tracked (DNT or GPC)", () => {
    const { e, sendBeacon, fetch } = env({ dnt: true });
    track("report_view", undefined, e);
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts the event name with sendBeacon as text/plain", async () => {
    const { e, sendBeacon, fetch } = env();
    track("share_click", undefined, e);
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [url, blob] = sendBeacon.mock.calls[0] ?? [];
    expect(url).toBe(BEACON_PATH);
    expect(blob?.type).toBe("text/plain;charset=utf-8");
    expect(JSON.parse(await (blob as Blob).text())).toEqual({ e: "share_click" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("adds the coarse target to outbound clicks only", async () => {
    const { e, sendBeacon } = env();
    track("outbound_click", "docs", e);
    track("login_done", "repo", e);
    expect(JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text())).toEqual({ e: "outbound_click", t: "docs" });
    expect(JSON.parse(await (sendBeacon.mock.calls[1]?.[1] as Blob).text())).toEqual({ e: "login_done" });
  });

  it("falls back to a keepalive fetch when the beacon is missing or refused", () => {
    for (const beacon of [undefined, () => false]) {
      const { e, fetch } = env(beacon === undefined ? {} : { sendBeacon: beacon });
      if (beacon === undefined) delete e.sendBeacon;
      track("lookup_submit", undefined, e);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(url).toBe(BEACON_PATH);
      expect(init).toMatchObject({ method: "POST", keepalive: true, credentials: "omit", body: JSON.stringify({ e: "lookup_submit" }) });
    }
  });

  it("never throws", () => {
    const { e } = env({ sendBeacon: () => { throw new Error("boom"); } });
    expect(() => track("landing_view", undefined, e)).not.toThrow();
  });
});
