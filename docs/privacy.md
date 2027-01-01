# Privacy

Open Developer Wrapped is self-hosted. Your data stays in your instance's SQLite database; there is no telemetry and
no outbound traffic except to the providers you connect (for GitHub Enterprise Server and self-managed GitLab, the
instances set in `ODW_GITHUB_BASE_URL` and `ODW_GITHUB_EXTRA_BASE_URLS`, or `ODW_GITLAB_BASE_URL` and
`ODW_GITLAB_EXTRA_BASE_URLS`). This page lists what a sync collects and how to remove it.
The full classification is in the architecture report §11.2 to §11.7.

## What is collected

| Data | Collected | Notes |
|---|---|---|
| Provider account id, login, avatar URL | Yes | Identifies the connection |
| Your email addresses and commit author emails | Yes | Needed to attribute commits to you. Never included in shares |
| Commit co-authors (email and provider account id) | Yes | Taken from `Co-authored-by` trailers (or the provider's own co-author list); see "Commit co-authors" below. Never included in shares |
| Atlassian account email of a Bitbucket API token | Yes, as part of the credential | Encrypted with the token and used only as the Basic-auth user name. Not used for attribution, never shown or shared |
| Repository names and descriptions | Yes (descriptions: setting, default store) | Private repository names are redacted in shares |
| Commit SHA, dates, parents, line stats | Yes | Sums only, no per-file data. Bitbucket and GitLab line stats are **off by default** (see below) |
| Commit messages | **No, by default** (`not_collected`) | See below |
| Pull request titles | Yes, by default (setting) | Shown in local dashboard lists only, never shared |
| Pull request descriptions, review and comment bodies | **Never** | Not mapped by the provider adapter. Bitbucket activity-log entries are reduced to approval and changes-requested events (who and when). GitLab system notes are read only to date an approval; their text is never stored |
| Source code, file contents, diffs, file paths | **Never** | See "No source-code endpoints" |
| Raw API responses | **Never stored** | Parsed into typed rows, then discarded |
| Wrapped snapshots | Only when you create a Wrapped | Derived aggregates built from the rows above; see "Wrapped and reports" |

### Commit messages: `not_collected` by default

At ingest the message is parsed into its length, its conventional-commit type (for example `feat` or `fix`) and its
`Co-authored-by` trailers. With the default setting `not_collected` the text itself is then dropped: the database
keeps those derived columns and marks the message `not_collected`. Storing full messages is an opt-in (`store`).

In 1.0 these collection settings keep their defaults: there is no screen, API or CLI command to change them, so
commit messages are never stored (P6-A33 in the architecture report). When a way to switch them is added, switching
from `store` back to `not_collected` is meant to clear the stored text in existing rows and run the secure-delete
steps below; that downgrade is not implemented in 1.0.

### Commit co-authors

When a sync walks a repository's commits, the co-authors of each commit are stored with the walked commit (the
`co_authors_json` column of `repo_seen_sha`): for each co-author, the normalised email address and, where the
provider reports one, the provider account id, at most 20 per commit. They come from the commit's `Co-authored-by`
trailers, which the provider adapter parses while it reads the commit. Only the email and account id reach the
database: the co-author's display name and the message text are not stored with them (whether the message itself is
kept is the separate commit message setting above, `not_collected` in 1.0). GitHub reports co-authors as a list of commit authors, which the
instance reads only up to four co-authors per commit.

These values are classified **Internal**, like the other email addresses in the database (architecture report
§11.2). They are used for one local statistic, commits you co-authored: a co-author entry counts only when it matches
one of your confirmed aliases. They are never part of a share, and they are included in "Export my data". Deleting a
connection's data (`delete_data`) deletes them with the walked commits of its repositories, unless another connection
still uses the repository.

### Pull request titles and repository descriptions

Both default to `store`, so dashboard lists can show them locally. In 1.0 the setting cannot be changed (P6-A33):
both are always stored. They are never part of a share: share cards are built from an allow-list of aggregates and
names you explicitly reveal (see "Share and export").

### Bitbucket line stats: off by default

Bitbucket reports line counts only through a per-commit diffstat request, which costs one request per commit out of
a budget of about 1,000 per hour. Line stats are therefore **off by default for every Bitbucket connection** and
stay `not_collected` until you enable them for that connection under **Connections** (the toggle shows the cost
estimate; [bitbucket-setup.md](bitbucket-setup.md)). Merge commits are skipped.

When enabled, only the sums are kept: lines added, lines removed and the number of files changed. The diffstat
response also lists the **path of every changed file**; those paths are **never stored**: they are dropped while
the response is parsed, before anything is written, and are not logged.

### Bitbucket languages: file names are read, not stored

When a Bitbucket repository has no language set by its owner, the sync asks Bitbucket for the **paths and sizes** of
the files on its default branch and adds up the sizes by file extension. Only the totals per language are stored. The
paths are dropped while the response is parsed and are not logged, and file contents are never requested.

### GitLab line stats: off by default

GitLab's commit list carries no line counts either, so each commit costs one extra request. GitLab line stats are
therefore an opt-in, and only the sums are kept ([gitlab-setup.md](gitlab-setup.md)).

### GitLab merge request reviews

GitLab records approvals and reviewer states as structured data, but an approval without a date is dated by the
approver's **system note** on the merge request. The note text is read only to classify it, then
discarded: the database keeps who approved and when, never the note. Comment bodies are not mapped.

