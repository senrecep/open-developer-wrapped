// Provider-specific copy for the web app (report §9.7, dependency rule R12). This is the only folder in apps/web that
// may name a provider: screens pass provider ids, auth method ids, coverage reasons, alias sources and issue codes
// through these functions and never branch on them. Every function has a generic fallback, because all of these key
// sets are open (a provider added later renders with neutral text until it gets its own entry here).

export interface MethodShape {
  kind: "oauth" | "token";
  access: "read_only" | "read_write";
  coverage: "single_owner" | "all_accessible" | "installations";
}

export interface MethodPresentation {
  /** Card title. */
  title: string;
  /** One-sentence summary under the title. */
  summary: string;
  /** Numbered steps shown on token methods (how to create the token). Empty for OAuth methods. */
  steps: string[];
  /** How to raise coverage when this method cannot see some repositories. */
  raiseCoverage: string;
  /** Shown when the server reports the method as unavailable (usually missing server configuration). */
  unavailableHint: string;
}

/** "sso_required" → "Sso required"; used for every unknown key. */
export function humanize(key: string): string {
  const text = key.replace(/[_-]+/g, " ").trim();
  return text === "" ? "Unknown" : text.charAt(0).toUpperCase() + text.slice(1);
}

function lookup<V>(table: Record<string, V>, key: string): V | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------------------------

const PROVIDER_NAMES: Record<string, string> = {
  github: "GitHub",
  bitbucket: "Bitbucket",
  gitlab: "GitLab",
};

/** Display name for a provider id; `displayName` from GET /api/providers wins when the caller has it. */
export function providerLabel(id: string, displayName?: string): string {
  return displayName ?? lookup(PROVIDER_NAMES, id) ?? humanize(id);
}

/**
 * Providers the public lookup (ODW_PUBLIC_LOOKUP) can answer for, in form order. The server decides what it serves;
 * this only says which provider the /lookup form asks for and which /lookup/:provider paths the page renders.
 */
export const LOOKUP_PROVIDER_IDS: readonly string[] = Object.freeze(["github"]);

/** What the /lookup form accepts for one provider; the server checks the login and the year again. */
export interface LookupProviderRules {
  /** First year the form offers (the provider's founding year). */
  minYear: number;
  /** Whether `login` (trimmed, without "@") has the provider's username shape, at most 39 characters. */
  isLogin(login: string): boolean;
  /** The username rule in words, for the form's error message. */
  loginHint: string;
}

const LOOKUP_RULES: Record<string, LookupProviderRules> = {
  github: {
    minYear: 2008,
    isLogin: (t) => /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(t),
    loginHint: "letters, digits and single hyphens, up to 39 characters",
  },
  gitlab: {
    minYear: 2012,
    isLogin: (t) => /^[a-z0-9_](?:[a-z0-9_.-]{0,37}[a-z0-9_])?$/i.test(t) && !/\.\.|\.(git|atom)$/i.test(t),
    loginHint: "letters, digits, underscores, dots and hyphens, up to 39 characters",
  },
};

/** The lookup rules of a provider this bundle knows, or null (an unknown provider has no lookup page). */
export function lookupProviderRules(id: string): LookupProviderRules | null {
  return lookup(LOOKUP_RULES, id) ?? null;
}

/**
 * The providers the /lookup form offers, in the server's order: the lanes the page marker lists (only those this
 * bundle has rules for), or {@link LOOKUP_PROVIDER_IDS} when the marker lists none (one lane, the P1 default).
 */
export function lookupProviderIds(fromMarker: readonly string[] | null): readonly string[] {
  const known = (fromMarker ?? []).filter((id, i, all) => lookupProviderRules(id) !== null && all.indexOf(id) === i);
  return known.length > 0 ? known : LOOKUP_PROVIDER_IDS;
}

const PROVIDER_INITIALS: Record<string, string> = {
  github: "GH",
  bitbucket: "BB",
  gitlab: "GL",
};

/** One or two letters drawn inside a provider badge (no logo images are loaded from anywhere). */
export function providerInitials(id: string, displayName?: string): string {
  const known = displayName === undefined ? lookup(PROVIDER_INITIALS, id) : undefined;
  if (known) return known;
  const words = providerLabel(id, displayName).split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return (words[0] ?? "?").slice(0, 2).toUpperCase();
  return words.slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("");
}

/** The token report templates put where a provider name belongs (report strings never name providers). */
export const PROVIDER_TOKEN = "{provider}";

/**
 * Replaces every `{provider}` token of a Wrapped insight with the provider's display name. Without a provider id the
 * token becomes the neutral "one code host", so a raw token never reaches the screen.
 */
