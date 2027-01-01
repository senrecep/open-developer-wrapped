# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Decisions behind each phase are recorded in the amendment sections at the end of
[docs/RESEARCH_AND_ARCHITECTURE_REPORT.md](docs/RESEARCH_AND_ARCHITECTURE_REPORT.md).

## [Unreleased]

### Added

- A built-in privacy policy: with `ODW_PUBLIC_LOOKUP=on` and no `ODW_PRIVACY_FILE`, `GET /privacy` serves a page
  rendered once at startup from the operator's env (new `ODW_OPERATOR_NAME`, `ODW_OPERATOR_CONTACT`, `ODW_PUBLIC_URL`)
  and the features that are on, with the retention periods of the code and the same script-free policy as the file.
  Unless `ODW_PRIVACY_URL` is set, the landing and erasure pages link to it. `ODW_PRIVACY_FILE` still wins.
- `ODW_PRIVACY_FILE`: an operator-supplied HTML privacy policy, read at startup and served at `GET /privacy` with a
  script-free Content-Security-Policy. It works with or without `ODW_PUBLIC_LOOKUP`; unset, `/privacy` behaves as before.
- With `ODW_PUBLIC_LOOKUP=on`, `/` shows a landing page to a signed-out visitor instead of sending them to `/login`:
  a username lookup, a generated sample year (labelled as a sample), what a lookup reads and keeps, sign-in when
  `ODW_PUBLIC_SIGNUP=on`, and footer links to the privacy policy (`ODW_PRIVACY_URL`), the erasure page and the operator
  contact. The owner still signs in at `/login`. With the lookup off, `/` behaves as before.

### Changed

- Bitbucket repositories without an owner-set language no longer count as "Unknown language": the sync estimates their
  languages from the sizes and extensions of the files on the default branch. It uses a new read-only route that lists
  paths and sizes (at most 10 requests per repository and sync, no new permission); paths are not stored and file
  contents are never requested. Existing repositories pick it up on the next sync.
- `docker/compose.yaml` now passes the hosted-mode variables (`ODW_PUBLIC_LOOKUP`, `ODW_PUBLIC_SIGNUP`, the sign-in
  apps, Turnstile, analytics, audit and their tuning) from `docker/.env` to the server, and the split overlay's worker
  now gets `ODW_DB_BUSY_TIMEOUT_MS` too. Left unset, each reaches the server empty, which means unset: features stay off.
- **Behavior change:** the account role is renamed: the instance owner's role is now `owner` (it was `admin`), and
  any other account has the role `user` (it was `member`; no release creates one). The session payload
  (`GET /api/auth/get-session`) reports `"role": "owner"` for the account created by the setup wizard or
  `odw admin create`. The upgrade migration renames the stored role in place; sessions, passkeys and the password
  are kept, so nobody has to sign in again. The CLI command keeps its name `odw admin create`. After the upgrade,
  v1.2.5 can no longer run on the database: it starts and signs the owner in, but every owner page answers `403`. To go
  back, restore the pre-upgrade backup with the old image ([docs/self-hosting.md](docs/self-hosting.md), "Rollback").
- Every API route now requires the owner role unless it is on a short public allow-list (health check, setup status
  and the setup-token account creation, sign-in, session and sign-out, and published public pages and cards).
  `GET /api/me` joins the owner-only routes; it previously answered any signed-in account. A self-hosted instance
  has only the owner account, so nothing changes in use.
- New environment variables `ODW_PUBLIC_LOOKUP`, `ODW_PUBLIC_SIGNUP`, `ODW_PROCESS_ROLE`, `ODW_OWNER_PROFILE_SLUG`
  and `ODW_ANALYTICS_SINK` are reserved for a later hosted mode. They are validated at startup (an invalid value stops
  the server with an error naming the variable) but not used yet; the defaults keep the current behavior.
  `ODW_PROCESS_ROLE`, `ODW_ANALYTICS_SINK` and `ODW_PUBLIC_LOOKUP` are now used, `ODW_PUBLIC_LOOKUP=on` or `ODW_PUBLIC_SIGNUP=on`
  turns the audit log on (`ODW_AUDIT`), and `ODW_PUBLIC_SIGNUP=on` lets a first OAuth sign-in create a `user` account,
  see "Added".
- Re-attributing commits after an alias change (adding, confirming or rejecting an alias) no longer runs as one
  database transaction: it writes in page-sized steps, so web requests never wait long behind it. It is therefore no
  longer atomic. If it stops part-way (a crash or restart), the dashboard can show some commits attributed under the
  new aliases and others not yet; the next alias change or sync run finishes it.
- [docs/privacy.md](docs/privacy.md) now says that with the Litestream overlay the "erasing it fully from disk
  finishes within a day" note does not hold, because Litestream keeps the WAL checkpoint after a delete pending, and
  how to finish an erase under that overlay.

### Added

- `odw lookup block|unblock <provider>:<id>` names the lookup lane and the account id in one argument, and blocks a
  Bitbucket account by its account UUID (`odw lookup block bitbucket:{uuid}`), which stops its own-token report
  generation (`403 operator_block`). `odw lookup list [--provider <id>]` prints the block list. Works with the lookup
  flags off; block and unblock are audited as before.
