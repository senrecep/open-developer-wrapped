# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Decisions behind each phase are recorded in the amendment sections at the end of
[docs/RESEARCH_AND_ARCHITECTURE_REPORT.md](docs/RESEARCH_AND_ARCHITECTURE_REPORT.md).

## [Unreleased]

Phase P7: GitLab and GitHub Enterprise Server, added without changes to the core packages, the Bitbucket adapter or
the web app outside capability presentation. Decisions: P7-A1 to P7-A27 in the architecture report (pending the
owner's confirmation).

Phase P8: hardening after P7. Co-authored commits, a commit walk cost cap, the large-repository filtered mode, and
fixes for the P7 security and configuration findings. Decisions: the P8 hardening amendments in the architecture
report (pending the owner's confirmation). Entries below that belong to P8 start with "P8:".

### Added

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
- P8: co-authored commits. Provider contract 1.2.0 adds the optional `CommitDTO.coAuthors`; the GitHub, GitLab and
  Bitbucket adapters read `Co-authored-by` trailers (GitHub through `Commit.authors`, so at most four co-authors per
  commit). The emails and account ids are stored with walked commits (`repo_seen_sha.co_authors_json`, classified
  Internal), never the message text. A new metric counts distinct non-merge commits not attributed to you whose
  co-author list matches one of your confirmed aliases; it is never added to commit totals
  ([docs/api-limitations.md](docs/api-limitations.md#co-authored-commits-all-providers),
  [docs/privacy.md](docs/privacy.md#commit-co-authors)).
- P8: large-repository filtered mode (report §12.4). An eligible repository with more than
  `ODW_FILTERED_MODE_THRESHOLD` stored commits (default 20,000) dated in the last 365 days is walked with an author
  filter, re-walked weekly for reachability, and stays filtered once switched. Its coverage is reported as partial,
  and co-authored commits there are not visible.
- P8: commit walk cost cap. A Bitbucket commit walk stops after 300 pages per repository per run
  (`ODW_COMMIT_WALK_MAX_PAGES` overrides it); a capped run is marked incomplete and the next run resumes.
- P8: the connection check reports `instance_version_too_old` (HTTP 422) for a self-managed instance older than
  the provider supports.
- P8: the dashboard shows the co-authored commits tile in its own row under the eight KPI tiles, marked "not
  included in totals", lists filtered-mode repositories in a coverage notice, and names a commit walk stopped by the
  cost cap as a coverage reason.

### Changed

- `ODW_PROVIDERS` defaults to `github,bitbucket,gitlab`.
- The Docker image includes the GitLab provider package.
- P8: the disconnect response adds `instanceBaseUrl` and the `revoke` value `skipped_instance_changed`
  ([docs/env-reference.md](docs/env-reference.md#disconnect-api-response)).
- P8: a provider that rejects its configured base URL (for example `ODW_GITLAB_BASE_URL` ending in `/api/v4`) stops
  startup with an error naming the variable, before the database is opened. A GHES URL ending in `/api/v3` is
  accepted and reduced to the instance root.
- P8: the provider registry is loaded before the database is opened.
- P8: a GitLab 429 waits for `Retry-After`, else `RateLimit-Reset`, else `RateLimit-ResetTime`, else one minute.
- P8: the share checklist counts private owners shown by name and owners shown as labels separately.
- P8: a Bitbucket commit walk stopped by the per-run page cap resumes its saved position even when the branch got
  new commits between runs, instead of starting over from the new tip.
- P8: under the page cap, the pass that collects your own commits counts towards the same per-run page limit; your
  commits it cannot reach in that run are recorded from the walked commit data and their details fetched one by one.
- P8: connecting an account that already has a connection re-authorizes that connection in place (same id, history
  kept, a sync is queued) instead of answering `already_connected`, whatever its status: needs re-authentication,
  disconnected with its data kept, or active (token renewal before expiry). The replaced credential is deleted on
  this server but not revoked at the provider ([docs/auth-setup.md](docs/auth-setup.md)).
- P8: a commit-detail job parked in `blocked_auth` after its run was re-attributed is queued again by the next sync
  of its connection, so its line stats are no longer stuck as unavailable.
- P8: a repository whose branch listing or commit walk was cut short in a sync is saved with a `partial` checkpoint;
  its walked months show as partial coverage with the reason `partial_sync` instead of synced, and the next sync
  retries them.
- P8: when the Wrapped marks the longest streak as "may be longer", the share card shows it as a lower bound
  (for example `10+`) instead of an exact number.

### Security

- P8: `/api/auth/*` is an allow-list. Only `GET /get-session`, `POST /sign-in/email`,
  `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication` and `POST /sign-out` reach
  Better Auth; every other endpoint, method or path spelling (case, trailing slash, `//`, `;`, percent-encoding)
  answers 404 `not_found`. A stolen session could previously enroll its own passkey through
  `/passkey/generate-register-options` and `/passkey/verify-registration` and keep signing in after every session
  was revoked. Passkey registration and management, `list-sessions`, `update-user` and `revoke-sessions` no longer
  have an HTTP route; passkey sign-in works only for passkeys enrolled by a future password-confirmed flow.
- A connection whose stored instance differs from the configured `ODW_<ID>_BASE_URL` is set to needs
  re-authentication: its refresh token, the client secret and a revoke request are never sent to the new instance.
- The self-managed host check also refuses `192.0.0.0/24` and `100::/64`, treats `198.18.0.0/15` as private, and
  judges NAT64, 6to4 and IPv4-mapped addresses by the IPv4 address they carry.
- P8: the host check moved into the provider SDK (`classifyAddress`). It also refuses Teredo (`2001::/32`), ORCHID
  and `192.88.99.0/24`; treats the local-use NAT64 prefix `64:ff9b:1::/48` as at least private and decodes its
  embedded IPv4 address under every RFC 6052 layout; and keeps the TEST-NETs and `2001:db8::/32` public
  ([docs/security.md](docs/security.md)).
- P8: a successful host check is repeated after 60 seconds instead of being kept until restart, so a host that now
  resolves to a refused address is refused. A failed check is never cached.
- P8: disconnecting a connection whose stored instance differs from the configured one sends no revoke request and
  builds no auth strategy for it; the admin is told to revoke the token on the old instance by hand.
- P8: the outbound audit log records every transport attempt, retries included, with its attempt number.
- P8: `Co-authored-by:` trailers are parsed in linear time, and trailer lines over 1,000 characters are skipped, so a
  pushed commit with a crafted message cannot stall the server during a commit walk.
- P8: Better Auth's `/api/auth/change-password`, `/api/auth/verify-password` and `/api/auth/delete-user` are disabled
  (404). They check the password with only a session cookie and outside the login lockout, so a stolen session could
  guess the password. The web app never
  offered a change-password screen ([docs/security.md](docs/security.md)).
- P8: when the provider says a refresh token is revoked or expired (`invalid_grant`, `bad_refresh_token`), the stored
  credentials of that connection are deleted and it is set to needs re-authentication (§12.7). Other refused token
  requests (`invalid_client`, `unauthorized_client`, a 403) also need re-authentication but keep the stored tokens, so
  fixing the OAuth app configuration makes the connection work again.
- P8: disconnecting a connection whose credentials were already deleted reports `revoke: "no_credentials"`, and the
  web app says that nothing could be revoked, instead of claiming a revoke was skipped for another reason.
- P8: the share card's custom-period range ends at the Wrapped's through date (today for a running period), matching
  the Wrapped, instead of the period's future end date.
- P8: printing the share screen while the card is being rebuilt prints a "being updated" notice instead of the stale
  card.
- P8: sign-in on the login and setup screens shows "Could not reach the server" when the request fails at the network
  level, and the button becomes usable again.
- P8: the share card SVG drops characters that XML 1.0 forbids (control characters, lone surrogates), so an unusual
  repository or display name can no longer make the exported image unreadable.
- P8: a share card text that does not fit even at the smallest font size is cut with an ellipsis instead of running
  into the commit count or off the card; the accessible label keeps the whole text.
- P8: `docker/compose.yaml` forwards the provider and OAuth variables (`ODW_PROVIDERS`, `ODW_<PROVIDER>_CLIENT_ID`,
  `ODW_<PROVIDER>_CLIENT_SECRET`, the self-managed base URLs and the sync and maintenance settings) to the container;
  before, they were ignored under compose.
- P8: `.gitignore` and `.dockerignore` also cover the `data`, `secrets` and `backups` directories that `pnpm dev`
  creates under `apps/server`.
- P8: docs: restoring with the Litestream overlay stops the sidecar and starts a fresh replica; a backup copied in
  onto a new host is streamed in as uid 1000 with mode 0600 instead of `docker compose cp`; a `file://` replica volume needs a one-time `chown`;
  the upgrade backup and rollback work without the backup overlay; self-hosting lists GitLab and GitHub Enterprise
  Server with their outbound hosts; `.env.example` explains `docker/.env` and that the dev server reads no `.env`.
- P8: disconnecting refreshes an expired OAuth access token before the revoke request, so the grant is actually
  revoked; a GitHub revoke answered with 404 is reported as `failed` instead of `revoked`.

## [1.0.0] - 2026-12-06

The first stable release: phases P1 to P6. Supported providers are GitHub (github.com) and Bitbucket Cloud. GitLab
and GitHub Enterprise Server are planned for P7 and are not included.

### Upgrade note

Wrapped snapshots created before 1.0 whose period had a tie for the busiest month, or whose pull request or review
figures were unavailable, report as changed (`data_changed`) once after the upgrade, because the summary text for
those cases was corrected (P6-A25). Create a fresh Wrapped for the period; the old snapshot can be deleted.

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

### Changed

- P1: Docker Compose publishes the port on `127.0.0.1` only; remote access goes through a reverse proxy.
- P2: the route allow-list rejects every route, query parameter and value it does not list, pagination URLs included.
- P4: Bitbucket line statistics are off by default because each commit costs one request.
- P5: the dashboard and monthly report are computed live; only a Wrapped is stored as a snapshot.
- P6: workspace packages move to version 1.0.0; `@odw/provider-sdk` keeps its own version and the provider contract
  stays 1.1.0.
- P6: Compose rotates container logs (`json-file`, 10 MB × 5 files).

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

