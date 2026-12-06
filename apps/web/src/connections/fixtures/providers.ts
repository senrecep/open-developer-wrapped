// Provider ids for the connections unit tests (fixtures folder: provider literals are allowed here, R12).

/** A provider whose credentials can be revoked by hand on a self-managed instance at a known settings path. */
export const SELF_MANAGED_PROVIDER = { id: "gitlab", name: "GitLab", tokensPath: "/-/user_settings/personal_access_tokens" } as const;

/** The provider whose hosted API host differs from its web host. */
export const HOSTED_API_PROVIDER = { id: "github", name: "GitHub", apiBaseUrl: "https://api.github.com", settingsUrl: "https://github.com/settings/applications" } as const;
