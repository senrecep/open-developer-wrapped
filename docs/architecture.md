# Architecture

A short map of the codebase for contributors. The full design, with the reasoning and every later amendment, is in
[RESEARCH_AND_ARCHITECTURE_REPORT.md](RESEARCH_AND_ARCHITECTURE_REPORT.md); the provider contract is in
[provider-guide.md](provider-guide.md).

## Shape

ODW is a pnpm monorepo with nine packages and two apps. One Node process (the server) serves the API, the built web
app and the scheduled jobs; all state is in one SQLite database plus a master key file.

```text
GitHub (github.com or Enterprise Server) / Bitbucket Cloud / GitLab (GitLab.com or self-managed) APIs
        │  (outbound HTTPS, provider-sdk HttpClient only)
        ▼
packages/provider-*  ──▶  packages/sync  ──▶  packages/db (SQLite)
                                                   │
                                                   ▼
                          packages/analytics  ◀──  apps/server read model
                                  │
                                  ▼
                          packages/reports (view models)
                                  │
                                  ▼
                          apps/server HTTP API  ──▶  apps/web (browser)
```

Data flows one way: providers → sync → db → analytics → reports → server → web. Reading the dashboard, a Wrapped or a
share card never calls a provider; only a sync does.

## Packages

| Package | Role | May import (workspace) |
|---|---|---|
| `packages/domain` | Pure types and rules: identities, instants and local dates, repositories, commits, pull requests, reviews | Nothing |
| `packages/provider-sdk` | The provider contract (version 1.2.0), registry, capability model, error classes, the only HTTP client (with redirect handling, governor and audit hook) | `domain` |
| `packages/provider-github` | GitHub adapter for github.com and GitHub Enterprise Server (`ODW_GITHUB_BASE_URL`, P7): REST and GraphQL, fine-grained tokens, GitHub App user tokens, OAuth | `provider-sdk`, `domain` |
| `packages/provider-bitbucket` | Bitbucket Cloud adapter: REST 2.0, API tokens, OAuth | `provider-sdk`, `domain` |
| `packages/provider-gitlab` | GitLab adapter for GitLab.com and self-managed CE and EE 16.0 or later (`ODW_GITLAB_BASE_URL`, P7): REST v4, personal access tokens, OAuth with PKCE | `provider-sdk`, `domain` |
| `packages/sync` | Walks provider data into the database: frontiers, resumption, deduplication, attribution | `provider-sdk`, `domain`, `db` |
| `packages/db` | SQLite schema and migrations (Drizzle), read helpers, report snapshots, backup, export and wipe | `domain` |
| `packages/analytics` | Pure metric functions over an `AnalyticsInput`; every result is available, partial or unavailable with a reason | `domain` |
| `packages/reports` | View models for the dashboard (`dashboard.ts`), the Wrapped (`WrappedViewModel` in `wrapped-types.ts`) and the share card (`ShareViewModel` in `share/types.ts`), plus the share text table | `analytics`, `domain` |
| `apps/server` | Hono HTTP server, Better Auth, connections and secrets, scheduler and maintenance job, `odw` CLI, read model | Every package except `apps/web` |
| `apps/web` | Vite and React single-page app; presentation only | `reports`, `domain` (types, and the share text and layout helpers at run time) |

P7 added GitLab and GitHub Enterprise Server as a test of the provider contract: the core packages (`domain`,
`provider-sdk`, `sync`, `db`, `analytics`, `reports`), the Bitbucket adapter and the web app outside
`apps/web/src/capability-presentation/` were not changed for it. `scripts/check-p7-gate.mjs`
(`npx -y pnpm@12.26.0 lint:p7-gate`) checks this against the last commit before P7; it is phase-scoped and not part of
CI ([testing.md](testing.md)).

## Dependency rules

The boundaries above are enforced by `.dependency-cruiser.cjs` (run with `npx -y pnpm@12.26.0 lint:deps`) and two
scripts. A violation fails CI.