Commits are attributed to you by your **confirmed** GitLab email addresses, your commit email and your GitLab noreply
address. They are stored like your other email addresses and never included in shares.

## No source-code endpoints

Every provider request goes through a route allow-list (see [provider-guide.md](provider-guide.md)). The GitHub
allow-list contains no contents, git data, blob, archive, tarball, zipball, compare or file endpoints and no write
methods; GraphQL is limited to a fixed set of read-only query documents. A request outside the list is refused before
it leaves the server. The one commit-detail endpoint used for line stats keeps the totals, the commit message and the
signature verdict, and discards any per-file patch, file name and signature payload while parsing. The message is
handled like any other: parsed, then dropped unless you chose to store messages.

The GitHub App and fine-grained token need the **Contents: read** permission only because GitHub ties commit history
to it ([github-setup.md](github-setup.md)).

The Bitbucket allow-list follows the same rules: read routes only, with no file-content, diff, patch, archive or
download endpoint and no write method. Its one source route lists the repository root (paths and sizes) and cannot name
a file; the only `POST` routes are the OAuth token exchange and refresh. The
diffstat route above is called only for connections that enabled line stats, and keeps sums only. Bitbucket's
pull request read scope also allows commenting, a scope Bitbucket offers no read-only alternative for; Open
Developer Wrapped never sends such a request ([bitbucket-setup.md](bitbucket-setup.md)).

The GitLab allow-list follows the same rules: read routes only, with no repository file, raw blob, archive, compare or
diff endpoint and no write method; the only `POST` routes are the OAuth token exchange, refresh and revocation. The commit
detail route is called only for connections that enabled line stats, and keeps the totals only. GitLab credentials
must carry read-only scopes (`read_api` and `read_user`); a credential with `api` or any write scope is refused before
anything is stored ([gitlab-setup.md](gitlab-setup.md)).

For GitHub Enterprise Server and self-managed GitLab, every request of a connection, OAuth included, goes to the
configured instance it was created against, never to another one. The instance's host is checked before a connection
is created: loopback, link-local, metadata and reserved addresses are refused, and private-network addresses need
`ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1` ([security.md](security.md)).

A connection name you set on the Connections page stays on this server and is never sent to a provider.

## Credentials

- Provider tokens are encrypted at rest with AES-256-GCM using the instance master key, which lives in a key file
  outside the database.
- Device codes, OAuth `state` and PKCE verifiers live only in server memory, for at most 15 minutes, and never reach
  the browser.
- No API response contains a token, refresh token, device code or client secret.
- Provider app client credentials (the GitHub App, the Bitbucket OAuth consumer, the GitLab OAuth application) come
  from the environment only and are never written to the database.
- GitLab access and refresh tokens are encrypted like every other credential. Refresh tokens rotate: each refresh
  replaces the stored pair.
- For a Bitbucket API token, the Atlassian account email you enter is stored encrypted inside the credential, as the
  Basic-auth user name. It is used only to authenticate to Bitbucket and is deleted with the credential.
- GitLab and Bitbucket sign-in access tokens expire after about two hours. Before your own token is used (a GitLab
  refresh, a Bitbucket report), ODW renews an expired or expiring one with the stored refresh token, server-side, and
  stores the new pair encrypted in place of the old one. Only when the provider refuses the refresh (you revoked the
  app, or the refresh token itself expired) are the stored tokens deleted, and you sign in again. Tokens never appear
  in logs or API responses.

## Disconnecting

**Connections → Disconnect** asks whether to keep or delete the collected data. In both cases:

1. Running sync jobs for the connection are cancelled.
2. The provider grant is revoked where supported (the GitHub App with a client secret, GitLab OAuth through
   `/oauth/revoke`). Personal access tokens cannot be revoked by the instance; delete them at GitHub or GitLab. To be
   sure a GitLab OAuth grant has ended, check **Authorized applications** in GitLab. Bitbucket has no revocation
   endpoint at all: revoke the API token at your Atlassian account, or remove the OAuth consumer's access, by hand (the
   UI says where). A failed revocation is reported but does not stop the disconnect.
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

Wrapped snapshots are not changed by either choice; see "Wrapped and reports" below.

### Secure delete

SQLite normally leaves deleted data in free pages. Open Developer Wrapped opens the database with
`PRAGMA secure_delete=ON`, so deleted content is overwritten, and runs `PRAGMA wal_checkpoint(TRUNCATE)` after a
data delete so it does not linger in the write-ahead log.

The checkpoint can only finish when no other database connection still reads an older snapshot (for example an
export that is streaming, `odw backup now` in a second container, or a replication sidecar). The app retries it a few
times within a fraction of a second. If a reader still blocks it, the delete itself has happened (the rows are gone
from every query), but the old pages can stay in the database file and the `-wal` file for now. The app does not
report that as a finished erase: the disconnect response carries `"walCheckpoint": "pending"`, deleting a Wrapped
answers `200 {"walCheckpoint": "pending"}` instead of `204`, `odw credentials purge` prints a warning, and the server
logs `db.wal_checkpoint_pending`; the web app notes that erasing it fully from disk finishes within a day. The next
checkpoint finishes the erase: the end of the data export that held the snapshot, the next delete, the daily
maintenance run, or a server restart (the server checkpoints at startup).

