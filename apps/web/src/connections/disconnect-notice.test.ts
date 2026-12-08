import { describe, expect, it } from "vitest";
import type { DisconnectResponse, DisconnectRevoke } from "../api-client";
import { disconnectNotice } from "./disconnect-notice";
import { HOSTED_API_PROVIDER, SELF_MANAGED_PROVIDER } from "./fixtures/providers";

const SELF_MANAGED_URL = "https://code.example.com/git";
const P = SELF_MANAGED_PROVIDER;
const result = (revoke: DisconnectRevoke, over: Partial<DisconnectResponse> = {}): DisconnectResponse => ({
  revoke,
  dataDeleted: false,
  instanceBaseUrl: SELF_MANAGED_URL,
  ...over,
});
const notice = (r: DisconnectResponse, provider: { id: string; name: string } = P) => disconnectNotice(r, provider.id, provider.name, "octocat");

const STILL_VALID = /It (stays|may still be) valid until you revoke it/;

describe("disconnectNotice", () => {
  it("revoked: confirms the revoke and offers no manual steps", () => {
    const n = notice(result("revoked", { dataDeleted: true }));
    expect(n).toEqual({ tone: "ok", text: `Disconnected octocat. The credential was revoked at ${P.name}. Its synced data was deleted.` });
  });

  it("not_supported: says the credential stays valid and links the instance's settings", () => {
    const n = notice(result("not_supported"));
    expect(n.tone).toBe("info");
    expect(n.text).toMatch(
      new RegExp(`^Disconnected octocat\\. Its synced data was kept\\. ${P.name} does not let this server revoke the credential\\. It stays valid until you revoke it\\. `),
    );
    expect(n.link).toEqual({ href: `${SELF_MANAGED_URL}${P.tokensPath}`, label: "Open settings" });
  });

  it("failed: says the credential may still be valid until revoked", () => {
    const n = notice(result("failed", { dataDeleted: true }));
    expect(n.tone).toBe("info");
    expect(n.text).toContain(`Its synced data was deleted. Revoking the credential at ${P.name} failed. It may still be valid until you revoke it. `);
    expect(n.link?.href).toBe(`${SELF_MANAGED_URL}${P.tokensPath}`);
  });

  it("skipped_instance_changed: explains nothing was sent and the credential stays valid on that instance", () => {
    const n = notice(result("skipped_instance_changed"));
    expect(n.tone).toBe("info");
    expect(n.text).toContain(
      `The credential was not revoked: this connection belongs to a different ${P.name} instance than the one this server is now configured for, so ODW sent it nowhere. It stays valid until you revoke it on that instance.`,
    );
    // The link goes to the connection's own (old) instance, from the response, not the currently configured one.
    expect(n.link?.href).toBe(`${SELF_MANAGED_URL}${P.tokensPath}`);
  });

  it("no_credentials: says nothing was stored to revoke, never that the provider cannot revoke (SC-3)", () => {
    const n = notice(result("no_credentials"));
    expect(n.tone).toBe("info");
    expect(n.text).toContain(`This server held no credential for this connection any more, so it had nothing to revoke at ${P.name}.`);
    expect(n.text).not.toContain("does not let this server revoke");
    expect(n.link?.href).toBe(`${SELF_MANAGED_URL}${P.tokensPath}`);
  });

  it("every non-revoked result, including one this client does not know yet, says the credential may still work", () => {
    const unknown = "some_future_result" as DisconnectRevoke;
    for (const revoke of ["not_supported", "failed", "skipped_instance_changed", "no_credentials", unknown] as DisconnectRevoke[]) {
      const n = notice(result(revoke));
      expect(n.text).toMatch(STILL_VALID);
      expect(n.text).not.toContain("was revoked at");
    }
  });

  it("follows the help text with the manual-revoke steps", () => {
    expect(notice(result("failed")).text).toMatch(/Preferences → Access tokens \/ Applications on your GitLab instance\.$/);
  });

  it("links the hosted web settings for a hosted API instance URL", () => {
    const n = notice(result("not_supported", { instanceBaseUrl: HOSTED_API_PROVIDER.apiBaseUrl }), HOSTED_API_PROVIDER);
    expect(n.link?.href).toBe(HOSTED_API_PROVIDER.settingsUrl);
  });

  it("leaves out the link when the instance URL is not http(s), never falling back to the hosted service", () => {
    for (const instanceBaseUrl of ["javascript:alert(1)", "", "not a url"]) {
      const n = notice(result("not_supported", { instanceBaseUrl }));
      expect(n.link).toBeUndefined();
      expect(n.text).toMatch(STILL_VALID);
    }
  });

  it("an unknown provider gets generic steps and no link", () => {
    const n = disconnectNotice(result("not_supported"), "prov-alpha", "Prov Alpha", "octocat");
    expect(n.text).toContain("Revoke the credential in your Prov alpha account settings.");
    expect(n.link).toBeUndefined();
  });

  it("walCheckpoint pending: says the deleted data (or, keeping data, the credential) leaves the disk within a day", () => {
    const pending = notice(result("revoked", { dataDeleted: true, walCheckpoint: "pending" }));
    expect(pending.text).toBe(`Disconnected octocat. The credential was revoked at ${P.name}. Its synced data was deleted. Erasing it fully from disk finishes within a day.`);
    expect(notice(result("revoked", { dataDeleted: true })).text).not.toContain("from disk");
    expect(notice(result("revoked", { walCheckpoint: "pending" })).text).toBe(
      `Disconnected octocat. The credential was revoked at ${P.name}. Its synced data was kept. The deleted credential is erased fully from disk within a day.`,
    );
    expect(notice(result("revoked")).text).not.toContain("from disk");
  });
});