export function resolveProviderToken(text: string, providerId?: string | null, displayName?: string): string {
  const name = providerId ? providerLabel(providerId, displayName) : "one code host";
  return text.split(PROVIDER_TOKEN).join(name);
}

// ---------------------------------------------------------------------------------------------------------------
// Auth methods
// ---------------------------------------------------------------------------------------------------------------

const METHODS: Record<string, Record<string, MethodPresentation>> = {
  github: {
    github_app_user: {
      title: "GitHub App (sign in with GitHub)",
      summary: "Read-only access through your own GitHub App. One sign-in covers every account and organization where the app is installed.",
      steps: [],
      raiseCoverage:
        "Install the GitHub App on every organization whose repositories you want included (an organization owner may have to approve it). For organizations that use SAML single sign-on, start an SSO session before signing in. Repositories outside the app's installations stay unreachable.",
      unavailableHint:
        "This server has no GitHub App configured. Register your own GitHub App on GitHub (or your GitHub Enterprise Server) and set ODW_GITHUB_CLIENT_ID and ODW_GITHUB_CLIENT_SECRET (see docs/github-setup.md).",
    },
    fine_grained_pat: {
      title: "Fine-grained personal access token (read-only)",
      summary: "Read-only token for one account or organization. No app registration needed.",
      steps: [
        "Open the token page on GitHub or your GitHub Enterprise Server (link below) and choose the resource owner: your account or one organization.",
        "Under Repository access, choose All repositories (or Only select repositories). The default, Public repositories, leaves your private repositories out.",
        "Under Permissions, choose Add permissions. On the Repositories tab grant read access to Metadata, Contents and Pull requests (Contents is needed for commit history; file contents are never downloaded). For your own account, also grant Email addresses (read) on the Account tab. For an organization, add nothing on the Organizations tab; your emails then come from your own account's token or the Identity page.",
        "Generate the token, paste it below, enter the same resource owner (your username or the organization) and connect. Add one connection per resource owner: a token for another owner of the same account becomes its own connection.",
      ],
      raiseCoverage:
        "A fine-grained token covers exactly one resource owner and cannot see repositories where you are only an outside collaborator. Add one token per organization. If an organization requires approval, ask an owner to approve the token; until then only public repositories are visible.",
      unavailableHint: "This method is disabled on this server.",
    },
    classic_pat_full: {
      title: "Full coverage: classic personal access token",
      summary:
        "Opt-in. Covers every repository you can access, including outside-collaborator repositories, but GitHub only offers this scope with write access.",
      steps: [
        "Open the classic token page on GitHub or your GitHub Enterprise Server (link below).",
        "Select the scopes listed below, set an expiry and generate the token.",
        "For organizations that use SAML single sign-on, use Configure SSO on the token and authorize each organization.",
        "Paste the token below, confirm the write-access warning and connect.",
      ],
      raiseCoverage:
        "This token reaches every repository your account can access. Organizations that block classic tokens, or that use SAML single sign-on without an authorized token, stay unreachable: authorize the token with Configure SSO on GitHub.",
      unavailableHint: "This method is disabled on this server.",
    },
  },
  bitbucket: {
    bitbucket_api_token: {
      title: "Atlassian API token (read-only scopes)",
      summary:
        "Read-only API token for your Atlassian account, used with your Atlassian account email. Covers every workspace you belong to. Bitbucket's pull-request read scope also allows the token to comment on pull requests; Open Developer Wrapped only sends read requests.",
      steps: [
        "Open the API token page on id.atlassian.com (link below) and choose Create API token with scopes.",
        "Name the token, set an expiry date (Bitbucket requires one, at most one year away) and choose Bitbucket as the app.",
        "Select only the four read scopes listed below, nothing else, then create the token and copy it.",
        "Paste the token below, enter the email address of your Atlassian account and connect.",
      ],
      raiseCoverage:
        "The token reaches the workspaces your Atlassian account belongs to. A workspace that limits API access, or one you were removed from, stays unreachable and is listed as a coverage issue. Ask a workspace admin for access, then sync again.",
      unavailableHint: "This method is disabled on this server.",
    },
    bitbucket_oauth: {
      title: "Sign in with Bitbucket (your OAuth consumer)",
      summary: "Read-only sign-in through an OAuth consumer you create in your own Bitbucket workspace. Covers every workspace your account belongs to.",
      steps: [],
      raiseCoverage:
        "Sign-in reaches the workspaces your account belongs to. A workspace that limits third-party access stays unreachable and is listed as a coverage issue. Ask a workspace admin for access, then sync again.",
      unavailableHint:
        "This server has no Bitbucket OAuth consumer configured. Create a read-only OAuth consumer in a Bitbucket workspace and set ODW_BITBUCKET_CLIENT_ID and ODW_BITBUCKET_CLIENT_SECRET (see docs/bitbucket-setup.md).",
    },
  },
  gitlab: {
    gitlab_pat: {
      title: "Personal access token",
      summary:
        "Read-only personal access token for GitLab.com or a self-managed GitLab instance (version 16.0 or later), limited to the read_api and read_user scopes. Covers every project your account can read. Fine-grained personal access tokens are not supported yet.",
      steps: [
        "Open your GitLab instance and go to Preferences → Access tokens, then choose Add new token (a personal access token, not a fine-grained token, which is not supported yet).",
        "Name the token and set an expiry date.",
        "Select only the read_api and read_user scopes, nothing else.",
        "Create the token, copy it, paste it below and connect.",
      ],
      raiseCoverage:
        "The token reaches the projects your account can read. Be a member of the projects you want included: contributions in projects you left, or in projects that were deleted, cannot be read and are listed as coverage issues. Ask a project or group owner for access, then sync again.",
      unavailableHint: "This method is disabled on this server.",
    },
    gitlab_oauth: {
      title: "Sign in with GitLab",
      summary:
        "Read-only sign-in through an OAuth application registered on your GitLab instance, limited to the read_api and read_user scopes. Covers every project your account can read.",
      steps: [],
      raiseCoverage:
        "Sign-in reaches the projects your account can read. Be a member of the projects you want included: contributions in projects you left, or in projects that were deleted, cannot be read and are listed as coverage issues. Ask a project or group owner for access, then sync again.",
      unavailableHint:
        "This server has no GitLab application configured. Create an application on your GitLab instance with scopes read_api and read_user (confidential, PKCE) and set ODW_GITLAB_CLIENT_ID and ODW_GITLAB_CLIENT_SECRET (see docs/gitlab-setup.md).",
    },
  },
};