**With the Litestream overlay** (`docker/compose.litestream.yaml`) the "within a day" note does not hold. Litestream
keeps a read transaction open on the database between its own checkpoints, so the app's checkpoint after a delete,
the daily maintenance run and the startup checkpoint usually all stay pending while the `litestream` service runs.
Litestream's own non-blocking checkpoint (tried once a minute, `checkpoint-interval` in `docker/litestream.yml`) copies
the delete into the database file at one of its next runs, but it does not truncate the `-wal` file, so older copies of
deleted pages can remain in that file until later writes overwrite them, and the app cannot confirm when that happens.
The deleted data also stays in the replica until the snapshot retention expires (24 hours in `docker/litestream.yml`,
longer if the storage keeps object versions), and Litestream stages changed pages in a hidden directory next to the
database (`/data/.odw.db-litestream`) for a time ODW has not verified. To finish an erase under this overlay, stop the
`litestream` service, restart `odw` (its startup checkpoint then completes), and replace the replica as described in
[backup-restore.md](backup-restore.md), "Litestream (opt-in)".

Backups and replicas you made earlier still contain the deleted data until you delete or rotate them.

## Wrapped and reports

### What a Wrapped snapshot stores

Creating a Wrapped (`POST /api/wrapped`) stores a frozen copy in the `report_snapshot` table so the story still opens
after a repository is deleted or access to it is lost. A snapshot holds:

- the Wrapped view model: **derived aggregates only**, such as counts, shares, the dates of peaks and streaks,
  heatmap levels, and insight and archetype sentences filled in from fixed templates;
- the request it was built from (period, scope, connection ids, date basis, activity filter), a schema version and a
  digest used to tell whether the data has changed since.

A snapshot never contains source code, diffs, file paths, email addresses, tokens or raw API responses, and it adds
no commit messages or other text beyond what your settings already keep (see "Pull request titles and repository
descriptions" above). The labels it does contain come from data the instance already stores: repository names,
including **private repository names**, the heading and initials on the welcome screen, and the label of your
biggest pull request. Private names appear because a Wrapped is visible to the admin only and is not a share; share
cards redact private names by default (see "Share and export").

The monthly report (`GET /api/reports/monthly/:yyyy-mm`) is computed live on each request and is **not stored**.

### Access

Every Wrapped and report route is **owner-only**, like the dashboard: without a session the API answers
`401 {"error":"unauthorized"}`, and a signed-in user who is not the owner gets `403 {"error":"forbidden"}`. Snapshot
ids are random UUIDs. There is no public or unauthenticated link to a Wrapped.

### Deleting a snapshot

- `DELETE /api/wrapped/:id` deletes one snapshot ([env-reference.md](env-reference.md), "Wrapped and report API").
  The database runs with `PRAGMA secure_delete=ON`, and the delete is followed by `PRAGMA wal_checkpoint(TRUNCATE)`,
  so the deleted report JSON and its digest are overwritten in the database file and leave the `-wal` file. When
  another reader blocks that checkpoint, the route answers `200 {"walCheckpoint": "pending"}` and the bytes stay on
  disk until the next checkpoint (see "Secure delete" above).
- Snapshots are **frozen**: they are never rewritten when your data changes. Disconnecting a connection with
  **Delete data** does not remove snapshots built from it. When you open such a snapshot it is flagged as stale
  (`data_changed`) because today's numbers differ; delete it if it should not keep aggregates from that connection.
- Backups made earlier still contain deleted snapshots until you delete or rotate them.

### No external requests from Wrapped pages

Wrapped pages load nothing from outside your instance: they use the operating system's font stack (no web fonts and
no `@font-face`), show an initials avatar instead of a provider avatar image, draw provider badges as inline SVG or
initials, and contain no analytics or third-party scripts. Animations are CSS only and respect
`prefers-reduced-motion`; the Content Security Policy keeps `style-src 'self'`. On the server, building or opening a
Wrapped reads the database only and makes no provider request.

## Share and export

A share card is the only way to take a Wrapped off the instance in a form meant for other people. Its rules are in
[sharing.md](sharing.md); in short:

- The card is built from an allow-list of figures, shares, dates and names, not by trimming the full Wrapped.
- Private repositories appear as `Private repo #n` unless you reveal a name; their owners are hidden unless you show
  them. Email addresses, commit messages, pull request titles and avatars are never included.
- The activity pattern is hidden automatically when any private repository contributed to it.
- The card is produced in your browser (PNG, a static HTML page with no scripts, or Print / PDF). Producing it makes
  no external request, and downloading stores nothing on the server.
- A stale Wrapped cannot be shared.

Once you have downloaded a card, where it goes is up to you.

### Public pages

