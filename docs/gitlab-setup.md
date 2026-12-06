# GitLab setup

Open Developer Wrapped reads GitLab through its REST API v4. Each server connects to **one** GitLab instance:
GitLab.com by default, or one self-managed instance that you choose with `ODW_GITLAB_BASE_URL`.

| Supported | Details |
|---|---|
| GitLab.com | `https://gitlab.com`, the default |
| GitLab Self-Managed | Version **16.0 or later**, Community Edition (CE) and Enterprise Edition (EE), at a root URL or under a relative URL root (section 3) |
| Not supported | Instances older than 16.0; fine-grained personal access tokens; project and group access tokens (they act as a bot user, not as you) |

There are two ways to connect:

| Method | Id | Access at GitLab | Needs on the server |
|---|---|---|---|
| Personal access token | `gitlab_pat` | Scopes `read_api` and `read_user` | Nothing: available as soon as GitLab is enabled |
| GitLab OAuth (browser sign-in with your own OAuth application) | `gitlab_oauth` | Scopes `read_api` and `read_user` | `ODW_GITLAB_CLIENT_ID` and `ODW_GITLAB_CLIENT_SECRET` |

GitLab is enabled by default (`ODW_PROVIDERS` defaults to `github,bitbucket,gitlab`, see
[env-reference.md](env-reference.md)). Set `ODW_PROVIDERS=github,bitbucket` to hide it.

Whatever the credential allows, Open Developer Wrapped sends only read requests to GitLab's API (plus the OAuth token
exchange, refresh and revocation). Every request passes a route allow-list with no write, repository file, raw blob, archive,
compare or diff endpoint ([provider-guide.md](provider-guide.md)). What GitLab cannot report is listed in
[api-limitations.md](api-limitations.md); what is stored is in [privacy.md](privacy.md).

Examples use `https://odw.example.com` as the instance URL (`ODW_PUBLIC_URL`) and `https://gitlab.example.com` as a
self-managed GitLab. Replace them with yours.

## Scopes: read only

Both methods use the same two scopes:

| Scope | Why |
|---|---|
| `read_api` | Read access to the API: projects, branches, commits, merge requests, approvals, languages |
| `read_user` | Your profile, your email addresses and your activity events (used to find projects you pushed to) |

**Never grant `api`.** It is a read-write scope for everything your account can reach. Open Developer Wrapped accepts a
credential only when every scope it carries is on this read-only list: `read_api`, `read_user`, `read_repository`,
`read_registry`, `openid`, `profile`, `email`. A token with any other scope, for example `api`, a `write_*` scope,
`sudo`, `admin_mode`, `ai_features` or `self_rotate`, is refused with `forbidden_scope_present`, and nothing is
stored. `read_repository` and `read_registry` are tolerated but not needed; leave them off.

## 1. Personal access token

A personal access token acts as you and needs no server configuration. It is the simplest option for a single-user
instance.

1. In GitLab, open your avatar → **Edit profile** → **Access tokens** (the personal access token page of your
   user settings) → **Add new token**. Create a legacy personal access token: **fine-grained personal access
   tokens are not supported in P7**.
2. **Token name**: anything, for example `odw-example`.
3. **Expiration date**: set one. GitLab requires an expiry by default (at most 365 days) and emails you before it
   expires. Reconnect with a new token when it does.
4. **Scopes**: select exactly `read_api` and `read_user`.
5. Create the token, copy it once, and paste it into **Connections → Add connection → GitLab → Personal access
   token**.

The connection check reads your user and the instance version. A token that lacks a scope fails with
`missing_scope`; a token with a write scope fails with `forbidden_scope_present`.

When you no longer need it, disconnect in Open Developer Wrapped **and** revoke the token in GitLab under
**Access tokens**: the route allow-list has no personal access token endpoint, so Open Developer Wrapped cannot revoke
a personal access token for you.

## 2. GitLab OAuth (your own OAuth application)

Use this when you prefer a browser sign-in over pasting a token. Each server registers **its own** application on
the GitLab instance it connects to: a GitLab.com application does not work on a self-managed instance, and the
application holds your server's callback URL and a secret that must stay on your server. Nothing is shared with the
project maintainers.

### Register the application

The application can be owned by your user (**Edit profile → Applications**), by a group (**Group → Settings →
Applications**) or by the instance (**Admin → Applications**, self-managed only). A user-owned application is enough
for a personal instance.

1. **Add new application** and fill in:
   - **Name**: anything, for example `odw-example`.
   - **Redirect URI**: `<ODW_PUBLIC_URL>/api/connections/oauth/callback`, for example
     `https://odw.example.com/api/connections/oauth/callback`. The path must be exactly this (it is the same
     callback path as for GitHub and Bitbucket).
   - **Confidential**: keep it checked. The secret stays on your server.
   - **Scopes**: exactly `read_api` and `read_user`. **Never `api`.**
