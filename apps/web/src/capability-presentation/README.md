Only folder in apps/web that may name a provider (report section 9.7 gate, dependency rule R12).

`index.ts` holds every provider-specific string the SPA shows: provider names, auth method titles and token
creation steps, the write-scope warning, manual-revoke help, coverage reason and source labels, sync issue labels,
job type and rate-limit bucket labels, alias kind and source labels, extra token-form fields and the token expiry
note, issue hints, capability and support labels, and opt-in titles with their cost preview. Screens pass ids through these functions
and never branch on them; every function falls back to neutral text for unknown keys.

Self-managed hosts (P7): GitLab (GitLab.com or a self-managed instance) and GitHub Enterprise Server keep their
provider ids (`gitlab`, `github`), so their copy is keyed like any other provider. GitHub wording names "GitHub or your
GitHub Enterprise Server" instead of github.com, and the `instance_version_too_old` issue has a neutral hint plus
provider hints with the minimum versions (GitLab 16.0, GHES 3.9). The manual-revoke link is per provider, not per
instance, so on a self-managed host it opens the GitLab.com or github.com page and the text says to use the
instance's own settings pages.
