# Connecting an account

Open Developer Wrapped reads your activity from a provider with a credential you give it. It never writes to the
provider: every request goes through a route allow-list that contains only read endpoints (plus the token and revoke
endpoints of the sign-in flow), whatever the credential would allow. See [privacy.md](privacy.md) for what is stored
and [provider-guide.md](provider-guide.md) for how the allow-list works.

Credentials are encrypted at rest (AES-256-GCM with the instance master key) and deleted when you disconnect. They are
never logged and never returned by the API.

## GitHub credential kinds

Connect from **Connections** in the web UI. GitHub offers three kinds; the first two are read-only, the third is an
opt-in.

| Method | Id | Access | Coverage | Needs |
|---|---|---|---|---|
| GitHub App (sign in with GitHub) | `github_app_user` | Read-only | The repositories where you installed **your own** GitHub App | `ODW_GITHUB_CLIENT_ID` (device flow); `ODW_GITHUB_CLIENT_SECRET` too for the browser flow |
| Fine-grained personal access token | `fine_grained_pat` | Read-only | One resource owner: your account or one organization | A fine-grained PAT with read-only permissions |
| Full coverage (classic personal access token) | `classic_pat_full` | **Read and write** at GitHub | Everything your account can access | A classic PAT with `repo`, `read:user` and `user:email` |

How to register the App and create the tokens is in [github-setup.md](github-setup.md).

### GitHub App (`github_app_user`)

Recommended when the instance operator has registered a GitHub App (each instance uses its own App; nothing is
shared with the project maintainers).

- **Device flow** (needs only the client id): the UI shows a code and a link to GitHub. Enter the code there and
  approve. The device code itself never leaves the server.
- **Browser flow** (needs the client secret too): the UI sends you to GitHub and GitHub returns you to
  `/api/connections/oauth/callback`. `state` and a PKCE verifier protect the exchange; both live only in server
  memory for 10 minutes.
- The token expires and is refreshed automatically shortly before expiry. If refresh fails for good, the connection
  shows **Needs re-authentication**.
- On disconnect the grant is revoked at GitHub when the client secret is configured; otherwise the UI reports that
  revocation is not supported and you can remove the authorization in your GitHub settings.

The App sees only the repositories it is installed on. Install it on every account and organization whose
repositories you want counted.

### Fine-grained personal access token (`fine_grained_pat`)

The read-only default when no App is configured.

- A fine-grained PAT belongs to **one resource owner**. Repositories of other owners are not visible through it; the
  coverage report lists them as `outside_token_owner`. One account keeps **one** fine-grained token connection per
  instance: connecting a second fine-grained token of the same account re-authorizes the existing connection with it
  (see [Connection checks](#connection-checks)) instead of adding one, because GitHub does not tell which owner a
  token was created for. To read several owners through one account, use the GitHub App installed on each of them, or
  Full coverage.
- Organizations may require an owner to approve fine-grained tokens. Until approval the connection check fails with
  `pending_approval`.
- A classic token pasted into this method is rejected with `forbidden_scope_present`: classic tokens can write, so
  they are accepted only through the explicit Full coverage method.

### Full coverage (`classic_pat_full`)

An opt-in for activity that read-only tokens cannot reach, for example repositories of several organizations through
one credential.

- GitHub has no read-only classic scope for private repositories: the `repo` scope grants **write access** to every
  repository you can access. Open Developer Wrapped still sends only allow-listed read requests, but the token itself
  could write if it leaked.
- Connecting requires an explicit acknowledgement of this (`acknowledgeWriteScope`); without it the API answers
  `422 write_scope_not_acknowledged`.
- The connection is marked write-capable and the UI shows a **persistent warning** for as long as it exists. The
  warning cannot be dismissed; disconnect or switch to a read-only method to remove it.
- The token needs `repo`; without it the check fails with `missing_scope`.

Give the token an expiry date and revoke it at GitHub when you no longer need it.

## Connection checks

Each connect and each sync run starts with a cheap check. Failures are shown on the Connections page:

| Code | Meaning |
|---|---|
| `auth_expired` | The token is expired or revoked. Reconnect. |
| `missing_scope` | A required scope is missing (Full coverage needs `repo`). |
| `forbidden_scope_present` | A token with write scopes was used where a read-only one is required. |
| `pending_approval` | An organization has not approved the fine-grained token yet. |

Connecting an account that is already connected with the same kind of credential does not create a second
connection: it re-authorizes the existing one with the new credential, keeps its history and queues a sync. This is
how a connection that needs re-authentication or was disconnected with its data kept comes back, and also how you
renew a token before it expires (a Bitbucket API token, a GitHub fine-grained token): create the new token and connect
it. The old credential is deleted from this server but not revoked; delete it at the provider yourself.

## Several connections of one provider

Each connection is one account on one instance with one credential. To add another, use **Add connection** again on
the Connections page: a second account of the same code host (a personal and a work account), or the same account on
a second instance (github.com next to a GitHub Enterprise Server, or two GitLab instances). Each connection keeps its
own encrypted credential, repositories, sync checkpoints, coverage report and sync issues.

- **Instances.** The server connects to the instance in `ODW_GITHUB_BASE_URL` or `ODW_GITLAB_BASE_URL` (the
  *primary* instance) and to every instance the operator lists in `ODW_GITHUB_EXTRA_BASE_URLS` or
  `ODW_GITLAB_EXTRA_BASE_URLS` ([env-reference.md](env-reference.md)). With more than one, the add panel shows an
  **Instance** choice. Extra instances take tokens only: the GitHub App or GitLab OAuth application belongs to the
  primary instance. Only configured instances can be chosen; the server refuses any other URL (`unknown_instance`).
- **Names.** Connections are shown as "Provider · login"; when one provider's connections span several instances the
  instance is added, for example "GitHub · octocat (ghe.example.com)". **Add name** on a connection card gives it a
  name of up to 64 characters that replaces the login there and on the Repositories, Sync, Identity and dashboard
  pages; clear the field to remove it (API: `PATCH /api/connections/:id` with `{ "label": "Work" }` or
  `{ "label": null }`). The name stays on this server and is never sent to the provider.
- **Counting once.** Reports combine every connection. A commit is counted once by its SHA, and a pull request or
  review once per canonical pull request, however many connections see it. Contribution calendars are taken once per
  account: two connections of the same account on the same instance count each day once. The same SHA on two
  instances (a mirror) is also counted once. The dashboard's "By connection" cards show what each connection sees, so
  overlapping connections show the same activity there.
- **Identity.** Each account is its own identity alias (provider, instance and account id): an account id on one
  instance never matches the same number on another. Confirm each one on the Identity page.

## Coverage report

Every sync writes a coverage report per connection, shown in the connection's coverage section on the
Connections page (API: `GET /api/connections/:id/coverage`). It answers "what could this credential not see?":

- **Reachable** and **excluded** counts.
- **Unreachable repositories**: repositories you contributed to (found through your contribution history or pull
  request search) that the credential cannot read, each with a reason: `not_found_or_no_access`,
  `pending_approval`, `sso_required`, `org_policy`, `ip_allowlist` or `outside_token_owner`.
- **Restricted contributions** per year: GitHub's count of contributions in private repositories the credential
  cannot see. They are counted but cannot be attributed to a repository.
- The credential kind and whether it is write-capable.

The report is how you decide whether to add a second token, install the App on another organization, approve a
pending token or opt into Full coverage. Full coverage connections get the same report.
