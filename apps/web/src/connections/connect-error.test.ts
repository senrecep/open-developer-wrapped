import { describe, expect, it } from "vitest";
import { ApiError, errorMessage } from "../api-client";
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
