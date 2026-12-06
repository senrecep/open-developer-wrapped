// Provider-specific copy lives only in this folder (R12); these tests pin the known entries and the generic fallbacks.
import { describe, expect, it } from "vitest";
import {
  notCollectedReasonLabel,
  providerInitials,
  resolveProviderToken,
  authMethodLabel,
  authMethodPresentation,
  capabilityLabel,
  commitDateKindLabel,
  costHintLabel,
  extraFieldPresentation,
  issueHint,
  issueLabel,
  manualRevokeHelp,
  optInPresentation,
  optInStatusText,
  providerLabel,
  supportLabel,
  tokenExpiryNote,
} from "./index";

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
    expect(providerLabel("prov-alpha")).toBe("Prov alpha");
    const p = authMethodPresentation("prov-alpha", "some_token", TOKEN_SHAPE);
    expect(p.title).toBe("Prov alpha access token");
    expect(p.steps).toHaveLength(1);
    expect(authMethodPresentation("bitbucket", "unknown_method", OAUTH_SHAPE).title).toBe("Sign in with Bitbucket");
    expect(authMethodLabel("prov-alpha", "some_token")).toBe("Some token");
    expect(manualRevokeHelp("prov-alpha").url).toBeNull();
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
