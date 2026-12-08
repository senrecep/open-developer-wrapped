import { describe, expect, it } from "vitest";
import { connectionDetail, connectionLabels, multiInstanceProviders, ownLabel, renameBody, replacePromptName, sharedLoginOwners } from "./connection-labels";

// Synthetic provider ids and instances: the helper names nothing concrete.
const NAMES: Record<string, string> = { "prov-alpha": "Alpha", "prov-beta": "Beta" };
const nameOf = (id: string) => NAMES[id] ?? id;
const CLOUD = { instanceBaseUrl: "https://api.alpha.example", instanceLabel: "alpha.example" };
const SELF = { instanceBaseUrl: "https://code.corp.example", instanceLabel: "code.corp.example" };

describe("connectionLabels", () => {
  it("adds the resource owner when two connections share a login, unless the user named them", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octocat", label: null, resourceOwner: "octocat", ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "octocat", label: null, resourceOwner: "example-org", ...CLOUD },
      { id: "c", provider: "prov-alpha", login: "hubot", label: null, resourceOwner: "hubot", ...CLOUD },
    ];
    expect([...sharedLoginOwners(list)]).toEqual(["b"]);
    expect([...connectionLabels(list, nameOf)]).toEqual([
      ["a", "Alpha · octocat"],
      ["b", "Alpha · octocat (example-org)"],
      ["c", "Alpha · hubot"],
    ]);
    expect(connectionDetail(list[1]!, list)).toBe(" for example-org");
    const named = [list[0]!, { ...list[1]!, label: "Org" }];
    expect(connectionLabels(named, nameOf).get("b")).toBe("Alpha · Org");
    expect(connectionDetail(named[1]!, named)).toBe(' "Org"');
  });

  it("leaves out a resource owner that is the account itself, ignoring case", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octocat", resourceOwner: "OctoCat", ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "octocat", resourceOwner: "example-org", ...CLOUD },
    ];
    expect(connectionLabels(list, nameOf).get("a")).toBe("Alpha · octocat");
    expect(connectionDetail(list[0]!, list)).toBe("");
  });

  it("names a same-login connection without a resource owner by its login alone", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octocat", resourceOwner: null, ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "octocat", resourceOwner: "example-org", ...CLOUD },
    ];
    expect([...connectionLabels(list, nameOf)]).toEqual([
      ["a", "Alpha · octocat"],
      ["b", "Alpha · octocat (example-org)"],
    ]);
  });

  it("reads '<Provider> · <login>' with one connection per provider", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octo", label: null, ...CLOUD },
      { id: "b", provider: "prov-beta", login: "octo", label: null, ...SELF },
    ];
    expect([...connectionLabels(list, nameOf)]).toEqual([
      ["a", "Alpha · octo"],
      ["b", "Beta · octo"],
    ]);
  });

  it("tells two accounts of one instance apart by login, and prefers the user's name", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octo", label: null, ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "hubot", label: "  Work  ", ...CLOUD },
    ];
    expect(connectionLabels(list, nameOf)).toEqual(
      new Map([
        ["a", "Alpha · octo"],
        ["b", "Alpha · Work"],
      ]),
    );
  });

  it("adds the instance when one provider's connections span several instances", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octo", ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "octo", ...SELF },
      { id: "c", provider: "prov-beta", login: "octo", ...CLOUD },
    ];
    expect(connectionLabels(list, nameOf)).toEqual(
      new Map([
        ["a", "Alpha · octo (alpha.example)"],
        ["b", "Alpha · octo (code.corp.example)"],
        ["c", "Beta · octo"],
      ]),
    );
    expect(multiInstanceProviders(list)).toEqual(new Set(["prov-alpha"]));
  });

  it("numbers names that would still read the same, in list order", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octo", label: "Same", ...CLOUD },
      { id: "b", provider: "prov-alpha", login: "hubot", label: "Same", ...CLOUD },
      { id: "c", provider: "prov-alpha", login: "other", ...CLOUD },
    ];
    expect([...connectionLabels(list, nameOf).values()]).toEqual(["Alpha · Same #1", "Alpha · Same #2", "Alpha · other"]);
  });

  it("works with connections of an older server that sends no instance or name", () => {
    const list = [
      { id: "a", provider: "prov-alpha", login: "octo" },
      { id: "b", provider: "prov-alpha", login: "hubot" },
    ];
    expect([...connectionLabels(list, nameOf).values()]).toEqual(["Alpha · octo", "Alpha · hubot"]);
    expect(multiInstanceProviders(list).size).toBe(0);
  });
});

describe("connectionDetail", () => {
  it("is empty for a plain connection and names the label and the instance otherwise", () => {
    const plain = { id: "a", provider: "prov-alpha", login: "octo", label: null, ...CLOUD };
    const named = { id: "b", provider: "prov-alpha", login: "hubot", label: "Work", ...CLOUD };
    expect(connectionDetail(plain, [plain, named])).toBe("");
    expect(connectionDetail(named, [plain, named])).toBe(' "Work"');
    const ghes = { id: "c", provider: "prov-alpha", login: "octo", label: null, ...SELF };
    expect(connectionDetail(ghes, [plain, ghes])).toBe(" on code.corp.example");
    expect(connectionDetail({ ...ghes, label: "Corp" }, [plain, ghes])).toBe(' "Corp" on code.corp.example');
  });
});

describe("replacePromptName", () => {
  it("names the connection like its card: own name, else login with the resource owner", () => {
    expect(replacePromptName({ label: null, login: "octocat", resourceOwner: "example-org" })).toBe("octocat (example-org)");
    expect(replacePromptName({ label: "  ", login: "octocat", resourceOwner: "OctoCat" })).toBe("octocat");
    expect(replacePromptName({ label: "Work", login: "octocat", resourceOwner: "example-org" })).toBe("Work");
    expect(replacePromptName({ label: null, login: "octocat", resourceOwner: null })).toBe("octocat");
  });
});

describe("ownLabel and renameBody", () => {
  it("trims names, clears with an empty field and refuses what the server refuses", () => {
    expect(ownLabel({ label: "  " })).toBeNull();
    expect(ownLabel({})).toBeNull();
    expect(ownLabel({ label: " Work " })).toBe("Work");
    expect(renameBody("  Work  ")).toEqual({ label: "Work" });
    expect(renameBody("   ")).toEqual({ label: null });
    expect(renameBody("x".repeat(64))).toEqual({ label: "x".repeat(64) });
    expect(renameBody("x".repeat(65))).toBeNull();
    expect(renameBody("a\nb")).toBeNull();
    expect(renameBody("a\u0085b")).toBeNull();
    expect(renameBody("a\u2029b")).toBeNull();
  });
});