- With `ODW_PUBLIC_LOOKUP=on` only: an erasure page at `/privacy/erasure`, linked from the lookup pages, explaining
  how to opt out (by signing in, or by asking the operator). Optional `ODW_OPERATOR_CONTACT` (email address or https
  URL) and `ODW_PRIVACY_URL` (link to the operator's published privacy policy) show on it; unset, the page shows a
  neutral text and the lookup marker is unchanged. Draft privacy policy, subprocessor list and erasure text for
  hosted operators in `docs/hosted/` (drafts: they need legal review before publication).
- With `ODW_PUBLIC_LOOKUP=on`, expiring GitLab and Bitbucket sign-in tokens are now refreshed server-side before a
  user's own-token read (the GitLab report refresh, the Bitbucket report job) instead of asking the user to sign in
  again after about two hours. One refresh per account runs at a time across the web and worker processes, the new
  tokens are stored encrypted, and only a refused refresh (`invalid_grant`) asks to sign in again; an unreachable
  token endpoint answers `503 unavailable` and keeps the stored tokens. Self-hosted instances without public lookup
  are unchanged.
- Lookup quota alarm and breaker logs, only with `ODW_PUBLIC_LOOKUP=on`: `ODW_LOOKUP_QUOTA_ALARM` (default `30%`,
  `off`, a percentage or a count) logs one `lookup.quota_low` warning per rate-limit window, and at most one per lane every 15 minutes, when a lookup
  lane's remaining provider budget drops below it, and with the Umami sink also sends the server event `provider_quota`. Each
  lookup breaker opening and closing is logged once. `GET /api/owner/health` adds a `lookup` key with each lane's
  last-seen quota (`low` turns `false` once the reported reset time has passed) and breaker states; with the public
  lookup off the answer is unchanged.
- Sign-in for public users and claimed reports (P2), only with OAuth sign-in and, for claims, the public lookup
  configured: `/login` shows a "Sign in with ..." button per configured provider (from the server's page marker, no
  provider list in the bundle) and honest texts for `?error=` codes. A signed-in user's home `/me` claims the
  lookup report of their own sign-in account (the id comes from the server's sign-in record), refreshes it with
  their own read-only token, publishes it at `/u/<slug>` (allow-listed fields, `public, no-cache` + ETag, so
  unpublish is immediate) and can take their account out of the public lookup (`self` block, liftable only by
  them). `/me/settings` shows what is stored, exports it, signs out other sessions and deletes the account (a
  session older than 10 minutes signs in again first; the user repeats the step). New audit actions `lookup.claim`,
  `lookup.unclaim`, `lookup.refresh`, `lookup.publish`, `lookup.unpublish`, `lookup.self_block`,
  `lookup.self_unblock`, each with the user id as target, so a self-delete tombstones them. Migration `0016` adds `lookup_claim` and `lookup_claim_report` and the `self` block reason.
  Only a copy of the public lookup can be published: a copy refreshed with the user's own token stays private, and
  refreshing a published year unpublishes it. An operator or subject-request block takes the account's pages down
  and replaces a `self` block. Published pages have a text-only link preview (no card image or embed yet). A public user's
  `POST /api/me/delete` is audited as `account.delete` and also removes their claim, stored copies and pages; their
  own lookup opt-out stays. With the flags off nothing changes.
- Public username lookup, off by default (`ODW_PUBLIC_LOOKUP=on`): `/lookup` and `GET /api/lookup/github/<login>`
  build a fast report of a GitHub account's year from the totals GitHub publishes (contribution calendar, GitHub's own
  counts, top public repositories, partial lists marked as such, no rankings), without signing in. It needs an
  instance token without scopes (`ODW_GITHUB_LOOKUP_TOKEN`; the answers for a token GitHub reports scopes for are
  discarded and lookups pause) and Cloudflare Turnstile keys (`ODW_TURNSTILE`,
  `ODW_TURNSTILE_SITE_KEY`, `ODW_TURNSTILE_SECRET_KEY`), and is bounded by per-address and daily limits
  (`ODW_LOOKUP_DAILY_LIMIT`), a cache and a circuit breaker. `odw lookup block <login>` takes an account out of the
  lookup and deletes its stored reports; `odw lookup unblock` lifts it. The block list survives "Delete everything". Migration 0015 adds the lookup tables, which
  stay empty while the flag is off. See [docs/env-reference.md](docs/env-reference.md#public-username-lookup) and
  [docs/privacy.md](docs/privacy.md#public-username-lookup).
- GitLab lookup lane, off by default (`ODW_GITLAB_LOOKUP=on`, only with `ODW_PUBLIC_LOOKUP=on`): `/lookup` gets a
  "Code host" choice and `GET /api/lookup/gitlab/<login>` builds an approximate report of a gitlab.com account's year
  from its public event feed, read without any token (pushed commits, merge requests opened, approvals, issues
  opened and events per day; no private count, no repository list, no rankings). Every figure is labelled
  approximate; a read stopped by its budget (20 pages, 12 seconds for all of its GitLab requests) is labelled partial
  ("at least") and cached for 1 hour, and one that runs out of time before reading any events answers unavailable
  instead of an empty report; years older than GitLab's event retention say "No data (GitLab event retention)" instead of zero. It
  shares the bot check, the daily limits and the store with the GitHub lane and has its own breaker. A GitLab
  sign-in can claim, refresh (with its own `read_user openid profile` token, checked first) and publish its own
  GitLab report; `odw lookup block` and `unblock` take `--provider gitlab`. No migration.
- Bitbucket own-token lane, off by default (`ODW_BITBUCKET_LOOKUP=on`, only with `ODW_PUBLIC_LOOKUP=on`, needs
  `ODW_BITBUCKET_LOGIN_CLIENT_ID`/`_SECRET`): "Sign in with Bitbucket" (a Bitbucket Cloud consumer with only the
  Account, Repositories and Pull requests read permissions, checked before use), and on `/me` "Generate report" builds a
  private report of the signed-in user's own Bitbucket year with their own token, in the background
  (`POST /api/me/report/<year>/generate` answers `202` with a job id; the page polls
  `GET /api/me/report-jobs/<id>`). There is no lookup by username. It reads at most 20 repositories and 200 requests
  in 60 seconds; a report cut short says "partial: N/M repos" on every figure. Commits are a lower bound, pull
  requests are counted in all four states, nothing is ranked, and the report can never be published. One generation
  runs per account at a time and a user may start at most 6 a minute. A generation is audited as `lookup.generate`.
  Bitbucket sign-in tokens are not refreshed: after they expire, sign in again to generate. No migration.
- Optional OAuth sign-in with GitHub or GitLab (`ODW_GITHUB_LOGIN_CLIENT_ID`/`_SECRET`,
  `ODW_GITLAB_LOGIN_CLIENT_ID`/`_SECRET`), off by default. OAuth accounts get the role `user`, are never linked to an
  existing account by email, are created only with `ODW_PUBLIC_SIGNUP=on` and only after the owner exists and has completed setup (the
  sign-in start answers 403 until then), ask the
  provider for read-only profile scopes only, and can export, sign out other sessions and
  delete their own account under `/api/me/*`. Their provider tokens are stored encrypted and deleted after 90 days
  without use (audit action `connection.token_revoked`). A provider callback writes an `auth.login` audit row only
  for a sign-in the server started (its state parameter names an unexpired state row; the Cookie header is not
  consulted), at most once per sign-in, so audit rows from unauthenticated callbacks are bounded by the sign-in start rate limit (one denied row per started sign-in); someone who learns an in-flight state can end that sign-in (accepted by design); any other callback that still signs someone in gets its row after the fact, or
  a `503 audit_unavailable` without the session cookie.
  See docs/env-reference.md, "OAuth sign-in".
- `GET /api/owner/health` (owner only): database, migration, worker heartbeat, queue and last maintenance run status.
  To report it, the daily maintenance run now records when it last finished in the database (`app_settings`, left
  out of the data export) on every instance, flags on or off.
- `POST /api/account/delete-everything` takes `scope: "data"` to delete the synced data but keep accounts and settings.
  With accounts besides the owner, the default `"instance"` scope also needs `confirmInstance: "DELETE ALL ACCOUNTS"`.
- `ODW_RENDER_WORKERS` (0-8, default 0): render card PNGs in a bounded worker thread pool; a full queue answers
  `503 {"error": "busy"}`. A worker that keeps failing is restarted with a growing delay; after five failures in a row
  without a finished render, card images answer `503 busy`, the server logs `render.pool_circuit_open` once, and one
  worker is retried every 30 seconds until a render succeeds.

- **Experimental:** the server can run as two processes over one data volume. `ODW_PROCESS_ROLE=web` serves the web
  app and API and queues sync jobs in the database; `ODW_PROCESS_ROLE=worker` runs the sync jobs, the sync schedule
  and the daily maintenance and serves no public HTTP. A worker holds a renewable lease on each job, so two workers
  never run the same job, and a job of a worker that was killed is resumed from its last stored page once its lease
  expires (about a minute). A worker that finds the database locked by the web process skips that poll and tries
  again; a web request (sign-in included) that finds it locked answers `503` with `Retry-After`. New variables
  `ODW_DB_BUSY_TIMEOUT_MS` and `ODW_WORKER_HEALTH_PORT` (the worker health endpoint listens on loopback only); an optional
  `docker/compose.split.yaml` overlay runs both, and `docker/compose.split-backup.yaml` gives its worker the scheduled
  backups of `docker/compose.backup.yaml`. The default (`all`, one process) is unchanged. See
  [docs/docker.md](docs/docker.md), "Separate web and worker processes".
- Optional audit log of security-relevant actions, off by default: new variable `ODW_AUDIT` (`off`; turned on by
  `ODW_PUBLIC_LOOKUP` or `ODW_PUBLIC_SIGNUP`). With `ODW_AUDIT=on` it records sign-in and sign-out, admin account
  creation (setup wizard and `odw admin create`), adding and removing a connection, a connection needing
  re-authorization, data export, "Delete everything", publishing and unpublishing a public page, and settings
  changes. Each action writes its audit row first; if that row cannot be written the action is not carried out and
  the API answers `503 {"error": "audit_unavailable"}` (the connection sign-in flow returns with that error,
  `odw admin create` exits with an error). Rows hold a keyed hash of the client address, never the address itself,
  and are kept for 12 months; "Delete everything" keeps them with every account id replaced by a keyed tombstone. The
  owner reads them with `GET /api/owner/audit` (filters and paging in [docs/env-reference.md](docs/env-reference.md),
  "Audit log API"). New variable `ODW_AUDIT_RAW_IP` (default `off`, only with `ODW_AUDIT=on`) also keeps raw client
  addresses for 30 days. With the default `off` nothing changes. See [docs/privacy.md](docs/privacy.md), "Audit log".
- Optional first-party analytics: `ODW_ANALYTICS_SINK=umami` with `ODW_UMAMI_URL` and `ODW_UMAMI_WEBSITE_ID` sends a
  few fixed funnel events (report view, share click, sign-in start and finish) from the browser to `POST /_e` on the
  server, which forwards them to your Umami instance without the visitor's address or browser string. Browsers with
  Do Not Track or Global Privacy Control send nothing. The default `off` changes nothing: no marker in the page, no
  request from the browser, `POST /_e` answers `404`. See [docs/privacy.md](docs/privacy.md), "Analytics".
- `odw backup now` refuses with `the database is busy (... in progress); try again in a few minutes` (exit 1) while
  a server running as separate web and worker processes is running its own backup or maintenance, or "Delete
  everything". Backup files no longer carry that lock.

## [1.2.5] - 2026-12-08

### Fixed

- Deleting data (disconnect with **Delete data**, deleting a Wrapped, `odw credentials purge`) no longer assumes the
  WAL checkpoint that erases the old pages succeeded. The checkpoint is retried briefly while another database reader
  blocks it; if it stays blocked, the disconnect response carries `"walCheckpoint": "pending"`, deleting a Wrapped
  answers `200 {"walCheckpoint": "pending"}` instead of `204`, the CLI prints a warning and the server logs
  `db.wal_checkpoint_pending`. The daily maintenance run and server startup now checkpoint the WAL too, so a blocked
  erase finishes later. On request paths the retries wait on a timer instead of blocking the server, closing a data
  export checkpoints the WAL once more (finishing a delete the export's snapshot blocked), and the web app notes
  "Deleted; erasing it fully from disk finishes within a day." when a delete reports the checkpoint pending.
- **Behavior change:** "Delete everything" now answers `500 wipe_incomplete` whenever its final checkpoint reports
  `busy = 1`, including when SQLite returns no frame counts (`log = -1`). It previously counted that `log = -1` result
  as success and reported the wipe as complete.

## [1.2.4] - 2026-12-08

- Share cards and public pages now account for every language percent: after the top three languages they show
  "Other languages" and "Unknown language", so the shares add up to 100% and each language reads the same percent as
  in your Wrapped.

## [1.2.3] - 2026-12-08

- A connection scoped to your own account no longer shows a redundant "(login)" suffix in its name; organization-scoped
  connections of the same login keep their owner.
- The dashboard now follows the Wrapped rules. The longest streak reads "may be longer" (and "at least" in the
  records) only when some days around it could not be collected; a streak carried over from a collected previous
  period shows its exact length. The language band shares all activity like Wrapped and the share card, with
  "Unknown language" as its own part, so a language reads the same percent on the dashboard as in your Wrapped.

## [1.2.2] - 2026-12-08

Wrapped reports made before this release are read as made by an older version of the app: regenerate them, and
republish any public page or share made from them, to get the fixes below.

### Changed

- The languages screen of a Wrapped shows the top six languages, then "Other languages", then "Unknown language" for
  activity in repositories with no language data, with whole percents that add up to 100. A short note explains the
  unknown row, also on reports made before this release.
- The top-language sentence no longer calls a language the largest share of your whole language mix. It says "your most
  common detected language" only when that language clearly leads the next one, and it prints the same percent as its
  row.
- The provider split on the share card and the public page is now commits by host, without pull requests or reviews,
  and is marked partial while coverage has gaps. When two hosts had activity but commits came from only one, the
  share checklist says "not shown (commits on one host)".
- The longest streak is shown as "at least N days" by one rule everywhere (the glance tile, the streak screen, its
  sentence, the archetype line and the share card): only when the streak may be longer because some days around it
  could not be collected.
- Archetype runners-up are listed only when they came close to their threshold.

### Fixed

- The partial-coverage note on the Wrapped cover screen is shown once instead of twice.
- Large numbers and their units no longer wrap onto two lines on the public page and in Wrapped.
- Wrapped language sentences no longer say you "wrote code" in a language: languages are an activity-weighted mix
  of your repositories' languages. The provider sentence now speaks of commits, not "work", and its percent matches
  the share card when no commit is counted on two hosts.
- An "Unknown language" row under 1% now reads "<1%" instead of a rounded-up "1%".

## [1.2.1] - 2026-12-08

### Fixed

- The Sync page no longer crashes when a sync issue is open: an issue's detail is now shown as text.

## [1.2.0] - 2026-12-08

Migration `0010` adds a nullable column for the resource owner of a GitHub fine-grained token. Existing rows keep
working unchanged.

### Added

- Several GitHub fine-grained tokens per account, one per resource owner (for example your account and
  `example-org`). The token form asks for the resource owner, and ODW checks that the user or organization exists.
  Connections that share a login are named with their owner, and each card shows a "Resource owner" row.
- Pasting a token for an account that already has a live connection now asks before replacing that connection's
  token. Its synced data stays.

### Fixed

- A second fine-grained token of one account (for example one created for an organization) no longer silently
  replaces the account's first fine-grained connection. A connection created before this release asks whether to
  replace its token or to add the new token as a separate connection.
- The coverage report no longer lists a repository as unreachable when another connection of the same account
  reaches it.

## [1.1.0] - 2026-12-07

A redesign of the panel ("Climate Record"), an opt-in public page with embeds, corrected dashboard readings and a
round of security hardening. Migration `0009` adds the table for public pages; nothing is published until the owner
turns it on.

### Added

- Opt-in public page at `/p/<slug>`: a random, revocable slug that shows only an allow-listed projection of the
  report. An unknown and a revoked slug get the same not-found answer. Publishing, updating and revoking are
  owner-only and CSRF-guarded.
- Live SVG and PNG embeds for a public page. PNGs are rendered on the server with resvg, cached, and rate-limited.
- Share cards in landscape, square and story formats with paper, survey and night themes.
- Wrapped story: month ticks on the activity strip, a "More below" cue on screens that scroll, and a single-row
  progress meter on phones.
- A favicon (SVG with a light and dark variant, plus `/favicon.ico`).

### Changed

- The dashboard, Wrapped story and share screens follow the new Climate Record design system (graph-paper ground,
  Fraunces, IBM Plex Sans and IBM Plex Mono; record red only for records and ochre only for partial coverage), in
  light and dark themes, at WCAG 2.2 AA. See `DESIGN.md`.
- The web app loads each screen on demand: the sign-in and public pages no longer download the dashboard, Wrapped or
  share code. The main script is about a third smaller.
- The server-rendered card uses the text-size cut of Fraunces 600, so the wordmark and year match the browser.

### Fixed

- Dashboard: December no longer falls outside the monthly chart; reviews count pull requests reviewed separately
  from review submissions; languages show the top six plus "Other", with undetected files on their own line; line
  statistics leave out root commits (noted in a footnote).
- The sign-in wordmark lines up with the sign-in sheet. On phones the public page theme button no longer breaks its
  label over two lines (it still sits on its own row under the wordmark).
- Sync and coverage: jobs stopped by a restart are labelled as such, the dashboard shows a first-sync state, stale
  rate-limit reset times are not shown, the coverage report stays visible while it reloads during a sync and is not
  shown before the first check, and client-counted rate buckets start at full capacity.
- `THIRD_PARTY_NOTICES` no longer depends on the platform it was generated on.
- A flaky end-to-end test that read the mock's call log before the request was recorded.

### Security

- Sign-in throttling evicts old entries instead of growing without bound.
- Sync bounds provider rate-limit waits and parks long waits instead of holding a worker; the commit walk has a
  default page budget.
- A connection that finishes after an instance wipe is rejected.
- The OAuth start endpoint requires a same-origin request.
- Provider response bodies are capped in size.

## [1.0.0] - 2026-12-06

The first stable release, covering phases P1 to P8. Supported providers are GitHub (github.com and GitHub Enterprise
Server 3.9 or later), Bitbucket Cloud and GitLab (GitLab.com and self-managed GitLab 16.0 or later). Decisions:
P1 to P6, the P7 (P7-A1 to P7-A27) and P8 hardening amendments, and the 1.0 account settings amendments (ACC-A1 to
ACC-A8) in the architecture report; several connections of one provider are P8-A31 to P8-A33.

### Upgrade note

Wrapped snapshots created before 1.0 whose period had a tie for the busiest month, or whose pull request or review
figures were unavailable, report as changed (`data_changed`) after the upgrade, because the summary text for those
cases was corrected (P6-A25). A read never updates the stored snapshot, so it keeps reporting `data_changed` on every
read. Create a fresh Wrapped for the period; the old snapshot can be deleted.

Migration `0006_p8_seen_author_is_bot.sql` marks every stored graph row as pending (`author_is_bot_pending`): the
build that stored it did not keep the provider's bot flag, and later incremental walks do not list those rows again.
A pending row is never promoted. Once an alias change makes one of them your own commit, the observation pass of the
next `repo.commits` (queued by retroactive attribution) fetches it in full with its bot flag; in a filtered-mode
repository only commits inside the filtered walk's window are fetched (see Known limitations). Among the rows it
reaches, a bot commit is never attributed and a human one is attributed, the same as on a fresh install. Observations
that an earlier build already promoted keep their NULL flag.

Migration `0008_multi_connection_label.sql` adds a nullable `label` (connection name) column to
`provider_connection`; existing connections keep no name and are shown as before. Contribution calendars are now
counted once per account (P8-A32): where two connections of the same account were both synced, the contributions
figure drops to the account's real count, and a Wrapped snapshot of such a period reports as changed (`data_changed`)
on every read until you create a fresh Wrapped for the period.

### Known limitations

- Sessions cannot be listed or ended one by one. "Sign out other sessions" (and a password change) ends every
  session but the current one; setting a new `SESSION_SECRET` and restarting ends every session, the current one
  included ([docs/security.md](docs/security.md#known-limitations)).
- On a database upgraded from a pre-1.0 build, an own commit stored before the upgrade (a pending graph row, see the
  Upgrade note) is counted only once an observation pass lists it in full. In a repository under the per-run page
  cap (`ODW_COMMIT_WALK_MAX_PAGES`), the pass lists from the branch tips with the pages a run has left, so an old
  commit beyond them stays `observation_unavailable` (the repository reads as incomplete) instead of being promoted.
  In a filtered-mode repository there is no observation pass: the filtered walk lists only your commits since 30 days
  before the start of the synced range, so a pending own commit older than that stays `observation_unavailable` and
  the repository reads as incomplete. The issue and the incomplete reading clear on the first walk that leaves no
  such commit (P8-A30).
  Observations an earlier build promoted from graph rows keep a NULL bot flag, so a bot commit among them stays
  attributed if its email is a confirmed alias.

- Browser sign-in (GitHub App, GitLab OAuth) works on the primary instance only; instances listed in
  `ODW_GITHUB_EXTRA_BASE_URLS` or `ODW_GITLAB_EXTRA_BASE_URLS` take personal access tokens (P8-A31).
- One GitHub account keeps one fine-grained token connection per instance: GitHub does not say which owner a token
  was made for, so a second fine-grained token of the same account re-authorizes the first connection instead of
  adding one. Use the GitHub App on each owner, or Full coverage
  ([docs/auth-setup.md](docs/auth-setup.md#fine-grained-personal-access-token-fine_grained_pat)).
- A commit is counted once by its SHA across all connections and instances, so a repository mirrored between two
  instances counts each commit once.

### Added

#### P1: Foundations

- pnpm monorepo with the domain, database, provider SDK, sync, analytics and reports packages, a Hono server and a
  React web app.
- SQLite database with Drizzle migrations that run on boot.
- One admin account with Better Auth: sign-up disabled, `odw admin create` CLI as the primary path, and a one-time
  setup token (30 minutes, file mode 0600) as the fallback.
- First-run setup wizard that does not finish until the master key backup is confirmed.
- Master key file with AES-256-GCM encryption of stored credentials; startup refuses a database whose credentials use
  an unknown key id (`ODW_KEY_MISSING`), and `odw credentials purge` recovers from a lost key.
- Dockerfile and Compose file: non-root user, read-only root filesystem, all capabilities dropped, loopback-only
  port, `GET /healthz`, and the Caddy overlay for automatic HTTPS.
- Dependency rules R1 to R12, a no-global-fetch guard and a CI credential guard.
- Spike reports for the open GitHub and Bitbucket questions (`docs/spikes/`).

#### P2: Provider SDK, GitHub and privacy baseline

- `@odw/provider-sdk` with the provider contract, route allow-list HTTP client, rate-limit governor, paginators and a
  contract test kit.
- GitHub adapter (github.com): GitHub App user tokens (device and browser flow), fine-grained personal access tokens
  and an opt-in classic token for full coverage; repositories, all-branch commits, pull requests, reviews, languages
  and the contribution calendar.
- Sync engine with jobs, checkpoints, cancel and resume, and boot-time requeue.
- Connections and sync screens; disconnect with "keep data" or "delete data".
- Privacy baseline: commit messages `not_collected` by default, typed log serializers with a redaction backstop.
- Docs: provider guide, auth setup, GitHub setup.

#### P3: Analytics and dashboard

- `@odw/analytics` metric functions in which every figure is available, partial or unavailable with a reason.
- Dashboard with tile states, identity review (email aliases), repository scope and exclusions, and an "about the
  data" page.

#### P4: Bitbucket Cloud

- Bitbucket Cloud adapter: Atlassian API tokens and OAuth consumers; workspaces, repositories, commits, pull requests
  and review activity.
- Opt-in Bitbucket line statistics per connection, with a cost estimate; changed file paths are never stored.
- Cross-provider deduplication of mirrored commits.
- Docs: Bitbucket setup, API limitations.

#### P5: Wrapped

- Wrapped story for a year, month or custom range, frozen as a snapshot with a digest and a staleness check on every
  read.
- Insights and archetypes from fixed templates, with the numbers that explain them.
- Monthly report, computed live.
- Keyboard navigation, reduced-motion support, screen reader labels and phone layouts for the Wrapped screens.

#### P6: Share, self-hosting and v1.0

- Share composer for a Wrapped: story (1080 × 1920), landscape (1200 × 630) and square (1080 × 1080) cards built from
  an allow-list view model, with private repository names, private owners and the activity pattern hidden by default
  ([docs/sharing.md](docs/sharing.md)).
- Share downloads as PNG (drawn in the browser), a static HTML page with its own Content Security Policy and no
  scripts, and Print / PDF. No public links and no external requests.
- **Export my data**: one JSON file with every data table, without credentials, password hashes, passkeys or
  sessions.
- **Delete everything**: empties every table, vacuums the database, keeps the key file, signs out and returns the
  instance to first-run setup.
- Daily maintenance job (`ODW_MAINTENANCE_CRON`): scheduled `VACUUM INTO` backups when `ODW_BACKUP_DIR` is set, kept
  for `ODW_BACKUP_RETENTION_DAYS`; pruning of finished sync history older than 14 days; a `db.size_warning` log event
  above `ODW_DB_SIZE_WARN_MB`.
- `odw backup now`, `odw backup verify` and `odw restore --yes` CLI commands, and a restore drill in CI.
- Compose overlays `docker/compose.backup.yaml` (backup volume) and `docker/compose.litestream.yaml` (opt-in
  replication to object storage).
- Outbound audit log: one `provider.request` event per provider call with method, host, route pattern, category,
  status and duration.
- Licence audit of dependencies and a generated `THIRD_PARTY_NOTICES` file, both checked in CI.
- OCI image labels, including `org.opencontainers.image.version` from the `ODW_VERSION` build argument.
- Docs: self-hosting, Docker, reverse proxy, backup and restore, security checklist, sharing, testing, architecture
  and release checklist.

#### P7: GitLab and GitHub Enterprise Server

Added without changes to the core packages, the Bitbucket adapter or the web app outside capability presentation.

- GitLab provider (`@odw/provider-gitlab`) for GitLab.com and self-managed GitLab 16.0 or later, Community and
  Enterprise Edition: personal access tokens and GitLab OAuth with PKCE (S256) and rotating refresh tokens. Read-only
  scopes `read_api` and `read_user`; a credential carrying any scope outside the read-only allow-list is refused with
  `forbidden_scope_present`. Commits on every branch attributed by your confirmed emails and GitLab noreply address,
  merge requests you created, reviewed or approved, approvals and reviewer states, languages; commit line stats as an
  opt-in. The contribution calendar, merge request line stats and commit verification are shown as unavailable
  ([docs/gitlab-setup.md](docs/gitlab-setup.md), [docs/api-limitations.md](docs/api-limitations.md)).
- Self-managed GitLab via `ODW_GITLAB_BASE_URL` (instance root, relative URL roots supported), and GitHub Enterprise
  Server via `ODW_GITHUB_BASE_URL` (3.9 or later). Both are `https://` only, checked against private and reserved
  addresses (`ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1` allows private networks), and keep OAuth on the API's origin. One
  instance per provider and server ([docs/github-setup.md](docs/github-setup.md), section 4).
- `ODW_GITLAB_CLIENT_ID` and `ODW_GITLAB_CLIENT_SECRET` for the GitLab OAuth method.
- `scripts/check-p7-gate.mjs` (`lint:p7-gate`): checks that P7 changed only the allowed paths since the last commit
  before P7. Phase-scoped and not part of CI.

#### P8: hardening

- Co-authored commits. Provider contract 1.2.0 adds the optional `CommitDTO.coAuthors`; the GitHub, GitLab and
  Bitbucket adapters read `Co-authored-by` trailers (GitHub through `Commit.authors`, so at most four co-authors per
  commit). The emails and account ids are stored with walked commits (`repo_seen_sha.co_authors_json`, classified
  Internal), never the message text. A new metric counts distinct non-merge commits not attributed to you whose
  co-author list matches one of your confirmed aliases; it is never added to commit totals
  ([docs/api-limitations.md](docs/api-limitations.md#co-authored-commits-all-providers),
  [docs/privacy.md](docs/privacy.md#commit-co-authors)).
- Large-repository filtered mode (report §12.4). An eligible repository with more than
  `ODW_FILTERED_MODE_THRESHOLD` stored commits (default 20,000) dated in the last 365 days is walked with an author
  filter, re-walked weekly for reachability, and stays filtered once switched. Its coverage is reported as partial,
  and co-authored commits there are not visible.
- Commit walk cost cap. A Bitbucket commit walk stops after 300 pages per repository per run
  (`ODW_COMMIT_WALK_MAX_PAGES` overrides it); a capped run is marked incomplete and the next run resumes.
- The connection check reports `instance_version_too_old` (HTTP 422) for a self-managed instance older than the
  provider supports.
- The dashboard shows the co-authored commits tile in its own row under the eight KPI tiles, marked "not included in
  totals", lists filtered-mode repositories in a coverage notice, and names a commit walk stopped by the cost cap as a
  coverage reason.

#### 1.0: account security

- Settings → Security (`/settings/security`): change the password (12 to 128 characters), sign out every other
  session, and add, list and remove passkeys. Each change asks for the current password in the same request.
  Passkey sign-in on the login page now has an enrollment path, and the "Sign in with a passkey" button appears only
  once a passkey is enrolled (`GET /api/setup/status` returns `passkeyAvailable`).
- The daily maintenance job prunes expired WebAuthn challenge rows from the `verification` table.

#### 1.0: several connections of one provider

- Several instances of GitHub or GitLab on one server: `ODW_GITHUB_EXTRA_BASE_URLS` and `ODW_GITLAB_EXTRA_BASE_URLS`
  list up to 16 instances besides the primary one, for example github.com next to a GitHub Enterprise Server, or two
  GitLab instances ([docs/env-reference.md](docs/env-reference.md)). The add panel shows an **Instance** choice;
  `GET /api/providers` lists `instances`, and the connect requests accept `instanceBaseUrl` (`400 unknown_instance`
  for an instance the server does not list). Each connection is synced against its own instance with its own
  credential, checkpoints, coverage report and sync issues.
- Connection names: **Add name** on a connection card (`PATCH /api/connections/:id`, up to 64 characters). Connections
  read "Provider · name or login", with the instance when one provider spans several, on the Connections,
  Repositories, Sync, Identity and dashboard pages; the disconnect dialog and notices say which connection they mean.
- The connection API (`GET /api/connections`) returns `instanceBaseUrl`, `instanceLabel` and `label`.

### Changed

- P1: Docker Compose publishes the port on `127.0.0.1` only; remote access goes through a reverse proxy.
- P2: the route allow-list rejects every route, query parameter and value it does not list, pagination URLs included.
- P4: Bitbucket line statistics are off by default because each commit costs one request.
- P5: the dashboard and monthly report are computed live; only a Wrapped is stored as a snapshot.
- P6: workspace packages move to version 1.0.0; `@odw/provider-sdk` keeps its own version (already 1.0.0) and the provider contract
  is 1.2.0.
- P6: Compose rotates container logs (`json-file`, 10 MB × 5 files).
- `ODW_PROVIDERS` defaults to `github,bitbucket,gitlab`.
- The Docker image includes the GitLab provider package.
- The disconnect response includes `instanceBaseUrl` and the `revoke` value `skipped_instance_changed`
  ([docs/env-reference.md](docs/env-reference.md#disconnect-api-response)).
- A provider that rejects its configured base URL (for example `ODW_GITLAB_BASE_URL` ending in `/api/v4`) stops
  startup with an error naming the variable, before the database is opened. A GHES URL ending in `/api/v3` is
  accepted and reduced to the instance root.
- The provider registry is loaded before the database is opened.
- A GitLab 429 waits for `Retry-After`, else `RateLimit-Reset`, else `RateLimit-ResetTime`, else one minute.
- The share checklist counts private owners shown by name and owners shown as labels separately.
- Under the commit walk page cap, the pass that collects your own commits counts towards the same per-run page
  limit; your commits it cannot reach in that run are recorded from the walked commit data and their details fetched
  one by one.
- Connecting an account that already has a connection re-authorizes that connection in place (same id, history
  kept, a sync is queued), whatever its status: needs re-authentication, disconnected with its data kept, or active
  (token renewal before expiry). The replaced credential is deleted on this server but not revoked at the provider
  ([docs/auth-setup.md](docs/auth-setup.md)).

- `ODW_GITHUB_BASE_URL` and `ODW_GITLAB_BASE_URL` select the primary instance instead of the only one; a connection
  of an instance that is no longer configured still needs re-authentication and sends nothing to another host.
- The dashboard's "By connection" cards note that activity reached through two connections appears under both but
  counts once in the totals.

### Fixed

- Contribution calendars of two connections of the same account (for example the GitHub App and a token) were added
  together, doubling the contributions figure; each day now counts once per account (P8-A32).
- Bot commits whose author email matches a confirmed email alias are no longer attributed when the walk cost cap
  leaves them to be promoted from stored graph rows (or when retroactive attribution promotes them):
  `repo_seen_sha` now keeps the provider's bot flag (`author_is_bot`, migration `0006_p8_seen_author_is_bot.sql`)
  and promotion copies it, so attribution is the same whether a run is capped or not (§10.3, P8-A28, P8-A29).
  Rows stored before the upgrade carry no flag; they are marked pending and never promoted. Retroactive attribution
  queues a `repo.commits` for their repository instead, whose observation pass fetches them in full (see the
  Upgrade note).
- The `observation_unavailable` sync issue is resolved by the first commit walk of the repository that leaves no own
  commit unavailable (unfiltered or filtered mode), instead of staying open after those commits were observed. While
  some remain unavailable the one issue stays open and its count is updated (P8-A30).
- A Bitbucket commit walk stopped by the per-run page cap resumes its saved position even when the branch got new
  commits between runs, instead of starting over from the new tip.
- A commit-detail job parked in `blocked_auth` after its run was re-attributed is queued again by the next sync of
  its connection, so its line stats are not stuck as unavailable.
- A repository whose branch listing or commit walk was cut short in a sync is saved with a `partial` checkpoint; its
  walked months show as partial coverage with the reason `partial_sync` instead of synced, and the next sync retries
  them.
- When the Wrapped marks the longest streak as "may be longer", the share card shows it as a lower bound (for
  example `10+`) instead of an exact number.
- Disconnecting refreshes an expired OAuth access token before the revoke request, so the grant is actually revoked;
  a GitHub revoke answered with 404 is reported as `failed` instead of `revoked`.
- Disconnecting a connection whose credentials were already deleted reports `revoke: "no_credentials"`, and the web
  app says that nothing could be revoked, instead of claiming a revoke was skipped for another reason.
- The share card's custom-period range ends at the Wrapped's through date (today for a running period), matching the
  Wrapped, instead of the period's future end date.
- Printing the share screen while the card is being rebuilt prints a "being updated" notice instead of the stale
  card.
- Sign-in on the login and setup screens shows "Could not reach the server" when the request fails at the network
  level, and the button becomes usable again.
- The share card SVG drops characters that XML 1.0 forbids (control characters, lone surrogates), so an unusual
  repository or display name cannot make the exported image unreadable.
- A share card text that does not fit even at the smallest font size is cut with an ellipsis instead of running into
  the commit count or off the card; the accessible label keeps the whole text.
- `docker/compose.yaml` forwards the provider and OAuth variables (`ODW_PROVIDERS`, `ODW_<PROVIDER>_CLIENT_ID`,
  `ODW_<PROVIDER>_CLIENT_SECRET`, the self-managed base URLs and the sync and maintenance settings) to the container.
- `.gitignore` and `.dockerignore` also cover the `data`, `secrets` and `backups` directories that `pnpm dev`
  creates under `apps/server`.
- Docs: restoring with the Litestream overlay stops the sidecar and starts a fresh replica; a backup copied in onto a
  new host is streamed in as uid 1000 with mode 0600 instead of `docker compose cp`; a `file://` replica volume needs
  a one-time `chown`; the upgrade backup and rollback work without the backup overlay; self-hosting lists GitLab and
  GitHub Enterprise Server with their outbound hosts; `.env.example` explains `docker/.env` and that the dev server
  reads no `.env`.

### Security

- P1: security headers on every response (strict Content Security Policy, `Strict-Transport-Security` on HTTPS,
  `X-Content-Type-Options`, cross-origin isolation headers, a restrictive `Permissions-Policy`), a Host allow-list,
  an exact-Origin CSRF check, `__Host-` cookies on HTTPS, and a login lockout of 5 failures per 15 minutes.
- P1: the image runs as a non-root user and CI checks the image for development packages and root processes.
- P2: provider credentials are encrypted at rest; tokens, device codes and OAuth state never reach the browser or
  the logs; OAuth state is bound to the signed-in user.
- P2: provider requests use pinned hosts, manual redirect handling and the route allow-list; no source-code, file,
  diff or write endpoints are allowed.
- P4: Bitbucket diffstat file paths are dropped while parsing and never stored or logged.
- P5: Wrapped pages load no web fonts, images or scripts from outside the instance; the Content Security Policy keeps
  `style-src 'self'`.
- P6: Export my data and Delete everything require the admin password again, and wrong passwords count toward the
  login lockout.
- P6: the static share page carries `default-src 'none'` and no scripts; share cards never include emails, commit
  messages, pull request titles or avatars.
- P6: the §11 security checklist is published with evidence for each control
  ([docs/security.md](docs/security.md)).
- `/api/auth/*` is an allow-list. Only `GET /get-session`, `POST /sign-in/email`,
  `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication` and `POST /sign-out` reach
  Better Auth; every other endpoint, method or path spelling (case, trailing slash, `//`, `;`, percent-encoding)
  answers 404 `not_found`. This closes a path on which a stolen session could enroll its own passkey through
  `/passkey/generate-register-options` and `/passkey/verify-registration` and keep signing in after every session
  was revoked. Passkey registration and management, `list-sessions`, `update-user` and `revoke-sessions` have no HTTP
  route over `/api/auth`.
- Better Auth's `/api/auth/change-password`, `/api/auth/verify-password` and `/api/auth/delete-user` are disabled
  (404). They check the password with only a session cookie and outside the login lockout, so a stolen session could
  guess the password ([docs/security.md](docs/security.md)).
- Account changes go through `/api/account/*` routes that check the password through the sign-in throttle (shared
  counters, lockout and 429) before calling Better Auth server-side. Passkey enrollment uses a single-use step-up
  token (five minutes, bound to the session) and keeps the registration challenge on the server, so a stolen session
  cannot enroll a passkey without the password, and a challenge minted for sign-in cannot register one. Session age
  alone authorizes nothing (`freshAge` 0).
- Step-up tokens are stored in the database (migration `0007_acc_step_up_token.sql`, table `step_up_token`) as
  SHA-256 hashes only, so a pending passkey enrollment survives a server restart. A token is still single-use, valid
  five minutes and bound to its session; deleting the session deletes it, and the daily maintenance job deletes
  expired ones (ACC-A8).
- A connection whose stored instance differs from the configured `ODW_<ID>_BASE_URL` is set to needs
  re-authentication: its refresh token, the client secret and a revoke request are never sent to the new instance.
  Disconnecting such a connection sends no revoke request and builds no auth strategy for it; the admin is told to
  revoke the token on the old instance by hand.
- Every instance listed in `ODW_GITHUB_EXTRA_BASE_URLS` or `ODW_GITLAB_EXTRA_BASE_URLS` gets the same startup
  checks as the primary instance: its manifest must have a plain https sign-in origin and no duplicate rate bucket,
  and its persisted GraphQL documents must exist and be read-only, or the server does not start (P8-A33).
- The self-managed host check lives in the provider SDK (`classifyAddress`). It refuses `192.0.0.0/24`, `100::/64`,
  Teredo (`2001::/32`), ORCHID and `192.88.99.0/24`; treats `198.18.0.0/15` as private; treats the local-use NAT64
  prefix `64:ff9b:1::/48` as at least private and decodes its embedded IPv4 address under every RFC 6052 layout;
  judges NAT64, 6to4 and IPv4-mapped addresses by the IPv4 address they carry; and keeps the TEST-NETs and
  `2001:db8::/32` public ([docs/security.md](docs/security.md)).
- A successful host check is repeated after 60 seconds instead of being kept until restart, so a host that now
  resolves to a refused address is refused. A failed check is never cached.
- The outbound audit log records every transport attempt, retries included, with its attempt number.
- `Co-authored-by:` trailers are parsed in linear time, and trailer lines over 1,000 characters are skipped, so a
  pushed commit with a crafted message cannot stall the server during a commit walk.
- When the provider says a refresh token is revoked or expired (`invalid_grant`, `bad_refresh_token`), the stored
  credentials of that connection are deleted and it is set to needs re-authentication (§12.7). Other refused token
  requests (`invalid_client`, `unauthorized_client`, a 403) also need re-authentication but keep the stored tokens, so
  fixing the OAuth app configuration makes the connection work again.