| Rule | Enforces |
|---|---|
| R1 `analytics-only-domain`, `analytics-no-npm` | Analytics imports only `domain` and has no third-party runtime dependency |
| R2 `domain-pure` | Domain imports no workspace package and no npm runtime dependency |
| R3 `provider-isolation` | A provider imports only `provider-sdk` and `domain`, never another provider |
| R4 `provider-no-persistence` | Providers never import `db`, `sync`, `analytics`, `reports` or the apps |
| R5 `web-no-server-code`, `web-presentation-only`, `web-reports-runtime-share-only` | The web app imports no server, database, sync or provider code; of the workspace packages only `reports` and `domain`; values only from `@odw/reports/share`, everything else from `reports` type-only (P6-A12) |
| R6 `reports-pure` | Reports imports only `analytics` and `domain` |
| R7 `sync-no-metrics` | Sync never imports `analytics` or `reports` |
| R8 `apps-are-leaves` | No package imports from an app |
| R9 `no-circular` | No import cycles |
| R10 `no-undici` | Only the provider SDK's HTTP client imports `undici`; `scripts/check-no-fetch.mjs` also bans global `fetch` elsewhere |
| R11 `secrets-only-from-connections`, `connections-no-metrics` | Only the connections module (and the CLI and bootstrap in `main.ts`) reads secrets; connections never import metrics code |
| `no-unresolvable` | Every import resolves to a declared package |
| R12 | `scripts/check-provider-literals.mjs`: provider id literals appear only in provider packages, `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/` |

## Server

`apps/server/src`:

- `http/`: the API (`api.ts`), security headers, host and CSRF guards (`security.ts`), login lockout, re-authentication
  for data actions (`reauth.ts`), and the routes in `http/routes/`.
- `auth.ts`: Better Auth with sign-up disabled, one admin, 7-day sessions.
- `connections/` and `secrets/`: provider connections, OAuth flows and AES-256-GCM encryption of credentials under
  keys derived from the master key file.
- `read-model/`: turns database rows into `AnalyticsInput` and builds dashboard, monthly report, Wrapped and share
  views. It reads only the database.
- `jobs/`: the sync scheduler (`ODW_SYNC_CRON`) and the daily maintenance job (`ODW_MAINTENANCE_CRON`: backup,
  sync-history pruning, expired WebAuthn challenge and step-up token pruning, size warning).
- `cli/`: the `odw` command (`admin create`, `backup now`, `backup verify`, `restore`, `keygen`, `credentials purge`).
- `providers.ts`: the provider registry wiring, the only server file that lists adapters, and the default
  `ODW_PROVIDERS` list (`github,bitbucket,gitlab`). `config.ts` parses `ODW_<ID>_BASE_URL` for the providers with a
  self-managed edition (GitHub Enterprise Server, GitLab self-managed).
- `bootstrap.ts`: startup (configuration, key, database, migrations) and the outbound audit hook that logs one
  `provider.request` line per transport attempt (retries included, numbered by `attempt`).

## Snapshots and staleness

Analytics run at read time: the dashboard and monthly reports are always computed from current data (P5-A17). A
Wrapped is different: creating one freezes its `WrappedViewModel` as JSON in the `report_snapshot` table, together
with the normalised request it was built from (`config_json`), the view-model schema version and a digest of the
frozen view.

On every read the server recomputes the view from the stored request and compares digests (P5-A16). The frozen view
is returned unchanged, with a staleness flag: `data_changed` when newer data or settings would change it,
`schema_changed` when it was written by an older view-model schema. A stale Wrapped cannot be shared (P6-A2); create a
fresh one.

The share card is not stored. It is built on request from the same analytics pass as the Wrapped, through an
allow-list projection (`ShareViewModel`) that carries only counts, shares, dates and names the owner chose to reveal
([sharing.md](sharing.md)).

## Where to read more

- Security model and controls: [security.md](security.md)
- What is stored and for how long: [privacy.md](privacy.md)
- Tests and guards: [testing.md](testing.md)
- Container and operations: [docker.md](docker.md), [backup-restore.md](backup-restore.md)
- Writing a provider: [provider-guide.md](provider-guide.md)
