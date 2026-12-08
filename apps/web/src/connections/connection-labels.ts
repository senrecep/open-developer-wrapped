// How a connection is named on screen when one provider has several connections (P8-A31): two accounts of one code
// host, or the same account on two instances (github.com and a GitHub Enterprise Server). Pure, so it is unit-tested
// without a DOM. Type-only import: the api-client module creates the auth client at load time.
import type { ConnectionView, ReplacePrompt } from "../api-client";

/** The fields the names are built from (older servers send no instance or name fields). */
export type LabelSource = Pick<ConnectionView, "id" | "provider" | "login"> &
  Partial<Pick<ConnectionView, "label" | "instanceLabel" | "instanceBaseUrl" | "resourceOwner">>;

/** The user's name for the connection, trimmed; null when it has none. */
export function ownLabel(c: Pick<LabelSource, "label">): string | null {
  const v = c.label?.trim() ?? "";
  return v === "" ? null : v;
}

const instanceKey = (c: LabelSource) => c.instanceLabel ?? c.instanceBaseUrl ?? "";
const ownerOf = (c: LabelSource) => c.resourceOwner?.trim() ?? "";
/** The resource owner is the account itself (logins are case-insensitive): nothing to add to its name. */
const isOwnScope = (c: Pick<LabelSource, "login" | "resourceOwner">) =>
  (c.resourceOwner?.trim() ?? "") !== "" && c.resourceOwner?.trim().toLowerCase() === c.login.toLowerCase();
const loginKey =(c: LabelSource) => `${c.provider}\u0000${instanceKey(c)}\u0000${c.login.toLowerCase()}`;

/**
 * Ids of connections that share their provider, instance and login with another connection in `list` and carry a
 * resource owner (several fine-grained GitHub tokens of one account): only their names carry the owner.
 */
export function sharedLoginOwners(list: readonly LabelSource[]): Set<string> {
  const count = new Map<string, number>();
  for (const c of list) count.set(loginKey(c), (count.get(loginKey(c)) ?? 0) + 1);
  return new Set(
    list.filter((c) => (count.get(loginKey(c)) ?? 0) > 1 && ownerOf(c) !== "" && !isOwnScope(c)).map((c) => c.id),
  );
}

/** Providers whose connections in `list` span more than one instance: only their names carry the instance. */
export function multiInstanceProviders(list: readonly LabelSource[]): Set<string> {
  const seen = new Map<string, Set<string>>();
  for (const c of list) {
    let keys = seen.get(c.provider);
    if (keys === undefined) seen.set(c.provider, (keys = new Set()));
    keys.add(instanceKey(c));
  }
  return new Set([...seen].filter(([, keys]) => keys.size > 1).map(([provider]) => provider));
}

/**
 * One name per connection id: "<Provider> · <name or login>", followed by " (<resource owner>)" when another
 * connection shares the login (several fine-grained tokens of one account), by " (<instance>)" when that provider's
 * connections span several instances, and by " #<n>" (list order) when two names would still read the same. With one
 * connection per provider this is the familiar "<Provider> · <login>".
 */
export function connectionLabels(list: readonly LabelSource[], providerName: (providerId: string) => string): Map<string, string> {
  const multi = multiInstanceProviders(list);
  const owned = sharedLoginOwners(list);
  const base = list.map((c) => {
    const owner = owned.has(c.id) && ownLabel(c) === null ? ` (${ownerOf(c)})` : "";
    const instance = multi.has(c.provider) && instanceKey(c) !== "" ? ` (${instanceKey(c)})` : "";
    return `${providerName(c.provider)} · ${ownLabel(c) ?? c.login}${owner}${instance}`;
  });
  const total = new Map<string, number>();
  for (const b of base) total.set(b, (total.get(b) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    list.map((c, i) => {
      const b = base[i] ?? "";
      if ((total.get(b) ?? 0) < 2) return [c.id, b] as const;
      const n = (seen.get(b) ?? 0) + 1;
      seen.set(b, n);
      return [c.id, `${b} #${n}`] as const;
    }),
  );
}

/**
 * What tells this connection apart from the provider's others, for sentences that already name the provider and the
 * login ("Disconnect GitHub account octocat?"): its name in quotes and, when the provider spans several instances,
 * "on <instance>". Empty when neither applies.
 */
export function connectionDetail(c: LabelSource, list: readonly LabelSource[]): string {
  const parts: string[] = [];
  const name = ownLabel(c);
  if (name !== null) parts.push(`"${name}"`);
  else if (sharedLoginOwners(list).has(c.id)) parts.push(`for ${ownerOf(c)}`);
  if (multiInstanceProviders(list).has(c.provider) && instanceKey(c) !== "") parts.push(`on ${instanceKey(c)}`);
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

/**
 * The connection a 409 token connect names (would replace, or the legacy one), as its card does: its own name, or the
 * login followed by " (<resource owner>)" when it has one, so two fine-grained connections of one login read apart.
 */
export function replacePromptName(p: Pick<ReplacePrompt, "label" | "login" | "resourceOwner">): string {
  const own = ownLabel(p);
  if (own !== null) return own;
  const owner = p.resourceOwner?.trim() ?? "";
  return owner === "" || isOwnScope(p) ? p.login :`${p.login} (${owner})`;
}

/** Longest connection name the server accepts (PATCH /api/connections/:id). */
export const MAX_CONNECTION_LABEL_LENGTH = 64;

// C0 and C1 control characters, DEL, and the line and paragraph separators: refused by the server.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * The rename body for a typed name: `{ label }` trimmed, `{ label: null }` for an empty field (clears the name), or
 * null when the server would refuse it (too long or holding control characters).
 */
export function renameBody(raw: string): { label: string | null } | null {
  const v = raw.trim();
  if (v === "") return { label: null };
  if (v.length > MAX_CONNECTION_LABEL_LENGTH || CONTROL.test(v)) return null;
  return { label: v };
}
