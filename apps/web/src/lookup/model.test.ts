import { describe, expect, it } from "vitest";
import {
  canonicalLookupLogin,
  longestRun,
  lookupCalendarWeeks,
  lookupMonthlyPoints,
  dayText,
  lastDayText,
  lookupReportPath,
  lookupYearParam,
  lookupYears,
  monthText,
  readLookupMarker,
  readLookupPrivacy,
  readLookupProviders,
  repoCoverageBadge,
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

describe("lookup privacy (erasure page)", () => {
  const none = { operatorContact: null, privacyUrl: null };

  it("nothing without the marker, or with the marker but no contact or policy (the neutral page)", () => {
    expect(readLookupPrivacy(doc(null))).toEqual(none);
    expect(readLookupPrivacy(undefined)).toEqual(none);
    expect(readLookupPrivacy(doc({ content: "off", "data-privacy-url": "https://example.org/privacy" }))).toEqual(none);
    expect(readLookupPrivacy(doc({ content: "on" }))).toEqual(none);
  });

  it("an email contact becomes a mailto link, a URL contact and the policy a page link", () => {
    expect(readLookupPrivacy(doc({ content: "on", "data-operator-contact": JSON.stringify({ kind: "email", value: "privacy@example.org" }) }))).toEqual({
      operatorContact: { kind: "email", value: "privacy@example.org", href: "mailto:privacy@example.org" },
      privacyUrl: null,
    });
    expect(
      readLookupPrivacy(
        doc({ content: "on", "data-operator-contact": JSON.stringify({ kind: "url", value: "https://example.org/contact" }), "data-privacy-url": "https://example.org/privacy" }),
      ),
    ).toEqual({ operatorContact: { kind: "url", value: "https://example.org/contact", href: "https://example.org/contact" }, privacyUrl: "https://example.org/privacy" });
  });

  it.each([
    ["not json", "{"],
    ["javascript url", JSON.stringify({ kind: "url", value: "javascript:alert(1)" })],
    ["data url", JSON.stringify({ kind: "url", value: "data:text/html,hi" })],
    ["credentials", JSON.stringify({ kind: "url", value: "https://u:p@example.org/" })],
    ["email with a query", JSON.stringify({ kind: "email", value: "a@example.org?cc=b@example.org" })],
    ["unknown kind", JSON.stringify({ kind: "phone", value: "123" })],
    ["null", "null"],
  ])("ignores a malformed contact (%s)", (_, raw) => {
    expect(readLookupPrivacy(doc({ content: "on", "data-operator-contact": raw })).operatorContact).toBeNull();
  });

  it("ignores a privacy URL that is not http(s)", () => {
    expect(readLookupPrivacy(doc({ content: "on", "data-privacy-url": "javascript:alert(1)" })).privacyUrl).toBeNull();
    expect(readLookupPrivacy(doc({ content: "on", "data-privacy-url": "/privacy" })).privacyUrl).toBeNull();
  });
});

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

describe("lookup lanes on the marker (P3)", () => {
  it("reads the server's lane list, and nothing when it is absent, malformed or the lookup is off", () => {
    expect(readLookupProviders(doc({ content: "on" }))).toBeNull();
    expect(readLookupProviders(doc({ content: "on", "data-providers": '["example-forge","acme"]' }))).toEqual(["example-forge", "acme"]);
    expect(readLookupProviders(doc({ content: "off", "data-providers": '["acme"]' }))).toBeNull();
    expect(readLookupProviders(doc(null))).toBeNull();
    for (const bad of ["not json", "{}", "[]", '["<script>"]', '[1]', '["Acme"]', JSON.stringify(Array(9).fill("a"))]) {
      expect(readLookupProviders(doc({ content: "on", "data-providers": bad })), bad).toBeNull();
    }
  });

  it("checks the login with the provider's rule and offers years from the provider's first", () => {
    const underscore = (t: string) => /^[a-z_]+$/i.test(t);
    expect(canonicalLookupLogin("Octo_Cat", underscore)).toBe("octo_cat");
    expect(canonicalLookupLogin("octo-cat", underscore)).toBeNull();
    expect(lookupYears(NOW, 2012).at(-1)).toBe(2012);
    expect(lookupYearParam("2011", NOW, 2012)).toBeNull();
    expect(lookupYearParam("2012", NOW, 2012)).toBe(2012);
  });

  it("names the metrics an event feed lacks", () => {
    expect(unavailableMetricLabel("private_contributions")).toMatch(/^Private contributions/);
    expect(unavailableMetricLabel("top_repositories")).toMatch(/^Repositories with the most commits/);
  });
});

describe("repository coverage badge (P4)", () => {
  it("says partial with N of M repositories when cut short, else just N/M", () => {
    expect(repoCoverageBadge({ partial: true, repositoriesRead: 20, repositoriesTotal: 25 })).toBe("partial: 20/25 repos");
    expect(repoCoverageBadge({ partial: false, repositoriesRead: 2, repositoriesTotal: 2 })).toBe("2/2 repos");
    expect(repoCoverageBadge({ partial: false, repositoriesRead: 1, repositoriesTotal: 1 })).toBe("1/1 repo");
    expect(repoCoverageBadge({ partial: true, repositoriesRead: 0, repositoriesTotal: 0 })).toBe("partial: 0/0 repos");
  });
});

describe("lookup charts", () => {
  it("lays the year out as Sunday-first weeks, null outside the read days", () => {
    const weeks = lookupCalendarWeeks(2026, [{ date: "2026-01-02", count: 3 }], "2026-01-01", "2026-01-04");
    // 2026-01-01 is a Thursday: the first column starts on Sunday 2025-12-28.
    expect(weeks[0]?.map((d) => d?.date ?? null)).toEqual([null, null, null, null, "2026-01-01", "2026-01-02", "2026-01-03"]);
    expect(weeks[0]?.[5]).toEqual({ date: "2026-01-02", count: 3, level: 4 });
    expect(weeks[0]?.[4]?.level).toBe(0);
    expect(weeks.flat().filter((d) => d !== null)).toHaveLength(3);
    expect(weeks.length).toBe(53);
  });

  it("finds the longest run of active days", () => {
    const d = (date: string, count = 1) => ({ date, count });
    expect(longestRun([d("2026-03-01"), d("2026-03-02"), d("2026-03-05"), d("2026-03-06"), d("2026-03-07"), d("2026-03-08", 0)])).toEqual({ start: "2026-03-05", end: "2026-03-07", days: 3 });
    expect(longestRun([d("2026-03-01", 0)])).toBeNull();
  });

  it("marks elapsed months, the record month and the normal", () => {
    const m = lookupMonthlyPoints(2026, [{ month: "2026-01", count: 2 }, { month: "2026-02", count: 6 }, { month: "2026-04", count: 9 }], "2026-01-01", "2026-03-15");
    expect(m.points.map((p) => p.elapsed).filter(Boolean)).toHaveLength(3);
    expect(m.points.find((p) => p.record)?.month).toBe("2026-02");
    expect(m.total).toBe(8);
    expect(m.normal).toBeCloseTo(8 / 3);
    expect(lookupMonthlyPoints(2026, [], "2026-01-01", "2027-01-01").points.some((p) => p.record)).toBe(false);
    // Data read from September: earlier months get no bar and do not pull the normal down.
    const late = lookupMonthlyPoints(2026, [{ month: "2026-01", count: 0 }, { month: "2026-09", count: 30 }, { month: "2026-10", count: 30 }], "2026-09-12", "2026-11-01");
    expect(late.points.map((p) => p.month)).toEqual(["2026-09", "2026-10", "2026-11", "2026-12"]);
    expect(late.normal).toBe(30);
    expect(lookupCalendarWeeks(2028, [], "2028-01-01", "2029-01-01")).toHaveLength(54);
  });
});