2. Save, then note the **Application ID** and the **Secret**. GitLab shows the secret only once.
3. Configure the instance (see [env-reference.md](env-reference.md)) and restart it:

   ```sh
   ODW_GITLAB_CLIENT_ID=<application id>
   ODW_GITLAB_CLIENT_SECRET=<secret>
   ```

   Both are required: the GitLab OAuth method stays unavailable until both are set. Keep the secret in your `.env` or
   secret store only. It is never written to the database or logged. `.env.example` lists both names with empty
   values, and CI fails if either is set there.

### Connect and token lifetime

In **Connections**, add a GitLab connection and choose the OAuth method. Open Developer Wrapped sends you to the
GitLab instance's `/oauth/authorize`, and GitLab returns you to the callback above.

- **PKCE (S256) is always used.** The authorization request carries a `code_challenge`; the PKCE verifier lives only
  in server memory and never reaches the browser. The one-time `state` value does travel through the browser (in the
  authorize URL and back in the callback, as OAuth requires); the server accepts a callback only with a `state` it
  issued, once and before it expires. The confidential client also authenticates the code exchange with its secret.
- Access tokens are short-lived (two hours by default; self-managed administrators can change it) and are refreshed
  automatically.
- **Refresh tokens rotate**: every refresh returns a new access token and a new refresh token, and the old pair stops
  working. Open Developer Wrapped stores the new pair each time.

### Revoking

On disconnect Open Developer Wrapped asks GitLab to revoke the OAuth token (`POST /oauth/revoke` on the instance, the
only revoke route in the allow-list) and deletes its stored tokens; a failed revocation is reported and does not stop
the disconnect. To make sure access ends at GitLab as well, open **Edit profile → Applications → Authorized
applications** and revoke the application there, or delete the application to end every authorization it issued.

## 3. Self-managed GitLab

Set the instance **root** URL once per server:

```sh
ODW_GITLAB_BASE_URL=https://gitlab.example.com
# GitLab served under a relative URL root:
ODW_GITLAB_BASE_URL=https://gitlab.example.com/gitlab
```

- Give the root that you open in a browser, **without** `/api/v4`: API routes are derived from it
  (`https://gitlab.example.com/gitlab/api/v4/...`). The OAuth endpoints are on the same origin.
- The URL must be `https://`, with no user name or password, no query and no fragment. Startup stops with a
  configuration error otherwise. A URL that ends in `/api/v4` (or another API or OAuth path) also stops startup,
  before the database is opened: the error names `ODW_GITLAB_BASE_URL` without echoing its value, and the server
  exits with code 1.
- The host is resolved and checked the first time the server sends a request for it after starting (a connect or a
  sync): loopback, link-local, cloud metadata, multicast and reserved addresses, the IETF protocol range
  `192.0.0.0/24`, the IPv6 discard prefix `100::/64`, Teredo (`2001::/32`) and ORCHID are always refused; NAT64
  (`64:ff9b::/96`), 6to4 (`2002::/16`) and IPv4-mapped addresses are judged by the IPv4 address they carry. A host on
  a private network (RFC 1918, RFC 6598 shared address space, the benchmarking range `198.18.0.0/15`, `fc00::/7`, the
  local-use NAT64 prefix `64:ff9b:1::/48`) is refused unless you set `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1`. The full
  list is in [security.md](security.md).
- A successful check is reused for at most 60 seconds; the next request after that resolves and checks the host
  again. A DNS change between a check and the request that follows it is not caught (an accepted risk, see
  [security.md](security.md)).
- Register the OAuth application (section 2) on this instance, not on GitLab.com. Personal access tokens are created
  on this instance too.
- The instance must run **GitLab 16.0 or later**. The version is read from `/api/v4/metadata` (with `/api/v4/version`
  as a fallback); an older instance is refused at connect time.
- Open Developer Wrapped has no setting for a custom certificate authority in P7: the instance needs a certificate
  that the server's Node.js runtime trusts.

**Several GitLab instances.** `ODW_GITLAB_BASE_URL` is the primary instance, the one the OAuth application in
`ODW_GITLAB_CLIENT_ID` is registered on. To connect more instances from the same server, list their roots in
`ODW_GITLAB_EXTRA_BASE_URLS`, comma separated (at most 16), for example `https://gitlab.com` next to a self-managed
primary. Each extra root follows the rules above and is checked the same way; the connect screen then shows an
**Instance** choice, and extra instances take personal access tokens only. Each connection keeps to the instance it
was created on. To move a connection to another instance, **disconnect** it and connect again on the new one. Existing connections stay tied to the URL they were created
with: if the variable changes under them, they are set to **needs re-authentication** and send nothing, not even a
token refresh, to the new instance, which never issued their tokens. Disconnecting such a connection deletes its
stored tokens without a revoke request (revoke them on the old instance yourself), and reconnecting creates a new
connection on the configured instance.

