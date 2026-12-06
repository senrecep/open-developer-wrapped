import { describe, expect, it } from "vitest";
import { base64urlToBuffer, bufferToBase64url, ceremonyErrorMessage, toCreationOptions, toRegistrationJSON, type CreatedCredential } from "./webauthn";

const bytes = (...b: number[]) => new Uint8Array(b).buffer;
const view = (b: ArrayBuffer | BufferSource) => [...new Uint8Array(b as ArrayBuffer)];

describe("base64url", () => {
  it("round-trips every padding length without '+', '/' or '='", () => {
    for (const input of [[], [0xfb], [0xfb, 0xff], [0xfb, 0xff, 0xbf], [0, 1, 2, 3, 250, 251, 252, 253, 254, 255]]) {
      const encoded = bufferToBase64url(new Uint8Array(input));
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(view(base64urlToBuffer(encoded))).toEqual(input);
    }
    expect(bufferToBase64url(bytes(0xfb, 0xff))).toBe("-_8");
    expect(bufferToBase64url(new Uint8Array([9, 0xfb, 0xff, 9]).subarray(1, 3))).toBe("-_8");
  });

  it("refuses text that is not base64url", () => {
    expect(() => base64urlToBuffer("a+b/")).toThrow(TypeError);
    expect(() => base64urlToBuffer("ab==")).toThrow(TypeError);
  });
});

describe("toCreationOptions", () => {
  it("decodes the challenge, user id and excluded credential ids and keeps the rest", () => {
    const options = toCreationOptions({
      challenge: "AQID",
      rp: { name: "Open Developer Wrapped", id: "localhost" },
      user: { id: "BAU", name: "admin@example.com", displayName: "Test Admin" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      timeout: 60000,
      attestation: "none",
      excludeCredentials: [{ id: "Bgc", type: "public-key", transports: ["internal"] }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      extensions: { credProps: true },
    });
    expect(view(options.challenge)).toEqual([1, 2, 3]);
    expect(view(options.user.id)).toEqual([4, 5]);
    expect(options.user.name).toBe("admin@example.com");
    expect(options.excludeCredentials?.map((c) => [view(c.id), c.transports])).toEqual([[[6, 7], ["internal"]]]);
    expect(options).toMatchObject({ rp: { id: "localhost" }, timeout: 60000, attestation: "none", extensions: { credProps: true } });
  });

  it("omits optional members the server did not send", () => {
    const options = toCreationOptions({ challenge: "AA", rp: { name: "x" }, user: { id: "AA", name: "a", displayName: "a" }, pubKeyCredParams: [] });
    expect(options.excludeCredentials).toEqual([]);
    expect("timeout" in options || "attestation" in options || "extensions" in options).toBe(false);
  });
});

describe("toRegistrationJSON", () => {
  it("encodes the binary fields and copies transports and attachment", () => {
    const cred: CreatedCredential = {
      id: "AQI",
      rawId: bytes(1, 2),
      type: "public-key",
      authenticatorAttachment: "platform",
      response: { clientDataJSON: bytes(3), attestationObject: bytes(4, 5), getTransports: () => ["internal"] },
      getClientExtensionResults: () => ({ credProps: { rk: true } }),
    };
    expect(toRegistrationJSON(cred)).toEqual({
      id: "AQI",
      rawId: "AQI",
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: { credProps: { rk: true } },
      response: { clientDataJSON: "Aw", attestationObject: "BAU", transports: ["internal"] },
    });
  });

  it("leaves out transports and attachment when the browser has none", () => {
    const json = toRegistrationJSON({
      id: "AQ",
      rawId: bytes(1),
      type: "public-key",
      authenticatorAttachment: null,
      response: { clientDataJSON: bytes(1), attestationObject: bytes(1) },
      getClientExtensionResults: () => ({}),
    });
    expect(json).not.toHaveProperty("authenticatorAttachment");
    expect(json.response).not.toHaveProperty("transports");
  });
});

describe("ceremonyErrorMessage", () => {
  it("explains cancel, duplicate and unsupported cases and never echoes the raw error", () => {
    expect(ceremonyErrorMessage(new DOMException("x", "NotAllowedError"))).toBe("Passkey creation was cancelled or timed out.");
    expect(ceremonyErrorMessage(new DOMException("x", "InvalidStateError"))).toBe("This authenticator already holds a passkey for this account.");
    expect(ceremonyErrorMessage(new DOMException("x", "NotSupportedError"))).toBe("This browser or authenticator does not support passkeys.");
    expect(ceremonyErrorMessage(new Error("secret detail"))).toBe("The passkey could not be created.");
    expect(ceremonyErrorMessage("nope")).toBe("The passkey could not be created.");
  });
});
