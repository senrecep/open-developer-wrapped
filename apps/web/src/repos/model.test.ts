import { describe, expect, it } from "vitest";
import type { RepoListItem, ReposResponse } from "../api-client";
import { addGroup, applyRepoPatch, applySettings, canCreateGroup, removeGroup, replaceRepo, repoCaveats, revertRepoPatch } from "./model";

const repo = (id: string, extra: Partial<RepoListItem> = {}): RepoListItem => ({
  id,
  fullName: `octo-org/${id}`,
  connectionId: "conn-a",
  providerId: "host-a",
  accessState: "accessible",
  excluded: false,
  scope: "default_branch",
  scopeSource: "default",
  filtered: false,
  isFork: false,
  groupIds: [],
  lastSyncedAt: null,
  ...extra,
});

const state = (): ReposResponse => ({
  defaultScope: "default_branch",
  exclusionMode: "sha_set",
  repos: [repo("a"), repo("b", { scope: "all_branches", scopeSource: "override" }), repo("c", { groupIds: ["g1"] })],
  groups: [{ id: "g1", name: "Copies", kind: "mirror_set", repositoryIds: ["c", "b"] }],
});

describe("applyRepoPatch / revertRepoPatch", () => {
  it("sets an override scope and the excluded flag", () => {
    const next = applyRepoPatch(state(), "a", { scope: "all_branches", excluded: true });
    expect(next.repos[0]).toMatchObject({ scope: "all_branches", scopeSource: "override", excluded: true });
    expect(next.repos[1]).toEqual(state().repos[1]);
  });
  it("clears an override back to the default scope", () => {
    const next = applyRepoPatch(state(), "b", { scope: null });
    expect(next.repos[1]).toMatchObject({ scope: "default_branch", scopeSource: "default" });
  });
  it("does not mutate its input", () => {
    const s = state();
    applyRepoPatch(s, "a", { excluded: true });
    expect(s).toEqual(state());
  });
  it("reverts only the touched fields", () => {
    const s = state();
    const before = s.repos[0]!;
    const optimistic = applyRepoPatch(applyRepoPatch(s, "a", { excluded: true }), "a", { scope: "all_branches" });
    const reverted = revertRepoPatch(optimistic, before, { excluded: true });
    expect(reverted.repos[0]).toMatchObject({ excluded: false, scope: "all_branches", scopeSource: "override" });
  });
  it("ignores unknown ids", () => {
    expect(applyRepoPatch(state(), "zzz", { excluded: true })).toEqual(state());
  });
});

describe("replaceRepo", () => {
  it("swaps in the server's copy", () => {
    const next = replaceRepo(state(), repo("a", { excluded: true }));
    expect(next.repos[0]?.excluded).toBe(true);
  });
});

describe("applySettings", () => {
  it("moves repositories that follow the default, not overrides", () => {
    const next = applySettings(state(), { defaultScope: "all_branches" });
    expect(next.defaultScope).toBe("all_branches");
    expect(next.repos.map((r) => r.scope)).toEqual(["all_branches", "all_branches", "all_branches"]);
    const back = applySettings(next, { defaultScope: "default_branch" });
    expect(back.repos.map((r) => r.scope)).toEqual(["default_branch", "all_branches", "default_branch"]);
  });
  it("changes the exclusion mode", () => {
    expect(applySettings(state(), { exclusionMode: "this_copy_only" }).exclusionMode).toBe("this_copy_only");
  });
});

describe("groups", () => {
  it("adds a group and marks members once", () => {
    const next = addGroup(state(), { id: "g2", name: "Lineage", kind: "lineage", repositoryIds: ["a", "c"] });
    expect(next.groups.map((g) => g.id)).toEqual(["g1", "g2"]);
    expect(next.repos.find((r) => r.id === "c")?.groupIds).toEqual(["g1", "g2"]);
    const again = addGroup(next, { id: "g2", name: "Lineage", kind: "lineage", repositoryIds: ["a", "c"] });
    expect(again.repos.find((r) => r.id === "a")?.groupIds).toEqual(["g2"]);
    expect(again.groups).toHaveLength(2);
  });
  it("removes a group and its marks", () => {
    const next = removeGroup(state(), "g1");
    expect(next.groups).toEqual([]);
    expect(next.repos.every((r) => r.groupIds.length === 0)).toBe(true);
  });
  it("needs a name and two distinct repositories", () => {
    expect(canCreateGroup("Copies", ["a", "b"])).toBe(true);
    expect(canCreateGroup("  ", ["a", "b"])).toBe(false);
    expect(canCreateGroup("Copies", ["a", "a"])).toBe(false);
    expect(canCreateGroup("Copies", ["a"])).toBe(false);
  });
});

describe("repoCaveats", () => {
  const r = { connectionId: "conn-1", fullName: "octo-org/big", filtered: false };
  const issue = (code: string, over: { connectionId?: string; repoFullName?: string | null } = {}) => ({
    code,
    connectionId: "conn-1",
    repoFullName: "octo-org/big" as string | null,
    ...over,
  });

  it("has no caveats for an ordinary repository", () => {
    expect(repoCaveats(r, [])).toEqual([]);
    expect(repoCaveats(r, [issue("rate_limited"), issue("never_seen_issue_code")])).toEqual([]);
  });

  it("marks filtered mode from the repository flag and from an open issue, once", () => {
    expect(repoCaveats({ ...r, filtered: true }, [])).toEqual(["filtered_mode"]);
    expect(repoCaveats(r, [issue("filtered_mode")])).toEqual(["filtered_mode"]);
    expect(repoCaveats({ ...r, filtered: true }, [issue("repo_too_large"), issue("filtered_mode")])).toEqual(["filtered_mode"]);
  });

  it("marks a commit walk stopped at the cost cap, after filtered mode", () => {
    expect(repoCaveats(r, [issue("heuristic_stop")])).toEqual(["heuristic_stop"]);
    expect(repoCaveats({ ...r, filtered: true }, [issue("heuristic_stop"), issue("heuristic_stop")])).toEqual(["filtered_mode", "heuristic_stop"]);
  });

  it("ignores issues of another connection, another repository or no repository", () => {
    const others = [issue("heuristic_stop", { connectionId: "conn-2" }), issue("heuristic_stop", { repoFullName: "octo-org/small" }), issue("heuristic_stop", { repoFullName: null })];
    expect(repoCaveats(r, others)).toEqual([]);
  });
});
