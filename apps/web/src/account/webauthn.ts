// WebAuthn JSON <-> browser conversion for passkey enrollment on /settings/security. The server sends the creation
// options as JSON (binary fields in base64url) and expects the new credential back in the same JSON shape; the browser
// API works with ArrayBuffers. Hand-written so the bundle needs no extra dependency.

/** Creation options as the server sends them (the W3C PublicKeyCredentialCreationOptionsJSON shape). */
export interface CreationOptionsJSON {
  challenge: string;
  rp: { name: string; id?: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  excludeCredentials?: { id: string; type: "public-key"; transports?: string[] }[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  extensions?: Record<string, unknown>;
}

/** The new credential in the JSON shape the server verifies (W3C RegistrationResponseJSON). */
export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: string;
  authenticatorAttachment?: string;
  clientExtensionResults: Record<string, unknown>;
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}

export function bufferToBase64url(buf: ArrayBuffer | ArrayBufferView): string {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlToBuffer(s: string): ArrayBuffer {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new TypeError("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** JSON creation options -> the dictionary `navigator.credentials.create({ publicKey })` takes. */
export function toCreationOptions(json: CreationOptionsJSON): PublicKeyCredentialCreationOptions {
  const options: PublicKeyCredentialCreationOptions = {
    challenge: base64urlToBuffer(json.challenge),
    rp: json.rp,
    user: { id: base64urlToBuffer(json.user.id), name: json.user.name, displayName: json.user.displayName },
    pubKeyCredParams: json.pubKeyCredParams,
    excludeCredentials: (json.excludeCredentials ?? []).map((c) => ({
      id: base64urlToBuffer(c.id),
      type: c.type,
      ...(c.transports ? { transports: c.transports as AuthenticatorTransport[] } : {}),
    })),
  };
  if (json.timeout !== undefined) options.timeout = json.timeout;
  if (json.attestation !== undefined) options.attestation = json.attestation;
  if (json.authenticatorSelection !== undefined) options.authenticatorSelection = json.authenticatorSelection;
  if (json.extensions !== undefined) options.extensions = json.extensions as AuthenticationExtensionsClientInputs;
  return options;
}

/** The subset of a created PublicKeyCredential this module reads (lets tests pass a plain object). */
export interface CreatedCredential {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  response: { clientDataJSON: ArrayBuffer; attestationObject: ArrayBuffer; getTransports?: () => string[] };
  getClientExtensionResults: () => AuthenticationExtensionsClientOutputs;
}

/** A created credential -> the JSON the server verifies. */
export function toRegistrationJSON(cred: CreatedCredential): RegistrationResponseJSON {
  const transports = typeof cred.response.getTransports === "function" ? cred.response.getTransports() : undefined;
  const json: RegistrationResponseJSON = {
    id: cred.id,
    rawId: bufferToBase64url(cred.rawId),
    type: cred.type,
    clientExtensionResults: { ...cred.getClientExtensionResults() },
    response: {
      clientDataJSON: bufferToBase64url(cred.response.clientDataJSON),
      attestationObject: bufferToBase64url(cred.response.attestationObject),
      ...(transports ? { transports } : {}),
    },
  };
  if (cred.authenticatorAttachment) json.authenticatorAttachment = cred.authenticatorAttachment;
  return json;
}

/** True when this browser can create passkeys at all. */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && typeof navigator.credentials?.create === "function";
}

/** Runs the browser's create ceremony for the server's options and returns the credential as JSON. */
export async function createPasskey(options: CreationOptionsJSON): Promise<RegistrationResponseJSON> {
  const cred = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
  if (cred === null) throw new DOMException("No credential was created.", "NotAllowedError");
  return toRegistrationJSON(cred as unknown as CreatedCredential);
}

/** User-facing text for a failed create ceremony (cancelled, already registered, unsupported). */
export function ceremonyErrorMessage(e: unknown): string {
  const name = e instanceof DOMException || (e instanceof Error && e.name) ? (e as Error).name : "";
  if (name === "InvalidStateError") return "This authenticator already holds a passkey for this account.";
  if (name === "NotAllowedError" || name === "AbortError") return "Passkey creation was cancelled or timed out.";
  if (name === "NotSupportedError") return "This browser or authenticator does not support passkeys.";
  if (name === "SecurityError") return "Passkeys are not available on this address. Open the app at its configured public URL.";
  return "The passkey could not be created.";
}
