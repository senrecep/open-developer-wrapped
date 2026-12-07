# GitHub setup

Three ways to connect GitHub, explained in [auth-setup.md](auth-setup.md). This page covers the GitHub side:
registering your own GitHub App, creating a fine-grained token, and the caveat of classic tokens. Section 4 covers
GitHub Enterprise Server.

Examples use `https://odw.example.com` as the instance URL (`ODW_PUBLIC_URL`). Replace it with yours.

## 1. Register your own GitHub App

Each instance registers its own App. The project has no shared App and receives nothing from yours. The App is used
only to sign users in and read their data; it receives no webhooks.

1. On GitHub open **Settings → Developer settings → GitHub Apps → New GitHub App**. For an App owned by an
   organization, use the organization's settings instead.
2. Fill in:
   - **GitHub App name**: anything unique, for example `odw-example`.
   - **Homepage URL**: `https://odw.example.com`.
   - **Callback URL**: `https://odw.example.com/api/connections/oauth/callback`. Used by the browser flow; the path
     must be exactly this.
   - **Expiring user access tokens**: leave the option enabled if it is offered. Open Developer Wrapped refreshes
     tokens automatically.
   - **Request user authorization (OAuth) during installation**: optional.
   - **Device flow**: enable the device flow option to offer it (the only flow available without a client secret).
   - **Webhook**: uncheck **Active**. No webhook URL is needed.
3. **Permissions**, all **Read-only**:

   | Group | Permission | Why |
   |---|---|---|
   | Repository | Metadata | Repository list, branches, languages (mandatory for every App) |
   | Repository | Contents | Commit history and commit stats. GitHub ties the commit endpoints to this permission; Open Developer Wrapped never requests file contents, blobs, archives or diffs (its route allow-list has no such endpoint) |
   | Repository | Pull requests | Your pull requests and their reviews |
   | Account | Email addresses | Your verified emails, used to attribute commits to you |

   Grant nothing else, and no write permission.
4. **Where can this GitHub App be installed?**: **Only on this account** is enough for a personal instance. Choose
   **Any account** if you need to install it on organizations you do not own (an organization owner then approves
   the installation).
5. Create the App. On its page, note the **Client ID** and, for the browser flow and revocation on disconnect,
   **Generate a new client secret**. You do not need a private key.
6. **Install App** on your account and on every organization whose repositories should be counted. The App sees only
   the repositories it is installed on; choose **All repositories** or select them.
7. Configure the instance (see [env-reference.md](env-reference.md)) and restart it:

   ```sh
   ODW_GITHUB_CLIENT_ID=<client id>
   ODW_GITHUB_CLIENT_SECRET=<client secret>   # optional: browser flow and revocation
   ```

   Keep the secret in your `.env` or secret store only. It is never written to the database or logged.

With only the client id, the Connections page offers the device flow. With the secret it also offers the browser
flow. Without either, the GitHub App method is shown as unavailable and only token methods remain.

## 2. Fine-grained personal access token (read-only)

1. Open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Resource owner**: your account, or an organization. A token covers one owner only; create one token (and one
   connection) per owner.
3. **Expiration**: set one. Reconnect with a new token when it expires.
4. **Repository access**: **All repositories**, or **Only select repositories**. The default, **Public repositories**,
   leaves your private repositories out.
5. **Permissions** (**Add permissions**), all **Read-only**: on the **Repositories** tab, Metadata, Contents and Pull
   requests (the tab appears once step 4 is not Public repositories). For a token owned by your account, also
   **Account** → Email addresses. A token owned by an organization has an **Organizations** tab instead of Account;
   grant nothing there. Commits linked to your GitHub
   account are still attributed; your verified emails come from your own account's token, or add them on the
   Identity page.
6. Generate the token and paste it into **Connections → Add connection → GitHub → Fine-grained token**. Enter the
   same **Resource owner** you chose in step 2 (your username, or the organization, for example `example-org`).
   ODW checks that it is your own username or an organization that exists.

### Several tokens for one account

Each resource owner gets a connection of its own, so your personal token and a token for an organization sit side
by side. Their names carry the owner, for example "GitHub · octocat (example-org)", and each card shows a
**Resource owner** row. Pasting a new token for an owner that is already connected replaces that connection's token
after you confirm; its synced data stays.

A fine-grained connection created before ODW recorded resource owners has none on file. The next fine-grained token
you add for that account asks whether to **replace** that connection's token (the connection keeps its data and
gets the owner you typed) or to **add** the token as a new connection.

### Organization approval

Organizations can require an owner to approve fine-grained tokens, or block them entirely.

- While approval is pending, the connection check fails with `pending_approval`. Ask an organization owner to
  approve the pending token request in the organization's personal access token settings, then reconnect or run
  **Sync now**.