Nothing is public until you choose **Publish public page** on the Share screen and confirm the list of what will be
shown ([sharing.md](sharing.md#public-page)). Then:

- **What a visitor sees.** At `/p/<slug>`, anyone with the link sees the share projection for the options you
  published: display name or initials, the period, six figures, at most three top repositories under the card's
  naming rules, languages, the card images and embed code. Never the Wrapped itself, email addresses, commit
  messages, pull request titles, avatars, or a private repository name or owner you did not reveal.
- **What the server stores.** One `publication` row: a random 22-character slug, the Wrapped it belongs to, the
  options you published, and when it was created, updated and revoked. Nothing about visitors is stored.
- **No tracking.** The page sets no cookie, uses no session, runs no analytics and loads nothing from another origin.
  It asks search engines not to index it. The slug is the only key to the page, so it is never written to the logs:
  request paths are logged as `/p/:slug`, `/embed/:slug/...` and `/api/public/:slug`.
- **Revoking.** Revoke removes the page at once; images that a browser or proxy already fetched may be shown from a
  cache for up to 5 minutes. A revoked slug is never reused.
- **Export.** "Export my data" includes the `publication` rows (slugs, options and dates), so treat the export as
  holding live links.
- **Deletion.** Deleting the Wrapped, deleting the data it was built from, or "Delete everything" takes its public
  page down: the link answers "not found". Delete everything removes every `publication` row.
- **Backups.** A backup holds the `publication` rows as they were. Restoring an older backup brings back pages that
  were live when it was taken, including ones you revoked later; revoke them again after a restore.

## Export my data

**Data settings → Export my data** (`/settings/data`) downloads one JSON file, `odw-export-YYYY-MM-DD.json`, with every row of the
instance's data tables: settings, identities and aliases, provider accounts and connections, repositories, commits,
pull requests, reviews, languages, contribution days, sync history and coverage, rate-limit state and Wrapped
snapshots. It never contains provider credentials (encrypted or not), password hashes, passkeys, sessions, OAuth
tokens or any other authentication data.

The export is plaintext and holds everything the database holds about your activity, including private repository
names, commit co-author emails and account ids, and, if stored, pull request titles. Treat the file like a backup.

The action is available to the admin only and asks for your password again. A wrong password counts toward the same
lockout as the sign-in page (five failures in 15 minutes).

## Delete everything

**Data settings → Delete everything** (`/settings/data`) removes all data from the instance in one step. It asks for your password
again (with the same lockout as the sign-in page) and for the confirmation phrase `DELETE EVERYTHING`, and it refuses
while a sync, a backup or an export download is running (an open export would keep the old pages in the database file).

It then:

1. empties every table (activity, repositories, connections and their encrypted credentials, settings, Wrapped
   snapshots, the admin account, passkeys and sessions, raw audit addresses); the schema and its migration history
   stay. With the audit log on (`ODW_AUDIT=on`, see "Audit log" below), its rows stay too, but every account id in
   them is replaced by a tombstone, so no row names the deleted account. With the audit log off (the default) and
   never turned on before, it holds no rows, so nothing is left;
2. runs a write-ahead-log checkpoint, `VACUUM` and another checkpoint, so with `secure_delete` the deleted content is
   overwritten in the database file and does not remain in the `-wal` file. If another process still holds the
   database open with a read in progress, the last checkpoint cannot finish: the app then does **not** report success.
   It says the erase is unfinished and asks you to restart the server, which completes the checkpoint;
3. signs you out;
4. writes a new one-time setup token, so the instance starts again at first-run setup.

The API also takes a `scope` (`POST /api/account/delete-everything`, field `scope`):

- `"instance"` (the default, and what the settings page sends) does everything above.
- `"data"` deletes the synced and derived data (activity, repositories, connections and their credentials, Wrapped
  snapshots, shares, jobs) but keeps the accounts, sessions, passkeys and settings: you stay signed in and no setup
  token is written. Audit rows are not anonymised, because no account is deleted.

When the instance has accounts besides the owner (OAuth sign-in, see [env-reference.md](env-reference.md)), an
`"instance"` deletion also deletes those accounts and needs a second phrase, `"confirmInstance": "DELETE ALL ACCOUNTS"`;
without it the request is refused with `400 {"error": "confirm_instance_required"}`. The settings page does not
ask for this phrase yet, so in that case send the request through the API.

What it does **not** delete:

- **The master key file.** It stays, so a later restore of an older backup can still decrypt that backup's
  credentials. Delete the `odw-secrets` volume yourself if you want the key gone as well.
- **Backups and replicas.** Files in `ODW_BACKUP_DIR`, copies you made elsewhere, and Litestream replicas keep the
  data until you delete them; after the deletion the app tells you when backups still exist in `ODW_BACKUP_DIR`. How to remove
  them: [backup-restore.md](backup-restore.md), "After Delete everything".
- **Grants at the providers.** Tokens you created at GitHub, GitLab or Atlassian stay valid until you revoke them there.

## Accounts that sign in with OAuth

These exist only when an OAuth sign-in provider is configured (`ODW_GITHUB_LOGIN_CLIENT_ID`,
`ODW_GITLAB_LOGIN_CLIENT_ID`, or `ODW_BITBUCKET_LOGIN_CLIENT_ID` with `ODW_BITBUCKET_LOOKUP=on`). Such an account stores the provider account id, the display name and the provider's
access and refresh tokens, encrypted with the master key. It does not store the provider's email address, avatar or ID
token; its email is a synthetic `<provider>-<id>@oauth.odw.invalid` (for Bitbucket the account UUID without braces).

- **Unused tokens.** The nightly maintenance run deletes the stored tokens of a `user` account that have not been used
  for 90 days, and writes an audit row `connection.token_revoked` for each (the account id and the provider; no token).
  The deletion is local: the grant at the provider is not revoked (ODW only reads from providers); revoke it in your
  provider account settings if you want it gone there too. The account itself stays; the next sign-in stores new
  tokens.
- **Export.** `POST /api/me/export` returns the account's own data (id, name, role, creation date; its sign-in providers with
  creation and last-use dates, no tokens; passkey names; the number of sessions). With claimed reports on (below) it
  also lists the claim (login, date), each stored year (source, fetch date, published page address, the stored report) and whether the
  own account opted out of the public lookup.
- **Delete my account.** `POST /api/me/delete` with `{"confirm": "DELETE MY ACCOUNT"}` deletes the caller's account,
  sessions, provider links and passkeys and nothing of any other account; the caller's audit rows stay with the account
  id replaced by a tombstone. The owner cannot delete itself this way (`403`); it uses Delete everything.
- **What delete removes and keeps.** Deleting also removes the claim, every stored copy of the claimed report and
  every page the account published (the page answers `404` at once). An opt-out from the public lookup that the
  account chose (`self`) is kept: it is stored by the provider's numeric account id, not by the account, so deleting
  the account here does not put the provider account back into the public lookup. Sign in again and use "Allow the
  public lookup again", or ask the operator, to lift it. The grant at the provider is not revoked (ODW only reads from
  providers); revoke it in your provider account settings.
