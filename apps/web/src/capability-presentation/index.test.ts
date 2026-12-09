// Provider-specific copy lives only in this folder (R12); these tests pin the known entries and the generic fallbacks.
import { describe, expect, it } from "vitest";
import {
  notCollectedReasonLabel,
  providerInitials,
  resolveProviderToken,
  authMethodLabel,
  authMethodPresentation,
  capabilityLabel,
  checkFailureMessage,
  commitDateKindLabel,
  costHintLabel,
  coverageCaveatLabel,
  coverageReasonLabel,
  extraFieldPresentation,
  issueBadgeLabel,
  issueHint,
  issueLabel,
  manualRevokeHelp,
  optInPresentation,
  optInStatusText,
  providerLabel,
  rateLimitBucketLabel,
  supportLabel,
  tokenExpiryNote,
  writeScopeWarning,
} from "./index";
import { LOOKUP_PROVIDER_IDS, lookupProviderIds, lookupProviderRules } from "./index";

const TOKEN_SHAPE = { kind: "token", access: "read_only", coverage: "all_accessible" } as const;
const OAUTH_SHAPE = { kind: "oauth", access: "read_only", coverage: "all_accessible" } as const;

function view(o: Partial<{ capability: string; enabled: boolean; pendingItems: number; requestsPerItem: number; requestsPerHour: number; estimatedHours: number }> = {}) {
  return { capability: "commitStats", enabled: false, pendingItems: 1200, requestsPerItem: 1, requestsPerHour: 800, estimatedHours: 1.5, ...o };
}

describe("auth methods", () => {
  it("has the API-token entry with the four-scope steps, the expiry and the comment disclosure", () => {
    const p = authMethodPresentation("bitbucket", "bitbucket_api_token", TOKEN_SHAPE);
    expect(p.title).toBe("Atlassian API token (read-only scopes)");
    expect(p.steps.join(" ")).toContain("id.atlassian.com");
    expect(p.steps.join(" ")).toContain("four read scopes");
    expect(p.steps.join(" ")).toMatch(/expiry date .*at most one year/);
    expect(p.steps.join(" ")).toContain("email address of your Atlassian account");
    expect(p.summary).toContain("comment on pull requests");
    expect(p.summary).toContain("only sends read requests");
    expect(authMethodLabel("bitbucket", "bitbucket_api_token")).toBe("Atlassian API token (read-only scopes)");
  });

  it("has the OAuth entry whose unavailable hint names the server variables and the setup guide", () => {
    const p = authMethodPresentation("bitbucket", "bitbucket_oauth", OAUTH_SHAPE);
    expect(p.title).toBe("Sign in with Bitbucket (your OAuth consumer)");
    expect(p.steps).toEqual([]);
    expect(p.unavailableHint).toContain("ODW_BITBUCKET_CLIENT_ID");
    expect(p.unavailableHint).toContain("ODW_BITBUCKET_CLIENT_SECRET");
    expect(p.unavailableHint).toContain("docs/bitbucket-setup.md");
  });

  it("falls back to neutral text for an unknown provider or method", () => {
    expect(providerLabel("bitbucket")).toBe("Bitbucket");
    // Pinned identically in apps/server/src/providers.test.ts (providerDisplayLabel), which mirrors this table.
    expect(["github", "bitbucket", "gitlab"].map((id) => providerLabel(id))).toEqual(["GitHub", "Bitbucket", "GitLab"]);
    expect(providerLabel("prov-alpha")).toBe("Prov alpha");
    const p = authMethodPresentation("prov-alpha", "some_token", TOKEN_SHAPE);
    expect(p.title).toBe("Prov alpha access token");
    expect(p.steps).toHaveLength(1);
    expect(authMethodPresentation("bitbucket", "unknown_method", OAUTH_SHAPE).title).toBe("Sign in with Bitbucket");
    expect(authMethodLabel("prov-alpha", "some_token")).toBe("Some token");
    expect(manualRevokeHelp("prov-alpha").url).toBeNull();
    expect(manualRevokeHelp("prov-alpha", "https://code.example.com").url).toBeNull();
  });
});

