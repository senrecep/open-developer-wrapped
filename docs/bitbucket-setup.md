# Bitbucket Cloud setup

Open Developer Wrapped reads Bitbucket Cloud (`https://bitbucket.org`, API origin `https://api.bitbucket.org`) with
one of two credentials:

| Method | Id | Access at Bitbucket | Needs on the server |
|---|---|---|---|
| Atlassian API token (recommended for a personal instance) | `bitbucket_api_token` | Read scopes only (see the comment caveat below) | Nothing: available as soon as Bitbucket is enabled |
| Bitbucket OAuth (browser sign-in with your own OAuth consumer) | `bitbucket_oauth` | Read permissions only (same caveat) | `ODW_BITBUCKET_CLIENT_ID` and `ODW_BITBUCKET_CLIENT_SECRET` |

Bitbucket is enabled by default (`ODW_PROVIDERS` defaults to `github,bitbucket,gitlab`, see
[env-reference.md](env-reference.md)). **App passwords are not supported**: Atlassian deprecated them (creation
stopped on 2025-09-09, full deprecation on 2026-07-28), and Open Developer Wrapped does not offer them.

Whatever the credential allows, Open Developer Wrapped sends only `GET` requests to Bitbucket's API (plus the OAuth
token exchange and refresh on `bitbucket.org`). Every request passes a route allow-list that contains no write,
source, file, archive or comment-creating endpoint ([provider-guide.md](provider-guide.md)). What Bitbucket cannot
report is listed in [api-limitations.md](api-limitations.md); what is stored is in [privacy.md](privacy.md).

Examples use `https://odw.example.com` as the instance URL (`ODW_PUBLIC_URL`) and `dev@example.com` as the
Atlassian account email. Replace them with yours.

## 1. Atlassian API token

An API token belongs to your Atlassian account and acts as you. It is the simplest option for a single-user
instance and needs no server configuration.

### Create the token

1. Sign in at `https://id.atlassian.com`, open the API tokens page in your account's security settings, and create
   an API token **with scopes** (a token without scopes is not the right kind).
2. Give it a name, for example `odw-example`, and an **expiry date**. Atlassian makes the expiry mandatory, with a
   maximum of **one year**. Open Developer Wrapped cannot extend it: before it expires, create a new token and
   connect it the same way. The existing connection is re-authorized in place (same connection, history kept, no
   `409`); then delete the old token on the API tokens page.
3. Select the **Bitbucket** app.
4. Select exactly these scopes, and nothing else:

   | Scope | Why |
   |---|---|
   | `read:user:bitbucket` | Your account id and your email addresses, used to attribute commits to you |
   | `read:workspace:bitbucket` | The list of workspaces you belong to |
   | `read:repository:bitbucket` | Repositories, branches and commits (and, only with the line-stats opt-in, per-commit line sums) |
   | `read:pullrequest:bitbucket` | Pull requests, their participants and activity |

   Granular scopes imply nothing, so all four are needed; for example `read:pullrequest:bitbucket` does not include
   `read:repository:bitbucket`. Scopes cannot be viewed or changed after creation: if one is missing, create a new
   token.
5. Create the token and copy it. Atlassian shows it only once.

### Connect

In **Connections**, add a Bitbucket connection, choose the API token method and paste:

- the **token**, and
- your **Atlassian account email** (for example `dev@example.com`), the address you sign in to Atlassian with.

Bitbucket authenticates API tokens with HTTP Basic auth, where the user name is the Atlassian account email and the
password is the token. Open Developer Wrapped stores the email **encrypted, as part of the credential** (the Basic
auth user name), next to the token, and uses it for nothing else. It is never shown in shares or logs and is deleted
with the credential when you disconnect.

### Workspace-scoped tokens

Atlassian lets you limit an API token to a single workspace. Such a token sees only that workspace. The other
workspaces you belong to are not silently dropped: each one appears in the sync's coverage report as a
`workspace_scope` issue (one per workspace), so the dashboard does not show zeros as if you had no activity there.
To cover them, either create a token that is not limited to one workspace, or add one connection per workspace. The
issue resolves itself on the next sync that can list that workspace.

### What the pull request scope allows

There is no strictly read-only pull request scope at Bitbucket. Atlassian describes `read:pullrequest:bitbucket` as
allowing to view pull requests **plus the ability to comment**. Open Developer Wrapped never comments, approves or
changes anything: it sends only `GET` requests, and its route allow-list refuses everything else before a request
leaves the server. Anyone who obtained the token itself could comment with it, which is why it is stored encrypted
and never logged or returned by the API.

### Revoking

Bitbucket has no endpoint to revoke an API token from an application. When you disconnect, Open Developer Wrapped
deletes its stored copy and tells you to revoke the token yourself, on the same API tokens page at
`https://id.atlassian.com` where you created it.

## 2. Bitbucket OAuth (your own OAuth consumer)

Use this when you prefer a browser sign-in over pasting a token. Each instance registers **its own** OAuth
consumer, because the consumer holds your instance's callback URL and a secret that must stay on your server.
Nothing is shared with the project maintainers.

### Register the consumer

You need admin rights on a Bitbucket workspace to create a consumer in it. A consumer created in one workspace
still signs you in as yourself; the repositories it can read are those your account can read.