function methodEntry(providerId: string, methodId: string): MethodPresentation | undefined {
  const methods = lookup(METHODS, providerId);
  return methods ? lookup(methods, methodId) : undefined;
}

const COVERAGE_FALLBACK: Record<MethodShape["coverage"], string> = {
  single_owner: "This credential covers one account or organization. Add one connection per owner to include more repositories.",
  all_accessible: "This credential covers every repository your account can access. Repositories blocked by organization policy stay unreachable.",
  installations: "This sign-in covers the accounts and organizations where the app is installed. Install it on more organizations to include their repositories.",
};

export function authMethodPresentation(providerId: string, methodId: string, shape: MethodShape): MethodPresentation {
  const known = methodEntry(providerId, methodId);
  if (known) return known;
  const name = providerLabel(providerId);
  return {
    title: shape.kind === "token" ? `${name} access token` : `Sign in with ${name}`,
    summary: shape.access === "read_only" ? "Read-only access." : "Opt-in method with write access.",
    steps: shape.kind === "token" ? [`Create a token on ${name} with the permissions listed below, then paste it here.`] : [],
    raiseCoverage: COVERAGE_FALLBACK[shape.coverage],
    unavailableHint: "This method is not configured on this server.",
  };
}

/** Short label for an auth method id (connection rows), falling back to the humanized id. */
export function authMethodLabel(providerId: string, methodId: string): string {
  return methodEntry(providerId, methodId)?.title ?? humanize(methodId);
}