- An account without a password confirms export, delete and "sign out other sessions" with a recent sign-in (a session
  younger than 10 minutes); otherwise `401 {"error": "fresh_sign_in_required"}`.

## Claimed reports of public users

Only with both OAuth sign-in (`ODW_GITHUB_LOGIN_CLIENT_ID`, or `ODW_GITLAB_LOGIN_CLIENT_ID` together with
`ODW_GITLAB_LOOKUP=on`) and the public lookup (`ODW_PUBLIC_LOOKUP=on`). Without either, none of the routes or pages
below exist. A GitLab sign-in claims the GitLab lookup report of the same numeric GitLab user id, a GitHub sign-in the
GitHub one: an account of one provider never reaches a report of another, even when both have the same number.

- **Claim.** A signed-in account can claim the public lookup report of the provider account it signed in with, and no
  other: the account id comes from the server's own sign-in record, never from the request. Claiming copies the
  cached report years to the account (`lookup_claim`, `lookup_claim_report`); the copies are exactly the fields the
  public lookup page shows and survive the lookup cache's expiry. A claimed report is private until published.
- **Refresh.** "Refresh" asks the provider again with the user's own sign-in token (scope `read:user` on GitHub,
  `read_user openid profile` on GitLab; read-only, never GitLab's `read_api`). An answer for a token with any wider
  scope, or for another account, is discarded; on GitLab the token's scopes are checked first
  (`GET /oauth/token/info`) and a token with any other scope is used for nothing else. The result is stored on the
  claim only, never in the public lookup cache. The token stays on the server. The provider may count more for the
  account holder's own token than it shows the public (private contributions in the calendar and totals; private
  repository names are still dropped), and this has not been measured. So a refreshed copy is private to the account
  holder: it can never be published, and refreshing a published year unpublishes its page first. A refreshed year
  stays unpublishable until a public lookup copy replaces it: unclaim, look the account up once, and claim again.
  On GitLab the own token reads the account's own event feed, which can include events of private projects the
  public feed hides; the same rule applies (private to the holder, never published). GitLab's sign-in token expires
  after about 2 hours; ODW renews it with the stored refresh token before the read, and asks you to sign in again
  only when GitLab refuses that renewal.
- **Publish.** Only a copy of the public lookup can be published. Publishing serves the stored copy at `/u/<22-character random slug>`, the same allow-listed fields as
  the lookup page, `noindex`, and `Cache-Control: public, no-cache` with an ETag: every view asks the server again, so
  unpublishing takes effect at once. Unpublishing removes the slug; a new publish gets a new one. A published page
  is the JSON view model and its page. The page's HTML carries link-preview meta (`og:title`, `og:description`,
  `og:url`, `og:image`): the login, the year and the provider's public contribution total from the stored copy,
  `no-store`, and the generic meta (no image) with `404` once the page is not live. The image is the page's share
  card, `/embed/u/<slug>/card.png` (or `.svg`, `?size=` and `?theme=` as for other cards): drawn from the same
  allow-listed fields only (the login, the period, the provider's total with its label and caveat, active days, the
  longest streak, the provider's commit, pull request, review and issue counts, up to three public repositories and
  the monthly totals), never a private or restricted count, a rank or a percentile. It answers the same `404` as an
  unknown slug once the page is unpublished, taken down or no longer a public lookup copy, and is
  `Cache-Control: public, no-cache` with an ETag like the page.
  Claiming again copies a newer cached public lookup report over the stored copy, so a published page then shows
  the newer public report under the same slug without a new publish (still only the allow-listed fields).
- **Operator takedown.** An operator or subject-request block (`odw lookup block <login>`, or `--id` for a login
  not resolved in the last 10 minutes: the login stored with a claim can be stale, so it is only printed as a hint) also takes the account's
  published pages down at once (`404`) and refuses publish and refresh while it stands; it replaces a `self` block,
  so the account holder cannot lift it. Lifting the block brings the pages back under their slugs. Lifting it
  (`odw lookup unblock`) removes the block row, so an opt-out the holder chose before the operator's block is gone
  as well: the account is in the public lookup again until the holder opts out again.