1. In Bitbucket, open the workspace's **Workspace settings → Apps and features → OAuth consumers → Add consumer**.
2. Fill in:
   - **Name**: anything, for example `odw-example`.
   - **Callback URL**: `<ODW_PUBLIC_URL>/api/connections/oauth/callback`, for example
     `https://odw.example.com/api/connections/oauth/callback`. The path must be exactly this.
   - **URL**: optional, for example `https://odw.example.com`.
3. **Permissions**, read only:

   | Group | Permission | Why |
   |---|---|---|
   | Account | Email | Your email addresses, used to attribute commits to you |
   | Account | Read | Your account id and the workspaces you belong to |
   | Repositories | Read | Repositories, branches and commits |
   | Pull requests | Read | Pull requests, their participants and activity |

   Grant nothing else and no write or admin permission. Bitbucket sets permissions on the consumer, not per sign-in,
   so this list is what every authorization through it receives.
4. Save. Open the consumer and note its **Key** and **Secret**.
5. Configure the instance (see [env-reference.md](env-reference.md)) and restart it:

   ```sh
   ODW_BITBUCKET_CLIENT_ID=<consumer key>
   ODW_BITBUCKET_CLIENT_SECRET=<consumer secret>
   ```

   Both are required: the Bitbucket OAuth method stays unavailable until both are set. Keep the secret in your
   `.env` or secret store only. It is never written to the database or logged. `.env.example` lists both names with
   empty values, and CI fails if either is set there.

### Connect and token lifetime

In **Connections**, add a Bitbucket connection and choose the OAuth method. Open Developer Wrapped sends you to Bitbucket,
and Bitbucket returns you to the callback above. The exchange is protected by a one-time `state` value that lives
only in server memory.

- **No PKCE.** Bitbucket does not document PKCE support (open question OQ-BB8), so the authorization request carries
  no `code_challenge`. The consumer secret, which never leaves the server, authenticates the code exchange.
- Access tokens are short-lived (Bitbucket documents one hour) and are refreshed automatically.
- **Refresh tokens rotate**: every refresh returns a new refresh token and the old one stops working. Open Developer
  Wrapped stores the new one each time.
- A refresh token that is **not used for 3 months expires**. A daily sync keeps it alive; if the instance is stopped
  for longer, the connection shows **Needs re-authentication** and you sign in again.

The Pull requests read permission has the same caveat as the API token scope: Bitbucket's pull request permission
also allows commenting (and tasks). Open Developer Wrapped only reads.

### Revoking

Bitbucket offers no token revocation endpoint. On disconnect Open Developer Wrapped deletes its stored tokens and
reports that revocation must be done by hand: remove the consumer's access from your Bitbucket account settings, or
delete the consumer in the workspace settings to cut off every authorization it issued.

## 3. Line stats (opt-in)

Bitbucket's commit list carries no line counts. Lines added and deleted per commit cost **one extra request per
commit** (Bitbucket's per-commit diffstat, a commit that touches very many files can need more than one page), and
Bitbucket allows about 1,000 repository requests per hour per user. Line stats are therefore **off by default** for
every Bitbucket connection, and the dashboard's lines tile says **Enable line stats in Connections** instead of
showing a number.

To turn them on, open **Connections**, find the Bitbucket connection, and enable the line-stats toggle. Its label
shows the estimated cost for that connection, for example **Enable line stats (~2.5 hours of API budget)**:

- the estimate is the number of your commits on that connection that still lack line stats, times the requests per
  commit, divided by the paced hourly budget of 800 requests (80 % of 1,000), rounded up to a tenth of an hour;
- as a rule of thumb, it takes about `your commits / 800` hours: 2,000 commits are about 2.5 hours;
- merge commits are skipped, so they never use budget and stay without line stats;
- enabling the toggle starts a sync of that connection. The line-stats work runs in the background, stays within
  80 % of the hourly budget, and resumes where it stopped after a restart or a rate limit. Commits already
  measured are never fetched again.

Turning the toggle off stops new line-stats requests; sums already stored stay. Only the line and file totals are
kept: the diffstat response also names the changed files, and those paths are discarded while the response is
parsed and never stored ([privacy.md](privacy.md)).

## 4. Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| Connecting or syncing fails with a permission error | One of the four `read:*:bitbucket` scopes was not selected | Create a new token with all four; scopes cannot be added later |
| Connecting fails as unauthorized | Wrong email, expired token, or an app password pasted instead of an API token | Use the Atlassian account email and a scoped API token |
| A workspace is missing and the coverage report shows `workspace_scope` | The token is limited to another workspace, or the workspace refused the listing | Use a token that is not limited to one workspace, or add a connection for that workspace |
| The Bitbucket OAuth method is shown as unavailable | `ODW_BITBUCKET_CLIENT_ID` or `ODW_BITBUCKET_CLIENT_SECRET` is not set | Set both and restart |
| The connection shows **Needs re-authentication** | The API token expired, or the OAuth refresh token was unused for 3 months | Create a new token, or sign in again |
| Sync is slow on large workspaces | Bitbucket's 1,000 requests/hour budget, paced at 80 % | Nothing to fix: the sync resumes on its own ([api-limitations.md](api-limitations.md)) |