describe("extraFieldPresentation", () => {
  it("labels the API token's username field as the Atlassian account email", () => {
    expect(extraFieldPresentation("bitbucket", "bitbucket_api_token", "username")).toEqual({
      label: "Atlassian account email",
      hint: expect.stringContaining("email address") as string,
      inputType: "email",
    });
  });

  it("labels the fine-grained token's resource owner field", () => {
    expect(extraFieldPresentation("github", "fine_grained_pat", "resourceOwner")).toEqual({
      label: "Resource owner",
      hint: expect.stringContaining("organization") as string,
      inputType: "text",
    });
  });

  it("falls back to the humanized field name with a matching input type", () => {
    expect(extraFieldPresentation("bitbucket", "bitbucket_oauth", "username")).toMatchObject({ label: "Username", inputType: "text" });
    expect(extraFieldPresentation("prov-alpha", "some_token", "email")).toMatchObject({ label: "Email", inputType: "email" });
    expect(extraFieldPresentation("prov-alpha", "some_token", "account_domain")).toMatchObject({ label: "Account domain", inputType: "text" });
  });
});

describe("tokenExpiryNote", () => {
  it("explains mandatory and optional expiry and says nothing otherwise", () => {
    expect(tokenExpiryNote("mandatory")).toContain("must have an expiry date");
    expect(tokenExpiryNote("optional")).toContain("optional");
    expect(tokenExpiryNote("none")).toBeNull();
    expect(tokenExpiryNote(undefined)).toBeNull();
  });
});

