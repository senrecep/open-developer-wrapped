import { describe, expect, it } from "vitest";
import { ApiError, errorMessage, replacePrompt } from "../api-client";
import { connectErrorMessage } from "./connect-error";
import { HOSTED_API_PROVIDER, SELF_MANAGED_PROVIDER } from "./fixtures/providers";

const tooOld = new ApiError(422, "instance_version_too_old", null);

describe("connectErrorMessage", () => {
  it("shows the provider's minimum version when the instance is too old", () => {
    expect(connectErrorMessage(SELF_MANAGED_PROVIDER.id, tooOld)).toBe("This GitLab instance is older than 16.0. Ask your administrator to upgrade.");
    expect(connectErrorMessage(HOSTED_API_PROVIDER.id, tooOld)).toBe("This GitHub Enterprise Server is older than 3.9. Ask your administrator to upgrade.");
  });

  it("falls back to the generic message for providers without a specific text", () => {
    expect(connectErrorMessage("prov-alpha", tooOld)).toBe("This server's provider instance is older than the minimum version ODW supports.");
    expect(connectErrorMessage("prov-alpha", tooOld)).toBe(errorMessage(tooOld));
  });

  it("keeps the generic message for other codes and non-API errors", () => {
    const scope = new ApiError(400, "missing_scope", null);
    expect(connectErrorMessage(SELF_MANAGED_PROVIDER.id, scope)).toBe(errorMessage(scope));
    expect(connectErrorMessage(SELF_MANAGED_PROVIDER.id, new Error("boom"))).toBe("Something went wrong. Please try again.");
  });
});

describe("replacePrompt", () => {
  it("reads the connection a 409 token connect would replace", () => {
    const details = { connectionId: "c1", label: null, login: "octocat", resourceOwner: "example-org" };
    expect(replacePrompt(new ApiError(409, "would_replace", null, details))).toEqual({ kind: "would_replace", ...details });
    expect(replacePrompt(new ApiError(409, "legacy_owner_choice", null, { ...details, label: "Mine", resourceOwner: null }))).toEqual({
      kind: "legacy_owner_choice",
      ...details,
      label: "Mine",
      resourceOwner: null,
    });
    // An older server sends no owner.
    expect(replacePrompt(new ApiError(409, "would_replace", null, { connectionId: "c1", login: "octocat" }))?.resourceOwner).toBeNull();
  });

  it("is null for other errors and for answers without the connection", () => {
    expect(replacePrompt(new ApiError(409, "already_connected"))).toBeNull();
    expect(replacePrompt(new ApiError(422, "would_replace", null, { connectionId: "c1", login: "octocat" }))).toBeNull();
    expect(replacePrompt(new ApiError(409, "would_replace"))).toBeNull();
    expect(replacePrompt(new Error("x"))).toBeNull();
  });

  it("has a message for every new connect error code", () => {
    for (const code of ["would_replace", "legacy_owner_choice", "unknown_resource_owner"]) {
      expect(errorMessage(new ApiError(409, code))).not.toMatch(/^Request failed/);
    }
  });
});