CE and EE behave the same, except for reviews (see below). The edition is detected from the instance metadata;
licence tiers (Free, Premium, Ultimate) are not probed, because Open Developer Wrapped uses no endpoint that needs a
paid tier.

## 4. What is collected and what is not

Collected, per connection:

- **Projects you contributed to**: projects you pushed to (from your activity events) and the projects of merge
  requests you created. A project you can no longer read is skipped and the sync run is marked partial. A
  project you are still a member of appears in the coverage report as unreachable; a project known only from
  your push events or merge requests does not get its own coverage row yet, only a partial-listing sync issue.
- **Commits** on every branch of those projects, attributed to you by commit email (below). Commits are listed
  per branch and the walk stops at commits already stored.
- **Merge requests you created**, and the merge requests you **reviewed or approved**, with their review events:
  approvals and reviewer states ("requested changes", "reviewed").
- **Languages** of each project.
- **Lines added and deleted per commit**: an opt-in. GitLab's commit list has no line counts, so each commit costs one
  extra request.

Unavailable on GitLab, shown as such instead of as zeros:

| Not available | Why |
|---|---|
| Contribution calendar | GitLab's calendar endpoint is internal and unsupported; active days and streaks come from the synced commits instead |
| Merge request line stats | The REST merge request object carries no additions or deletions |
| Commit verification (signed commits) | Not read in P7 |
| Some approval dates | An approval without `approved_at` and without a matching system note keeps an unavailable date |

**CE review caveats.** On Community Edition the approvals endpoint can answer `404`; Open Developer Wrapped then
treats the merge request as having no approvals rather than failing. Where `approved_at` is missing, the approval is
dated by the approver's system note on the merge request; system-note text is read only to classify it and is never
stored. If neither exists, the approval is kept with an unavailable date.

**Languages are percentages.** GitLab reports each project's languages as percentages, not bytes. The language chart
weights them by your activity, like every provider, and the dashboard shows the basis note under it: "Based on each
repository's language composition, weighted by your activity in this period. Not a measure of code you wrote in each
language."

## 5. Commit attribution by email

GitLab commit authors carry a name and an email address, but no GitLab user id. A commit counts as yours when its
author email is one of yours:

- every **confirmed** address under **Edit profile → Emails**;
- your primary email and your **commit email**;
- your GitLab noreply address, `<id>-<username>@users.noreply.<host name>`, for example
  `1234-octocat-1@users.noreply.gitlab.example.com` (the host name without a port, also when the instance runs on a
  non-default port).

If the token may not list your e-mail addresses (`/user/emails` answers `403`), the primary and commit emails and the
noreply address are still used, and the sync log notes that the list was unavailable.

If commits you made are missing, add the email address you commit with to your GitLab profile and **confirm** it,
then run **Sync now**. Unconfirmed addresses are ignored.

## 6. Rate limits

- GitLab.com allows about **5,000 API requests per hour** sustained and **100 per minute** in bursts per user on the
  Free plan. Open Developer Wrapped paces itself within these values.
- Self-managed instances set their own limits, often none. Open Developer Wrapped follows the `RateLimit-*` response
  headers when the instance sends them.
- On **429**, the sync waits for `Retry-After` (or a minimum back-off when the header is missing), then resumes from
  its last checkpoint without refetching what it already stored.
- Commit line stats cost one request per commit, which is why they are an opt-in.

## 7. Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| Connecting fails with `missing_scope` (GitLab answered `403 insufficient_scope`) | The token or application lacks `read_api` or `read_user` | Create a token with both scopes, or fix the application's scopes and sign in again |
| Connecting fails with `forbidden_scope_present` | The token carries `api` or another scope outside the read-only list | Create a new token with only `read_api` and `read_user` |
| Connecting fails with `instance_version_too_old` (HTTP 422) | The instance runs a GitLab version older than 16.0 | Upgrade GitLab, or use another instance |
| Connecting fails as unauthorized | Expired or revoked token, or a token from another instance | Create a new token on the instance in `ODW_GITLAB_BASE_URL` |
| Connecting fails before reaching GitLab | The host resolves to a private address, or the URL is not `https://` | Set `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1` for an internal host; use the `https://` root URL |
| The GitLab OAuth method is shown as unavailable | `ODW_GITLAB_CLIENT_ID` or `ODW_GITLAB_CLIENT_SECRET` is not set | Set both and restart |
| Sync pauses and resumes later; the sync log shows 429 | GitLab's rate limit | Nothing to fix: the sync waits for `Retry-After` and resumes on its own |
| Commits are missing | The commit email is not a confirmed address of your GitLab account | Add and confirm it in GitLab (section 5), then **Sync now** |
| A project is missing (the coverage report lists it, or the last sync is marked partial) | The project is no longer readable with this credential, or you pushed to it more than 3 years ago (GitLab deletes older activity events) | Check access in GitLab; projects of your merge requests are still found |