- **Opt-out.** "Remove me from the public lookup" blocks the own provider account (reason `self`, for the provider
  signed in with only) and deletes its cached lookup reports, like `odw lookup block`. Only a `self` block can be lifted by the account holder; an
  operator block cannot. A published page of the claimed report stays published until unpublished. An account that
  opts out before it ever claimed cannot claim afterwards (a claim needs a cached public lookup report, and the
  lookup refuses a blocked account): lift the opt-out, look the account up once, claim, then opt out again.
- **Audit.** `lookup.claim`, `lookup.unclaim`, `lookup.refresh`, `lookup.generate`, `lookup.publish`, `lookup.unpublish`,
  `lookup.self_block`, `lookup.self_unblock`, `account.export` and `account.delete` are audited (fail-closed); the
  target is the user id, never the provider account id, a login or a token, so deleting the account tombstones
  every one of these rows. The `self` block row itself keeps the provider's numeric account id after the delete:
  that row is the opt-out, and it is what keeps the account out of the public lookup.

### Bitbucket own-token reports

Off by default; only with `ODW_PUBLIC_LOOKUP=on` and `ODW_BITBUCKET_LOOKUP=on`. With it off the server sends nothing
to Bitbucket for sign-in or reports.

- **No lookup by username.** Nobody can ask for a report of someone else's Bitbucket account: there is no `/lookup`
  choice, no `/api/lookup/bitbucket/...` route and no CLI path for it. A user signed in with Bitbucket can generate a
  report of their own account only, on `/me`; the account comes from the server's own sign-in record (the Bitbucket
  account UUID), never from the request.
- **What is read.** With the user's own sign-in token, whose permissions must be at most Account, Repositories and
  Pull requests, all read-only (checked before anything else is read): the account (`GET /2.0/user`), the list of
  repositories the user is a member of, and for at most 20 of them the user's pull requests (all four states) and the
  commits of the year. Only `GET` requests are sent; the token goes in the `Authorization` header only.
- **What is stored.** The same allow-listed report fields as a lookup copy, counted per repository: commits (a lower
  bound) and pull requests opened per day and in total, the commit count of each repository read (its
  `workspace/name`), and how many repositories were read of how many ("partial: N/M repos"). No commit message,
  pull request title, file, diff or comment is kept or shown. It is stored on the claim only (created by the first
  successful report), never in the public lookup cache. The token stays on the server and is never sent to the
  browser or logged; the background job holds it in memory only while it runs.
- **Never published.** The token can read private repositories, so the report can count activity the public does
  not see, and it names the repositories read. It is therefore always an own-token copy: it can never be published,
  and no `/u/<slug>`, `/api/u/<slug>` or card serves it.
- **Opt-out.** There is no public lookup of Bitbucket accounts, so there is nothing to opt out of; "Remove me from the
  public lookup" does not apply to a Bitbucket-only account. The operator can stop an account from generating its
  report with `odw lookup block bitbucket:{uuid}` (the account UUID, with or without braces, any case; stored braced
  and lower-case, as the lane keys it). From then on a generation answers `403 operator_block` without any request to
  Bitbucket, a job already running fails without storing its result, and "Remove me" cannot lift the block.
  `odw lookup unblock bitbucket:{uuid}` lifts it, `odw lookup list` shows the block list; block and unblock are audited
  (`lookup.block` / `lookup.unblock`, detail `provider`, target the UUID without braces). The block does not delete a
  report the account already holds on its claim: the account holder deletes it with "Delete my account" or unclaim.
  To stop every Bitbucket generation, turn `ODW_BITBUCKET_LOOKUP` off.
- **Delete and export.** Unclaim, "Delete my account" and the export cover the Bitbucket claim and its copies like any
  other claim. The audit row of a generation is `lookup.generate` (target: the user id, detail: the year).
- **Sign-in lifetime.** The report is read with the access token of the Bitbucket sign-in, which Bitbucket lets expire
  after an hour or two (its `expires_in`); the server does not renew it. A generation after that ends with "sign out
  and sign in again" (`409 sign_in_again`), and nothing is read until the user signs in again.

## Audit log

Off by default. With `ODW_AUDIT=off` (the self-host default) the server writes no audit row, refuses no action
because of the audit log, and does not serve `GET /api/owner/audit`. The log is on with `ODW_AUDIT=on`, and always on
when `ODW_PUBLIC_LOOKUP` or `ODW_PUBLIC_SIGNUP` is on. The rest of this section describes the log when it is on.

The server keeps an append-only audit log of security-relevant actions in the `audit_events` table: sign-in
(successful, and refused for wrong credentials; attempts the login lockout turns away are not recorded; an OAuth
provider callback is recorded when it carries a sign-in this server started, that is a `state` parameter naming an
unexpired state row, once per started sign-in, and whenever a callback signs someone in) and sign-out,
creating the admin account (setup wizard and `odw admin create`), adding and removing a provider connection, a
connection's tokens being rejected by the provider (`needs_reauth`), data export, "Delete everything", publishing and
unpublishing a public page, and settings changes (password, sessions, passkeys, key backup confirmation, timezone,
repository settings, opt-ins).

- **Fail-closed.** The row is written (as `started`) before the action runs. If it cannot be written, the action
  does not run and the API answers `503 {"error": "audit_unavailable"}` (the connection sign-in flow returns to the
  app with that error, the CLI exits with an error). The row is then finished as `ok`, `denied` or `error`.
