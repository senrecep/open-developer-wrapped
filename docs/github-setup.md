# GitHub setup

Three ways to connect GitHub, explained in [auth-setup.md](auth-setup.md). This page covers the GitHub side:
registering your own GitHub App, creating a fine-grained token, and the caveat of classic tokens.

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
4. **Repository access**: **All repositories**, or the ones you want counted.
5. **Permissions**, all **Read-only**: Repository → Metadata (added automatically), Contents, Pull requests; Account →
   Email addresses.
6. Generate the token and paste it into **Connections → Add connection → GitHub → Fine-grained token**.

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
