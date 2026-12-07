// Token connect body with the method's extra plain fields (P4). Pure, so it is unit-tested without a DOM.
// Type-only imports: the api-client module creates the auth client at load time.
import type { AuthMethodView, TokenConnectRequest, TokenExtraField } from "../api-client";

const KNOWN_FIELDS: readonly TokenExtraField[] = ["email", "username", "resourceOwner"];

/** The method's extra fields the client knows how to send, deduplicated, in server order. */
export function tokenExtraFields(method: Pick<AuthMethodView, "extraFields">): TokenExtraField[] {
  const out: TokenExtraField[] = [];
  for (const f of method.extraFields ?? []) if (KNOWN_FIELDS.includes(f) && !out.includes(f)) out.push(f);
  return out;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trimmed value of an extra field, or null when it is empty, too long or (for an email input) not an email. */
export function extraFieldValue(raw: string, inputType: "email" | "text"): string | null {
  const v = raw.trim();
  if (v === "" || v.length > 254) return null;
  if (inputType === "email" && !EMAIL_RE.test(v)) return null;
  return v;
}

/**
 * Token connect body: exactly the method's listed extra fields (the server rejects unlisted ones), each trimmed.
 * Returns null while a listed field is missing or invalid.
 */
export function tokenConnectBody(
  base: { provider: string; authMethodId: string; token: string; acknowledgeWriteScope?: boolean; instanceBaseUrl?: string },
  fields: readonly TokenExtraField[],
  values: Readonly<Partial<Record<TokenExtraField, string>>>,
  inputType: (field: TokenExtraField) => "email" | "text",
): TokenConnectRequest | null {
  const body: TokenConnectRequest = { ...base };
  for (const f of fields) {
    const v = extraFieldValue(values[f] ?? "", inputType(f));
    if (v === null) return null;
    body[f] = v;
  }
  return body;
}