export function coverageScopeLabel(coverage: MethodShape["coverage"]): string {
  switch (coverage) {
    case "single_owner":
      return "One account or organization per credential";
    case "all_accessible":
      return "Every repository your account can access";
    case "installations":
      return "Accounts and organizations where the app is installed";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Token form: extra plain fields and the expiry rule (P4)
// ---------------------------------------------------------------------------------------------------------------

export interface ExtraFieldPresentation {
  label: string;
  hint: string;
  /** HTML input type of the field. */
  inputType: "email" | "text";
}

const EXTRA_FIELDS: Record<string, Record<string, Record<string, ExtraFieldPresentation>>> = {
  github: {
    fine_grained_pat: {
      resourceOwner: {
        label: "Resource owner",
        hint: "Your username, or the organization the token was created for (the Resource owner you chose on the token page).",
        inputType: "text",
      },
    },
  },
  bitbucket: {
    bitbucket_api_token: {
      username: {
        label: "Atlassian account email",
        hint: "The email address you sign in to Atlassian with. Bitbucket uses it as the user name for this token.",
        inputType: "email",
      },
    },
  },
};

const EXTRA_FIELD_FALLBACK: Record<string, ExtraFieldPresentation> = {
  email: { label: "Email", hint: "The email address of the account this token belongs to.", inputType: "email" },
  username: { label: "Username", hint: "The user name of the account this token belongs to.", inputType: "text" },
  resourceOwner: { label: "Resource owner", hint: "The user or organization the token was created for.", inputType: "text" },
};

/** Label, hint and input type of an extra token-form field (`extraFields` of GET /api/providers). */
export function extraFieldPresentation(providerId: string, methodId: string, field: string): ExtraFieldPresentation {
  const methods = lookup(EXTRA_FIELDS, providerId);
  const fields = methods ? lookup(methods, methodId) : undefined;
  const known = fields ? lookup(fields, field) : undefined;
  if (known) return known;
  return lookup(EXTRA_FIELD_FALLBACK, field) ?? { label: humanize(field), hint: "Required by this sign-in method.", inputType: "text" };
}

/** Note on the token's expiry rule, or null when the method has none. */
export function tokenExpiryNote(expiry: string | undefined): string | null {
  switch (expiry) {
    case "mandatory":
      return "This token must have an expiry date. Reconnect with a new token before it expires.";
    case "optional":
      return "An expiry date is optional but recommended.";
    default:
      return null;
  }
}

/** Label for the web-flow sign-in link. */
export function webFlowLabel(providerId: string): string {
  return `Sign in on ${providerLabel(providerId)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Write-scope warning (persistent, non-dismissable; shown on every write-capable connection)
// ---------------------------------------------------------------------------------------------------------------

const WRITE_SCOPE_WARNING: Record<string, string> = {
  github:
    "This connection uses a classic GitHub token that can write to every repository you can access. Open Developer Wrapped only sends read requests, but anyone who obtains this token could change your code. Prefer a fine-grained token or the GitHub App, and revoke this token on GitHub (or your GitHub Enterprise Server) when you no longer need it.",
  gitlab:
    "This GitLab token has a scope beyond read_api and read_user (for example api or write_repository), so it can change your projects. Open Developer Wrapped never writes, but anyone who obtains the token could. Create a read-only token with only read_api and read_user, reconnect with it and revoke this one.",
};

export function writeScopeWarning(providerId: string): string {
  return (
    lookup(WRITE_SCOPE_WARNING, providerId) ??
    `This ${providerLabel(providerId)} credential can write to your repositories. Open Developer Wrapped only sends read requests, but anyone who obtains the credential could change your code. Revoke it when you no longer need it.`
  );
}

/** Text next to the acknowledgement checkbox of a write-capable method. */
export function writeScopeAcknowledgement(providerId: string): string {
  return `I understand that this ${providerLabel(providerId)} token can write to my repositories, and I accept a permanent warning on this connection.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Disconnect: revoke result follow-up
// ---------------------------------------------------------------------------------------------------------------

interface ManualRevoke {
  text: string;
  /** Path of the settings page under the instance's web root. */
  path: string;
  /** API hosts whose web pages live on another origin (hosted service): API host → web origin. */
  apiHostWebRoots: Record<string, string>;
  /** API path suffixes an instance URL may carry; dropped to get the web root (lower case). */
  apiSuffixes: string[];
}

const MANUAL_REVOKE: Record<string, ManualRevoke> = {
  github: {
    text: "Revoke it on GitHub (or your GitHub Enterprise Server): delete personal access tokens under Settings → Developer settings, or revoke the app under Settings → Applications. On GitHub Enterprise Server, open the same pages on your instance.",
    path: "/settings/applications",
    apiHostWebRoots: { "api.github.com": "https://github.com" },
    apiSuffixes: ["/api/v3", "/api/graphql"],
  },
  bitbucket: {
    text: "Revoke it on Bitbucket under Personal settings → API tokens (or the workspace's access tokens).",
    path: "/account/settings/",
    apiHostWebRoots: { "api.bitbucket.org": "https://bitbucket.org" },
    apiSuffixes: ["/2.0"],
  },
  gitlab: {
    text: "Revoke the token or application under Preferences → Access tokens / Applications on your GitLab instance.",
    path: "/-/user_settings/personal_access_tokens",
    apiHostWebRoots: {},
    apiSuffixes: ["/api/v4", "/api/graphql"],
  },
};

/**
 * The web root of the instance a connection belongs to, from the instance URL the server reports: hosted API hosts
 * map to their web origin; a self-managed root keeps its path (a GitLab under a sub-path) minus any API suffix.
 * Credentials, query and fragment are dropped. Null for anything that is not an absolute http(s) URL.
 */
function instanceWebRoot(entry: ManualRevoke, instanceBaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(instanceBaseUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const hosted = lookup(entry.apiHostWebRoots, url.host.toLowerCase());
  if (hosted !== undefined) return hosted;
  let path = url.pathname.replace(/\/+$/, "");
  const lower = path.toLowerCase();
  const suffix = entry.apiSuffixes.find((x) => lower.endsWith(x));
  if (suffix !== undefined) path = path.slice(0, path.length - suffix.length).replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * How to revoke a credential by hand, with a link to the settings page on the connection's own instance (so a
 * self-managed instance is never sent to the hosted service). The link is null when the instance URL is missing,
 * unparsable or not http(s), and for providers without a known settings page.
 */
export function manualRevokeHelp(providerId: string, instanceBaseUrl?: string | null): { text: string; url: string | null } {
  const entry = lookup(MANUAL_REVOKE, providerId);
  if (entry === undefined) return { text: `Revoke the credential in your ${providerLabel(providerId)} account settings.`, url: null };
  const root = instanceBaseUrl ? instanceWebRoot(entry, instanceBaseUrl) : null;
  return { text: entry.text, url: root === null ? null : `${root}${entry.path}` };
}

// ---------------------------------------------------------------------------------------------------------------
// Coverage report
// ---------------------------------------------------------------------------------------------------------------

const COVERAGE_REASONS: Record<string, string> = {
  not_found_or_no_access: "Not found, or this credential has no access",
  not_installed: "App not installed on this owner",
  installation_missing: "App not installed on this owner",
  not_in_installation: "Repository not selected in the app installation",
  owner_not_covered: "Owner not covered by this token",
  outside_token_owner: "Owner not covered by this token",
  not_in_token_selection: "Repository not selected for this token",
  outside_collaborator: "Outside-collaborator repository (not reachable with this method)",
  pending_approval: "Token awaiting organization approval",
  pat_pending_approval: "Token awaiting organization approval",
  sso_required: "SAML single sign-on authorization required",
  org_policy: "Blocked by organization policy",
  ip_allowlist: "Blocked by the organization's IP allow list",
  missing_scope: "Missing read permission",
  insufficient_permission: "Missing read permission",
  access_lost: "Access lost (deleted or access revoked)",
  not_found: "Not found (deleted or no access)",
  excluded_by_user: "Excluded by you",
  not_in_allow_list: "Not in the repository allow list",
  workspace_scope: "Outside the token's workspace",
  heuristic_stop: "History only partly read: the commit walk stopped at its page cap and continues on the next sync",
  partial_sync: "History only partly read: part of the branch listing or commit walk did not complete; the next sync retries it",
};

export function coverageReasonLabel(reason: string): string {
  return lookup(COVERAGE_REASONS, reason) ?? humanize(reason);
}

/** Dashboard coverage caveats (P8): repositories that were read, but in a reduced way. */
const COVERAGE_CAVEATS: Record<string, string> = {
  filtered_mode: "Filtered mode (very large history): only your own commits are listed, so co-authored commits there are not seen",
};

export function coverageCaveatLabel(caveat: string): string {
  return lookup(COVERAGE_CAVEATS, caveat) ?? humanize(caveat);
}

const COVERAGE_SOURCES: Record<string, string> = {
  installation: "App installation",
  pr_search: "Pull request search",
  contributions: "Contribution history",
  contribution_calendar: "Contribution history",
  contributed: "Contribution history",
  membership: "Organization membership",
  organization: "Organization membership",
  owned: "Your repositories",
  affiliation: "Repository affiliation",
  search: "Search",
  events: "Recent activity",
};

export function coverageSourceLabel(source: string): string {
  return lookup(COVERAGE_SOURCES, source) ?? humanize(source);
}

const RESTRICTED_LABELS: Record<string, string> = {
  github: "Private contributions GitHub reports only as a count (no repository is visible)",
};

/** Heading for restricted (private, unattributable) contribution counts. */
export function restrictedContributionsLabel(providerId: string): string {
  return lookup(RESTRICTED_LABELS, providerId) ?? `Private contributions ${providerLabel(providerId)} reports only as a count`;
}

// ---------------------------------------------------------------------------------------------------------------
// Sync issues, job types, rate-limit buckets
// ---------------------------------------------------------------------------------------------------------------

const ISSUE_LABELS: Record<string, string> = {
  pat_pending_approval: "Token awaits organization approval; only public repositories are visible",
  pending_approval: "Token awaits organization approval; only public repositories are visible",
  missing_scope: "The credential lacks a read permission for this repository",
  sso_required: "Authorize this credential for the organization's single sign-on",
  org_policy: "An organization policy blocks this credential",
  ip_allowlist: "The organization's IP allow list blocks this server",
  access_lost: "Repository no longer accessible; data kept",
  contributed_repository_unavailable: "A repository you contributed to could not be read (no access or deleted)",
  contributed_listing_failed: "Repositories you contributed to outside your memberships could not be listed",
  reviewed_listing_failed: "Pull requests you reviewed could not be listed; reviews given may be incomplete",
  reviewed_pr_repository_not_tracked: "Some pull requests you reviewed are in repositories this connection does not track",
  auth_expired: "Connection expired; reconnect",
  needs_reauth: "Connection expired; reconnect",
  rate_limited: "Paused by the code host's rate limit",
  secondary_rate_limited: "Paused by the code host's secondary rate limit",
  heuristic_stop: "Commit walk stopped at the cost cap; it continues on the next sync",
  future_dated_commit: "A commit has a date in the future",
  missing_parent: "A parent commit was never returned (shallow or grafted history)",
  walk_not_converging: "Commit history walk is not converging",
  immutable_field_changed: "A commit's stored data changed at the code host",
  sha_parent_mismatch: "Conflicting parent data for a commit",
  adapter_bug: "Unexpected response from the code host; please report it",
  partial_response: "The code host returned partial data",
  partial_data: "The code host returned partial data",
  workspace_scope: "Workspace not covered by this token",
  provider_unavailable: "The code host could not be reached",
  network_error: "The code host could not be reached",
  server_error: "The code host returned a server error",
  not_found: "Not found at the code host",
  repo_too_large: "Repository switched to filtered mode (very large history)",
  filtered_mode: "Repository switched to filtered mode (very large history)",
  instance_version_too_old: "The self-managed instance is older than the oldest supported version",
};

export function issueLabel(code: string): string {
  return lookup(ISSUE_LABELS, code) ?? humanize(code);
}

const ISSUE_HINTS: Record<string, Record<string, string>> = {
  bitbucket: {
    workspace_scope:
      "Bitbucket did not list this workspace's repositories for this credential. The workspace may limit API access or your account may have lost access. Ask a workspace admin, or connect a credential that can read the workspace, then sync again.",
  },
  github: {
    instance_version_too_old: "This GitHub Enterprise Server is older than 3.9. Ask your administrator to upgrade.",
  },
  gitlab: {
    instance_version_too_old: "This GitLab instance is older than 16.0. Ask your administrator to upgrade.",
    missing_scope:
      "Open Developer Wrapped needs both the read_api and read_user scopes. Create a new token with exactly those two scopes (or sign in with GitLab again), reconnect, then sync again.",
  },
};

const GENERIC_ISSUE_HINTS: Record<string, string> = {
  workspace_scope: "The credential cannot list this owner's repositories. Connect a credential that covers it, then sync again.",
  instance_version_too_old:
    "This self-managed instance is older than the oldest version Open Developer Wrapped supports. Ask your administrator to upgrade, then sync again.",
  heuristic_stop: "This repository's history is large; sync continues where it stopped on the next run.",
  filtered_mode: "Only your own commits are listed for this large repository.",
  repo_too_large: "Only your own commits are listed for this large repository.",
};

/** Longer how-to-fix text for an issue code, provider-specific when known; null when there is none. */
export function issueHint(providerId: string | null | undefined, code: string): string | null {
  const own = providerId ? lookup(ISSUE_HINTS, providerId) : undefined;
  return (own ? lookup(own, code) : undefined) ?? lookup(GENERIC_ISSUE_HINTS, code) ?? null;
}

/** Issue codes whose provider-specific hint also explains a failed credential check when connecting. */
const CHECK_FAILURE_CODES: ReadonlySet<string> = new Set(["instance_version_too_old"]);

/**
 * Provider-specific text for a failed connect (credential check) error code, e.g. the minimum supported version of
 * the provider's self-managed instance. Null when the provider has no specific text for the code, so the caller
 * falls back to its generic error message (the generic sync hints say "sync again", which is wrong before connecting).
 */
export function checkFailureMessage(providerId: string | null | undefined, code: string): string | null {
  if (!CHECK_FAILURE_CODES.has(code) || !providerId) return null;
  const own = lookup(ISSUE_HINTS, providerId);
  return (own ? lookup(own, code) : undefined) ?? null;
}

/** Short badge text for a repository caveat; the full sentence comes from issueLabel. */
const ISSUE_BADGES: Record<string, string> = {
  filtered_mode: "Filtered mode",
  repo_too_large: "Filtered mode",
  heuristic_stop: "Partly synced",
};

export function issueBadgeLabel(code: string): string {
  return lookup(ISSUE_BADGES, code) ?? issueLabel(code);
}

const JOB_TYPES: Record<string, string> = {
  discover: "Discover repositories",
  discover_repositories: "Discover repositories",
  "repo.discover": "Discover repositories",
  commits: "Commits",
  "repo.commits": "Commits",
  branches: "Branches",
  pull_requests: "Pull requests",
  "repo.pull_requests": "Pull requests",
  reviews: "Reviews",
  languages: "Languages",
  "repo.languages": "Languages",
  calendar: "Contribution calendar",
  contribution_calendar: "Contribution calendar",
  reachability: "Reachability check",
  identity: "Identity aliases",
};

export function jobTypeLabel(type: string): string {
  return lookup(JOB_TYPES, type) ?? humanize(type);
}

const BUCKETS: Record<string, string> = {
  core: "REST API",
  rest: "REST API",
  graphql: "GraphQL API",
  search: "Search API",
  secondary: "Secondary limit",
  api: "API",
  projects_list: "Project listing",
  project_get: "Project lookups",
};

export function rateLimitBucketLabel(bucket: string): string {
  return lookup(BUCKETS, bucket) ?? humanize(bucket);
}

// ---------------------------------------------------------------------------------------------------------------
// Identity aliases
// ---------------------------------------------------------------------------------------------------------------

const ALIAS_KINDS: Record<string, string> = {
  provider_account: "Code host account",
  git_name: "Git author name",
  email: "Email",
  login: "Login",
  name: "Name",
  provider_user_id: "Account id",
};

export function aliasKindLabel(kind: string): string {
  return lookup(ALIAS_KINDS, kind) ?? humanize(kind);
}

const ALIAS_SOURCES: Record<string, string> = {
  connected_account: "Connected account",
  provider_email_api: "Verified email at the code host",
  observed_in_commits: "Seen as a commit author",
  provider_verified: "Verified email at the code host",
  verified_email: "Verified email at the code host",
  provider_account: "Code host account",
  noreply: "Code host no-reply address",
  noreply_legacy: "Code host no-reply address (older form)",
  noreply_id: "Code host no-reply address (with account id)",
  commit_author: "Seen as a commit author",
  manual: "Added by you",
};

export function aliasSourceLabel(source: string): string {
  return lookup(ALIAS_SOURCES, source) ?? humanize(source);
}

// ---------------------------------------------------------------------------------------------------------------
// Dashboard availability (P3): why a number is missing. Unknown codes are humanized, never shown raw.
// ---------------------------------------------------------------------------------------------------------------

const UNAVAILABLE_REASONS: Record<string, string> = {
  provider_does_not_support: "The code host does not provide this data.",
  instance_version_too_old: "The self-managed instance is too old to provide this data.",
  insufficient_permission: "The connection lacks the permission needed to read this data.",
  auth_type_limitation: "This sign-in method cannot read this data.",
  access_lost: "Access to some repositories was lost after they were collected.",
  retention_expired: "The code host no longer keeps this data.",
  identity_unresolved: "No confirmed email links this data to you yet.",
  provider_error: "The code host kept failing to return this data.",
};

export function unavailableReasonLabel(reason: string): string {
  return lookup(UNAVAILABLE_REASONS, reason) ?? `${humanize(reason)}.`;
}

const NOT_COLLECTED_REASONS: Record<string, string> = {
  disabled_by_user: "Collection is turned off for this connection.",
  not_synced_yet: "Not synced yet.",
  expensive_opt_in: "Needs an opt-in because collecting it takes many requests.",
  out_of_range: "Outside the synced period.",
  out_of_scope: "Outside what this account can see.",
};

export function notCollectedReasonLabel(reason: string): string {
  return lookup(NOT_COLLECTED_REASONS, reason) ?? `${humanize(reason)}.`;
}

/** "GitHub", "GitHub and GitLab", "GitHub, GitLab and Bitbucket"; "this code host" when the list is empty. */
export function providerListLabel(ids: readonly string[], displayNames?: ReadonlyMap<string, string>): string {
  const names = [...new Set(ids.map((id) => providerLabel(id, displayNames?.get(id))))];
  if (names.length === 0) return "this code host";
  if (names.length === 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1] ?? ""}`;
}

const REVIEW_STATES: Record<string, string> = {
  approved: "Approved",
  APPROVED: "Approved",
  changes_requested: "Changes requested",
  CHANGES_REQUESTED: "Changes requested",
  commented: "Commented",
  COMMENTED: "Commented",
  dismissed: "Dismissed",
  DISMISSED: "Dismissed",
};

export function reviewStateLabel(state: string): string {
  return lookup(REVIEW_STATES, state) ?? humanize(state.toLowerCase());
}

// ---------------------------------------------------------------------------------------------------------------
// Capability page (P4): what a connection can collect, and opt-ins with their cost preview
// ---------------------------------------------------------------------------------------------------------------

const CAPABILITY_LABELS: Record<string, string> = {
  repositories: "Repositories",
  branches: "Branches",
  commits: "Commits",
  commitStats: "Line stats (lines added and deleted)",
  prStats: "Pull request size",
  pullRequests: "Pull requests",
  reviews: "Reviews",
  reviewComments: "Review comments",
  languages: "Languages",
  contributionCalendar: "Contribution calendar",
  commitVerification: "Commit signature verification",
};

/** "commitStats" → "Line stats (lines added and deleted)"; unknown keys are humanized ("fooBar" → "Foo bar"). */
export function capabilityLabel(key: string): string {
  return lookup(CAPABILITY_LABELS, key) ?? humanize(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
}

const SUPPORT_LABELS: Record<string, string> = {
  native: "Supported",
  computed: "Computed from other data",
  partial: "Partly supported",
  unavailable: "Not available",
};

export function supportLabel(support: string): string {
  return lookup(SUPPORT_LABELS, support) ?? humanize(support);
}

const COST_HINTS: Record<string, string> = {
  cheap: "Few requests",
  per_item: "One request per item",
  expensive: "Many requests (opt-in)",
};

export function costHintLabel(hint: string): string {
  return lookup(COST_HINTS, hint) ?? humanize(hint);
}

const DATE_KINDS: Record<string, string> = {
  author: "Author date",
  committer: "Committer date",
  unknown: "Unknown: the code host does not say which date it reports",
};

export function commitDateKindLabel(kind: string): string {
  return lookup(DATE_KINDS, kind) ?? humanize(kind);
}

export interface OptInViewShape {
  capability: string;
  enabled: boolean;
  pendingItems: number;
  requestsPerItem: number;
  requestsPerHour: number;
  estimatedHours: number;
}

export interface OptInPresentation {
  title: string;
  description: string;
  /** Label of the enable control, with the cost preview. */
  ctaLabel: string;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

function costSentence(v: OptInViewShape, item: string, items: string): string {
  const waiting = v.pendingItems > 0 ? `${plural(v.pendingItems, item, items)} waiting` : `no ${items} waiting right now`;
  return `It takes ${plural(v.requestsPerItem, "request", "requests")} per ${item}, with ${waiting}; at ${v.requestsPerHour.toLocaleString("en-US")} requests per hour that is about ${v.estimatedHours} hours.`;
}

const OPT_IN_DESCRIPTIONS: Record<string, Record<string, string>> = {
  bitbucket: {
    commitStats:
      "Bitbucket's commit listing has no line counts, so each of your commits needs its own diffstat request. Merge commits are skipped. The sync stays within 80% of Bitbucket's hourly API limit, so other data keeps syncing.",
  },
  gitlab: {
    commitStats:
      "GitLab's commit listing is read without line counts, so line stats take one request per commit; merge commits are skipped.",
  },
};

/** Title, description and enable label (with the cost preview) for one opt-in capability of a connection. */
export function optInPresentation(providerId: string, capability: string, view: OptInViewShape): OptInPresentation {
  const own = lookup(OPT_IN_DESCRIPTIONS, providerId);
  const intro = own ? lookup(own, capability) : undefined;
  if (capability === "commitStats") {
    return {
      title: "Line stats",
      description: `${intro ?? "Counts the lines added and deleted by each of your commits."} ${costSentence(view, "commit", "commits")}`,
      ctaLabel: `Enable line stats (~${view.estimatedHours} hours of API budget)`,
    };
  }
  const title = capabilityLabel(capability);
  return {
    title,
    description: `${intro ?? `${title} is collected only when you turn it on, because it takes many requests.`} ${costSentence(view, "item", "items")}`,
    ctaLabel: `Enable ${title.charAt(0).toLowerCase()}${title.slice(1)} (~${view.estimatedHours} hours of API budget)`,
  };
}

/** Status line of an enabled opt-in: what is still to fetch, or that everything is collected. */
export function optInStatusText(view: OptInViewShape): string {
  if (!view.enabled) return "Off.";
  if (view.pendingItems <= 0) return "On. Everything is collected; new items are fetched by each sync.";
  return `On. ${plural(view.pendingItems, "item", "items")} still to fetch, about ${view.estimatedHours} hours of API budget.`;
}
