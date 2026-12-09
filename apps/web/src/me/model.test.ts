import { describe, expect, it } from "vitest";
import { isUserPagePath, readSignInMarker, safeCallbackPath, SIGN_IN_ERROR_FALLBACK, signInErrorText, signInStartErrorText } from "./model";

function doc(attrs: Record<string, string> | null): Pick<Document, "querySelector"> {
  return {
    querySelector: () => (attrs === null ? null : ({ getAttribute: (k: string) => attrs[k] ?? null } as unknown as Element)),
  } as Pick<Document, "querySelector">;
}

const PROVIDERS = JSON.stringify([{ id: "acme", name: "Acme" }]);

describe("readSignInMarker", () => {
  it("is off without the marker, with another content, or without a valid provider", () => {
    expect(readSignInMarker(doc(null)).enabled).toBe(false);
    expect(readSignInMarker(undefined).enabled).toBe(false);
    expect(readSignInMarker(doc({ content: "off", "data-providers": PROVIDERS })).enabled).toBe(false);
    expect(readSignInMarker(doc({ content: "on" })).enabled).toBe(false);
    expect(readSignInMarker(doc({ content: "on", "data-providers": "not json" })).enabled).toBe(false);
    expect(readSignInMarker(doc({ content: "on", "data-providers": JSON.stringify([{ id: "<script>", name: "x" }]) })).enabled).toBe(false);
  });

  it("lists the server's providers and the claims flag", () => {
    expect(readSignInMarker(doc({ content: "on", "data-providers": PROVIDERS, "data-claims": "on" }))).toEqual({
      enabled: true,
      providers: [{ id: "acme", name: "Acme" }],
      claims: true,
    });
    expect(readSignInMarker(doc({ content: "on", "data-providers": PROVIDERS })).claims).toBe(false);
  });
});

describe("signInErrorText", () => {
  it("maps the known codes, never echoes an unknown one", () => {
    expect(signInErrorText(null)).toBeNull();
    expect(signInErrorText("signup_disabled")).toMatch(/does not accept new accounts/);
    // The code the OAuth callback carries while setup is pending (pinned server-side in oauth-sign-in.test.ts).
    expect(signInErrorText("OWNER_SETUP_PENDING")).toMatch(/not set up yet/);
    expect(signInErrorText("access_denied")).toMatch(/cancelled/);
    expect(signInErrorText("state_mismatch")).toMatch(/Start it again/);
    expect(signInErrorText("<img src=x>")).toBe(SIGN_IN_ERROR_FALLBACK);
    expect(signInErrorText("constructor")).toBe(SIGN_IN_ERROR_FALLBACK);
  });
});

describe("signInStartErrorText", () => {
  it("shows the setup message for the 403 OWNER_SETUP_PENDING at sign-in start, a generic one otherwise", () => {
    expect(signInStartErrorText("OWNER_SETUP_PENDING")).toMatch(/not set up yet/);
    expect(signInStartErrorText("sign_in_unavailable")).toMatch(/not available right now/);
    expect(signInStartErrorText(null)).toMatch(/not available right now/);
  });
});

describe("safeCallbackPath and isUserPagePath", () => {
  it("keeps same-origin paths only", () => {
    expect(safeCallbackPath("/me/settings?reauth=1")).toBe("/me/settings?reauth=1");
    for (const bad of ["//evil.example", "https://evil.example/", "javascript:alert(1)", "/\\evil", "me"]) expect(safeCallbackPath(bad)).toBe("/me");
  });

  it("recognises a published page address", () => {
    expect(isUserPagePath("/u/AAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
    expect(isUserPagePath("/u/short")).toBe(false);
  });
});
