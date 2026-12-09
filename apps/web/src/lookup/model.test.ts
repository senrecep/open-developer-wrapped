import { describe, expect, it } from "vitest";
import {
  canonicalLookupLogin,
  dayText,
  lastDayText,
  lookupReportPath,
  lookupYearParam,
  lookupYears,
  monthText,
  readLookupMarker,
  unavailableMetricLabel,
  waitText,
} from "./model";

function doc(attrs: Record<string, string> | null): Pick<Document, "querySelector"> {
  return {
    querySelector: (() =>
      attrs === null ? null : { getAttribute: (name: string) => attrs[name] ?? null }) as unknown as Document["querySelector"],
  };
}

const NOW = new Date("2026-06-01T12:00:00Z");

describe("lookup marker", () => {
  it("off without the marker or with any other content (the self-host default)", () => {
    expect(readLookupMarker(doc(null))).toEqual({ enabled: false, siteKey: null });
    expect(readLookupMarker(doc({ content: "off" }))).toEqual({ enabled: false, siteKey: null });
    expect(readLookupMarker(undefined)).toEqual({ enabled: false, siteKey: null });
  });

  it("on, with the site key when the instance uses the challenge", () => {
    expect(readLookupMarker(doc({ content: "on" }))).toEqual({ enabled: true, siteKey: null });
    expect(readLookupMarker(doc({ content: "on", "data-turnstile-sitekey": "1x00000000000000000000AA" }))).toEqual({ enabled: true, siteKey: "1x00000000000000000000AA" });
    expect(readLookupMarker(doc({ content: "on", "data-turnstile-sitekey": " " }))).toEqual({ enabled: true, siteKey: null });
  });
});

describe("lookup login, year and path", () => {
  it("canonicalizes like the server and refuses malformed logins", () => {
    expect(canonicalLookupLogin(" OctoCat ")).toBe("octocat");
    expect(canonicalLookupLogin("@octocat")).toBe("octocat");
    expect(canonicalLookupLogin("example-org")).toBe("example-org");
    for (const bad of ["", "-octocat", "octocat-", "octo_cat", "a".repeat(40), "octo/cat", "../x"]) expect(canonicalLookupLogin(bad), bad).toBeNull();
  });

  it("offers the current year back to 2008 and builds the report path", () => {
    const years = lookupYears(NOW);
    expect(years[0]).toBe(2026);
    expect(years.at(-1)).toBe(2008);
    expect(lookupReportPath("p", "octocat", 2026, NOW)).toBe("/lookup/p/octocat");
    expect(lookupReportPath("p", "octocat", 2024, NOW)).toBe("/lookup/p/octocat?year=2024");
  });

  it("reads ?year= strictly", () => {
    expect(lookupYearParam(null, NOW)).toBe(2026);
    expect(lookupYearParam("2024", NOW)).toBe(2024);
    for (const bad of ["2007", "2027", "24", "2024x", ""]) expect(lookupYearParam(bad, NOW), bad).toBeNull();
  });
});

describe("lookup wording", () => {
  it("names every unavailable metric and formats waits and dates", () => {
    expect(unavailableMetricLabel("lines_changed")).toBe("Lines added and removed");
    expect(unavailableMetricLabel("something_new")).toBe("something new");
    expect(waitText(null)).toBe("a moment");
    expect(waitText(1)).toBe("1 second");
    expect(waitText(45)).toBe("45 seconds");
    expect(waitText(61)).toBe("2 minutes");
    expect(waitText(3600)).toBe("1 hour");
    expect(monthText("2026-03")).toBe("March");
    expect(dayText("2026-03-04")).toBe("March 4, 2026");
    expect(dayText("2026-03-04T23:00:00.000Z")).toBe("March 4, 2026");
    expect(lastDayText("2026-06-02")).toBe("June 1, 2026");
  });
});