- If the organization blocks fine-grained tokens, its repositories appear in the coverage report as unreachable
  (`org_policy`). Install your GitHub App there instead, if the organization allows it.
- Organizations with SAML single sign-on or an IP allow list can block access too; the coverage report names them
  (`sso_required`, `ip_allowlist`).

Pasting a classic token here is refused with `forbidden_scope_present`.

## 3. Classic personal access token (Full coverage, opt-in)

Use it only when the App and fine-grained tokens cannot reach what you need, for example repositories across many
organizations through a single credential.

**Caveat: the `repo` scope is a write scope.** GitHub has no read-only classic scope for private repositories. `repo`
grants full control of every repository your account can access: pushing code, deleting branches, changing settings.
Open Developer Wrapped still sends only allow-listed read requests, and it stores the token encrypted, but anyone who
obtained the token could write with it. That is why this method:

- requires you to acknowledge the write scope before connecting;
- marks the connection write-capable and shows a warning that cannot be dismissed while the connection exists.

To create one: **Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token
(classic)**, with an expiration date and exactly the scopes `repo`, `read:user` and `user:email`. For organizations
with SAML single sign-on, authorize the token for the organization (**Configure SSO**) after creating it.

When you no longer need it, disconnect in Open Developer Wrapped **and** delete the token at GitHub: tokens cannot be
revoked from the instance.

## 4. GitHub Enterprise Server

Open Developer Wrapped can read a GitHub Enterprise Server (GHES) instance instead of github.com. Set the instance
**root** URL once per server and restart:

```sh
ODW_GITHUB_BASE_URL=https://ghe.example.com
```

- Give the root you open in a browser. A URL ending in `/api/v3` is accepted too and reduced to the root. The REST API (`https://ghe.example.com/api/v3`) and the
  GraphQL endpoint (`https://ghe.example.com/api/graphql`) are derived from it, and the OAuth endpoints
  (`/login/oauth/...`, `/login/device/...`) are on the same origin.
- The URL must be `https://`, with no user name or password, no query and no fragment; startup stops with a
  configuration error otherwise. The first time the server sends a request for the host after starting, it is resolved
  and checked like every self-managed base URL ([gitlab-setup.md](gitlab-setup.md), section 3): loopback, link-local,
  metadata, multicast and reserved addresses are always refused, and a private-network address needs
  `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1` ([env-reference.md](env-reference.md)). A successful check is reused for at
  most 60 seconds, then repeated before the next request.
- **The setting makes GHES the primary GitHub instance**, the one the GitHub App in `ODW_GITHUB_CLIENT_ID` belongs
  to. To connect github.com or further GHES instances from the same server as well, list their roots in
  `ODW_GITHUB_EXTRA_BASE_URLS`, comma separated (at most 16), e.g. `https://github.com,https://ghe2.example.com`.
  The same works the other way round: leave `ODW_GITHUB_BASE_URL` unset (github.com is primary) and list GHES roots
  there. Each extra root follows the rules of this section; extra instances take personal access tokens only, and the
  connect screen shows an **Instance** choice. Each connection keeps to the instance it was created on. To move
  connections to another primary instance, **disconnect** them first, change the variable, restart, and connect
  again. A connection left over from the previous
  instance is set to needs re-authentication and sends nothing to the new one; disconnecting it deletes its stored
  token without a revoke request (the response says `skipped_instance_changed` and names the old instance), so revoke
  the token on the old instance yourself.

### Versions

- **Minimum: GHES 3.9.** The version is read from `/api/v3/meta` (`installed_version`), or from the
  `X-GitHub-Enterprise-Version` response header. An older instance is refused at connect time.
- **Tested: GHES 3.19 to 3.22**, against recorded, synthetic fixtures. GHES 3.19 reaches the end of its support on
  2026-12-09; upgrade the instance to stay on a supported release.

### Register the app on the instance

Register the GitHub App from section 1 **on the GHES instance itself** (**Settings → Developer settings → GitHub
Apps** on `https://ghe.example.com`), with the same callback URL
(`https://odw.example.com/api/connections/oauth/callback`), the same read-only permissions and no webhook. An App
registered on github.com does not work against GHES. Put its client id and secret in `ODW_GITHUB_CLIENT_ID` and
`ODW_GITHUB_CLIENT_SECRET`. Personal access tokens (sections 2 and 3) are likewise created on the instance.

### Differences from github.com

- **Rate limiting is often disabled.** When GHES answers `/api/v3/rate_limit` with `404`, rate limiting is off on the
  instance and the sync runs without a client-side budget for it. When it is enabled, the response headers are
  followed as on github.com.
- **Noreply addresses are per host**: commits made with the instance's noreply email are attributed through that
  host's noreply domain, not github.com's.
- **Pull request size** uses GHES's own GraphQL documents (`changedFiles`); everything else in this page applies
  unchanged.