- **What a row holds.** Time, action, outcome, the acting account id (or `system` for the CLI and background jobs),
  the target (a connection id, report id or account id), a request id, a coarse client class (`browser`, `cli`,
  `bot` or `unknown`, never the user-agent string), and a keyed hash of the client address (HMAC under a key derived
  from the master key). The address is not stored in clear and equal addresses give equal hashes, but the hash is
  not anonymous: anyone holding the master key can hash candidate addresses (the whole IPv4 range is small) and find
  a match. The key does not change over time; it follows the active master key, so after a master key rotation new
  rows no longer match older rows of the same address, and new tombstones no longer match older ones. A small allow-listed detail object
  may name the sign-in method, the setting changed, a connection's provider and sign-in method, or whether its data
  was kept on removal; tokens, codes, passwords, emails and cookies are never stored,
  and a test checks that.
- **Raw addresses** are stored only with `ODW_AUDIT_RAW_IP=on` (default off), in a separate `audit_ip_raw` table that
  the daily maintenance job empties of rows older than 30 days. Backups and replicas are copies of the database, so
  they keep those rows for as long as they are kept themselves: with `ODW_BACKUP_RETENTION_DAYS` above 30 (or a
  Litestream retention above 30 days, or copies you keep elsewhere), raw addresses outlive the 30 days. Keep backup
  retention at 30 days or less if the 30-day limit must hold.
- **Append-only.** Database triggers reject any change to a finished row and any delete other than the retention
  purge, which removes rows older than 12 months in the daily maintenance run.
- **Tombstones.** "Delete everything" keeps the audit rows but replaces each account id in them with a keyed,
  non-reversible tombstone, so the history of actions stays without naming the account. The rows keep their time,
  action, outcome, actor kind (for example `owner`), request id and address hash. The "Delete everything" row itself
  is one of them: it stays, with actor kind `owner` and a tombstone in place of the account id. The audit log is not part of
  "Export my data".
- **Who can read it.** Only the owner, through `GET /api/owner/audit` (newest first, filters by action, outcome and
  time range, paginated). There is no screen for it yet.

## Public username lookup

Off by default. With `ODW_PUBLIC_LOOKUP=off` none of the following exists: no route, no page, no request to GitHub,
and the lookup tables stay empty.

With `ODW_PUBLIC_LOOKUP=on` anyone can ask for a fast report of a GitHub account's year at `/lookup`. The server
makes one read-only GraphQL request with the instance token (`ODW_GITHUB_LOOKUP_TOKEN`, no scopes; an answer for a
token GitHub reports scopes for is discarded unread, so private contributions it could see never reach a report) and
reads only
data GitHub already shows publicly on the profile: the contribution calendar, GitHub's own counts of commits, pull
requests, reviews and issues, the number of private contributions (a count only, no names or details) and the public
repositories with the most commits. Organizations are refused.

- **What is stored.** The report itself, exactly the fields the page shows, keyed by GitHub's numeric account id,
  plus the login-to-id mapping. Nothing else of GitHub's answer is kept. A current-year report is kept for 24 hours
  (served fresh for 6), a past year for 30 days; an unknown or organization login for 1 hour. Expired rows are
  deleted every 10 minutes. "Delete everything" deletes them all. A login-to-id mapping lasts 6 hours, then the login
  is looked up again, so a renamed or reused login never shows the previous holder's report.
