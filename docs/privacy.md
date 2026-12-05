# Privacy

Open Developer Wrapped is self-hosted. Your data stays in your instance's SQLite database; there is no telemetry and
no outbound traffic except to the providers you connect. This page lists what a sync collects and how to remove it.
The full classification is in the architecture report §11.2 to §11.7.

## What is collected

| Data | Collected | Notes |
|---|---|---|
| Provider account id, login, avatar URL | Yes | Identifies the connection |
| Your email addresses and commit author emails | Yes | Needed to attribute commits to you. Never included in shares |
| Atlassian account email of a Bitbucket API token | Yes, as part of the credential | Encrypted with the token and used only as the Basic-auth user name. Not used for attribution, never shown or shared |
| Repository names and descriptions | Yes (descriptions: setting, default store) | Private repository names are redacted in shares |
| Commit SHA, dates, parents, line stats | Yes | Sums only, no per-file data. Bitbucket line stats are **off by default** (see below) |
| Commit messages | **No, by default** (`not_collected`) | See below |
| Pull request titles | Yes, by default (setting) | Shown in local dashboard lists only, never shared |
| Pull request descriptions, review and comment bodies | **Never** | Not mapped by the provider adapter. Bitbucket activity-log entries are reduced to approval and changes-requested events (who and when) |
| Source code, file contents, diffs, file paths | **Never** | See "No source-code endpoints" |
| Raw API responses | **Never stored** | Parsed into typed rows, then discarded |

### Commit messages: `not_collected` by default

At ingest the message is parsed into its length, its conventional-commit type (for example `feat` or `fix`) and its
`Co-authored-by` trailers. With the default setting `not_collected` the text itself is then dropped: the database
keeps those derived columns and marks the message `not_collected`. Storing full messages is an opt-in (`store`).

Switching from `store` back to `not_collected` clears the stored text in existing rows and runs the secure-delete
steps below.

### Pull request titles and repository descriptions

Both default to `store`, so dashboard lists can show them locally. They can be switched to `not_collected`. They are
never part of a share: shares are built from an allow-list of aggregates and names you explicitly reveal.

### Bitbucket line stats: off by default

Bitbucket reports line counts only through a per-commit diffstat request, which costs one request per commit out of
a budget of about 1,000 per hour. Line stats are therefore **off by default for every Bitbucket connection** and
stay `not_collected` until you enable them for that connection under **Connections** (the toggle shows the cost
estimate; [bitbucket-setup.md](bitbucket-setup.md)). Merge commits are skipped.

When enabled, only the sums are kept: lines added, lines removed and the number of files changed. The diffstat
response also lists the **path of every changed file**; those paths are **never stored**: they are dropped while
the response is parsed, before anything is written, and are not logged.

## No source-code endpoints

Every provider request goes through a route allow-list (see [provider-guide.md](provider-guide.md)). The GitHub
allow-list contains no contents, git data, blob, archive, tarball, zipball, compare or file endpoints and no write
methods; GraphQL is limited to a fixed set of read-only query documents. A request outside the list is refused before
it leaves the server. The one commit-detail endpoint used for line stats keeps the totals, the commit message and the
signature verdict, and discards any per-file patch, file name and signature payload while parsing. The message is
handled like any other: parsed, then dropped unless you chose to store messages.

The GitHub App and fine-grained token need the **Contents: read** permission only because GitHub ties commit history
to it ([github-setup.md](github-setup.md)).

The Bitbucket allow-list follows the same rules: read routes only, with no source, file, diff, patch, archive or
download endpoint and no write method; the only `POST` routes are the OAuth token exchange and refresh. The
diffstat route above is called only for connections that enabled line stats, and keeps sums only. Bitbucket's
pull request read scope also allows commenting, a scope Bitbucket offers no read-only alternative for; Open
Developer Wrapped never sends such a request ([bitbucket-setup.md](bitbucket-setup.md)).

## Credentials

- Provider tokens are encrypted at rest with AES-256-GCM using the instance master key, which lives in a key file
  outside the database.
- Device codes, OAuth `state` and PKCE verifiers live only in server memory, for at most 15 minutes, and never reach
  the browser.
- No API response contains a token, refresh token, device code or client secret.
- Provider app client credentials (the GitHub App, the Bitbucket OAuth consumer) come from the environment only and
  are never written to the database.
- For a Bitbucket API token, the Atlassian account email you enter is stored encrypted inside the credential, as the
  Basic-auth user name. It is used only to authenticate to Bitbucket and is deleted with the credential.

## Disconnecting

**Connections → Disconnect** asks whether to keep or delete the collected data. In both cases:

1. Running sync jobs for the connection are cancelled.
2. The provider grant is revoked where supported (the GitHub App with a client secret). Personal access tokens
   cannot be revoked by the instance; delete them at GitHub. Bitbucket has no revocation endpoint at all: revoke
   the API token at your Atlassian account, or remove the OAuth consumer's access, by hand (the UI says where). A
   failed revocation is reported but does not stop the disconnect.
3. All stored credentials of the connection are deleted.

Then:

- **Keep data** (`keep_data`): the connection is disabled. Its repositories, commits and pull requests stay in your
  statistics; nothing new is synced.
- **Delete data** (`delete_data`): every row the connection owns is deleted in one transaction (commit and pull request
  observations, reviews, comments, languages, contribution days, coverage, checkpoints, sync jobs and runs, aliases
  it suggested, and the connection itself, including its opt-in settings such as Bitbucket line stats). Shared rows that no other connection references any more are removed too.
  A commit that another connection also stores (for example a mirrored repository) is rebuilt from that connection's
  own copy, so line counts, dates and other values only the deleted connection supplied do not stay behind.
  Data of your other connections is not touched. A review or review comment on a pull request that another
  connection still lists is kept only if that connection would store it itself: a connection that found the pull
  request through its own pull request listing keeps all of them; one that found it only through its review
  contributions keeps just its own account's reviews and comments, and the rest are deleted.

### Secure delete

SQLite normally leaves deleted data in free pages. Open Developer Wrapped opens the database with
`PRAGMA secure_delete=ON`, so deleted content is overwritten, and runs `PRAGMA wal_checkpoint(TRUNCATE)` after a
data delete so it does not linger in the write-ahead log.

Backups and replicas you made earlier still contain the deleted data until you delete or rotate them.

## Logs

- Provider errors, requests and job payloads are never passed to the logger as they are. Typed serializers write
  only allow-listed fields: error kind and enum values, job id, type, state and attempt (with the dedupe key hashed),
  and request method plus route template (no query values, no headers).
- As a backstop, pino `redact` removes known secret paths such as `*.headers.authorization`,
  `err.request.headers.authorization`, `*.token`, `*.access_token`, `*.refresh_token`, `*.client_secret` and
  `*.deviceCode`, plus `commit.message` and `pr.title`.
- A test seeds tokens deep inside log calls and asserts that no token, client secret or email address appears in the
  log output or in any API response.
- Key handling logs key file paths and key ids, never key material.
