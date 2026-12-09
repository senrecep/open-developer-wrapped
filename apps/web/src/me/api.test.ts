import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api-client";
import { generateOwnReport, meErrorText, REPORT_JOB_MAX_POLLS, rowAction } from "./api";

const DONE = { status: "done", year: 2026, source: "own_token", fetchedAt: "2026-06-01T00:00:00.000Z", publication: null, report: { lane: "aggregate" } };

function serve(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    const [status, body] = answers.shift() ?? [500, {}];
    // Like the server, a 429 carries its wait in Retry-After as well as in the body.
    const wait = (body as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(status === 429 && typeof wait === "number" ? { "retry-after": String(wait) } : {}) } });
  });
  return calls;
}

const noSleep = async () => {};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("generateOwnReport (P4)", () => {
  it("posts once, polls the job until it is done and returns the stored copy", async () => {
    const calls = serve([
      [202, { jobId: "job-1" }],
      [200, { status: "running", year: 2026 }],
      [200, { status: "running", year: 2026 }],
      [200, DONE],
    ]);
    let polls = 0;
    const out = await generateOwnReport(2026, { sleep: noSleep, onPoll: () => polls++ });
    expect(out).toEqual(DONE);
    expect(polls).toBe(2);
    expect(calls).toEqual([
      { url: "/api/me/report/2026/generate", method: "POST" },
      { url: "/api/me/report-jobs/job-1", method: "GET" },
      { url: "/api/me/report-jobs/job-1", method: "GET" },
      { url: "/api/me/report-jobs/job-1", method: "GET" },
    ]);
  });

  it("throws the failed job's error code, so the page says the same as for any /me error", async () => {
    serve([
      [202, { jobId: "job-2" }],
      [200, { status: "failed", year: 2026, error: "sign_in_again" }],
    ]);
    const e = await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("sign_in_again");
    expect(meErrorText(e)).toMatch(/sign in again/i);

    serve([
      [202, { jobId: "job-3" }],
      [200, { status: "failed", year: 2026, error: "rate_limited", retryAfterSeconds: 120 }],
    ]);
    const limited = (await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x)) as ApiError;
    expect([limited.status, limited.code, limited.retryAfterSeconds]).toEqual([429, "rate_limited", 120]);
    expect(meErrorText(limited, "generate")).toBe("Too many refreshes. Wait 2 minutes and try again.");
    // Without a known wait the text stays general.
    expect(meErrorText(new ApiError(429, "rate_limited"), "generate")).toBe("Too many refreshes. Wait a little and try again.");
    // The GitHub and GitLab refresh keeps P2's wording, even with a known wait.
    expect(meErrorText(new ApiError(429, "rate_limited", 120))).toBe("Too many refreshes. Wait a little and try again.");

    // A full provider gate is busy, not unavailable: a short wait, its own text.
    serve([
      [202, { jobId: "job-5" }],
      [200, { status: "failed", year: 2026, error: "busy", retryAfterSeconds: 5 }],
    ]);
    const busy = (await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x)) as ApiError;
    expect([busy.status, busy.code]).toEqual([503, "busy"]);
    expect(meErrorText(busy, "generate")).toBe("Busy, try again in a few seconds.");
    expect(meErrorText(new ApiError(503, "busy", 5))).toBe("Busy, try again in a few seconds.");
  });

  it("surfaces a refused start (busy, not claimed) without polling, and gives up on a job that never ends", async () => {
    const calls = serve([[429, { error: "rate_limited", retryAfterSeconds: 5 }]]);
    const busy = (await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x)) as ApiError;
    expect(busy.code).toBe("rate_limited");
    expect(meErrorText(busy, "generate")).toBe("Too many refreshes. Wait 5 seconds and try again.");
    expect(calls).toHaveLength(1);

    serve([[202, { jobId: "job-4" }], ...Array.from({ length: REPORT_JOB_MAX_POLLS }, () => [200, { status: "running", year: 2026 }] as [number, unknown])]);
    const stuck = (await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x)) as ApiError;
    expect([stuck.status, stuck.code]).toEqual([504, "report_still_running"]);
    // A job still running when the page stops polling is no failure: the text says to come back, not to retry.
    expect(meErrorText(stuck)).toBe("Your report is still being read. Reload this page in a minute to see it.");
  });

  it("a 404 on a job it started is a lost job: stop polling at once and say to start again", async () => {
    const calls = serve([
      [202, { jobId: "job-6" }],
      [200, { status: "running", year: 2026 }],
      [404, { error: "not_found" }],
    ]);
    const lost = (await generateOwnReport(2026, { sleep: noSleep }).catch((x: unknown) => x)) as ApiError;
    expect([lost.status, lost.code]).toEqual([404, "report_job_lost"]);
    expect(calls).toHaveLength(3);
    expect(meErrorText(lost, "generate")).toBe("The server lost track of this report while reading it. Start it again.");
  });
});

describe("rowAction (P4)", () => {
  it("keys Refresh vs Generate again on the row, not the session", () => {
    expect(rowAction({ generate: true })).toBe("generate");
    // A GitHub or GitLab claim's row, even for a session that also has a Bitbucket sign-in, is refreshed.
    expect(rowAction({ generate: false })).toBe("refresh");
    // Without the own-token lane on, rows carry no field: refreshed as in P2.
    expect(rowAction({})).toBe("refresh");
  });
});
