import { describe, expect, it } from "vitest";
import { dashboardQueryString } from "../api-client/query";
import { dashboardSearchParams, parseDashboardSearch, toDashboardQuery, toggleConnection } from "./query";

describe("dashboardQueryString", () => {
  it("always leads with the period and keeps a fixed key order", () => {
    expect(dashboardQueryString({ year: 2026 })).toBe("?year=2026");
    expect(dashboardQueryString({ activity: "commits", scope: "all_branches", year: 2025, connections: ["c1", "c2"], basis: "author" })).toBe(
      "?year=2025&scope=all_branches&connections=c1%2Cc2&basis=author&activity=commits",
    );
  });
  it("prefers a from/to range over a year and needs both ends", () => {
    expect(dashboardQueryString({ year: 2026, from: "2026-03-01", to: "2026-03-31" })).toBe("?from=2026-03-01&to=2026-03-31");
    expect(dashboardQueryString({ year: 2026, from: "2026-03-01" })).toBe("?year=2026");
  });
  it("omits empty values", () => {
    expect(dashboardQueryString({})).toBe("");
    expect(dashboardQueryString({ year: 2026, connections: [] })).toBe("?year=2026");
  });
});

describe("dashboard search params", () => {
  it("defaults to the current year with no scope or connection filter", () => {
    expect(parseDashboardSearch(new URLSearchParams(""), 2026)).toEqual({ year: 2026, scope: undefined, connections: undefined });
  });
  it("reads year, scope and connections and ignores malformed values", () => {
    expect(parseDashboardSearch(new URLSearchParams("year=2024&scope=per_repo&connections=a,,b"), 2026)).toEqual({
      year: 2024,
      scope: "per_repo",
      connections: ["a", "b"],
    });
    expect(parseDashboardSearch(new URLSearchParams("year=20x4&scope=everything&connections="), 2026)).toEqual({
      year: 2026,
      scope: undefined,
      connections: undefined,
    });
  });
  it("round-trips through the URL and leaves the current year out", () => {
    const s = { year: 2026, scope: "all_branches" as const, connections: ["a"] };
    const p = dashboardSearchParams(s, 2026);
    expect(p.toString()).toBe("scope=all_branches&connections=a");
    expect(parseDashboardSearch(p, 2026)).toEqual(s);
    expect(dashboardSearchParams({ year: 2025, scope: undefined, connections: undefined }, 2026).toString()).toBe("year=2025");
  });
  it("maps to an API query that always carries the year", () => {
    expect(toDashboardQuery({ year: 2025, scope: undefined, connections: undefined })).toEqual({ year: 2025 });
    expect(toDashboardQuery({ year: 2025, scope: "default_branch", connections: ["x"] })).toEqual({ year: 2025, scope: "default_branch", connections: ["x"] });
  });
});

describe("toggleConnection", () => {
  const all = ["a", "b", "c"];
  it("deselects and reselects in the original order", () => {
    expect(toggleConnection(all, all, "b")).toEqual(["a", "c"]);
    expect(toggleConnection(all, ["c", "a"], "b")).toBeUndefined();
    expect(toggleConnection(all, ["a"], "c")).toEqual(["a", "c"]);
  });
  it("never deselects the last selected connection", () => {
    expect(toggleConnection(all, ["a"], "a")).toEqual(["a"]);
  });
});