describe("optInPresentation", () => {
  it("puts the server's estimated hours into the line-stats call to action", () => {
    expect(optInPresentation("bitbucket", "commitStats", view()).ctaLabel).toBe("Enable line stats (~1.5 hours of API budget)");
    expect(optInPresentation("bitbucket", "commitStats", view({ estimatedHours: 12 })).ctaLabel).toBe("Enable line stats (~12 hours of API budget)");
    expect(optInPresentation("prov-alpha", "commitStats", view({ estimatedHours: 0 })).ctaLabel).toBe("Enable line stats (~0 hours of API budget)");
  });

  it("describes the cost with the pending count, requests per item and hourly budget", () => {
    const p = optInPresentation("prov-alpha", "commitStats", view());
    expect(p.title).toBe("Line stats");
    expect(p.description).toContain("1,200 commits waiting");
    expect(p.description).toContain("1 request per commit");
    expect(p.description).toContain("800 requests per hour");
    expect(p.description).toContain("about 1.5 hours");
    expect(optInPresentation("prov-alpha", "commitStats", view({ pendingItems: 0 })).description).toContain("no commits waiting right now");
    expect(optInPresentation("prov-alpha", "commitStats", view({ pendingItems: 1, requestsPerItem: 2 })).description).toContain("2 requests per commit, with 1 commit waiting");
  });

  it("adds the provider's own explanation when it has one", () => {
    expect(optInPresentation("bitbucket", "commitStats", view()).description).toMatch(/^Bitbucket's commit listing has no line counts/);
    expect(optInPresentation("prov-alpha", "commitStats", view()).description).toMatch(/^Counts the lines added and deleted/);
  });

  it("has a generic fallback for another capability", () => {
    const p = optInPresentation("prov-alpha", "reviewComments", view({ capability: "reviewComments", estimatedHours: 3.2 }));
    expect(p.title).toBe("Review comments");
    expect(p.ctaLabel).toBe("Enable review comments (~3.2 hours of API budget)");
    expect(optInPresentation("prov-alpha", "fooBar", view({ capability: "fooBar" })).ctaLabel).toBe("Enable foo bar (~1.5 hours of API budget)");
  });

  it("states what an enabled opt-in still has to fetch", () => {
    expect(optInStatusText(view())).toBe("Off.");
    expect(optInStatusText(view({ enabled: true }))).toBe("On. 1,200 items still to fetch, about 1.5 hours of API budget.");
    expect(optInStatusText(view({ enabled: true, pendingItems: 0 }))).toContain("Everything is collected");
  });
});

describe("issues", () => {
  it("labels workspace_scope and gives a provider-specific hint with a generic fallback", () => {
    expect(issueLabel("workspace_scope")).toBe("Workspace not covered by this token");
    expect(issueHint("bitbucket", "workspace_scope")).toContain("workspace admin");
    expect(issueHint("prov-alpha", "workspace_scope")).toContain("Connect a credential that covers it");
    expect(issueHint(undefined, "workspace_scope")).toContain("Connect a credential that covers it");
    expect(issueHint("bitbucket", "rate_limited")).toBeNull();
    expect(issueLabel("brand_new_code")).toBe("Brand new code");
  });
});

describe("capability labels", () => {
  it("labels known capabilities, support levels, cost hints and date kinds, and humanizes the rest", () => {
    expect(capabilityLabel("commitStats")).toBe("Line stats (lines added and deleted)");
    expect(capabilityLabel("contributionCalendar")).toBe("Contribution calendar");
    expect(capabilityLabel("someNewThing")).toBe("Some new thing");
    expect(supportLabel("native")).toBe("Supported");
    expect(supportLabel("unavailable")).toBe("Not available");
    expect(supportLabel("half_way")).toBe("Half way");
    expect(costHintLabel("expensive")).toBe("Many requests (opt-in)");
    expect(costHintLabel("odd_cost")).toBe("Odd cost");
    expect(commitDateKindLabel("unknown")).toContain("does not say");
    expect(commitDateKindLabel("author")).toBe("Author date");
  });
});

describe("Wrapped provider helpers (P5)", () => {
  it("labels the out_of_scope reason", () => {
    expect(notCollectedReasonLabel("out_of_scope")).toBe("Outside what this account can see.");
  });

  it("draws known initials and derives the others from the label", () => {
    expect(providerInitials("github")).toBe("GH");
    expect(providerInitials("bitbucket")).toBe("BB");
    expect(providerInitials("gitlab")).toBe("GL");
    expect(providerInitials("prov-alpha")).toBe("PA");
    expect(providerInitials("forge")).toBe("FO");
    expect(providerInitials("github", "Example Forge")).toBe("EF");
    expect(providerInitials("---")).toBe("UN");
  });

  it("replaces every {provider} token with the display name", () => {
    expect(resolveProviderToken("Most of it on {provider}.", "github")).toBe("Most of it on GitHub.");
    expect(resolveProviderToken("{provider}, then {provider}", "bitbucket")).toBe("Bitbucket, then Bitbucket");
    expect(resolveProviderToken("On {provider}.", "prov-alpha")).toBe("On Prov alpha.");
    expect(resolveProviderToken("On {provider}.", "prov-alpha", "Alpha Forge")).toBe("On Alpha Forge.");
    expect(resolveProviderToken("On {provider}.", undefined)).toBe("On one code host.");
    expect(resolveProviderToken("No token here.", "github")).toBe("No token here.");
  });
});

// A bare "api" scope (full read-write access) must never be what GitLab copy asks for; "read_api" and "API" are fine.
const BARE_API_SCOPE = /\bapi\b/;

function allText(p: { title: string; summary: string; steps: string[]; raiseCoverage: string; unavailableHint: string }): string {
  return [p.title, p.summary, ...p.steps, p.raiseCoverage, p.unavailableHint].join(" ");
}

describe("GitLab (P7)", () => {
  it("names the provider", () => {
    expect(providerLabel("gitlab")).toBe("GitLab");
    expect(providerLabel("gitlab", "GitLab (self-managed)")).toBe("GitLab (self-managed)");
  });

  it("has the personal access token entry with the two read scopes and the fine-grained note", () => {
    const p = authMethodPresentation("gitlab", "gitlab_pat", TOKEN_SHAPE);
    expect(p.title).toBe("Personal access token");
    expect(authMethodLabel("gitlab", "gitlab_pat")).toBe("Personal access token");
    const steps = p.steps.join(" ");
    expect(p.steps.length).toBeGreaterThanOrEqual(3);
    expect(steps).toContain("Preferences → Access tokens");
    expect(steps).toContain("read_api");
    expect(steps).toContain("read_user");
    expect(steps).toContain("expiry");
    expect(steps).toMatch(/fine-grained token, which is not supported yet/);
    expect(p.summary).toContain("Fine-grained personal access tokens are not supported yet");
    expect(p.summary).toContain("16.0");
    expect(p.raiseCoverage).toContain("member of the projects");
    expect(p.raiseCoverage).toMatch(/projects you left.*cannot be read/);
    expect(allText(p)).not.toMatch(BARE_API_SCOPE);
  });

  it("has the OAuth entry whose unavailable hint names the server variables, scopes and setup guide", () => {
    const p = authMethodPresentation("gitlab", "gitlab_oauth", OAUTH_SHAPE);
    expect(p.title).toBe("Sign in with GitLab");
    expect(p.steps).toEqual([]);
    expect(p.unavailableHint).toContain("ODW_GITLAB_CLIENT_ID");
    expect(p.unavailableHint).toContain("ODW_GITLAB_CLIENT_SECRET");
    expect(p.unavailableHint).toContain("docs/gitlab-setup.md");
    expect(p.unavailableHint).toContain("read_api and read_user");
    expect(p.unavailableHint).toContain("PKCE");
    // Not the generic fallback, which shares the title.
    expect(p.unavailableHint).not.toBe(authMethodPresentation("prov-alpha", "gitlab_oauth", OAUTH_SHAPE).unavailableHint);
    expect(p.summary).toContain("read_api and read_user");
    expect(allText(p)).not.toMatch(BARE_API_SCOPE);
  });

  it("falls back to neutral text for a GitLab method this table does not know", () => {
    expect(authMethodPresentation("gitlab", "gitlab_fine_grained", TOKEN_SHAPE).title).toBe("GitLab access token");
    expect(authMethodLabel("gitlab", "gitlab_fine_grained")).toBe("Gitlab fine grained");
  });

  it("has its own write-scope warning that asks for a read-only token", () => {
    const own = writeScopeWarning("gitlab");
    const generic = writeScopeWarning("prov-alpha").replace("Prov alpha", "GitLab");
    expect(own).not.toBe(generic);
    expect(own).toContain("read_api and read_user");
    expect(own).toMatch(/for example api or write_repository/);
    expect(own).toContain("Create a read-only token");
    expect(own).toContain("never writes");
  });

  it("points manual revoke at the token page of the connection's own instance", () => {
    const hosted = manualRevokeHelp("gitlab", "https://gitlab.com");
    expect(hosted.url).toBe("https://gitlab.com/-/user_settings/personal_access_tokens");
    expect(hosted.text).toBe("Revoke the token or application under Preferences → Access tokens / Applications on your GitLab instance.");
    // A self-managed instance links to itself, never to gitlab.com, and keeps a sub-path install.
    expect(manualRevokeHelp("gitlab", "https://gitlab.example.com").url).toBe("https://gitlab.example.com/-/user_settings/personal_access_tokens");
    expect(manualRevokeHelp("gitlab", "https://code.example.com/gitlab/").url).toBe(
      "https://code.example.com/gitlab/-/user_settings/personal_access_tokens",
    );
    expect(manualRevokeHelp("gitlab", "https://code.example.com/gitlab/api/v4").url).toBe(
      "https://code.example.com/gitlab/-/user_settings/personal_access_tokens",
    );
    expect(manualRevokeHelp("gitlab", "http://192.0.2.10:8080").url).toBe("http://192.0.2.10:8080/-/user_settings/personal_access_tokens");
  });

  it("drops credentials, query and fragment and links only http(s) instance URLs", () => {
    expect(manualRevokeHelp("gitlab", "https://user:secret@gitlab.example.com/?a=1#x").url).toBe(
      "https://gitlab.example.com/-/user_settings/personal_access_tokens",
    );
    for (const bad of ["javascript:alert(1)", "ftp://gitlab.example.com", "gitlab.example.com", "not a url", "", null, undefined]) {
      const help = manualRevokeHelp("gitlab", bad);
      expect(help.url).toBeNull();
      expect(help.text).toContain("GitLab instance");
    }
  });

  it("gives the minimum-version text for a failed credential check, and nothing else", () => {
    expect(checkFailureMessage("gitlab", "instance_version_too_old")).toBe("This GitLab instance is older than 16.0. Ask your administrator to upgrade.");
    expect(checkFailureMessage("github", "instance_version_too_old")).toBe("This GitHub Enterprise Server is older than 3.9. Ask your administrator to upgrade.");
    // Sync-time hints ("sync again") are not reused for other codes or providers without a specific text.
    expect(checkFailureMessage("gitlab", "missing_scope")).toBeNull();
    expect(checkFailureMessage("bitbucket", "instance_version_too_old")).toBeNull();
    expect(checkFailureMessage("prov-alpha", "instance_version_too_old")).toBeNull();
    expect(checkFailureMessage(null, "instance_version_too_old")).toBeNull();
  });

  it("gives provider-specific issue hints with neutral fallbacks", () => {
    expect(issueHint("gitlab", "instance_version_too_old")).toBe("This GitLab instance is older than 16.0. Ask your administrator to upgrade.");
    expect(issueHint("gitlab", "missing_scope")).toContain("read_api and read_user");
    expect(issueHint("gitlab", "missing_scope")).not.toMatch(BARE_API_SCOPE);
    expect(issueHint("gitlab", "workspace_scope")).toContain("Connect a credential that covers it");
    expect(issueHint("gitlab", "rate_limited")).toBeNull();
    const generic = issueHint("prov-alpha", "instance_version_too_old");
    expect(generic).toContain("older than the oldest version");
    expect(generic).not.toMatch(/GitLab|GitHub|16\.0|3\.9/);
    expect(issueHint(undefined, "instance_version_too_old")).toBe(generic);
    expect(issueHint("prov-alpha", "missing_scope")).toBeNull();
    expect(issueLabel("instance_version_too_old")).toBe("The self-managed instance is older than the oldest supported version");
  });

  it("labels the GitLab rate-limit buckets and keeps the existing ones", () => {
    expect(rateLimitBucketLabel("api")).toBe("API");
    expect(rateLimitBucketLabel("projects_list")).toBe("Project listing");
    expect(rateLimitBucketLabel("project_get")).toBe("Project lookups");
    expect(rateLimitBucketLabel("rest")).toBe("REST API");
    expect(rateLimitBucketLabel("graphql")).toBe("GraphQL API");
    expect(rateLimitBucketLabel("unknown_bucket")).toBe("Unknown bucket");
  });

  it("explains the line-stats opt-in cost", () => {
    const d = optInPresentation("gitlab", "commitStats", view()).description;
    expect(d).toMatch(/^GitLab's commit listing/);
    expect(d).toContain("one request per commit");
    expect(d).toContain("merge commits are skipped");
    expect(d).toContain("1,200 commits waiting");
  });

  it("uses no extra token-form fields", () => {
    expect(extraFieldPresentation("gitlab", "gitlab_pat", "username")).toMatchObject({ label: "Username", inputType: "text" });
  });
});

describe("GitHub Enterprise Server wording (P7)", () => {
  it("does not tie GitHub copy to github.com only", () => {
    expect(authMethodPresentation("github", "github_app_user", OAUTH_SHAPE).unavailableHint).toContain("GitHub (or your GitHub Enterprise Server)");
    expect(authMethodPresentation("github", "fine_grained_pat", TOKEN_SHAPE).steps[0]).toContain("GitHub or your GitHub Enterprise Server");
    expect(authMethodPresentation("github", "classic_pat_full", { ...TOKEN_SHAPE, access: "read_write" }).steps[0]).toContain(
      "GitHub or your GitHub Enterprise Server",
    );
    expect(writeScopeWarning("github")).toContain("GitHub (or your GitHub Enterprise Server)");
    expect(manualRevokeHelp("github").text).toContain("GitHub Enterprise Server");
    expect(manualRevokeHelp("github", "https://api.github.com").url).toBe("https://github.com/settings/applications");
    expect(manualRevokeHelp("github", "https://ghe.example.com").url).toBe("https://ghe.example.com/settings/applications");
    expect(manualRevokeHelp("github", "https://ghe.example.com/api/v3/").url).toBe("https://ghe.example.com/settings/applications");
    expect(manualRevokeHelp("github").url).toBeNull();
  });

  it("hints at the minimum GHES version", () => {
    expect(issueHint("github", "instance_version_too_old")).toContain("3.9");
  });
});

describe("repository caveats", () => {
  it("labels filtered mode and the cost-cap stop with short badges and how-to text", () => {
    expect(issueBadgeLabel("filtered_mode")).toBe("Filtered mode");
    expect(issueBadgeLabel("repo_too_large")).toBe("Filtered mode");
    expect(issueBadgeLabel("heuristic_stop")).toBe("Partly synced");
    expect(issueBadgeLabel("rate_limited")).toBe(issueLabel("rate_limited"));
    expect(issueHint("prov-alpha", "heuristic_stop")).toBe("This repository's history is large; sync continues where it stopped on the next run.");
    expect(issueHint("prov-alpha", "filtered_mode")).toBe("Only your own commits are listed for this large repository.");
    expect(issueHint("bitbucket", "repo_too_large")).toBe(issueHint(null, "filtered_mode"));
  });

  it("links the hosted Bitbucket settings from its API host", () => {
    expect(manualRevokeHelp("bitbucket", "https://api.bitbucket.org").url).toBe("https://bitbucket.org/account/settings/");
    expect(manualRevokeHelp("bitbucket", "https://api.bitbucket.org/2.0").url).toBe("https://bitbucket.org/account/settings/");
  });
});

describe("coverage reasons and caveats (P8)", () => {
  it("names the cost-cap stop and the filtered-mode caveat in words", () => {
    expect(coverageReasonLabel("heuristic_stop")).toBe(
      "History only partly read: the commit walk stopped at its page cap and continues on the next sync",
    );
    expect(coverageCaveatLabel("filtered_mode")).toBe(
      "Filtered mode (very large history): only your own commits are listed, so co-authored commits there are not seen",
    );
  });

  it("falls back to readable text for an unknown code", () => {
    expect(coverageCaveatLabel("some_new_caveat")).not.toContain("_");
    expect(coverageReasonLabel("some_new_reason")).not.toContain("_");
  });
});

describe("lookup providers (P3)", () => {
  it("offers the marker's lanes this bundle knows, in the server's order, else the default lane", () => {
    expect(LOOKUP_PROVIDER_IDS).toEqual(["github"]);
    expect(lookupProviderIds(null)).toEqual(["github"]);
    expect(lookupProviderIds([])).toEqual(["github"]);
    expect(lookupProviderIds(["example-forge"])).toEqual(["github"]);
    expect(lookupProviderIds(["github", "gitlab"])).toEqual(["github", "gitlab"]);
    expect(lookupProviderIds(["gitlab", "example-forge", "gitlab", "github"])).toEqual(["gitlab", "github"]);
  });

  it("checks GitLab usernames like the server (dots and underscores, no .git or .atom ending, at most 39)", () => {
    const gl = lookupProviderRules("gitlab");
    expect(gl?.minYear).toBe(2012);
    for (const ok of ["octocat", "example_user", "example.user", "_x", "a".repeat(39)]) expect(gl?.isLogin(ok), ok).toBe(true);
    for (const bad of ["", "-x", "x-", "x.", "a..b", "x.git", "x.atom", "a".repeat(40), "a/b"]) expect(gl?.isLogin(bad), bad).toBe(false);
    const gh = lookupProviderRules("github");
    expect(gh?.minYear).toBe(2008);
    expect(gh?.isLogin("example_user")).toBe(false);
    expect(lookupProviderRules("example-forge")).toBeNull();
  });
});