- **After an opt-out.** `odw lookup block` deletes the reports, but the append-only audit log is not rewritten: its
  `lookup.cold` rows keep the looked-up account's numeric id (never the login) until audit retention removes them, 12
  months after the row was written ([Audit log](#audit-log)).
- **Visitors.** Rate limits count requests per client address in memory (per minute) and per keyed hash of the
  address in the database (per day; the HMAC key is derived from the master key, the address itself is never stored).
  Each lookup that asks GitHub is audited as `lookup.cold` with the account's numeric id, never the login; the audit
  row records the client address the way every audited action does ([Audit log](#audit-log)). Logs never contain the
  login, the token or the Turnstile token.
- **Bot check.** With `ODW_TURNSTILE=on` (required on `https`), a lookup that has to ask GitHub needs a Cloudflare
  Turnstile token. The browser loads Turnstile's script from `https://challenges.cloudflare.com` on the `/lookup`
  pages only, and the server sends the token and the instance's secret key to Cloudflare to verify it. Cached answers
  need no check.
- **Search engines.** Lookup pages and answers are marked `noindex` (`X-Robots-Tag` header).
- **Opt-out.** An account holder can ask the operator to take the account out of the lookup:
  `odw lookup block <login>` deletes every stored report of the account, and from then on a lookup answers the same
  "not found" as for an account that does not exist. The block list holds only GitHub's numeric account id and
  survives "Delete everything" (wiping the data must not undo an opt-out). A CDN in front of the instance may keep
  serving a copy of a report for up to 10 minutes after the block (`s-maxage=600`) unless the operator purges it. See
  [env-reference.md](env-reference.md#public-username-lookup). `odw lookup list` prints the block list (provider,
  account id, reason, time). The page `/privacy/erasure` (linked from the lookup pages) tells people how to do this:
  with OAuth sign-in on, "Remove me from the public lookup" on `/me` blocks their own account without the operator;
  otherwise, and for anyone who cannot sign in, it shows the operator's contact from `ODW_OPERATOR_CONTACT` (an email
  address or a page), or a neutral text when none is set, and links the operator's privacy policy (`ODW_PRIVACY_URL`)
  when set. ODW does not publish a privacy policy itself: [hosted/](hosted/) holds drafts that need legal review and
  the operator's own details first.
- **No rankings.** A report shows the account's own totals, named as GitHub's counts, and marks lists that GitHub cut
  short as partial. It never ranks, compares or scores anyone.

### GitLab lookup lane

Off by default, and only with `ODW_PUBLIC_LOOKUP=on`: with `ODW_GITLAB_LOOKUP=off` the server sends nothing to
GitLab for the lookup. With `ODW_GITLAB_LOOKUP=on` anyone can also ask for a fast report of a gitlab.com account's
year. The server reads, **without any token or cookie**, only what gitlab.com shows the public: the account
(`GET /api/v4/users?username=`: its numeric id, username and state) and its public event feed
(`GET /api/v4/users/<id>/events`). Events of private projects are not in the public feed, so they are not counted.
When GitLab answers that the feed itself is not found (`404`), as it may for an account whose profile is private,
the lookup answers "not found", the same as for an unknown username.

- **What is stored.** The same allow-listed report as for GitHub, counted from the events: daily event counts and
  totals of pushed commits, merge requests opened, approvals and issues opened. No event body, project name, commit
  message or comment is kept or shown, there is no private count and no repository list. Every figure is labelled
  approximate; a read cut short by the page or time budget is labelled "at least" and kept fresh for 1 hour only.
  Keyed by GitLab's numeric user id; caches, the `lookup.cold` audit row and the daily limits are as above.
- **Retention.** GitLab keeps events for about three years. Older years say "No data (GitLab event retention)", never
  zero.
- **Opt-out.** `odw lookup block <login> --provider gitlab` (or `--id <numeric GitLab user id> --provider gitlab`)
  works as above for the GitLab account only; a GitHub account with the same number is not affected, and the other
  way round.

## Analytics

Off by default: with `ODW_ANALYTICS_SINK=off` the server serves the web app unchanged, the browser sends no
analytics request, `POST /_e` answers `404` and the server makes no analytics request of its own.

With `ODW_ANALYTICS_SINK=umami` the operator's own Umami instance receives a short list of funnel events:
`landing_view`, `lookup_submit`, `report_view`, `share_click`, `login_start`, `login_done` and `outbound_click`
(the last one with only a coarse target: `provider`, `docs` or `repo`). The page carries a
`<meta name="odw-analytics" content="on">` marker; the browser posts the event name to `/_e` on the ODW server, and
the server forwards it to Umami with a fixed path (`/`), a fixed user agent and no cookie. The visitor's address,
user-agent string, referrer, page URL and any other field of the request are not forwarded; Umami sees every event
as coming from the ODW server. Browsers that send `DNT: 1` or `Sec-GPC: 1` send nothing, and the server drops
their beacons too. `/_e` accepts at most 1 KiB per request and 30 requests per minute per client address. The
events `landing_view`, `lookup_submit` and `outbound_click` come from the public lookup pages, so they are sent only
when `ODW_PUBLIC_LOOKUP=on` as well; none of them carries the looked-up username. With the public lookup on, the
server itself also sends `provider_quota` when a lookup lane's quota alarm fires (`ODW_LOOKUP_QUOTA_ALARM`): the
provider name and the remaining request count of the instance's own token, nothing about a visitor.

## Backups

Backups are off until the operator sets `ODW_BACKUP_DIR` (the backup overlay sets `/backups`). When on, the daily
maintenance job writes a full copy of the database, `odw-YYYY-MM-DD.db` with file mode 0600, and keeps the newest
`ODW_BACKUP_RETENTION_DAYS` copies (default 7).

A backup contains the same data as the database: plaintext activity metadata (private repository names included),
encrypted provider credentials, the admin account and sessions. It never contains the master key, which must be
backed up separately. Deleting data in the app, including "Delete everything", does not change backups that already
exist; a deleted item disappears from backups only when the last backup made before the deletion is rotated out or
removed.

The optional Litestream overlay replicates the database continuously to object storage you choose. Replicas are
plaintext and keep deleted data until their own retention expires; encrypt the target storage. Details:
[backup-restore.md](backup-restore.md).

## Logs

- Provider errors, requests and job payloads are never passed to the logger as they are. Typed serializers write
  only allow-listed fields: error kind and enum values, job id, type, state and attempt (with the dedupe key hashed),
  and request method plus route template (no query values, no headers).
- As a backstop, pino `redact` removes known secret paths such as `*.headers.authorization`,
  `err.request.headers.authorization`, `*.token`, `*.access_token`, `*.refresh_token`, `*.client_secret` and
  `*.deviceCode`, plus `commit.message` and `pr.title`.
- A test seeds tokens deep inside log calls and asserts that no token, client secret or email address appears in the
  log output or in any API response.
- A test scans every logger call in the server and packages and fails when one passes a value named token,
  access_token, refresh_token, code, password, email or cookie (an error's own `code`, such as `SQLITE_BUSY`, is
  allowed).
- Key handling logs key file paths and key ids, never key material.
