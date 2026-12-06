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

### Changed

- `ODW_PROVIDERS` defaults to `github,bitbucket,gitlab`.
- The Docker image includes the GitLab provider package.

### Security

- A connection whose stored instance differs from the configured `ODW_<ID>_BASE_URL` is set to needs
  re-authentication: its refresh token, the client secret and a revoke request are never sent to the new instance.
- The self-managed host check also refuses `192.0.0.0/24` and `100::/64`, treats `198.18.0.0/15` as private, and
  judges NAT64, 6to4 and IPv4-mapped addresses by the IPv4 address they carry.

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

