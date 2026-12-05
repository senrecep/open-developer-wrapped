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
        "This server has no GitHub App configured. Register your own GitHub App and set ODW_GITHUB_CLIENT_ID and ODW_GITHUB_CLIENT_SECRET (see docs/github-setup.md).",
    },
    fine_grained_pat: {
      title: "Fine-grained personal access token (read-only)",
      summary: "Read-only token for one account or organization. No app registration needed.",
      steps: [
        "Open the token page on GitHub (link below) and choose the resource owner: your account or one organization.",
        "Under Repository access, choose All repositories (or the repositories you want included).",
        "Grant only read permissions: Metadata, Contents and Pull requests (Contents is needed for commit history; file contents are never downloaded). Under Account permissions, grant Email addresses (read).",
        "Generate the token, paste it below and connect. Add one connection per organization.",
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
        "Open the classic token page on GitHub (link below).",
        "Select the scopes listed below, set an expiry and generate the token.",
        "For organizations that use SAML single sign-on, use Configure SSO on the token and authorize each organization.",
        "Paste the token below, confirm the write-access warning and connect.",
      ],
      raiseCoverage:
        "This token reaches every repository your account can access. Organizations that block classic tokens, or that use SAML single sign-on without an authorized token, stay unreachable: authorize the token with Configure SSO on GitHub.",
      unavailableHint: "This method is disabled on this server.",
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

/** Label for the web-flow sign-in link. */
export function webFlowLabel(providerId: string): string {
  return `Sign in on ${providerLabel(providerId)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Write-scope warning (persistent, non-dismissable; shown on every write-capable connection)
// ---------------------------------------------------------------------------------------------------------------

const WRITE_SCOPE_WARNING: Record<string, string> = {
  github:
    "This connection uses a classic GitHub token that can write to every repository you can access. Open Developer Wrapped only sends read requests, but anyone who obtains this token could change your code. Prefer a fine-grained token or the GitHub App, and revoke this token on GitHub when you no longer need it.",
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

const MANUAL_REVOKE: Record<string, { text: string; url: string }> = {
  github: {
    text: "Revoke it on GitHub: delete personal access tokens under Settings → Developer settings, or revoke the app under Settings → Applications.",
    url: "https://github.com/settings/applications",
  },
  bitbucket: {
    text: "Revoke it on Bitbucket under Personal settings → API tokens (or the workspace's access tokens).",
    url: "https://bitbucket.org/account/settings/",
  },
  gitlab: {
    text: "Revoke it on GitLab under User settings → Access tokens.",
    url: "https://gitlab.com/-/user_settings/personal_access_tokens",
  },
};

export function manualRevokeHelp(providerId: string): { text: string; url: string | null } {
  return lookup(MANUAL_REVOKE, providerId) ?? { text: `Revoke the credential in your ${providerLabel(providerId)} account settings.`, url: null };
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
};

export function coverageReasonLabel(reason: string): string {
  return lookup(COVERAGE_REASONS, reason) ?? humanize(reason);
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
  workspace_scope: "This token only covers one workspace",
  provider_unavailable: "The code host could not be reached",
  network_error: "The code host could not be reached",
  server_error: "The code host returned a server error",
  not_found: "Not found at the code host",
  repo_too_large: "Repository switched to filtered mode (very large history)",
  filtered_mode: "Repository switched to filtered mode (very large history)",
};

export function issueLabel(code: string): string {
  return lookup(ISSUE_LABELS, code) ?? humanize(code);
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
