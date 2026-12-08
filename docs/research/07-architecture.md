# 07 — Architecture proposal (BRIEF §19 items 6-16)

> Status: Phase 0 proposal, **no implementation**. Date: 2026-12-05. Inputs: [BRIEF](../BRIEF.md), research files
> [01](01-git-wrapped-source-analysis.md), [02](02-alternatives.md), [03](03-github-api-capabilities.md),
> [04](04-bitbucket-api.md), [05](05-gitlab-api-analysis.md), [14](14-tech-stack-and-self-hosting.md).
> This document makes design decisions. Almost every API fact is taken from a research file and cites both the
> research file and the original source (labels resolve in §17 Sources). **Revision 2 (2026-12-05)** answers a
> critic review (101 issues). A few facts that the review disputed or that no research file covered were re-checked
> against official sources on 2026-12-05 and are cited directly, with the labels listed under "Added in rev2" in §17: GitLab
> branches, Bitbucket `refs/branches` and `participated_on`, GitHub app-token revocation, GitHub REST rate-limit
> responses, SQLite `secure_delete`, and `git rebase` date behaviour. The resolution of every issue is listed in
> [Review resolution](#18-review-resolution) at the end. **Revision 3** fixes the findings of an independent verification
> of rev2 ([§18.1](#181-rev3-independent-verification)). **Revision 4** fixes the findings of a second independent
> verification of rev3 ([§18.2](#182-rev4-second-independent-verification)).

## Tag legend

| Tag | Meaning |
|---|---|
| **[Verified]** | Stated in a research file as verified against an official doc, spec, tarball or live probe. The cite is `03 §7` (research file and section) plus a source label such as `[gql-rl]`. Live probes that are not backed by docs are written "[Verified], live observation, not in docs". |
| **[Recommendation]** | A design decision proposed here. Rejected alternatives are listed next to it. |
| **[Assumption]** | Believed but not proven. Each one is either listed in §16 Open questions or is a tunable default. |
| **[Inferred]** | Derived by reasoning from verified facts (including reasoning supplied by the review and not re-checked). Never used as a basis for a [Verified] claim. |
| **not researched** | (Capability matrix only.) No research file checked this cell. This differs from **U**, which means "no documented way". |

The research files also use `[Inferred]`, `[Unverified]` and `[Verified-empirical]`. This document **never promotes**
those to [Verified]: inferred cost estimates, the crypto design and the Docker layout from file 14 appear here as
[Recommendation] or [Assumption].

## Contents

0. [Executive summary](#0-executive-summary)
1. [System overview and architecture diagram](#1-system-overview)
2. [Item 6: Auth and permission comparison](#2-item-6-auth-and-permission-comparison)
3. [Item 7: Provider capability matrix](#3-item-7-provider-capability-matrix)
4. [Item 8: Normalized domain model](#4-item-8-normalized-domain-model)
5. [Item 9: Provider abstraction](#5-item-9-provider-abstraction)
6. [Item 10: Analytics definitions](#6-item-10-analytics-definitions)
7. [Item 11: Security and privacy model](#7-item-11-security-and-privacy-model)
8. [Item 12: Sync architecture](#8-item-12-sync-architecture)
9. [Item 13: UI/UX concept](#9-item-13-uiux-concept)
10. [Item 14: Tech stack decision](#10-item-14-tech-stack-decision)
11. [Item 15: Repository structure](#11-item-15-repository-structure)
12. [Item 16: Roadmap and test plan](#12-item-16-roadmap)
13. [ADR list](#13-adr-list)
14. [Conflicts between research files](#14-conflicts-between-research-files)
15. [Risks and limitations](#15-risks-and-limitations)
16. [Open questions](#16-open-questions)
17. [Sources](#17-sources)
18. [Review resolution](#18-review-resolution)

---

## 0. Executive summary

1. **Shape.** One Docker container: a Hono API plus a Vite React SPA plus an in-process job worker, over SQLite
   (WAL), with no Redis and no broker. Provider adapters live in separate workspace packages behind a versioned
   `ProviderContract`. Analytics is a pure package that imports **only** `@odw/domain`. **[Recommendation]**
   (stack from 14 §0-§4).
2. **Truth model.** Every provider response becomes **`SourceRecord`-backed observations**: `CommitObservation`
   keyed by `(connection, repository, sha)`. Analytics counts **canonical commits** keyed by `sha`. Repositories,
   pull requests and reviews get canonical keys too (`(provider, instance, external id)`), so two connections that see
   the same repo or PR never double-count it. Every optional metric is `Availability<T>`, so *unavailable*,
   *not collected* and *zero* are three different states. **[Recommendation]**
3. **Default commit scope.**
   - Which commits: authored by the user's **confirmed** identity aliases, reachable from any **collected** branch,
     deduplicated by SHA across repos and providers.
   - Day assignment: by **author date**, bucketed in the **user's timezone**.
   - Merge commits are excluded from the headline count and shown separately.
   - Bitbucket's commit `date` is not documented as author date, so on Bitbucket the date is labelled
     `dateKind: 'unknown'` (04 Open question 1).

   **[Recommendation]**
4. **Default auth.**
   - GitHub: chosen by account shape in the setup wizard (ADR-006). **Quick start: a fine-grained PAT** (one token per
     resource owner, no app registration). **For several orgs: a self-registered GitHub App with user access
     tokens**, conditional on spike OQ-GH1 (does `contributionsCollection` work with an App token?).
   - Bitbucket: **API token** for single-user self-hosting, or an **OAuth consumer** for internet-exposed or multi-user
     setups.
   - GitLab (P7): **OAuth + PKCE**, with `read_api` + `read_user` PAT as the alternative.

   **[Recommendation]**
5. **Capability honesty.** These are not equivalent across providers:
   - Bitbucket has no language breakdown, no calendar and no event feed.
   - Bitbucket line stats cost one request per commit, so they are opt-in.
   - GitLab languages are percentages, GitHub's are bytes.
   - GitHub's contribution calendar is a separate metric and is never mixed into commit counts.

   **[Verified]**: 03, 04, 05 capability tables.
6. **Sync.**
   - Jobs table in SQLite, one process; on boot, running jobs are requeued (no leases, §8.2).
   - Per-repo, per-stream checkpoints with a `queryHash`.
   - Commits: per-branch walks; for a moved branch tip, a **reachability (frontier-closure) walk** rather than a date
     window, so late-pushed history is not missed (§8.4).
   - Scheduled reconciliation sweeps; commits that are no longer reachable do **not** count by default.
   - Typed error taxonomy and a rate-limit governor keyed by provider user, not by connection.
   - One provider failing never blocks another. Dashboard and Wrapped **never** call providers; they read the DB.

   **[Recommendation]**
7. **Greenfield.** On 2026-12-05 the project directory contains only `docs/` (checked with `ls`, matching 14 §0
   "a greenfield, TypeScript-first app"). No existing code constrains the stack (BRIEF §13). **[Verified]** local check.

---

## 1. System overview

### 1.1 Layers (BRIEF §4)

| Layer | Package(s) | Owns | May import |
|---|---|---|---|
| Presentation | `apps/web` | SPA, dashboard, Wrapped stories, share-card DOM, print CSS, design tokens and tile/heatmap components (`apps/web/src/ui`, formerly `@odw/ui`) | `@odw/reports` (view-model types only), `@odw/domain` (types) |
| HTTP/API + composition root | `apps/server` | Hono routes, session auth, DI wiring, job runner, scheduler, provider registration from config (§5.7) | everything except `apps/web` |
| Authentication (BRIEF §4: provider connections, credential management) | `apps/server/src/connections` (a named module, not a package) | Credential store (seal/open via `apps/server/src/secrets`), `RefreshCoordinator` (in-process single-flight), connect, `validateConnection`, disconnect, revoke | `@odw/provider-sdk`, `@odw/db`, `apps/server/src/secrets`; never `@odw/analytics` |
| Report generator | `@odw/reports` | Wrapped/dashboard view-models, redaction for share, insights/archetype text | `@odw/domain`, `@odw/analytics` |
| Analytics engine | `@odw/analytics` | Pure functions: dedup, streaks, aggregates, languages, insights, archetypes | `@odw/domain` **only** |
| Normalized domain | `@odw/domain` | Types, `Availability<T>`, **capability types** (`CapabilityKey`, `CapabilityMap`, `ResolvedCapabilities`, `UnavailableReason`), identity rules, civil-date utils (pure) | nothing (no runtime dependency; `Intl` only, ADR-011) |
| Sync orchestration | `@odw/sync` | Jobs, checkpoints, governor wiring, normalization pipeline, upserts | `@odw/domain`, `@odw/provider-sdk`, `@odw/db` (repository interfaces) |
| Provider registry + contract | `@odw/provider-sdk` | `ProviderContract`, manifest, capability resolution (types re-exported from domain), error taxonomy, HTTP client with route allow-list, governor, pagination helpers, contract test-kit | `@odw/domain` |
| Provider adapters | `@odw/provider-github`, `@odw/provider-bitbucket`, (`@odw/provider-gitlab` P7) | Auth strategies, API clients, mappers to domain | `@odw/provider-sdk`, `@odw/domain` |
| Persistence | `@odw/db` | Drizzle schema, migrations, repository implementations | `@odw/domain` |
| Secrets | `apps/server/src/secrets` (formerly `@odw/crypto`; folded in to reduce package count) | Key file bootstrap, key ring, AES-256-GCM seal/open for credentials only | `node:crypto` only |

**[Recommendation]** Package names follow the task. File 14 §10 proposed `apps/server`, `provider-contract` and
`report`; these map to `apps/server`, `provider-sdk` and `reports`.

### 1.2 Architecture diagram

```mermaid
flowchart LR
  subgraph Browser["Browser (user)"]
    SPA["apps/web SPA<br/>dashboard, wrapped stories,<br/>share card render (modern-screenshot)"]
  end

  subgraph Container["Single container: apps/server (Node 26)"]
    API["Hono HTTP API<br/>session auth, CSRF, CSP"]
    AUTH["App auth (Better Auth)<br/>single admin"]
    REG["Provider registry<br/>(manifests, capabilities)"]
    SYNC["@odw/sync<br/>job runner + scheduler (croner)<br/>jobs table, boot requeue"]
    CONN["connections module<br/>credentials, refresh, revoke"]
    GOV["Rate-limit governor<br/>per provider user and budget"]
    subgraph Providers["Provider adapters (workspace packages)"]
      GH["@odw/provider-github<br/>REST + GraphQL over HttpClient<br/>(no Octokit plugins)"]
      BB["@odw/provider-bitbucket<br/>fetch + zod"]
      GL["@odw/provider-gitlab (P7)"]
    end
    NORM["Normalization pipeline<br/>SourceRecord to observations"]
    AN["@odw/analytics<br/>pure functions over domain"]
    REP["@odw/reports<br/>view-models + share redaction"]
    CRY["secrets module<br/>AES-256-GCM key ring<br/>(key file in /secrets)"]
    DB[("SQLite (WAL)<br/>/data/odw.db")]
  end

  GHAPI["GitHub REST + GraphQL<br/>(github.com, GHES, ghe.com)"]
  BBAPI["Bitbucket Cloud REST 2.0<br/>api.bitbucket.org"]
  GLAPI["GitLab REST v4 / GraphQL<br/>(gitlab.com, self-managed)"]

  SPA -- "JSON over HTTPS (same origin)" --> API
  API --> AUTH
  API --> REP
  API --> SYNC
  SYNC --> REG
  REG --> GH
  REG --> BB
  REG --> GL
  GH --> GOV
  BB --> GOV
  GL --> GOV
  GOV --> GHAPI
  GOV --> BBAPI
  GOV --> GLAPI
  GH --> NORM
  BB --> NORM
  GL --> NORM
  NORM --> DB
  SYNC --> CONN
  CONN --> CRY
  CONN --> DB
  REP --> AN
  AN -. "reads domain rows via repository interfaces" .-> DB
```

Notes:

- There is no maintainer-operated service in any path. The only outbound hosts are the provider base URLs the user
  configures (BRIEF §9.1). **[Recommendation]**
- Analytics does not import `@odw/db`. The server loads domain objects through `@odw/db` repositories and passes them
  in as plain arrays or iterables. That keeps analytics pure and testable with fast-check (14 §11).
  **[Recommendation]**

---

## 2. Item 6: Auth and permission comparison

### 2.1 Comparison table

| Option | Read-only possible? | Private repos? | Expiry / refresh | Org / workspace approval | Self-hoster setup steps | Verdict |
|---|---|---|---|---|---|---|
| **GitHub App, user access token** | **Yes.** Fine-grained permissions: Metadata, Contents, Pull requests, Email addresses, all read. Effective access is the intersection of app permissions, the user's access and the app's installations. **[Verified]** 03 §1, §4; [app-on-behalf], [perm-apps]. Caveat: Contents: read also allows reading code, which the app must not do (BRIEF §9.3). **[Verified]** 03 §4 | Yes, in every account where the app is installed. **[Verified]** 03 §1; [app-on-behalf] | Access token 8 h. Refresh token `ghr_` 6 months, rotating and single-use. **[Verified]** 03 §1; [app-user-token], [app-refresh]. PKCE S256 only; `client_secret` still required for the web-flow code exchange. **[Verified]** 03 §2 + fact-check #4/#5. From 2027-01-05 new apps get expiring tokens only. **[Verified]** 03 §1; [app-user-token] | The app must be **installed** on each org, by an owner or on a member's request. **[Verified]** 03 §1; [app-install-3p], [app-request-org]. A **private** app installs only on its owner account. **[Verified]** 03 §1; [app-public-private] | 1. Register a GitHub App under the user (or under the org, or make it public). 2. Set the callback URL `https://<host>/auth/github/callback`, turn off webhooks, choose read permissions. 3. Copy the client ID and secret into the env. 4. Install on the needed orgs. 5. Connect in the UI. About 10 minutes. **[Recommendation]** | **GitHub option for users with several orgs** (one credential), conditional on OQ-GH1 |
| **GitHub OAuth App** | **No.** `repo` is full read and write; no read-only private scope exists. **[Verified]** 03 §1, §4; [oauth-scopes] | Yes, with `repo` | Non-expiring unless expiring tokens are enabled or `offline_access` is requested. **[Verified]** 03 §1; [oauth-authorize]. Auto-revoked after 1 year unused. **[Verified]** [token-revoke]. From 2027-01-05, **newly registered OAuth apps** also get expiring user tokens only, so any OAuth fallback must implement refresh. **[Verified]** 03 §1; [app-user-token] | OAuth app access restrictions are **on by default for new orgs**. **[Verified]** 03 §1; [oauth-restrictions] | Register an OAuth App, set the callback, configure env | **Rejected** for private data (write scope). Allowed only as a `read:user` calendar-only fallback if OQ-GH1 fails. |
| **GitHub fine-grained PAT** | Yes (same permission model as Apps). **[Verified]** 03 §1; [fg-perms] | Yes, but for **one resource owner per token**, and no outside-collaborator repos. **[Verified]** 03 §1; [pat-manage] | 1-366 days or none, default 30. 50 tokens per user. Auto-revoked after 1 year unused. **[Verified]** 03 §1; [pat-manage], [token-revoke] | "Require administrator approval" is the default org policy; owners are exempt. **Until approved, only public resources are reachable.** **[Verified]** 03 §1; [pat-policy]. ODW surfaces a pending approval as `SyncIssue('pat_pending_approval')` and coverage < 1, never as zero private activity. **[Recommendation]** SSO is authorized at creation. **[Verified]** [pat-sso]. `/user/orgs` returns an empty list. **[Verified]** 03 fact-check #17; [rest-orgs] | Create a token per owner, pick repos and read permissions, paste it into the UI. No app registration. Several owners mean several tokens, stored as several connections that share one provider account (`credential_scope_key`, §4.2). | **GitHub quick-start default** (one or few owners; also the fallback if the App spike fails) |
| **GitHub classic PAT** | **No** (same scopes as OAuth). **[Verified]** 03 §1 | Yes, with `repo` | Optional expiry. Auto-revoked after 1 year unused. **[Verified]** 03 §1 | No approval flow; orgs can block classic PATs. SSO needs "Configure SSO". **[Verified]** 03 §1; [pat-policy], [pat-sso] | Create a token, paste it | **Last resort**, with a persistent "this token can write to your repos" warning (BRIEF §5.1 "avoid broad classic PAT") |
| **Bitbucket OAuth 2.0 consumer** (authorization code) | **Partly.** No strictly read-only PR scope: `pullrequest` allows commenting and tasks, and `repository` includes source read. **[Verified]** 04 §4; [bb-intro]. Read-only must be enforced in code. **[Recommendation]** | Yes (scope `repository`/`pullrequest`). **[Verified]** 04 §4 | Access token lifetime: 1 h (intro) vs 2 h (support page). Conflict, so rely on `expires_in`. **[Verified]** 04 §2, Open question 3. Refresh tokens rotate and expire after 3 months unused. **[Verified]** 04 §2; [bb-change-3052]. PKCE: **not found** in docs (open question). Bearer header only, `api.bitbucket.org` only, since 2026-05-04. **[Verified]** 04 §1; [bb-change-3052] | The consumer is created in a workspace by its admin; users then authorize it. Whether other workspaces can block third-party consumers was **not found** (open question). **[Assumption]** | 1. Create an OAuth consumer in one of the user's workspaces. 2. Set the callback URL and scopes `account`, `email`, `pullrequest` (+`repository`). 3. Put the key and secret in the env. **[Verified]** scope names 04 §4 | **Bitbucket default when internet-exposed or multi-user** |
| **Bitbucket API token** (Atlassian account, granular scopes) | **Partly** (same comment caveat: `read:pullrequest:bitbucket` "plus the ability to comment"). **[Verified]** 04 §4; [bb-intro] | Yes | Expiry is mandatory, max 1 year. Scopes cannot be edited after creation. **[Verified]** 04 §3 and fact-check #2; [bb-intro] (the support page [bb-api-tokens] does not state the 1-year cap). Basic auth (email + token); Bearer also accepted since 2026-08-18. **[Verified]** 04 §1; [bb-change-3387]. Requests go to `api.bitbucket.org` only: CHANGE-3052 says "All token based authenticated requests must be directed to https://api.bitbucket.org". **[Verified]** 04 §1; [bb-change-3052] | No approval. A token can be scoped to **one workspace**, which silently shrinks discovery. **[Verified]** 04 §1, §5 | Create a token with `read:user`, `read:workspace`, `read:repository`, `read:pullrequest` (all `:bitbucket`). Paste the token and the Atlassian email. **[Verified]** names 04 §4 | **Bitbucket default for single-user self-hosting** (simplest; no app registration) |
| **GitLab OAuth 2.0** (authorization code + PKCE) | Yes: `read_api` + `read_user`. Avoid `api`. **[Verified]** 05 §4; [gl-scopes], [gl-events] | Yes | Access token 7,200 s by default (admin-configurable since 19.1). Refresh rotates **both** tokens. **[Verified]** 05 §2; [gl-oauth2], [gl-oauth-provider]. Device grant GA in 17.9. **[Verified]** 05 §1 | Per-instance app (user-, group- or instance-owned). **[Verified]** 05 §2; [gl-oauth-provider]. Fine-grained OAuth is behind a flag and not production-ready. **[Verified]** 05 §2 | Register an app on the instance, scopes `read_api read_user`, redirect URI, put the ID and secret in the env, set `baseUrl` for self-managed | **GitLab default (P7)** |
| **GitLab PAT** (legacy or fine-grained) | Yes: `read_api` + `read_user`; fine-grained `Project/Commit/Merge Request/Event/User/Email/Group: Read`. **[Verified]** 05 §3-§4 | Yes | Default and max 365 days. **[Verified]** 05 §3; [gl-pat] | No approval, but group owners or admins can **disable** PATs or enforce fine-grained tokens. **[Verified]** 05 §3 | Create a PAT, paste it with the instance URL | **GitLab alternative** (self-managed or CLI) |

### 2.2 Defaults and rationale

| Provider | Default | Fallback | Why | Tag |
|---|---|---|---|---|
| GitHub | **Chosen by account shape** in the setup wizard. (a) "Quick start": fine-grained PAT, one per resource owner; no app registration, no env change, no restart. (b) "Several orgs": GitHub App with user access tokens, read-only Metadata, Contents, Pull requests, Email addresses; web flow with PKCE; no device flow in v1. | Classic PAT with a persistent write-scope warning. | Both (a) and (b) have the same read-only permission model (03 §1). (a) is the lighter path for a typical single-owner self-hoster, consistent with Bitbucket's "no app registration" default. (b) is the only read-only option that covers several orgs with one credential (03 §1). **Condition for (b)**: spike OQ-GH1 must confirm that `contributionsCollection`, including restricted counts, works under an App user token. If it fails, the App still serves repos, commits and PRs, and `contributionCalendar` is `unavailable{reason:'auth_type'}` unless the user also adds a PAT. First-run success no longer depends on OQ-GH1. | [Recommendation] (from 03 "Auth recommendation", adjusted in rev2) |
| Bitbucket | API token (single-user, default deployment) | OAuth consumer (needed when the instance serves several users, or the user prefers not to handle tokens) | App passwords are scheduled for removal on 2026-07-28 with no confirmed "removed" entry (04 OQ12; ODW never supports them) and OAuth 1 and implicit grant were removed 2026-03-14 (**[Verified]** 04 §1, §3; [bb-change-3222], [bb-change-2887]). API tokens need no app registration. | [Recommendation] |
| GitLab | OAuth + PKCE | PAT (`read_api`, `read_user`) | Both are read-only capable; OAuth refresh is handled by the same strategy as GitHub. | [Recommendation] |
| **Several accounts** (BRIEF §5.1) | Supported. Each account is its own `provider_account`; each credential is a `provider_connection` keyed by `(provider, instance_base_url, external_account_id, credential_scope_key)` (§4.2). Typical cases: personal + work GitHub accounts; several fine-grained PATs for one account (one per owner); a workspace-scoped Bitbucket token next to an unscoped one. | — | Identity aliases attach to the **developer**, not to a connection. Each connected account becomes a `provider_account` alias in state `suggested` until the user confirms it in `/identity` (§6.4). Overlapping connections are deduplicated through canonical repo, PR and review keys (§4.2), and rate budgets are shared per provider user (§5.4). | [Recommendation] |

Cross-cutting auth rules **[Recommendation]**:

- **One refresh at a time.**
  - Refresh is single-flight per connection inside the one server process: a `Map<connectionId, Promise>` in
    `RefreshCoordinator`. There is no DB lease, because v1 has exactly one process (ADR-001, ADR-008).
  - Reason: GitHub, Bitbucket and GitLab all rotate refresh tokens (**[Verified]** 03 §1, 04 §2, 05 §2), and a
    concurrent refresh can invalidate one of them (05 §2 [Inferred], adopted as design).
  - Refresh is **lazy**: before each request, refresh if `expires_at < now + 5 min`. There is no separate
    `token.refresh` job; scheduled syncs (§8.2 sync defaults) keep the 3-month (Bitbucket) and 6-month (GitHub) refresh
    windows alive (04 §2, 03 §1).
  - GitHub limits OAuth token requests to ≤ 2,000 per hour (**[Verified]** 03 §13; [rest-rl]); the governor keeps a
    per-app `oauth_token` bucket for refreshes (§5.4).
- **Store before use.** Persist the new token pair in one transaction before using the new access token.
- **Consent screen.** Before connecting, show what the provider token technically allows. For example, "Bitbucket
  tokens can comment on PRs; ODW never writes". Then state ODW's own guarantee: the HTTP client sends only requests
  that match the adapter's **route allow-list** (method + path template + query rules, ADR-016). Sync code may use only read
  routes (GET/HEAD, and POST for persisted GraphQL queries); OAuth token exchange and credential revocation are
  separate route categories that sync code cannot use.

**Rejected alternatives:**

- GitHub OAuth App with `repo`: write scope.
- Bitbucket repository, project or workspace access tokens: they carry no person identity (**[Verified]** 04 §1).
- GitLab project and group tokens: bot identity (**[Verified]** 05 §1).
- Forge apps: not self-hosted (04 §1).

---

## 3. Item 7: Provider capability matrix

Legend:

- **N** = Native: a direct field or endpoint.
- **C** = Calculated: derived client-side from native data, possibly at extra request cost.
- **U** = Unavailable: no documented way.
- **not researched** = no research file checked the cell (see the tag legend).

GitLab is a P7 target and is shown to prove the abstraction.

| Capability | GitHub (github.com) | Bitbucket Cloud | GitLab (.com / self-managed) |
|---|---|---|---|
| `repositories` | **N**: `GET /user/repos`; GraphQL `viewer.repositories` (`ownerAffiliations` defaults to OWNER, COLLABORATOR); App: `/user/installations/{id}/repositories`. **[Verified]** 03 §5, cap table; [rest-repos], [rest-installations] | **N**, but per workspace: `/user/workspaces` then `/repositories/{ws}`. Cross-workspace endpoints were removed 2026-04-14. No archived flag. **[Verified]** 04 §5; [bb-change-3022], [bb-change-2770] | **N**: `/projects?membership=true&last_activity_after=`, keyset pagination. `contributed_projects` covers the past year only. **[Verified]** 05 §5; [gl-projects] |
| `privateRepositories` | **N**, scoped by auth: App installations ∩ user access; a fine-grained PAT covers one owner. **[Verified]** 03 §6 | **N**: `is_private`, given the `repository` scope. A workspace-scoped API token shrinks reach. **[Verified]** 04 §5-§6 | **N** with `read_api`. **[Verified]** 05 §6 |
| `commits` | **N**: GraphQL `history(author:{id}, since, until, first ≤ 100)` per ref; REST `/commits?author&since&until`. Whether `since` filters on author or committer date is **not documented**. **[Verified]** 03 §7, OQ4; [rest-commits], [gqlschema] | **N**, with caveats: `/commits` walks **all refs**. No date filter; `q` is silently ignored. Order is topological. pagelen max 100. **[Verified]**, live observation, 04 §7 | **N**: `/repository/commits?all=true&since&until`. Date semantics unknown. Author email only, no user ID. **[Verified]** 05 §7; [gl-commits] |
| `commitStats` (additions, deletions, files) | **N**: GraphQL `additions`, `deletions`, `changedFilesIfAvailable`. REST needs one `/commits/{ref}` call per commit. **[Verified]** 03 §7 | **C, expensive**: `/diffstat/{sha}`, one request per commit. Not on the commit object. **[Verified]** 04 §7 and strategy section | **N**: `with_stats=true` on the list. **[Verified]** 05 §7 |
| `commitVerification` | **N**: GraphQL `signature`; REST `verification{verified, reason}`. **[Verified]** 03 §7 | **U**: no signature field in the commit schema. Research did not report one, so this is **[Assumption]** pending an explicit spec check (OQ-BB6). | **C, expensive**: `/commits/:sha/signature`, one request per commit, 404 if unsigned. **[Verified]** 05 §7 |
| `mergeCommitDetection` | **C**: `parents` count > 1. **[Verified]** fields 03 cap table | **C**: `parents[]` length > 1. **[Verified]** 04 §7 | **C**: `parent_ids` length > 1. **[Verified]** 05 §7 (field list); [gl-commits] |
| `branches` | **N**: `refs(refPrefix:"refs/heads/")`; REST `/branches`. **[Verified]** 03 §4, cap table | **N**: `GET /2.0/repositories/{workspace}/{repo_slug}/refs/branches`, "Returns a list of all open branches", BBQL `q`/`sort`; each item is a `ref` whose `target` is a commit (tip SHA). **[Verified]** [bb-spec] (rev2, checked 2026-12-05). `mainbranch` on repo and `/commits?include=&exclude=` **[Verified]** 04 strategy, [bb-spec]. Page size: confirm in P4 fixtures (OQ-BB5, narrowed) | **N**: `GET /projects/:id/repository/branches`, keyset `page_token` from the `Link` header, sorted by name; each item has `commit.id` (full tip SHA). **[Verified]** [gl-branches] (rev2, checked 2026-12-05). Default page size not stated (OQ-GL, narrowed) |
| `pullRequests` | **N**: `User.pullRequests(states, orderBy: IssueOrder{CREATED_AT\|UPDATED_AT\|COMMENTS})`. Signature **[Verified]** 03 §8; [gqlschema]. The schema says only "A list of pull requests associated with this user", so the *authored* meaning is **[Inferred]** (03 §8); ODW filters client-side on `author.id == viewer.id` (§8.4) and checks it in a P2 fixture (OQ-GH8) | **N**: sync source is the **per-repo** `/repositories/{ws}/{repo}/pullrequests`; its default is **OPEN only**, so pass states explicitly; pagelen max 50 (**[Verified]**, live observation, 04 §8). `/workspaces/{ws}/pullrequests/{user}` exists, but its pagelen is **[Unverified/Assumption]** (04 §8) and it is not used for sync | **N**: `/merge_requests?scope=created_by_me&created_after`. **[Verified]** 05 §8; [gl-mrs] |
| `prDraft` | **N**: `isDraft`. **[Verified]** 03 §8 | **N**: `draft`. **[Verified]** 04 §8 | **N**: `draft` (filter since 19.0). **[Verified]** 05 §8 |
| `prMergedAt` | **N**: `mergedAt`. **[Verified]** 03 §8 | **C**: no `merged_on`. Comes from the `/activity` entry with `update.state=MERGED`; fallback is the merge commit date. `updated_on` is unreliable. **[Verified]** 04 §8 | **N**: `merged_at`. **[Verified]** 05 §8 |
| `prStats` (additions, deletions, files, commits) | **N**: `additions`, `deletions`, `changedFiles`, `commits`. **[Verified]** 03 §8 | **C**: PR `/diffstat`, one request per PR; commit count from `/pullrequests/{id}/commits`. **[Verified]** 04 §8, cap table | **C/partial**: no REST line stats; GraphQL `diffStatsSummary`. `changes_count` is a string capped at "1000+". **[Verified]** 05 §8 |
| `reviews` (submitted review events with state) | **N**: `PullRequest.reviews` with states APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING. `pullRequestReviewContributions` returns only the **latest** review per PR. **[Verified]** 03 §9; [rest-reviews] | **C**: `participants` (role, approved, state, participated_on) via `fields=%2Bvalues.participants`, plus `/activity`. The request-changes activity key is **undocumented**. **[Verified]** 04 §9 | **C/partial**: REST reviewer state includes `unreviewed`/`reviewed`; the full REST set is undocumented (**[Unverified/Assumption]** 05 Q16, fact-check #12). GraphQL `MergeRequestReviewState` has 6 values including APPROVED, REQUESTED_CHANGES, REVIEWED (**[Verified]** 05 §9). MR-level `detailed_merge_status=requested_changes` (**[Verified]** 05 §9). Maps to domain `reviewed` / `approved` / `changes_requested` (§4.1) |
| `approvals` | **N**: reviews with state APPROVED. **[Verified]** 03 §9 | **N/C**: `participants[].approved` plus activity `approval` entries with a date. **[Verified]** 04 §9 | **N**: `approved_by[].approved_at` (Free tier, including CE per the doc example). **[Verified]** 05 §9; [gl-approvals] |
| `reviewComments` | **C**: `/pulls/{n}/comments` filtered by user. **[Verified]** 03 §9; [rest-pr-comments] | **C**: `/pullrequests/{id}/comments`. Whether filtering by `user.uuid` via BBQL works is unverified. **[Verified]** endpoint 04 §9 | **C**: Discussions API; review notes have `type: DiffNote`. **[Verified]** 05 §9; [gl-discussions] |
| `languages` | **N, bytes**: `/repos/{o}/{r}/languages` (Linguist). Current composition, refreshed after a push to the default branch. **[Verified]** 03 §10; [languages] | **N, label only**: a single, manually set `repository.language`, often empty. Byte breakdown: **U**. **[Verified]** 04 §10 | **N, percentage** (+ colour): `/projects/:id/languages`. **[Verified]** 05 §10. Whether it is current-only or default-branch-only: **[Inferred]**, 05 Q7 open |
| `contributionCalendar` | **N**, separate semantics: `contributionsCollection`. Counts only the default or gh-pages branch, linked emails, non-fork repos. Up to 24 h lag. `restrictedContributionsCount`. **[Verified]** 03 §11; [contrib-ref]. The 1-year span and the `maxRepositories` cap of 100: **[Verified], live observation, not in docs** (01 §4.2, 2026-12-05); 03 OQ2/OQ3 remain open; treated as observed, not contractual (C5) | **U**: calculated from commits only (not a native calendar). **[Verified]** 04 §11 | **N**, limited: the calendar covers 12 months. GraphQL `User.contributionCalendar` is an experiment (19.5). **[Verified]** 05 §11 |
| `events` | **N, lossy**: Events API, 300 events / 30 days. **[Verified]** 03 §11; [rest-events] | **U**: no user event feed. **[Verified]** 04 §11 | **N**: `/events` (needs `read_user`), kept 3 years. The doc's statement that MR events are not returned is a contradiction (05 Q1). **[Verified]** 05 §11; [gl-events] |

### 3.1 Matrix-level decisions

- **Line stats.** `commitStats` on Bitbucket is `expensive`: about 1,200 extra requests for 1,200 own commits, against a
  1,000 per hour budget (04 budget sketch, [Inferred] there).
  - Default: **off**.
  - Per-connection toggle, with a cost preview of roughly `ownCommits / 800` hours.
  - Results are cached forever per SHA, because a commit's diff is immutable.

  **[Recommendation]**
- **Calendar.** GitHub's `contributionCalendar` is shown as a separate "GitHub contributions" metric with its own
  caveat text. It is never added to commit totals (01 §0.3; BRIEF §5.1). **[Recommendation]**
- **Events.** Not used in v1 on any provider, neither as a history source nor as an activity-day supplement
  (C3 now says the same). Active days come from the derived `ActivityEvent` stream (§4.1), which is built from
  commits, PRs and reviews only. **[Recommendation]**
- **BRIEF capability names.** BRIEF `fileStatistics` maps to two keys here: `commitStats` (per commit) and
  `prStats` (per PR). Review comments map to `reviewComments`; PR commits map to `prStats.commits` plus the optional
  `listPullRequestCommits` stream. **[Recommendation]**
- **Conflicts** between research files are collected in §14.

---
## 4. Item 8: Normalized domain model

Design goals:

- Preserve every source record. One canonical identity per SHA. (BRIEF §6, §8.)
- Provider IDs are never assumed to be globally unique.
- Unavailable is not zero.

DevLake's SHA-only `commits` table loses provenance (02 §4.3), so we use observations plus canonical rows.
**[Recommendation]**

### 4.1 Core types (TypeScript, `@odw/domain`)

Rev2 changes (review issues 8, 11, 56, 63, 65, 84, 90): capability types now live in `@odw/domain`, so the
`domain → provider-sdk` type cycle is gone (R1 holds with no exception); the provider-defined unions are open; `Owner`,
`ActivityEvent`, `ReviewComment`, canonical repository and PR rows were added; `SensitiveText` lost its HMAC mode.
**[Recommendation]**

```ts
// ---------- primitives ----------
export type ProviderId = 'github' | 'bitbucket' | 'gitlab' | (string & {});   // open set, registry-validated
export type ConnectionId = string & { readonly __brand: 'ConnectionId' };      // ULID, local
export type DeveloperId = string & { readonly __brand: 'DeveloperId' };
export type Sha = string & { readonly __brand: 'Sha' };                        // full 40 (SHA-1) or 64 (SHA-256) hex, lowercase; never abbreviated
export type InstantUtc = string & { readonly __brand: 'InstantUtc' };          // ISO-8601 with Z
export type CivilDate = string & { readonly __brand: 'CivilDate' };            // YYYY-MM-DD in the developer timezone

/** Three-state availability; `zero` is just an available value of 0. */
export type Availability<T> =
  | { status: 'available'; value: T }
  | { status: 'unavailable'; reason: UnavailableReason; detail?: string }
  | { status: 'not_collected'; reason?: 'disabled_by_user' | 'not_synced_yet' | 'expensive_opt_in' | 'out_of_range' };

/** Open union: providers may add reasons; analytics only branches on the known ones and renders others generically. */
export type UnavailableReason =
  | 'provider_does_not_support'     // e.g. Bitbucket language bytes
  | 'instance_version_too_old'      // self-managed capability probe
  | 'insufficient_permission'       // scope/permission missing
  | 'auth_type_limitation'          // e.g. calendar under App token if OQ-GH1 fails
  | 'access_lost'                   // repo deleted / access revoked after collection
  | 'retention_expired'             // e.g. GitLab events > 3 years
  | 'identity_unresolved'           // data exists, but no confirmed alias links it to the developer (issue 58)
  | 'provider_error'                // persistent failure, see SyncIssue
  | (string & {});

// ---------- capabilities (moved here from provider-sdk in rev2; provider-sdk re-exports them) ----------
export type CapabilityKey =
  | 'repositories' | 'branches' | 'commits' | 'commitStats' | 'prStats' | 'pullRequests' | 'reviews'
  | 'reviewComments' | 'languages' | 'contributionCalendar' | 'commitVerification' | (string & {});
export interface CapabilityState {
  support: 'native' | 'computed' | 'partial' | 'unavailable';
  reason?: UnavailableReason;
  costHint?: 'cheap' | 'per_item' | 'expensive';
  display: { label: string; caveat?: string };          // shown by the UI; no provider literal in web code (issue 97)
}
export interface ResolvedCapabilities {
  manifestVersion: string;
  resolvedAt: InstantUtc;
  states: Record<CapabilityKey, CapabilityState>;
  semantics: {
    commitDateKind: DateKind;                            // Bitbucket 'unknown' (04 OQ1)
    commitWalk: 'graph_closure' | 'filtered_by_author';  // §8.4
    prListing: 'viewer_authored' | 'per_repo';           // §5.2a
    languageMeasure: LanguageMeasurementKind;
    calendarLabel?: string; calendarCaveat?: string;     // e.g. GitHub "Contribution calendar (GitHub rules)"
    dateCaveat?: string;
  };
}

/** Per-field: Azure DevOps-style providers report file counts but not lines (§5.6 stress test). */
export interface DiffStats { additions: Availability<number>; deletions: Availability<number>; changedFiles: Availability<number> }

/** Aggregates computed over partially-available inputs. */
export interface Measured<T> { value: T; coverage: { available: number; total: number } } // coverage<1 => UI shows "≥" / note

// ---------- provenance ----------
export interface SourceRecord {
  provider: ProviderId;
  connectionId: ConnectionId;
  instanceBaseUrl: string;                // github.com vs GHES vs gitlab self-managed
  externalId: string;                     // provider's id for this object (node id, uuid, iid...)
  endpoint: string;                       // logical endpoint key, e.g. 'gql:Repository.history', no tokens/query secrets
  apiVersion?: string;                    // e.g. GitHub X-GitHub-Api-Version, GitLab instance version
  fetchedAt: InstantUtc;
  syncRunId: string;
  contractVersion: string;                // provider contract semver that produced the mapping
  mapperVersion: number;                  // bump => re-fetch of the affected stream (raw cache removed in rev2, issue 88)
}

// ---------- identity ----------
export interface DeveloperIdentity {      // "me" (single-user v1); every owned row carries developer_id (issue 24)
  id: DeveloperId;
  displayName: string;
  timezone: string;                       // IANA, used for all calendar bucketing
  weekStartsOn: 0 | 1;
  weekendDays: number[];                  // default [6, 0]; configurable (issue 74)
}

export type IdentityAlias =
  | { kind: 'provider_account'; provider: ProviderId; instanceBaseUrl: string; externalUserId: string; username?: string }
  | { kind: 'email'; email: string /* lowercased, trimmed */ }
  | { kind: 'git_name'; name: string };   // never used for matching by default (weak); kept for display / manual opt-in

export interface IdentityAliasLink {
  developerId: DeveloperId;
  alias: IdentityAlias;
  status: 'confirmed' | 'suggested' | 'rejected';     // only 'confirmed' counts
  source: 'connected_account' | 'provider_email_api' | 'manual' | 'observed_in_commits';
  confirmedAt?: InstantUtc;
}
// Rev2: only `connected_account` aliases start confirmed. Provider-verified emails start `suggested` and are confirmed
// in a first-run review with a "confirm all" button (issue 23; §14 C14).

/** Raw person reference as seen in one source record (never merged automatically). */
export interface ContributorRef {
  provider: ProviderId;
  instanceBaseUrl: string;
  externalUserId?: string;                // GitHub user node id / Bitbucket account_id / GitLab user id
  username?: string;
  displayName?: string;
  email?: string;                         // from git metadata; may be noreply
  rawAuthor?: string;                     // Bitbucket author.raw "Name <email>"
  isBot?: boolean;                        // Bitbucket app_user, GitHub [bot] suffix, GitLab bot users
}

// ---------- connections, owners & repos ----------
export interface ProviderConnection {
  id: ConnectionId;
  developerId: DeveloperId;
  provider: ProviderId;
  instanceBaseUrl: string;
  authKind: 'oauth' | 'token' | (string & {});        // open (issue 8)
  authMethodId: string;                               // manifest-defined, e.g. 'github_app', 'fine_grained_pat', 'bb_api_token'
  credentialScopeKey: string;                         // distinguishes two tokens of one account (issue 1), e.g. PAT resource owner
  externalAccountId: string;
  username: string;
  displayName?: string;
  connectedAt: InstantUtc;
  lastSyncAt?: InstantUtc;
  status: 'active' | 'needs_reauth' | 'pending_approval' | 'rate_limited' | 'error' | 'disabled';
  capabilities: ResolvedCapabilities;     // resolved at connect time + refreshed on version change (§5.2)
}

/** Namespace that owns repositories: GitHub user/org, Bitbucket workspace, GitLab group/user namespace (issue 11). */
export interface Owner {
  id: string;
  connectionId: ConnectionId;
  externalOwnerId: string;
  kind: 'user' | 'organization' | 'workspace' | 'group' | (string & {});
  login: string;
  displayName?: string;
}

export interface Repository {             // one per (connection, external repo); several may share a canonical repo
  id: string;                             // local ULID
  connectionId: ConnectionId;
  canonicalRepositoryId: string;          // (provider, instanceBaseUrl, externalRepositoryId), shared across connections (issue 2)
  ownerId: string;
  provider: ProviderId;
  externalRepositoryId: string;           // GitHub node id, Bitbucket uuid, GitLab project id
  name: string; fullName: string;
  description: Availability<string>;      // subject to privacy settings
  visibility: 'public' | 'private' | 'internal';
  defaultBranch?: string;
  createdAt?: InstantUtc; updatedAt?: InstantUtc; pushedAt?: InstantUtc;
  webUrl: string;
  isFork: Availability<boolean>;
  isArchived: Availability<boolean>;      // Bitbucket: unavailable (no archived flag, 04 §5)
  accessState: 'accessible' | 'lost' | 'deleted';  // keep history, mark (03 §15 "snapshot reports")
  source: SourceRecord;
}

export interface RepositoryGroup {        // user-defined, e.g. mirrors, renames or a product spanning repos
  id: string;
  name: string;
  kind: 'mirror_set' | 'lineage' | 'custom';  // 'lineage' = rename/transfer chain (issue 69)
  members: string[];                      // canonical repository ids
  confirmedByUser: true;                  // groups are never auto-created; suggestions are separate
}

// ---------- commits ----------
export type DateKind = 'author' | 'committer' | 'unknown';

export interface CommitObservation {      // one per (connection, repository, sha)
  connectionId: ConnectionId;
  repositoryId: string;
  sha: Sha;
  author: ContributorRef;
  committer?: ContributorRef;             // Bitbucket: absent in practice (04 §7)
  coAuthors: Availability<ContributorRef[]>;  // parsed from trailers; stored even when message text is not (issue 90)
  authorDate: Availability<InstantUtc>;
  authorDateRaw?: string;                 // verbatim provider string (offset kept) for re-bucketing (issue 63)
  authorTzOffsetMinutes: Availability<number>; // only if the raw string carries an offset
  committerDate: Availability<InstantUtc>;
  providerDate: InstantUtc;               // whatever the provider returned as "the" date
  providerDateKind: DateKind;             // Bitbucket 'unknown' (04 OQ1)
  parentShas: Sha[];
  message: SensitiveText;                 // default not_collected (§7.4)
  messageLength: number;                  // always stored; feeds message stats (issue 7)
  conventionalType?: string;              // 'feat' | 'fix' | ...; parsed at ingest, text then discarded
  stats: DiffStats;
  verification: Availability<{ verified: boolean; reason?: string }>;
  source: SourceRecord;
}

export interface CanonicalCommit {        // one per sha, derived (rebuildable) from observations
  sha: Sha;
  isMerge: boolean;                       // max(parentShas.length) > 1 over all observations (issue 65)
  activityAt: InstantUtc;                 // chosen date, see §6.1
  activityAtKind: DateKind;
  observationCount: number;
  providers: ProviderId[];
  stats: DiffStats;                       // deterministic pick, §6.3 (issue 19)
  statsConflict: boolean;                 // observations disagreed on available stats
}
// "Authored by me" lives in table `commit_attribution (developer_id, sha, attribution_path)`, recomputed from confirmed
// aliases; attributionPath = 'provider_account' | 'email' | 'manual' (issues 24, 57).

/** Rev2: no HMAC mode (issue 90). Length, conventional type and co-authors have their own fields. */
export type SensitiveText =
  | { mode: 'stored'; text: string }
  | { mode: 'not_collected' };

// ---------- PRs, reviews, review comments ----------
export interface PullRequest {            // one per (connection, repo, number); canonical PR dedups across connections
  id: string;
  canonicalPullRequestId: string;         // (provider, instanceBaseUrl, externalRepositoryId, number) (issue 56)
  connectionId: ConnectionId; repositoryId: string; provider: ProviderId;
  externalPullRequestId: string; number: number;
  author: ContributorRef;
  title: SensitiveText;
  state: 'open' | 'merged' | 'closed';    // normalized (DevLake Status); mapping table in §6.2
  originalState: string;                  // verbatim provider value (DevLake OriginalStatus, 02 §4.3)
  isDraft: Availability<boolean>;
  createdAt: InstantUtc; updatedAt?: InstantUtc;
  mergedAt: Availability<InstantUtc | null>;   // null = not merged; unavailable = merged, date unknown (issue 73)
  mergedAtMethod?: 'native' | 'activity_log' | 'merge_commit_date';
  closedAt: Availability<InstantUtc | null>;
  commitCount: Availability<number>;
  stats: DiffStats;
  source: SourceRecord;
}

export interface Review {
  id: string;                             // native id, or derived key (see §4.3)
  idKind: 'native' | 'derived';
  pullRequestId: string;
  canonicalPullRequestId: string;
  reviewer: ContributorRef;
  state: 'approved' | 'changes_requested' | 'commented' | 'reviewed' | 'dismissed'; // 'reviewed' = GitLab (issue 35)
  eventDate: Availability<InstantUtc>;    // immutable event time only; never Bitbucket participated_on of a non-approver (issue 59)
  multiplicity: number;                   // identical derived keys collapse with a count (issue 60)
  source: SourceRecord;
}

/** Inline/diff comments as a count source only; the body is never stored (issue 10). */
export interface ReviewComment {
  id: string; idKind: 'native' | 'derived';
  pullRequestId: string; canonicalPullRequestId: string;
  author: ContributorRef;
  createdAt: InstantUtc;
  kind: 'inline' | 'general';
  source: SourceRecord;
}

/** Derived, rebuildable stream used for active days, streaks and heatmaps (issue 11). */
export interface ActivityEvent {
  developerId: DeveloperId;
  kind: 'commit' | 'pr_opened' | 'pr_merged' | 'review' | 'review_comment';
  ref: string;                            // sha or canonical id
  at: InstantUtc;
  localDate: CivilDate;                   // bucketed in DeveloperIdentity.timezone at build time
  canonicalRepositoryId: string;
}

// ---------- languages ----------
export type LanguageMeasurementKind = 'bytes' | 'percentage' | 'label';
export interface LanguageStat {           // dated snapshot (issue 21)
  repositoryId: string;
  language: string;                       // provider's name; normalization table maps aliases (e.g. 'TSX')
  kind: LanguageMeasurementKind;
  value: number;                          // bytes | 0..100 | 1 for label
  asOfDate: CivilDate;                    // capture date; trends only across ODW-captured snapshots
  source: SourceRecord;
}
// An available-but-empty language map ({}) means "no detected languages", not unavailable (issue 83).

// ---------- GitHub-style calendar (separate metric) ----------
export interface ContributionDay { connectionId: ConnectionId; date: string /* YYYY-MM-DD, provider-bucketed */; count: number; source: SourceRecord }

// ---------- sync ----------
export interface SyncCheckpoint {
  connectionId: ConnectionId;
  repositoryId: string | null;            // null for connection-level streams (PR search, calendar)
  stream: string;                         // open: 'repo_meta' | 'languages' | `commits:${ref}` | 'prs' | 'reviews' | ... (issue 8)
  cursor?: string;                        // opaque provider cursor for an in-flight walk (resume)
  queryHash: string;                      // hash of the query that produced `cursor`, walk tip SHA included (rev4); mismatch => discard cursor (issue 82)
  authorFilterHash?: string;              // only in filtered mode (§8.4); alias change => targeted re-walk from rangeStart − 30 d
  highWatermark?: InstantUtc;             // = walkStartedAt of the last complete walk (issue 64)
  maxObservedDate?: InstantUtc;           // diagnostic only; future dates raise SyncIssue('future_dated_commit')
  lastTipSha?: Sha;                       // branch tip at last complete walk; skip needs a closed tip row (filtered mode: tip equality; §8.4)
  rangeStart: InstantUtc;                 // collected range for this stream
  lastCompletedAt?: InstantUtc;
  lastReconciledAt?: InstantUtc;
  status: 'idle' | 'in_progress' | 'partial' | 'failed';
}
```

### 4.2 Relational schema sketch (SQLite, Drizzle)

Keys make every sync write an **idempotent upsert**:

- `INSERT … ON CONFLICT (natural key) DO UPDATE`.
- Surrogate IDs are local ULIDs.
- Observation keys include `connection_id`, because provider IDs are not globally unique (BRIEF §6; DevLake keys
  include the connection, 02 §4.2).
- Canonical keys use `(provider, instance_base_url, external id)`, so two connections that see the same repo or PR
  produce one canonical row (issues 2, 56).
- Every user-owned row reaches `developer_id` through its connection; `provider_connection.developer_id` is a FK
  (issue 24).

Postgres was dropped from v1 (issue 99), so the types are plain SQLite affinities. **[Recommendation]**

| Table | Primary key | Unique (idempotency) key | Notable columns |
|---|---|---|---|
| `developer` | `id` | — | `display_name`, `timezone`, `week_starts_on`, `weekend_days_json` |
| `identity_alias` | `id` | `(developer_id, kind, provider, instance_base_url, external_user_id)` for accounts; `(developer_id, kind, email_norm)` for emails | `status` (confirmed/suggested/rejected), `source` |
| `provider_account` | `id` | `(provider, instance_base_url, external_account_id)` | `developer_id` FK, `username` |
| `provider_connection` | `id` | `(provider, instance_base_url, external_account_id, credential_scope_key)` | `developer_id` FK, `provider_account_id` FK, `auth_kind`, `auth_method_id`, `status`, `capabilities_json`, `capabilities_resolved_at`, `instance_version` |
| `provider_credential` | `(connection_id, field)` | same | `ciphertext` (`v1.<keyId>.<iv>.<ct>.<tag>`), `expires_at`, `refresh_expires_at`; fields per §7.2 inventory |
| `owner` | `id` | `(connection_id, external_owner_id)` | `kind`, `login` |
| `canonical_repository` | `id` | **`(provider, instance_base_url, external_repository_id)`** | `full_name`, `visibility`, `is_fork(_status)`, `is_archived(_status)` (monotonic merge, §6.3) |
| `repository` | `id` | `(connection_id, external_repository_id)` | `canonical_repository_id` FK, `owner_id` FK, `default_branch`, `access_state`, `excluded_by_user` |
| `repository_group` / `repository_group_member` | `id` / `(group_id, canonical_repository_id)` | a repository is in at most one `mirror_set` and one `lineage` group (partial unique indexes) | `kind` |
| `commit_observation` | `id` | **`(connection_id, repository_id, sha)`** | `author_*`, `author_date`, `author_date_raw`, `author_tz_offset_min`, `committer_date`, `provider_date`, `provider_date_kind`, `parent_shas_json`, `message_mode`, `message_text`, `message_len`, `conventional_type`, `co_authors_json`, `lines_status` + `additions`, `deletions`; `files_status` + `changed_files`, `verification_status`, `verified`, `source_json` |
| `repo_seen_sha` | `(repository_id, sha)` | same | Minimal row for every walked SHA, including other authors' commits (`parents_json`, `author_user_id`, `author_email_norm`, `author_date`, `committer_date`). Walk state `closed`, `old_run`, `is_boundary`: set only by a walk's completion transaction; `closed` is also cleared by a range change and, on rows with `committer_date ≥ sweepStart`, when the full re-walk sweep starts; never written by page upserts (rev4, §8.4 step 3). Reachability `reachable`, `on_default_branch` (local traversal after a complete run) and `seen_run_id` (filtered mode only). Frontier-closure stop set (§8.4). Rev3 removed rev2's `commit_branch_seen` table: reachability is computed from `parents_json` (§8.4 step 5; issue 51) |
| `canonical_commit` | **`sha`** | `sha` | Derived cache: `is_merge`, `activity_at`, `activity_at_kind`, `stats_*`, `stats_conflict`. **Rebuildable** from observations |
| `commit_attribution` | `(developer_id, sha)` | same | `attribution_path`; recomputed when aliases change (issues 24, 57) |
| `canonical_pull_request` | `id` | **`(provider, instance_base_url, external_repository_id, number)`** | merged facts: `state`, `merged_at(_status)`, `created_at` |
| `pull_request` | `id` | **`(connection_id, repository_id, number)`** | `canonical_pull_request_id` FK, `state`, `original_state`, `draft_status`, `merged_at_status`, `merged_at`, `merged_at_method`, `title_mode`… |
| `review` | `id` | **`(canonical_pull_request_id, review_key)`** | `id_kind`, `state`, `event_date(_status)`, `multiplicity`, `reviewer_*`, `connection_id` (provenance) |
| `review_comment` | `id` | `(canonical_pull_request_id, comment_key)` | `author_*`, `created_at`, `kind`; no body column |
| `pr_commit` | `(pull_request_id, sha)` | same | Commit to PR link where available |
| `language_stat` | `id` | **`(repository_id, language, kind, as_of_date)`** | `value`; retention: latest + one per month (issue 21) |
| `contribution_day` | `(connection_id, date)` | same | `count`, `fetched_at` |
| `sync_job` | `id` | `(dedupe_key)` partial unique where `state IN ('queued','running')` | `type`, `state`, `attempt`, `run_after`, `payload_json`, `last_error_json`; no lease columns (one process, boot requeue, §8.2) |
| `sync_run` | `id` | — | `connection_id`, `trigger` (manual/scheduled/initial), `started_at`, `finished_at`, `outcome` (ok/partial/failed/cancelled) |
| `sync_checkpoint` | `(connection_id, repository_id, stream)` | same | Fields of `SyncCheckpoint`, incl. `query_hash`, `author_filter_hash` |
| `sync_issue` | `id` | `(connection_id, repository_id, stream, code)` | User-visible problems (lost access, expensive skipped, `heuristic_stop`, `future_dated_commit`, `missing_parent`, `walk_not_converging`, `immutable_field_changed`, `pat_pending_approval`…) |
| `report_snapshot` | `id` | — | Frozen report JSON, so a Wrapped survives later access loss (03 §15) |
| `settings` | `key` | `key` | Privacy toggles, scope defaults |

`raw_cache` was removed from v1 (issue 88): it would hold message text and file paths outside the privacy toggles, and
a mapper fix can re-fetch instead. **[Recommendation]**

**Where the three-state `Availability` lives in SQL.** A nullable column alone cannot separate `unavailable` from
`not_collected` from `null`. So every optional facet gets a companion column, `<facet>_status TEXT CHECK (status IN
('available','unavailable','not_collected'))`, plus `<facet>_reason`. Value columns may be NULL only when the status is
not `available`. A `CHECK` constraint enforces this. Connection-level capability state (`capabilities_json`) is the
default: an observation-level status overrides it only for exceptions, such as the diffstat opt-in on some commits.
**[Recommendation]**

### 4.3 Deterministic review keys

| Provider | `review_key` | Why |
|---|---|---|
| GitHub | Review node ID (`idKind:'native'`) | Native ID (03 §9) |
| Bitbucket | `sha256(provider ‖ canonicalPrId ‖ reviewer.account_id ‖ kind ‖ eventDate)`, truncated to 32 hex characters (`idKind:'derived'`); `eventDate` = activity `approval.date` (or the changes-requested activity date). Identical keys collapse into one row with `multiplicity` += 1; no ordinal (issue 60). **[Recommendation]** | Participants and activity have no review ID (04 §9). Activity entries are preferred so that repeated approve/unapprove events survive |
| GitLab | `sha256(provider ‖ canonicalPrId ‖ approver.id ‖ 'approved' ‖ approved_at)` for approvals; native note IDs for DiffNote comments | `approved_by[]` has no ID (05 §9) |

Rules (issues 59, 60, 62):

- **Event dates.** Only immutable event dates assign a review to a year. Bitbucket `participated_on` is "the time of
  their approval" for approvers, but for other participants it is "the time they last commented, or null" **[Verified]**
  [bb-spec] (rev2). So a non-approver's `participated_on` is never an event date. An approval that has no activity
  entry goes into an "approved, date unknown" bucket, shown as a count without a year. **[Recommendation]**
- **Reconcile.** Every activity fetch of a PR replaces **all** derived reviews of that canonical PR in one transaction
  (delete-then-insert scoped to `(canonical_pull_request_id, id_kind='derived')`). The key no longer depends on a
  timestamp the provider may correct, except the event date itself. **[Recommendation]**

### 4.4 ER diagram

```mermaid
erDiagram
  DEVELOPER ||--o{ IDENTITY_ALIAS : "has"
  DEVELOPER ||--o{ PROVIDER_ACCOUNT : "owns"
  PROVIDER_ACCOUNT ||--o{ PROVIDER_CONNECTION : "authorized by"
  PROVIDER_CONNECTION ||--o{ PROVIDER_CREDENTIAL : "secured by"
  PROVIDER_CONNECTION ||--o{ OWNER : "sees"
  OWNER ||--o{ REPOSITORY : "owns"
  PROVIDER_CONNECTION ||--o{ REPOSITORY : "discovers"
  CANONICAL_REPOSITORY ||--|{ REPOSITORY : "same repo"
  PROVIDER_CONNECTION ||--o{ SYNC_RUN : "runs"
  PROVIDER_CONNECTION ||--o{ CONTRIBUTION_DAY : "github calendar"
  REPOSITORY ||--o{ COMMIT_OBSERVATION : "observed in"
  REPOSITORY ||--o{ REPO_SEEN_SHA : "walked"
  REPOSITORY ||--o{ PULL_REQUEST : "has"
  REPOSITORY ||--o{ LANGUAGE_STAT : "snapshots"
  REPOSITORY ||--o{ SYNC_CHECKPOINT : "progress"
  REPOSITORY_GROUP ||--o{ REPOSITORY_GROUP_MEMBER : "contains"
  CANONICAL_REPOSITORY ||--o{ REPOSITORY_GROUP_MEMBER : "member of"
  CANONICAL_COMMIT ||--|{ COMMIT_OBSERVATION : "same sha"
  CANONICAL_COMMIT ||--o{ COMMIT_ATTRIBUTION : "attributed"
  DEVELOPER ||--o{ COMMIT_ATTRIBUTION : "authored"
  CANONICAL_PULL_REQUEST ||--|{ PULL_REQUEST : "same PR"
  CANONICAL_PULL_REQUEST ||--o{ REVIEW : "receives"
  CANONICAL_PULL_REQUEST ||--o{ REVIEW_COMMENT : "receives"
  PULL_REQUEST ||--o{ PR_COMMIT : "contains"
  CANONICAL_COMMIT ||--o{ PR_COMMIT : "linked"
  SYNC_RUN ||--o{ SYNC_JOB : "schedules"
  SYNC_RUN ||--o{ SYNC_ISSUE : "reports"

  DEVELOPER { string id PK string timezone }
  IDENTITY_ALIAS { string id PK string kind string status }
  PROVIDER_ACCOUNT { string id PK string provider string external_account_id }
  PROVIDER_CONNECTION { string id PK string developer_id FK string credential_scope_key }
  PROVIDER_CREDENTIAL { string connection_id PK string field string ciphertext }
  OWNER { string id PK string kind string login }
  CANONICAL_REPOSITORY { string id PK string provider string external_repository_id }
  REPOSITORY { string id PK string connection_id FK string canonical_repository_id FK }
  REPOSITORY_GROUP { string id PK string kind }
  REPOSITORY_GROUP_MEMBER { string group_id FK string canonical_repository_id FK }
  CANONICAL_COMMIT { string sha PK boolean is_merge string activity_at }
  COMMIT_OBSERVATION { string id PK string repository_id FK string sha FK }
  COMMIT_ATTRIBUTION { string developer_id FK string sha FK string attribution_path }
  REPO_SEEN_SHA { string repository_id FK string sha string committer_date boolean closed int old_run boolean is_boundary boolean reachable boolean on_default_branch }
  CANONICAL_PULL_REQUEST { string id PK int number string state }
  PULL_REQUEST { string id PK string canonical_pull_request_id FK }
  REVIEW { string id PK string canonical_pull_request_id FK string review_key string state }
  REVIEW_COMMENT { string id PK string canonical_pull_request_id FK string kind }
  PR_COMMIT { string pull_request_id FK string sha FK }
  LANGUAGE_STAT { string id PK string repository_id FK string as_of_date }
  CONTRIBUTION_DAY { string connection_id FK string date int count }
  SYNC_RUN { string id PK string outcome }
  SYNC_JOB { string id PK string type string state }
  SYNC_CHECKPOINT { string connection_id FK string stream string query_hash }
  SYNC_ISSUE { string id PK string code }
```

**Rejected alternatives:**

| Alternative | Reason |
|---|---|
| A global `commits` table keyed by SHA only (DevLake) | The last writer wins and per-provider provenance is lost (02 §4.3) |
| A per-provider commit table with no canonical table | Cross-provider dedup would happen at query time everywhere, which is error-prone |
| An EAV "metrics" table | Loses typing and makes `Availability` hard to enforce |
| Event sourcing | Disproportionate for a single-user tool |

---
## 5. Item 9: Provider abstraction

### 5.1 Design options considered

| Option | Description | Verdict |
|---|---|---|
| A. Thin "fetch everything" interface: `getCommits()`, `getPRs()`, each returning arrays | Simple, but unbounded memory. No resume, no capability semantics, and adapters drift into analytics decisions. | Rejected |
| B. **Stream contract:** typed `AsyncIterable<Page<T>>` per resource, with an opaque resumable cursor, a capability manifest with reasons, and an error taxonomy. Shared infrastructure (HTTP, governor, auth refresh) is injected. | Adapters stay small. Sync owns orchestration. Analytics never sees a provider. | **Chosen [Recommendation]** |
| C. Plugin runtime: dynamic `import()` of third-party npm packages at startup | Supply-chain risk in a process that holds tokens. Versioning is hard. | Rejected for v1. Adapters are first-party workspace packages registered at build time. Out-of-tree plugins are possible later behind the same contract. |
| D. Generic "REST mapping DSL" (Airbyte/Singer-style) | Bitbucket's topological order and missing date filter, GitHub's GraphQL `200 + errors`, and GitLab's tier probes all need code. | Rejected |

### 5.2 Contract (TypeScript, `@odw/provider-sdk`)

Rev2 (issues 9, 10, 17, 26, 84, 97): capability types are imported from `@odw/domain` and re-exported; the manifest
carries API versions, branding, an allowed-route list and display strings; `validateConnection`, `revoke`,
`listReviewComments` and `listPullRequestCommits` were added; DTOs are specified in §5.2a. **[Recommendation]**

```ts
import type { CapabilityKey, CapabilityState, ResolvedCapabilities, ProviderId, InstantUtc, Sha,
  Availability, UnavailableReason } from '@odw/domain';
export type { CapabilityKey, CapabilityState, ResolvedCapabilities } from '@odw/domain';

export const PROVIDER_CONTRACT_VERSION = '1.0.0';    // semver; a major bump = breaking for adapters

// ---------- manifest & registry ----------
export interface ProviderManifest {
  id: ProviderId;                          // 'github'
  displayName: string;                     // 'GitHub'
  contractVersion: string;                 // range the adapter implements, e.g. '^1.0.0'
  adapterVersion: string;                  // package version, independent semver (goes into SourceRecord)
  instanceKinds: Array<'cloud' | 'self_managed'>;
  defaultBaseUrl?: string;                 // 'https://api.github.com'
  apiVersions: { pinned: string; header?: { name: string; value: string } };  // e.g. X-GitHub-Api-Version
  branding: { iconSvg: string; color: string; docsUrl: string };              // web never hard-codes providers
  authMethods: AuthMethodDescriptor[];     // ordered by preference
  staticCapabilities: Record<CapabilityKey, CapabilityState>;  // best case; resolved per connection
  allowedRoutes: AllowedRoute[];           // §7.7: everything else is refused by HttpClient
  rateBuckets: RateBucketSeed[];           // §5.4
  stability: Record<string, 'stable' | 'experiment'>;  // per data source (05 §18.11)
}

// Query rules (rev3, issue 86): parameter name -> value regex. Names are default-deny: a route without `query`
// accepts no query string. The same check runs on provider-supplied `next` / `Link` pagination URLs.
// Rev4: patterns are full-match (`^(?:pattern)$`). A repeated name is rejected unless its rule sets `repeatable`
// (Bitbucket `state=`, §8.4); every value must then match.
export type QueryRules = Record<string, { pattern: string; required?: boolean; repeatable?: boolean }>;

export type AllowedRoute =
  | { category: 'read'; method: 'GET' | 'HEAD'; pathPattern: string; query?: QueryRules }       // sync code
  | { category: 'graphql_read'; method: 'POST'; pathPattern: string; persistedQueryIds: string[] } // no query string
  | { category: 'token'; method: 'POST'; pathPattern: string; query?: QueryRules }               // auth module only
  | { category: 'revoke'; method: 'DELETE' | 'POST'; pathPattern: string; query?: QueryRules }; // disconnect only

export interface ProviderRegistry {
  register(factory: ProviderFactory): void;          // throws if contract range is incompatible
  get(id: ProviderId): ProviderFactory;
  list(): ProviderManifest[];
}
export interface ProviderFactory { manifest: ProviderManifest; create(deps: ProviderDeps, conn: ConnectionConfig): ProviderAdapter }

// ---------- auth ----------
export type AuthMethodDescriptor =
  | { id: string; kind: 'oauth'; pkce: 'required' | 'supported' | 'unsupported' | 'unknown';
      needsClientSecret: boolean; scopes: string[]; refresh: 'rotating' | 'static' | 'none' }
  | { id: string; kind: 'token'; tokenLabel: string; extraFields?: Array<'email' | 'username'>;
      expiry: 'mandatory' | 'optional' | 'none'; requiredScopes: string[]; forbiddenScopes?: string[]; createUrl: string };

export interface AuthStrategy {
  beginAuthorization?(p: { redirectUri: string; state: string; codeChallenge?: string }): URL;
  completeAuthorization?(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet>;
  /** Token kinds: validate the pasted token, return identity, scopes and the credential scope key. */
  validate(creds: Credentials, signal: AbortSignal): Promise<{ account: ProviderAccount; credentialScopeKey: string;
    scopes?: string[]; expiresAt?: InstantUtc }>;
  /** Refresh if the provider supports it; only called by the connections module (single-flight). */
  refresh?(t: TokenSet, signal: AbortSignal): Promise<TokenSet>;
  /** Best-effort provider-side revocation on disconnect; uses 'revoke' routes only (issue 87). */
  revoke?(creds: Credentials, signal: AbortSignal): Promise<'revoked' | 'not_supported' | 'failed'>;
  authorize(req: HttpRequest, creds: Credentials): HttpRequest;   // produces headers; never logs
}

// ---------- adapter ----------
export interface ProviderAdapter {
  readonly manifest: ProviderManifest;
  readonly auth: AuthStrategy;
  /** Cheap check run on connect and before each sync run: identity, scopes, forbidden scopes, pending approval. */
  validateConnection(signal: AbortSignal): Promise<ConnectionCheck>;
  resolveCapabilities(signal: AbortSignal): Promise<ResolvedCapabilities>;
  getViewer(signal: AbortSignal): Promise<ProviderAccount & { emails: Availability<Array<{ email: string; verified: boolean }>> }>;

  listRepositories(q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<RepositoryDTO>>;
  listBranches?(repo: RepoRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<BranchDTO>>;
  listCommits(repo: RepoRef, q: CommitQuery, signal: AbortSignal): AsyncIterable<Page<CommitDTO>>;
  getCommitStats?(repo: RepoRef, shas: Sha[], signal: AbortSignal): AsyncIterable<Page<CommitStatsDTO>>; // sums only
  listPullRequests(q: PullRequestQuery, signal: AbortSignal): AsyncIterable<Page<PullRequestDTO>>;
  listPullRequestCommits?(pr: PullRequestRef, q: { cursor?: Cursor }, signal: AbortSignal): AsyncIterable<Page<Sha>>;
  listReviews?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewDTO>>;
  listReviewComments?(pr: PullRequestRef, signal: AbortSignal): AsyncIterable<Page<ReviewCommentDTO>>;
  getLanguages?(repo: RepoRef, signal: AbortSignal): Promise<Availability<LanguageDTO[]>>;
  getContributionCalendar?(q: { from: InstantUtc; to: InstantUtc }, signal: AbortSignal): Promise<Availability<ContributionDayDTO[]>>;
}

export type ConnectionCheck =
  | { ok: true; account: ProviderAccount; scopes?: string[] }
  | { ok: false; code: 'auth_expired' | 'forbidden_scope_present' | 'missing_scope' | 'pending_approval' | (string & {}); detail?: string };

/** Cursor is opaque to sync; adapters own the encoding (page URL, GraphQL endCursor, keyset token). */
export type Cursor = string & { readonly __brand: 'Cursor' };
export interface Page<T> {
  items: T[];
  next?: Cursor;                           // undefined => stream exhausted
  partial?: { reason: string; affected?: string[] };     // sync records a SyncIssue
  budget?: { remaining?: number; resetAt?: InstantUtc };   // when the provider exposes it
  serverDate?: InstantUtc;                 // HTTP Date header, for walkStartedAt (§8.4)
}
```

### 5.2a DTO and query specification

All DTOs are plain JSON, validated with zod at the adapter boundary, and carry `externalId` plus
`providerDateKind` where a date is involved. They are the domain types minus local IDs, provenance and canonical
IDs. **[Recommendation]**

| Type | Fields (all required unless `?`) | Notes |
|---|---|---|
| `RepoRef` | `externalRepositoryId`, `fullName`, `defaultBranch?` | What the adapter needs to address a repo |
| `PullRequestRef` | `repo: RepoRef`, `number`, `externalPullRequestId` | |
| `RepositoryDTO` | `externalRepositoryId`, `owner {externalOwnerId, kind, login}`, `name`, `fullName`, `visibility`, `defaultBranch?`, `isFork: Availability<boolean>`, `isArchived: Availability<boolean>`, `createdAt?`, `pushedAt?`, `webUrl` | `owner` feeds the `Owner` table |
| `BranchDTO` | `name`, `tipSha` | GitHub `refs`, Bitbucket `refs/branches` `target.hash`, GitLab `commit.id` |
| `CommitDTO` | `sha`, `parentShas`, `author: ContributorRef`, `committer?`, `authorDate: Availability`, `authorDateRaw?`, `committerDate: Availability`, `providerDate`, `providerDateKind`, `message: string \| null`, `stats?: DiffStats`, `verification?` | `message` is passed to the ingest step, which parses length, type and trailers and then keeps or drops the text per §7.4 |
| `CommitStatsDTO` | `sha`, `stats: DiffStats` | Bitbucket diffstat is reduced to sums inside the adapter; paths never leave it (issue 18) |
| `PullRequestDTO` | `externalPullRequestId`, `repo: RepoRef`, `number`, `author`, `title: string \| null`, `state`, `originalState`, `isDraft`, `createdAt`, `updatedAt?`, `mergedAt: Availability`, `mergedAtMethod?`, `closedAt: Availability`, `commitCount: Availability`, `stats: DiffStats` | |
| `ReviewDTO` | `externalId?`, `reviewer`, `state`, `eventDate: Availability` | No `externalId` => derived key (§4.3) |
| `ReviewCommentDTO` | `externalId?`, `author`, `createdAt`, `kind` | No body field exists in the DTO |
| `LanguageDTO` | `language`, `kind`, `value` | |
| `ContributionDayDTO` | `date`, `count` | |

```ts
export interface CommitQuery {
  ref: string | { all: true };             // a branch name; {all:true} only where semantics.commitWalk allows it
  exclude?: string[];                      // Bitbucket exclude= (other branch tips); ignored elsewhere
  since?: InstantUtc;                      // server-side lower bound, filtered mode only (rev3, §8.4); never an upper bound (issue 54)
  authorFilter?: { externalUserId?: string; emails?: string[] };   // filtered mode only (§8.4)
  fields: 'graph' | 'full';                // 'graph' = sha, parents, author id/email, dates; no stats
  cursor?: Cursor;
}

export interface PullRequestQuery {
  scope: 'viewer' | { repo: RepoRef };     // semantics.prListing picks one per provider
  states: Array<'open' | 'merged' | 'closed'>;   // always explicit (Bitbucket default is OPEN only, 04 §8)
  order: 'created_desc' | 'updated_desc';
  createdSince?: InstantUtc;               // stop condition for the initial walk
  updatedSince?: InstantUtc;               // stop condition for incremental walks
  cursor?: Cursor;
}
```

**Why these choices:**

- **DTO plus mapper split.** Adapters return neutral DTOs. `@odw/sync` stamps `SourceRecord`, `connectionId` and
  local IDs. Provenance rules therefore live in one place. **[Recommendation]**
- **`semantics` block.** Capabilities as booleans are not enough:
  - Bitbucket commits arrive in topological order with no date filter (**[Verified]** 04 §7; [bb-spec] rev2).
  - GitLab gives language percentages (**[Verified]** 05 §10).
  - GitLab REST commits give email only (**[Verified]** 05 §7).

  Sync and analytics need these facts, not booleans. **[Recommendation]**
- **BRIEF names.** BRIEF `fileStatistics` = `commitStats` + `prStats` here (issue 9). **[Recommendation]**
- **`AbortSignal` everywhere.** Cancelling a run aborts in-flight requests; adapters check `signal.aborted` between
  pages; the persisted cursor is the resume point. **[Recommendation]**

### 5.3 Error taxonomy

```ts
export type ProviderError =
  | { kind: 'AuthExpired'; refreshable: boolean }                 // 401 / invalid_grant / expired token
  | { kind: 'Forbidden'; cause: 'missing_scope' | 'org_policy' | 'sso_required' | 'ip_allowlist' | 'pending_approval' | 'unknown'; detail?: string }
  | { kind: 'NotFound'; resource: 'repository' | 'pull_request' | 'commit' | 'other' }   // includes "no access" on providers that 404 private
  | { kind: 'RateLimited'; resetAt?: InstantUtc; retryAfterMs?: number; scope: 'primary' | 'secondary' | 'unknown' }
  | { kind: 'Transient'; status?: number; retryable: true }      // 5xx, 502/504 GraphQL timeout, ECONNRESET, DNS, TLS handshake timeout
  | { kind: 'PartialFailure'; succeeded: number; failed: Array<{ item: string; error: ProviderError }> }
  | { kind: 'InvalidResponse'; detail: string }                   // schema (zod) mismatch => mapper/contract bug, not retryable
  | { kind: 'Unsupported'; capability: CapabilityKey };           // called a method the resolved capabilities say is unavailable
```

Every adapter classifies its errors with one shared `classify(response, body)` per provider. Rows are evaluated **in
order**; the first match wins (issues 31, 32, 40, 41).

| # | Situation | Classification | Basis |
|---|---|---|---|
| 1 | GitHub REST `403`/`429` with `x-ratelimit-remaining: 0` | `RateLimited{scope:'primary', resetAt: x-ratelimit-reset}` | **[Verified]** [rest-rl] (rev2): "If you exceed your primary rate limit, you will receive a 403 or 429 response, and the x-ratelimit-remaining header will be 0" |
| 2 | GitHub REST `403`/`429` with `retry-after` | `RateLimited{scope:'secondary', retryAfterMs}` | **[Verified]** [rest-rl] (rev2): secondary limits return 403 or 429; honour `retry-after` |
| 3 | GitHub REST `403`/`429`, body mentions a secondary rate limit, no `retry-after` | `RateLimited{scope:'secondary', retryAfterMs ≥ 60,000}`, then exponential backoff | **[Verified]** [rest-rl]: "Otherwise, wait for at least one minute". Body-text matching is **[Assumption]** |
| 4 | GitHub `403` with an SSO header | `Forbidden{cause:'sso_required'}` | **[Assumption]**: header name not given in 03; OQ-GH4 |
| 5 | Any other GitHub `403` | `Forbidden{cause:'unknown'}` | **[Recommendation]** |
| 6 | GitHub GraphQL `200` with `x-ratelimit-remaining: 0` | `RateLimited{scope:'primary', resetAt}` | **[Verified]** 03 §13 line 341 (GraphQL primary limit = 200 + error + remaining 0) |
| 7 | GitHub GraphQL `200` or `403` whose error says a secondary rate limit | `RateLimited{scope:'secondary'}`, same wait rules as rows 2-3 | **[Verified]** 03 §13 (secondary = 200 or 403). Matching on `errors[].type` / message text is an **[Assumption]** heuristic (issue 31: no `RATE_LIMITED` type is documented in 03) |
| 8 | GitHub GraphQL `200` with `data` and `errors` (partial), not matched above | `Page.partial`, records the affected paths | **[Verified]** 03 §13 ("partial data plus an error") |
| 9 | GitHub GraphQL `502`/`504` | `Transient`; halve page size on the retry | **[Verified]** 03 §13; [gql-rl]. Halving is a [Recommendation] |
| 10 | Bitbucket `429` (text/plain, no `Retry-After`, no headers) | `RateLimited{scope:'unknown'}`, so the governor uses its own budget clock | **[Verified]**, live observation (anonymous), 04 §13 |
| 11 | GitLab `403` whose `WWW-Authenticate` header carries `error="insufficient_scope"` | `Forbidden{cause:'missing_scope'}`; the header lists the required scopes | **[Verified]** 05 §1 (line 57); [gl-auth] |
| 12 | GitLab `429` | `RateLimited`: `Retry-After` first; else `RateLimit-Reset` / `RateLimit-ResetTime`; else 60 s. A 429 is authoritative even when headers showed quota left | **[Verified]** 05 §13.1-13.2; [gl-rl-com]: GitLab.com 429 carries `Retry-After` and `RateLimit-ResetTime`; a 429 can arrive while headers show remaining quota |
| 13 | OAuth refresh returns `invalid_grant` | `AuthExpired{refreshable:false}`, so the connection goes to `needs_reauth` | **[Recommendation]** |

### 5.4 Shared infrastructure injected into adapters

```ts
export interface ProviderDeps {
  http: HttpClient;              // undici; enforces manifest.allowedRoutes, host pinning, no redirects (§5.5, §7.7)
  governor: RateGovernor;        // buckets keyed (host, providerUserId, bucket)
  credentials: CredentialHandle; // from the connections module; refresh is single-flight there
  clock: Clock;                  // injectable for tests
  logger: RedactingLogger;       // typed serializers (§7.3)
  baseUrl: string;               // per connection; validated (§5.5)
}

export interface RateGovernor {
  acquire(bucket: BucketKey, cost: number, signal: AbortSignal): Promise<void>;
  observe(bucket: BucketKey, o: { remaining?: number; limit?: number; resetAt?: InstantUtc; retryAfterMs?: number; status?: number }): void;
}
export interface BucketKey { host: string; providerUserId: string; bucket: string }
```

**Governor design.** A token bucket per `(host, provider user ID, bucket)`, seeded from `manifest.rateBuckets` and
corrected by headers. Two connections of one provider user share a bucket, because the providers count per user, not
per token (issue 33). Concurrency is limited per connection. **[Recommendation]**

| Provider | Buckets and seeds | Source |
|---|---|---|
| GitHub | `rest`: 5,000/h, shared by PAT, OAuth and App user tokens of one user. `graphql`: 5,000 points/h. Secondary: concurrency ≤ 100; 900 REST and 2,000 GraphQL points per minute per endpoint; CPU time ≤ 90 s per 60 s (≤ 60 s for GraphQL), so heavy `history` queries are serialized (1 in flight per user). `oauth_token`: ≤ 2,000 token requests/h **per app** (keyed by client ID, not user) | **[Verified]** 03 §13 (lines 324, 339-341, 479); [rest-rl], [gql-rl] |
| Bitbucket | `repositories`: 1,000/h, paced at 80 % (800/h); purely client-counted. Counted per user ID **[Inferred]** 04 §13 line 266 | **[Verified]** 04 §13; [bb-rl]. 80 % is a [Recommendation] |
| GitLab.com | `api`: 5,000/h sustained, 100/min burst (Free). Endpoint buckets, all client-counted because the Projects, Groups and Users APIs send no RateLimit headers: `projects_list` 2,000/10 min; `project_get` 400/min; `groups_list` 50/min; `group_projects` 600/min; `user_get` 300/10 min; `user_projects` 300/min; `contributed_projects` 100/min. `commits_api` (GitLab 19.6, flag `rate_limit_project_repository_commits_api`, off by default): 5,000/min per user, `with_stats` costs 1 unit per returned commit, `all` +3; whether it is on for GitLab.com is unknown (05 §13 lines 188-191, Q4; OQ-GL6) | **[Verified]** 05 §13 (lines 343-349, 364, 435); [gl-rl-com]. Per-plan limits count API, web and git traffic together (05 line 355) |
| GitLab self-managed | GitLab.com Free defaults; trust `RateLimit-*` (incl. `-Reset`, `-ResetTime`) and `Retry-After` | **[Verified]** 05 line 391 for headers; seeds **[Assumption]** 05 Q18 |

Governor rules **[Recommendation]**:

- **A 429 is authoritative.** It empties the bucket until the stated reset, whatever the local estimate says.
- **The user's own traffic counts.** Provider budgets include the user's other tools and browser use (GitLab counts
  web and git traffic, 05 line 355), so ODW pace targets stay below the documented ceiling and back off on any 429.
- **Concurrency.** At most 4 in-flight requests per connection (p-limit); 1 for GitHub `history` queries. The value 4
  is an **[Assumption]**, a tunable default.
- **Headers are advisory.** GitHub warns that `x-ratelimit-*` values can vary between responses (**[Verified]** 03
  §13). The governor keeps `min(local estimate, header remaining)`.
- **Persistence.** Bucket state is saved to SQLite every N requests. A fresh process assumes the budget is half spent
  until it has evidence otherwise, for buckets read from response headers. Buckets counted by the client (no
  remaining-count header, such as Bitbucket's) start full: half would leave a first sync idle for most of an hour, and
  a 429 from use by another client still blocks the bucket until the provider's wait is over.

### 5.5 Pagination and HTTP guards

| Shape | Helper | Used by |
|---|---|---|
| `Link: rel="next"` | `paginateLink()`. Never computes pages from totals (GitLab commits return no `x-total`). | GitHub REST, GitLab REST **[Verified]** 03 §12, 05 §12 |
| JSON `next` URL | `paginateNextField()` | Bitbucket **[Verified]** 04 §12 (`next` field) |
| GraphQL connection | `paginateConnection(endCursor, hasNextPage)` | GitHub, GitLab GraphQL **[Verified]** |
| Keyset | `paginateLink()` with `page_token` / `pagination=keyset` | GitLab projects and branches **[Verified]** 05 §12; [gl-branches] |
| Client-side cutoff | `withCostCap(iter, cap)` | Bitbucket commits (topological): a cost cap only, not a correctness rule (§8.4) |

**HTTP guards (issue 89), enforced inside `HttpClient` for every request, not only in pagination helpers:**

| Guard | Rule |
|---|---|
| Host pinning | Every URL (first request, `next` URL, `Link` URL) must have the same origin as the connection `baseUrl`; Bitbucket token requests must go to `https://api.bitbucket.org` (**[Verified]** 04 line 44, CHANGE-3052) |
| Redirects | `redirect: 'manual'`. A redirect is followed only if it stays on the same origin and the route is allowed; Bitbucket diffstat redirects (04 line 202) qualify |
| `baseUrl` validation | `https:` only; resolved IPs must not be loopback, link-local (169.254.0.0/16, fe80::/10) or cloud-metadata addresses; private ranges allowed only with an explicit self-hosted opt-in |
| Route allow-list | Method + path must match `manifest.allowedRoutes` for the caller's category (§7.7). Every query parameter must be listed in the route's `query` rules and match its pattern: unlisted names are rejected, patterns match the whole value, a repeated name is rejected unless its rule is `repeatable` (rev4), `required` ones must be present, and the check also runs on provider-supplied pagination URLs. Dangerous values are pinned, for example `files=false` on Gitea commit lists (rev3, issue 86) |
| Avatar proxy | Host allow-list from the manifest; response must be `image/*`; size cap 1 MiB; no redirects; no cookies |

### 5.6 Demonstration: GitLab plugs in with zero analytics changes

The test: list every GitLab-specific need (05 §18) and show which layer absorbs it. If any row needed a change in
`@odw/analytics` or `@odw/domain`, the abstraction would have failed.

| 05 §18 need | Absorbed by | Analytics change? |
|---|---|---|
| 1. Language percentages, not bytes | `LanguageStat.kind='percentage'`; `semantics.languageMeasure`. Analytics already handles mixed kinds (§6.6). | No |
| 2. Capability flags per instance, from `/metadata` and tier probing | `resolveCapabilities()` returns states with reasons and display strings. The UI renders them. | No |
| 3. Identity by email set (REST commits have no user ID) | Attribution uses confirmed `email` aliases, the same path as Bitbucket `author.raw`. | No |
| 4. Dual date fields | `CommitObservation.authorDate` / `committerDate` with `Availability` | No |
| 5. Link-driven pagination, no totals, keyset | `paginateLink()` and opaque `Cursor` | No |
| 6. Header-driven rate limits with per-endpoint buckets | `manifest.rateBuckets` plus headers (§5.4) | No |
| 7. OAuth (PKCE, rotating refresh) and PAT with expiry | `AuthStrategy` plus the connections module's single-flight refresh. `expiresAt` drives an expiry warning. | No |
| 8. Edition-tolerant review model | REST: reviewer state `reviewed` and `approved_by` (05 §9); MR `detailed_merge_status=requested_changes`; DiffNote comments → `ReviewComment`; GraphQL `MergeRequestReviewState` incl. `REQUESTED_CHANGES` (**[Verified]** 05 §9). Domain has `reviewed` (issue 35). `eventDate: Availability`. | No |
| 9. Retention-aware snapshotting (events 3 y, calendar 12 m) | `report_snapshot` table, and commits as primary history | No |
| 10. Per-instance CA bundle | `HttpClient` per connection (`ProviderDeps.http`) | No |
| 11. Stability tier marker | `manifest.stability` gates experimental GraphQL fields behind settings | No |

**Stress test beyond GitLab** (Appendix A of 05). Each row shows how a hypothetical adapter maps onto the contract.

| Provider | Hard spot | Mapping | Contract change? |
|---|---|---|---|
| Forgejo | Commits have no `since`/`until` | `semantics.commitWalk='graph_closure'` with a cost cap (same as Bitbucket). **[Verified]** 05 App. A | No |
| Gitea | Has `since`/`until`, byte languages, `/heatmap`. Traps: token in a query string, broad scopes, `files=true` on commit lists | Native `since`; `languageMeasure='bytes'`; heatmap maps to `contributionCalendar` with its own caveat. Per 05 App. A (**[Verified]** there; [gitea oauth2](https://docs.gitea.com/development/oauth2-provider)): Gitea/Forgejo accept tokens in the query string; Gitea OAuth `openid/email/profile/groups` "grants full access by default"; commit lists have `files`/`stat` params that return paths. Guards (issue 101): `HttpClient` rejects any URL whose query has `token`, `access_token` or `private_token`; full-access scopes (Gitea `openid` family, GitHub `repo`, GitLab `api`) go in `forbiddenScopes` and fail `validateConnection`; commit-list routes pin `files=false` as a required query rule, and any query parameter a route does not list is rejected (§5.5, rev3) | No |
| Azure DevOps | `changeCounts` are **file** counts. Auth is Entra OAuth. Votes: 10, 5, 0, -5, -10 per 05 App. A, but fact-check #43 says the vote values were **not re-checked** (05 line 607) | `stats.changedFiles` only, with additions and deletions `unavailable`. Vote mapping (10, 5 → `approved`; -10 → `changes_requested`; -5 → `changes_requested` as a **[Recommendation]**; 0 ignored) must be re-verified before an ADO adapter ships | **Yes, minor:** per-field `DiffStats` availability, adopted now (ADR-007) |

The ADO stress test found one leak. "All three line stats or none" is a GitHub and GitLab bias. So the domain uses
per-field availability for diff stats from the start. **[Recommendation]**

### 5.7 "Adding a provider" checklist

1. **Research file first.** Write a capability table in the format of 03, 04 and 05: N/C/U per `CapabilityKey`,
   with endpoint and caveat. Answer: date semantics, ordering, author identity, pagination shape, rate limits and
   headers, token lifetimes and rotation, minimal read-only scopes, revocation, and retention limits.
2. Create `packages/provider-<id>` depending **only** on `@odw/provider-sdk` and `@odw/domain`. dependency-cruiser
   enforces this. The package has its own semver (issue 26).
3. Write a `ProviderManifest`: `contractVersion` range, `apiVersions`, `branding`, `authMethods` (with
   `forbiddenScopes`), `staticCapabilities` with reasons and display strings, `allowedRoutes`, `rateBuckets`,
   `stability`.
4. Implement `AuthStrategy`: token validation, OAuth (+PKCE if supported), `refresh` only if tokens rotate or expire,
   `revoke` if the provider documents it.
5. Implement `validateConnection()` and `resolveCapabilities()` (version and tier probes, granted scopes, `semantics`).
6. Implement the streams with `AsyncIterable<Page<T>>` and the SDK pagination helpers. Return DTOs only. Reduce diff
   data to sums inside the adapter; file paths never leave it.
7. Implement `classify()` that maps every documented error shape to `ProviderError`, including "200 with errors" cases.
8. **Fixtures (issue 15).** Record from a throwaway account with the recorder. It applies a redaction schema: tokens,
   `Authorization`/`Cookie` headers, emails (→ `user<N>@example.invalid`), names, avatar URLs, message and title text
   (→ fixed lorem), file paths. CI runs a deny-list grep over `fixtures/` (token prefixes such as `ghp_`, `glpat-`,
   `ATATT`, real-looking emails) and fails on a hit.
9. Pass `@odw/provider-sdk/testkit`: pagination exhaustion and resume from every cursor; abort mid-page; classification
   of 401, 403, 404, 429 and 5xx; DTO schema validity; idempotent re-run; `unavailable` capability → `Unsupported`;
   every request matches `allowedRoutes`.
10. **Registration (issue 26).** The server loads adapters listed in `ODW_PROVIDERS` (default
    `github,bitbucket,gitlab`) from an explicit import map in `apps/server/src/providers.ts`; adding one is a new
    map entry, with no other server change. No dynamic `import()` of arbitrary packages.
11. Docs: setup guide (app registration or token creation, scopes), capability page, privacy notes ("what this token
    could do").
12. **Gate (issue 97).** CI fails if the PR that adds the provider changes any file under `packages/{analytics,domain,
    reports,db,sync}`, another `packages/provider-*`, or `apps/web/src/**` except `apps/web/src/capability-presentation/`;
    plus a grep over those paths for provider literals (`'github'`, `'gitlab'`, `'bitbucket'`, new id). A needed change
    requires an ADR and a contract minor or major bump.

**[Recommendation]**

---
## 6. Item 10: Analytics definitions

All functions in `@odw/analytics` are pure. Signature: `(snapshot: AnalyticsInput, params: AnalyticsParams) => Result`.

```ts
export interface AnalyticsInput {               // read-only projection of domain rows; no I/O
  developer: DeveloperIdentity;
  aliases: IdentityAliasLink[];
  canonicalCommits: CanonicalCommit[]; observations: CommitObservation[]; attribution: CommitAttribution[];
  pullRequests: PullRequest[]; reviews: Review[]; reviewComments: ReviewComment[];
  languages: LanguageStat[]; calendar: ContributionDay[];
  repositories: Repository[]; groups: RepositoryGroup[];
  capabilities: Record<ConnectionId, ResolvedCapabilities>;   // issue 84: domain type, no provider-sdk import
  coverage: CoverageCell[];                                   // (repo, month) sync completeness, see "Coverage"
}

export interface AnalyticsParams {
  period: { kind: 'year' | 'month' | 'custom'; start: CivilDate; endExclusive: CivilDate };   // issue 4
  periodEnd: CivilDate;                    // = min(endExclusive, today_tz + 1 day); all denominators use it (issue 67)
  timezone: string; weekStartsOn: 0 | 1; weekendDays: number[];
  dateBasis: 'author' | 'committer';       // default 'author'
  scope: 'all_branches' | 'default_branch';
  providerIds?: ProviderId[]; repositoryIds?: string[]; repositoryGroupIds?: string[];
  excludedRepoIds: string[]; exclusionMode: 'sha_set' | 'this_copy_only';   // default 'sha_set' (issue 70)
  forkCredit: 'upstream' | 'both';         // per-repo ranking only (issue 29)
  includeOrphaned: boolean;                // default false (§8.4)
  now: InstantUtc;                         // injected for testability
}
```

Routes: `/wrapped/:reportId` (period and filters stored in `report_snapshot.config_json`) and
`/reports/monthly/:yyyy-mm`. For non-year periods: the busiest-month screen is skipped when the range is shorter than
2 months; YoY becomes "previous equal-length period". **[Recommendation]**

`config_hash` covers scope, connections, alias set, **timezone, weekStartsOn, weekendDays and dateBasis** (issue 63).
A changed timezone makes old snapshots "not comparable" instead of silently different. **[Recommendation]**

### 6.1 Default commit scope

**Definition (default "My commits").** A canonical commit counts toward the period when **all** of these hold:

1. **Authorship.** A `commit_attribution` row exists for the developer: at least one observation has a **git author**
   that matches a **confirmed** alias (provider account ID, or commit email in the confirmed set). Name-only matches
   never count. The matched path is stored as `attributionPath` (issue 57). Co-authors do not count toward the
   headline (issue 79).
2. **Not a bot.** Bitbucket `app_user`, a GitHub `[bot]` login, or a GitLab bot user.
3. **Reachability.** `repo_seen_sha.reachable` is set: the SHA is reachable from a current branch tip, computed
   locally after the latest complete run (§8.4 step 5; scope `default_branch` uses `on_default_branch`). Commits that
   are no longer reachable from any branch tip (force-push, deleted unmerged branch) are **not counted by default**;
   `includeOrphaned` shows them as a separate count (issue 51).
4. **Not excluded.** Exclusion is by SHA set: excluding repo R removes every SHA observed in R from all aggregates
   (issue 70). "Exclude only this copy" is an option. If an excluded repo shares > 50 SHAs with included repos
   [Assumption], the UI lists those repos.
5. **Forks (issue 29).** Totals: forks never add duplicate SHAs (global SHA dedup). Per-repo ranking: a SHA in both
   fork and upstream is credited per `forkCredit` (default `upstream`). One fixture test per setting.
6. **Period.** The civil date of `activityAt` in the developer timezone is in `[period.start, periodEnd)`.
7. **Not a merge.** `isMerge = false`. Merge commits are reported separately as "merges".

Each commit is counted **once per SHA**, no matter how many repos, forks, mirrors or providers it appears in.
**[Recommendation]**

**`activityAt` selection.**

1. `authorDate` (or `committerDate` when `dateBasis='committer'`), if `available`.
2. Otherwise, the provider date with `providerDateKind` (Bitbucket: `'unknown'`).
3. Among observations, deterministic order `(providerPriority, connectionId, repositoryId)`, preferring
   `kind='author'` (issue 77).

Bucketing uses `authorDateRaw` → instant → developer timezone. Every PR and review instant is bucketed the same way.
**[Recommendation]**

**Why author date.**

- `git rebase` keeps the author date by default and sets the committer date to the current time
  (**[Verified]** [git-rebase] rev2; `--reset-author-date` / `--ignore-date` change that). The author date tracks
  when the developer did the work.
- 01 §5 found that Git Wrapped's day and month errors came from timezone handling, not from date choice.
- GitLab exposes both dates (**[Verified]** 05 §7). GitHub GraphQL exposes `authoredDate` and `committedDate`
  (**[Verified]** 03 cap table, [gqlschema]). GitHub's `GitTimestamp` keeps the original offset per the review
  **[Inferred]** [gqlschema], not re-checked in rev2.
- Bitbucket's `date` is undocumented (**[Verified]** 04 OQ1), so screens show the manifest's `dateCaveat` until
  OQ-BB1 resolves.
- Late pushes: a commit authored in March and pushed in November is collected because the walk is graph-based, not
  date-filtered (§8.4), and it lands in March. Snapshots taken before the push become stale (§8.5).

**Why all branches by default.** The task asks for all branches. 03's recommendation is default branch only, for profile
parity. This conflict is recorded in §14.

**Known limitation.** A squash or rebase merge creates new SHAs. The branch commits and the squash commit on `main`
are then **both** authored by the user and both counted (while the branch exists). SHA dedup cannot detect this by
design, and message or time heuristics are forbidden. The scope options below let the user choose.

| Scope option | Definition | Cost | Double-count risk | Default? |
|---|---|---|---|---|
| **All collected branches** | Union of the history reachable from every branch tip recorded by the latest complete run (rev4) | Per-branch frontier-closure walks; unchanged tips are skipped (§8.4) | Squash and rebase merges count twice while the branch exists | **Yes**, with a per-repo badge [Recommendation] |
| Default branch only ("shipped") | History of the default branch | Cheapest; matches GitHub profile semantics (**[Verified]** 03 §11) | None from squash, but work on unmerged branches is lost | Offered; recommended for squash-merge teams |
| GitHub contributions | `contributionsCollection` totals | One query per year | N/A: a separate metric | Shown separately, never mixed |

Rejected: inferring squash duplicates from PR membership. It needs reliable PR→commit lists on all providers and would
still be a heuristic. Revisit after P5 as an **opt-in, explainable** filter. **[Recommendation]**

### 6.2 Metric definitions

General rules (issues 66, 67, 71, 72, 75, 76) **[Recommendation]**:

- **Days.** Active-day sets are sets of `CivilDate` in the developer timezone. Adjacency is `epochDay(d2) −
  epochDay(d1) = 1` on civil dates (no instant arithmetic), so DST, Feb 28/29 and Dec 31/Jan 1 behave (issue 76).
- **Elapsed period.** `elapsedDays = days in [period.start, periodEnd)`; for a year this is 365 or 366 clipped to
  today. Screens of an incomplete period say "through Dec 5".
- **Weeks.** `weekStartsOn`-aligned weeks clipped to `[period.start, periodEnd)`; partial weeks count in the
  denominator. ISO week-years are not used (2026 has an ISO week 53 that starts on Dec 28 [Verified] local
  computation). Weekday metrics are normalized per occurrence: count ÷ number of that weekday in the elapsed period.
- **Zero denominators.** A ratio with a zero denominator is `unavailable{reason:'zero_denominator'}`; the template
  switches to a count-only variant ("You reviewed 10 PRs and opened none").
- **Coverage.** Unit = (repo, month) cell. `coverage = syncedCells / expectedCells`, where expected cells are months in
  the period for repos with any activity signal (in-scope commits, or provider `pushedAt` in that month). A failed
  repo that was in the previous period's top 5 or has a `pushedAt` in the period **blocks** the screens it would
  affect, whatever the ratio. Failing repos are always listed (issue 71).
- **Identity.** Activity that exists in a repo but matches no confirmed alias is `unavailable{identity_unresolved}`
  at the metric level when no alias at all is confirmed for that connection's provider; otherwise it simply is not
  the user's (issue 58).

| Metric | Definition (numerator / denominator / cohort) | Missing-data behaviour | Tag |
|---|---|---|---|
| **Total commits** | In-scope canonical commits (§6.1) | `Measured{coverage}`; "at least N" when coverage < 1 | [Recommendation] |
| **Merge commits** | Canonical commits with `isMerge` and attribution to the user | Server-authored Bitbucket merges are not the user's [Assumption] | [Recommendation] |
| **Commits by provider (Venn)** | In-scope commits partitioned by the exact set of providers that observed them (cells such as {GitHub}, {GitLab}, {GitHub, GitLab}); property test: cells sum to the total (issue 78) | Per provider `Availability` | [Recommendation] |
| **Active day** | A civil date with ≥ 1 `ActivityEvent` (commit, PR opened, PR merged, review, review comment). Commits-only is a toggle. | From available sources only; label lists the sources | [Recommendation] |
| **Inactive days** | `coveredElapsedDays − activeDays`; "covered" excludes days with no successful source | `Measured` | [Recommendation] |
| **Avg commits per active day** | `totalCommits / activeDays` | zero-denominator rule | [Recommendation] |
| **Avg commits per week / month** | `totalCommits / elapsedWeeks` and `/ elapsedMonths` (calendar, clipped); "per active week" shown as a second figure | zero-denominator rule | [Recommendation] |
| **Monthly series** | Commits, PRs opened, PRs merged, reviews per month of the period | Months with incomplete cells are marked | [Recommendation] |
| **Breakdowns** | Commits by repo (lineage), provider, month, weekday (normalized), hour | Per-provider coverage per breakdown | [Recommendation] |
| **Longest streak (issue 52)** | `max run of consecutive civil dates in activeDays ∩ [period.start, min(periodEnd−1, today_tz)]`, clipped at both ends. Flags (period-neutral since rev3): `continuesFromPreviousPeriod`, `continuesIntoNextPeriod`, `previousPeriodDataAvailable: Availability<boolean>`. They describe the run reported as longest (ties: the earliest). The dashboard may show the longest unclipped run that overlaps the period, labelled. Golden tests A and B in §12 P3. | Unavailable segments add "may be longer" | [Recommendation] |
| **Current streak** | Consecutive active days ending today or yesterday (grace: today is "still possible") | Only if the last successful sync is within 24 h; else "as of <sync time>" | [Recommendation] |
| **Busiest month** | Month with most in-scope commits; ties → earliest; none if total is 0; skipped for periods < 2 months | Blocked by the coverage rule above | [Recommendation] |
| **Busiest weekday / hour** | Normalized weekday counts; hour histogram of `activityAt` in the developer timezone | Hour needs a real author time; `dateKind:'unknown'` commits included but flagged | [Recommendation] |
| **Busiest day / week** | Single date with most commits; busiest period = max rolling 7-day window | As above | [Recommendation] |
| **Verified commit share** | `verified / commitsWithVerificationAvailable` | `unavailable` on Bitbucket; `not_collected` on GitLab unless opted in | [Recommendation] |
| **Message stats** | Median `messageLength`; conventional-type distribution | Computed from columns that exist even when text is `not_collected` (§7.4) | [Recommendation] |
| **Co-authored commits** | Commits where the user appears only as a `Co-authored-by` trailer; separate metric, never in totals | `not_collected` unless message trailers were parsed | [Recommendation] |
| **PRs authored** | PRs whose author matches a confirmed provider account and `createdAt` is in the period | Per provider | [Recommendation] |
| **PRs merged** | Authored PRs with `mergedAt` in the period. "Merged, date unknown" is a separate bucket, never assigned to a year (issue 73). A `merge_commit_date` earlier than `createdAt` is rejected. | `mergedAtMethod` recorded | [Recommendation] |
| **PRs closed unmerged / open / draft** | Closed unmerged: `state='closed'` with `closedAt` in the period. Open and draft: state as of the last sync | Draft `unavailable` where the provider lacks it | [Recommendation] |
| **PR lifetime** | Cohort: PRs **merged in the period**. `mergedAt − createdAt`; median and p90 (the mean is shown in the details table, §14 C13) | "n of m PRs" | [Recommendation] |
| **Avg commits / files / lines per PR** | Over authored PRs with the field available | "n of m PRs" | [Recommendation] |
| **PRs by month / repo** | Counts of authored PRs | — | [Recommendation] |
| **Reviews given** | Distinct canonical PRs **not authored by the user** with ≥ 1 review event dated in the period; event count also reported | GitHub `pullRequestReviewContributions` returns only the latest review per PR (**[Verified]** 03 §9), so `PullRequest.reviews` is used for events. GitLab REST state breakdown is partial (05 §9) | [Recommendation] |
| **Review comments given** | `ReviewComment` rows by the user in the period | `not_collected` where `reviewComments` is unavailable | [Recommendation] |
| **Approvals given** | Approval events with an immutable event date in the period (issue 59) | Approvals without one go to "approved, date unknown", never assigned to a year | [Recommendation] |
| **Authored vs reviewed ratio** | `reviewsGiven / prsAuthored` | zero-denominator rule; only when the sum ≥ 5 | [Recommendation] |
| **Lines added / deleted** | Sum over in-scope **non-merge** commits with stats available; the git author only (K4 covers co-authors); root commits excluded by default with a note | Bitbucket off by default ("not collected (opt-in)"); never estimated | [Recommendation] |
| **Top repositories** | Ranked by in-scope commits over **lineages** (issue 69), tie-broken by PRs and reviews | Private names follow §7.5 | [Recommendation] |
| **GitHub contributions** | `contributionCalendar.totalContributions` and per-day counts, labelled by `semantics.calendarLabel` | Separate metric; GitHub-bucketed days (§14) | [Recommendation] |

**PR state mapping (issue 72).** **[Recommendation]**; state names per research files.

| Provider | `open` | `merged` | `closed` (unmerged) |
|---|---|---|---|
| GitHub | `OPEN` | `MERGED` | `CLOSED` (**[Verified]** 03 §8, [gqlschema]) |
| Bitbucket | `OPEN` | `MERGED` | `DECLINED`, `SUPERSEDED` (**[Verified]** 04 §8, [bb-spec]); `originalState` kept |
| GitLab | `opened`; `locked` mapped to open (treated as a transient state **[Inferred]**) | `merged` | `closed` (states **[Verified]** 05 §8) |

**Repo lineages (issue 69).** A lineage is a connected component of user-confirmed `mirror_set` and `lineage` groups.
Repos whose in-scope SHA sets are identical, or one a subset of the other, are grouped for display only and get a
"suggested mirror" badge. Repo-level metrics (top repos, Deep Diver, new repos, Explorer) run over lineages.
**[Recommendation]**

### 6.3 Dedup pseudo-code

```text
# Input: CommitObservation rows of the developer's connections, confirmed aliases, params.
# Output: CanonicalCommit per sha + commit_attribution rows. Deterministic, idempotent, order-independent.

function buildCanonical(observations, aliases, params):
  groups = groupBy(observations, o => normalizeSha(o.sha))   # lowercase, full-length only; reject abbreviated
  for (sha, obs) in groups:
    obs = sortBy(obs, o => (providerPriority(o.provider), o.connectionId, o.repositoryId))   # issue 77
    parentCounts = distinct(len(o.parentShas) for o in obs)
    if len(distinct(set(o.parentShas) for o in obs)) > 1: record SyncIssue('sha_parent_mismatch', sha)
    attribution = first(o in obs : matchesConfirmedAlias(o.author, aliases) and not o.author.isBot)
    chosen   = pickDate(obs, params.dateBasis)
    stats    = firstAvailablePerField(obs, ['additions','deletions','changedFiles'])   # in sorted order
    conflict = exists two obs with available, different stats
    emit CanonicalCommit{ sha, isMerge: max(parentCounts) > 1, activityAt: chosen.at, activityAtKind: chosen.kind,
                          providers: distinct(obs.provider), observationCount: len(obs), stats, statsConflict: conflict }
    if attribution: emit CommitAttribution{ developerId, sha, attributionPath: attribution.path }

# Facets of repositories and PRs are merged monotonically (issue 65): immutable facts (createdAt, isFork, mergedAt
# once set) keep the first available value; a later different value raises SyncIssue('immutable_field_changed').

# Explicitly NOT done:
#   - matching by (message, author, timestamp)              -> forbidden (BRIEF §8)
#   - matching abbreviated SHAs or patch-ids                -> forbidden
#   - auto-linking repositories as mirrors                  -> display-only suggestion; groups need user confirmation
```

**Rebuild diff (issue 81).** Every rebuild compares old and new `activityAt`/`activityAtKind`. After a deletion or
rebuild the UI says "N commits changed day or year because their best date source was removed", and affected
snapshots are marked stale with that reason. **[Recommendation]**

Property tests (fast-check) **[Recommendation]**: idempotent; invariant to observation order (including the tie-break);
a duplicate observation never changes totals; totals ≤ sum of per-repo counts; Venn cells sum to the total.

### 6.4 Identity matching rules

| Rule | Behaviour | Tag |
|---|---|---|
| Connected account | The connection's `externalUserId` is a **confirmed** alias, created automatically | [Recommendation] |
| Provider-verified emails (issue 23) | GitHub, Bitbucket and GitLab `/user/emails` entries marked verified start as **suggested**, pre-ticked in a first-run review with "confirm all". Unverified ones start unticked. Changed from rev1's auto-confirm (§14 C14) | [Recommendation]. Bitbucket emails endpoint: 04 strategy section. GitLab scope: 05 Q9 |
| Observed commit emails | Emails seen on commits with no linked user are listed as **suggested**, with commit and repo counts. Available for all repos walked unfiltered (§8.4), because those walks store other people's minimal rows too | [Recommendation] |
| `noreply` addresses | GitHub `ID+login@users.noreply.github.com` is suggested when the ID matches the account | [Assumption]: format not in 03; OQ-GH7 |
| Name-only | Never matched (02 §4.4) | [Recommendation] |
| Retroactivity (issues 3, 49) | Confirming or rejecting an alias recomputes `commit_attribution` from stored rows **without a re-walk** for unfiltered repos (newly attributed SHAs get one small stats batch, §8.4 step 4). For repos in filtered mode (§8.4), confirming an alias changes `authorFilterHash`, which enqueues a targeted re-walk of the new email pass with lower bound `rangeStart − 30 d`, never the watermark (rev3); the UI shows "updating N repos" | [Recommendation] |

### 6.5 Year-over-year

A YoY delta is shown only when the two periods are **comparable**:

- Same scope option, same `config_hash` inputs except the period, and the same connections (or the user accepted
  "connections differ").
- Both periods have commit coverage ≥ 0.9 and are inside every provider's retention window.
- The previous value is ≥ 10 (issue 66).
- An incomplete year compares year-to-date against the same calendar range of the previous year (issue 67).

Otherwise the UI shows the two absolute numbers with a "not directly comparable: <reason>" note. Thresholds are
**[Assumption]**. The rest is **[Recommendation]**.

### 6.6 Language methodology

The inputs are per-repo composition snapshots. GitHub's is current composition (**[Verified]** 03 §10). GitLab's and
Bitbucket's are **[Inferred]** current (05 Q7; 04 §10). ODW stores dated snapshots (§4.2), so trends exist only across
snapshots ODW itself captured (issue 21). The kind varies by provider: bytes (GitHub, Gitea), percentage (GitLab),
label (Bitbucket).

**Algorithm.** [Recommendation]

1. For each repo with any in-scope activity, take the snapshot closest to `periodEnd` and turn it into shares
   `s_repo(lang)` that sum to 1: bytes `b / Σb`; percentage `p / Σp`; label `{label: 1.0}`. An **available empty map**
   means "no detected languages" and contributes to an "Other / none" bucket; only `unavailable` goes to
   `coverage.missing` (issue 83).
2. Weight each repo by **activity in the period**: `w_repo = inScopeCommits + PRsAuthored`.
3. `share(lang) = Σ_repo w_repo · s_repo(lang) / Σ_repo w_repo`.
4. Normalize names with a static alias table.
5. Output: `Measured<{lang, share}[]>` plus `basisMix` and `coverage`. If `basisMix.label > 0.3`, caption
   "Approximate: some repos report only a primary language".

Rejected weightings: raw bytes summed across repos (vendored repos dominate; mixed units); Git Wrapped's
`Σ share × √commits` (no basis, 01 §5, §9); lines per file extension (needs per-file diffs, BRIEF §9).

Caption on every language view: "Based on each repository's language composition, weighted by your activity in this
period. Not a measure of code you wrote in each language." **[Recommendation]**

### 6.7 Insight rules

Insights are templated sentences, produced only when the precondition holds. **[Recommendation]**. Thresholds are
**[Assumption]**, tuned in P5. Thresholds are written as **lift** over a uniform baseline (issue 74). One night window
is shared with the archetypes: **22:00-03:59** local (6 h, baseline 25 %). Weekend days come from settings (default
Sat/Sun, from locale). Templates print the actual window.

| Insight | Precondition | Template |
|---|---|---|
| Peak month | total ≥ 20; ≥ 3 active months; peak ≥ 1.5 × median over **active** months (issue 66) | "Your busiest month was {month} with {n} commits, {x}× your typical month." |
| Busiest week | ≥ 4 active weeks; max rolling 7-day window ≥ 2 × median 7-day window | "Your busiest stretch was {start}–{end}: {n} commits." |
| Weekend share | active days ≥ 30; `weekendShare / (weekendDaysElapsed / elapsedDays) ≥ 1.4` | "{p}% of your commits landed on {weekendLabel}." |
| Night work | ≥ 50 commits with author time; `nightShare / 0.25 ≥ 1.4` | "{p}% of your commits came between 22:00 and 04:00." |
| Streak | longest streak ≥ 7 | "You kept a {n}-day streak from {start} to {end}." (+ ", carried over from the previous period"); when the streak may be longer (some days around it could not be collected), "You kept a streak of at least {n} days from {start} to {end}.", the same qualifier as the glance tile and the share card |
| Review balance | reviews ≥ 10 and ratio ≥ 1.5 | "You reviewed {r} PRs, more than you opened." |
| Fast merges | merged PRs ≥ 10 | "Half of your PRs merged within {median}." |
| Polyglot | ≥ 4 languages with share ≥ 5 %, language coverage ≥ 0.7 | "You worked across {k} languages, each at least 5% of your activity-weighted repository mix." |
| Top language | language coverage ≥ 0.7 | "{lang} was your most common detected language ({p}% of activity)." only when it strictly leads the next named language (share and printed percent) and the year is not quiet; otherwise "{lang} made up {p}% of activity in your repositories' language mix." `{p}` is the languages screen row percent (largest remainder), and unknown-language activity is never ranked against |
| Top repo | commit coverage gate passes | "{repo} got {p}% of your commits." |
| Top provider | ≥ 2 providers with activity; share of deduplicated commits (Venn) | "Most of your commits ({p}%) were on {provider}." (over 50%) or "The largest share of your commits ({p}%) was on {provider}." The share card's provider band splits per-host commit counts (it sums to 100%), so with commits seen on two hosts its share is lower; with no overlap both read the same percent |
| New repos (issue 68) | Per repo: decidable only if `rangeStart ≤ period.start − 1 year` or repo `createdAt` is in the period; emit only when ≥ 80 % of active repos are decidable and ≥ 3 qualify | "You started contributing to {k} new repositories." |
| YoY | comparable (§6.5) and \|Δ\| ≥ 20 % | "{Up/down} {p}% from {previous period}." |

Tone rules: never shame ("you only…" is banned); negative deltas use neutral wording; every volume insight carries the
caption rule "volume is not quality" in the details view. **[Recommendation]**

### 6.8 Archetype rules

Evaluated in priority order; **first match wins**. Each needs minimum data. Fallback: "Builder". Night and weekend
rules use the §6.7 lift definitions.

| # | Archetype | Rule | Minimum data | Required capability |
|---|---|---|---|---|
| 1 | Reviewer | `reviewsGiven ≥ 1.5 × prsAuthored` and `reviewsGiven ≥ 25` | reviews available on ≥ 1 connection | `reviews` |
| 2 | Streak Keeper | `longestStreak ≥ 30` | ≥ 60 active days | `commits` |
| 3 | Night Owl | night share (22:00-03:59) lift ≥ 1.6 | ≥ 100 commits with `activityAtKind='author'` | author dates |
| 4 | Early Bird | 05:00-08:59 share lift ≥ 1.6 | as Night Owl | author dates |
| 5 | Weekend Warrior | weekend active-day lift ≥ 1.6 | ≥ 40 active days | `commits` |
| 6 | Shipper | `prsMerged ≥ 50` and median PR lifetime ≤ 24 h | ≥ 50 merged PRs with `mergedAt` available | `prMergedAt` |
| 7 | Polyglot | ≥ 5 languages with share ≥ 5 % | language coverage ≥ 0.7 | `languages` (not label-only for the majority) |
| 8 | Deep Diver | `max over lineages(dedupCommits_lineage) / dedupTotal ≥ 0.7` (issue 69) | ≥ 100 commits | `commits` |
| 9 | Explorer | ≥ 15 distinct lineages with ≥ 3 in-scope commits each | ≥ 100 commits | `commits` |
| 10 | Sprinter | the top 4 clipped weeks hold ≥ 40 % of commits | ≥ 100 commits | `commits` |
| 11 | Steady Builder | active weeks / elapsed weeks ≥ 0.75 | ≥ 26 elapsed weeks | `commits` |
| — | Builder (fallback) | none matched, or too little data | — | — |

All thresholds are **[Assumption]**, calibrated in P5 with fixture personas. Order is a **[Recommendation]**.
Each screen shows **why**, with numbers, and the runners-up. An archetype whose capability is `unavailable` for most of
the user's activity is skipped (e.g. Night Owl when most commits have `dateKind:'unknown'`).

### 6.9 Missing-data semantics (summary)

| Situation | Analytics result | UI |
|---|---|---|
| Capability `unavailable` for a provider | `unavailable` contribution; aggregates carry `coverage` | Grey hatched tile with the manifest's caveat text |
| Capability `not_collected`, opt-in off | `not_collected` | Dashed tile with "Enable line stats (~N hours of API budget)" |
| Collected, value 0 | `available{0}` | A normal tile showing **0** |
| Available but empty (e.g. language map `{}`) | `available{[]}` | "No languages detected" |
| Ratio with zero denominator | `unavailable{zero_denominator}` | Count-only template |
| No confirmed alias for a provider | `unavailable{identity_unresolved}` | "Confirm your emails to count these commits" |
| Sync partial or failed for some repos | `Measured{coverage < 1}`, blocking rule for top repos | "≥ N" plus the failing repo list |
| Access lost after collection | Kept; repo `accessState='lost'` | "access lost" badge |
| Out of the retention window | `unavailable{retention_expired}` | Explained per provider |
| Whole period empty | Screens with preconditions are skipped; short "quiet year" variant | No fabricated superlatives |

**GitHub calendar refresh (issue 80).** Past-year calendars of a connection are re-fetched when its aliases or emails
change, and otherwise monthly (one query per year); `fetchedAt` is shown on the calendar toggle. **[Recommendation]**

---
## 7. Item 11: Security and privacy model

### 7.1 Trust boundaries and STRIDE-lite

The assets are, in order:

1. Provider tokens. They give read access to private code, and on GitHub classic or Bitbucket also write or comment
   access.
2. Private repository metadata: names, commit messages (if stored), PR titles, emails.
3. The ODW admin session.
4. Exported share pages.

**Threat statement (issue 85).** Encryption at rest protects tokens against leaks of the DB file and of backups. It
does **not** protect against compromise of the host or container, where the key file is readable. **[Recommendation]**

| Threat (STRIDE) | Scenario | Mitigation | Tag |
|---|---|---|---|
| **S**poofing | Someone on the network reaches the ODW UI | Auth is always on (no `AUTH_MODE=none`, §14 C15). Better Auth, passkey + password, `disableSignUp`. Bind to `127.0.0.1` by default; public exposure needs a TLS reverse proxy. `Host` validated on **every** request against `ODW_PUBLIC_URL` / `ODW_ALLOWED_HOSTS` (DNS rebinding) | [Recommendation] (stack from 14 §6) |
| S | OAuth callback CSRF or code injection | `state` (random, single-use, 10 min TTL, bound to the session) plus PKCE S256 where supported. Exact-match redirect URI | [Recommendation] |
| **T**ampering | A modified DB file or backup injects data | Out of scope: whoever can write `/data` owns the instance. AAD binding stops ciphertext from being swapped between rows | [Recommendation] |
| T | A malicious provider response, e.g. a compromised self-managed GitLab | zod validation of every DTO. `HttpClient` host pinning, manual redirects and `baseUrl` checks (§5.5). Response size caps. No HTML rendering of provider strings | [Recommendation] |
| **R**epudiation | "Did ODW write to my repo?" | Route **allow-list** in `HttpClient` (below), unit-tested. An outbound audit log keeps method, host and route id, never query values or tokens | [Recommendation] |
| **I**nformation disclosure | Tokens in logs, errors, crash dumps | Typed log serializers; pino `redact` only as a backstop (§7.7). No telemetry | [Recommendation] |
| I | Share output leaks a private repo name or email | `ShareViewModel` built by allow-list (§7.5) | [Recommendation] |
| I | DB file or backup copied off the machine | Tokens are encrypted with a key in a separate file on a separate volume, so a DB-only or backup-only leak does not expose tokens. Private metadata in the DB and in Litestream replicas is **plaintext** (§7.6) | [Recommendation] |
| I | Source code fetched by accident | **Route allow-list** (issue 86): each manifest lists every allowed `{category, method, pathPattern, query}`; `HttpClient` rejects anything unlisted, including query parameters and values the route does not allow (fail closed; rev3). GraphQL accepts only build-time **persisted queries** whose hash is registered by the adapter; a schema-aware test asserts that no registered query selects `Blob`, `Tree`, `text` or `object(expression:)`. 03 §4 notes that Contents: read technically allows file reads | [Recommendation]; [Verified] risk 03 §4 |
| **D**enial of service | Huge account (10k repos) | Streaming pages; per-sync caps with a UI warning; large-repo filtered mode (§8.4); SQLite size alert; CPU-heavy analytics in `worker_threads` | [Recommendation] |
| D | Provider bans the token for abuse | Governor (§5.4), backoff, concurrency ≤ 4 | [Recommendation] |
| **E**levation | XSS steals the session | Strict CSP. The API never returns tokens. Re-auth for "export data", "delete everything" and "rotate keys" | [Recommendation] |
| E | Dependency supply chain | pnpm lockfile, `pnpm audit` in CI, no runtime plugin loading, no Octokit plugins (issue 99), minimal image, `USER node`, read-only root FS | [Recommendation] (14 §12) |

**Route categories** (issues 86, 87). Each `allowedRoutes` entry has a category, and each caller may use only its
category: sync code uses `read` and `graphql_read`; the connections module uses `token` (code exchange, refresh) and
`revoke`. Example: GitHub `revoke` = `DELETE /applications/{client_id}/token` and `DELETE
/applications/{client_id}/grant` with Basic auth `client_id:client_secret`; the docs say "Do not send an
Authorization: Bearer header" **[Verified]** [gh-oauth-apps-api] (rev2). Where a provider has no documented revoke
(Bitbucket, OQ-SEC1), the UI shows "revoke manually at <url>". The local credential is deleted even if revocation fails.
**[Recommendation]**

### 7.2 Data inventory and classification

| Data | Source | Class | Stored by default? | At rest |
|---|---|---|---|---|
| Instance app credentials (OAuth client ID/secret, GitHub App private key) | env or `*_FILE` only (issue 98) | **Secret** | **Never written to the DB** | Operator's env / secret files |
| Per-connection secrets: `provider_credential` fields `access_token`, `refresh_token`, `api_token`, `basic_username` (Bitbucket email) | User / OAuth | **Secret** | Yes (required) | AES-256-GCM (§7.3); all deleted on disconnect |
| Admin credentials (passkey public key, password hash) | User | Secret | Yes | Better Auth (hash) |
| Provider account ID, username, avatar URL | API | Personal | Yes | Plain |
| Emails (account, commit author, `repo_seen_sha` authors) | API | **Personal / sensitive** | Yes. Needed for attribution and suggestions | Plain in DB; never in share output |
| Repo names, descriptions | API | Confidential (private repos) | Yes | Plain; redacted in shares |
| Commit SHA, dates, parents, stats, message length, conventional type, co-author refs | API | Internal | Yes | Plain |
| Commit messages | API | **Confidential** | **No** by default (`not_collected`); `store` is opt-in | §7.4 |
| PR titles | API | Confidential | Configurable, default `store` for local listing | §7.4 |
| PR descriptions, comment bodies, diffs, file paths, source code | — | — | **Never collected**; Bitbucket diffstat paths are reduced to sums inside the adapter (issue 18) | — |
| Raw API responses | — | — | **Not stored** (`raw_cache` removed, issue 88) | — |
| Sync logs | System | Internal | Yes, 14-day rotation | Typed serializers |

All classifications are **[Recommendation]**.

### 7.3 Encryption at rest and key management

Adopted from 14 §7. File 14 tags the details [Inferred], so they are not [Verified] here.

- **Cipher.** AES-256-GCM with a 12-byte random IV and a 16-byte tag (`node:crypto`).
- **Key derivation.** HKDF-SHA256 from the master key, **constant salt `odw/v1`**, info = `odw/provider-token/v1`.
  Nothing needed for decryption lives only in the DB. HMAC and share-link sub-keys were removed with the features
  that needed them (issues 90, 94).
- **AAD.** `connection_id ‖ provider ‖ field ‖ keyId`. A ciphertext copied to another row fails to decrypt.
- **Format.** `v1.<keyId>.<iv>.<ct>.<tag>` (base64url).
- **keyId (rev4).** A fingerprint of the key material: the first 8 bytes of HKDF-SHA256 from the master key (salt
  `odw/v1`, info `odw/key-id/v1`), base64url. The server computes it for every key it loads (key file, rotation
  files, env), so a wrong key has a different keyId and fails the boot check below. Rotation file names are
  informational.
- **Key bootstrap (issue 85, single path).**
  1. Default source: `APP_ENCRYPTION_KEY_FILE` (default `/secrets/odw.key`, on a **separate** `/secrets` volume, never
     `/data`). Env names follow 14 (`APP_ENCRYPTION_KEY(_FILE)`, 14 line 349); rev1's `APP_ENCRYPTION_KEYS` is
     dropped (§14 C16).
  2. **Boot order (rev3).** Before it generates or writes any key, the server opens the DB and collects the keyId of every
     `provider_credential` ciphertext. If any keyId has no key (key file, rotation files or env), the process
     exits non-zero with
     `ODW_KEY_MISSING: credentials use keyId <id>; mount the key file at <path>, or run 'odw credentials purge' to delete them and reconnect`
     and writes no key. `odw credentials purge` deletes every `provider_credential` row and marks the connections
     `needs_reauth`. Only when the DB holds no ciphertext and no key exists does the container generate 32 random
     bytes into that file (mode 0600), log the **path** (never the key) and have the setup wizard ask the user to
     confirm that they backed the file up. A silently generated key would make every stored credential
     undecryptable.
  3. `APP_ENCRYPTION_KEY` (env) is a fallback for platforms without files. `odw keygen` prints a key for users who
     want to provide their own.
  4. Rotation keys: additional files `odw.<keyId>.key`; the newest encrypts, all decrypt.
- **Restore.** Restoring a DB needs the matching key file; 14 line 97 already says to back up the key separately.
- **Rotation.** A `secrets.rotate` job re-encrypts every row with the newest key, then reports when the old key can be
  removed.
- **Rejected:** SQLCipher (native build burden; backups and tooling harder); a key in the DB (no protection for DB
  leaks); OS keychain (not available in headless Docker).

### 7.4 Sensitive-field toggles

Rev2 (issue 90): the HMAC mode was removed. Everything it enabled (length, conventional type, co-authors) is now
parsed at ingest into its own columns, and the text is then kept or dropped.

| Field | `store` | `not_collected` | Default |
|---|---|---|---|
| Commit message | Full text | Text discarded after parsing `messageLength`, `conventionalType`, `coAuthors` | **`not_collected`** |
| PR title | Full text (dashboard lists, local only) | Nothing | `store` (never shared) |
| Commit author email | Always stored (attribution) | — | Never exported to shares |
| Repo description | Full | Nothing | `store` |

Switching `store` → `not_collected` nulls the text in existing rows (with a warning), then runs the §7.6 secure-delete
steps. Switching back takes effect on the next sync. **[Recommendation]**

### 7.5 Share and export redaction defaults

**`ShareViewModel` (issue 93).** A separate type in `@odw/reports`, built by **allow-list**: numeric aggregates, enum
labels, template strings, and names the user explicitly revealed (branded `RevealedName`). No provider string enters
it otherwise. The share route fetches it from `GET /api/share/:reportId` and has no access to the dashboard store. A
structural test asserts that every text node in the rendered share comes from the template string table or the
revealed set. **[Recommendation]**

| Element | Default | Toggle |
|---|---|---|
| Private repo names | "Private repo #1…n", numbered by rank, stable per report | Reveal per repo |
| Public repo names | Shown | Hide all |
| Org or workspace names | Hidden for private repos | Reveal |
| Emails, commit messages, PR titles | **Never** included (no toggle) | — |
| Exact counts | Shown | Round to buckets ("1k+") |
| Per-day heatmap, hour-of-day | **Hidden when any private repo contributes**; else shown | Show |
| Username and avatar | Shown | Replace with initials |
| Provider split | Shown | Hide |

Outputs (issue 94):

- **PNG card**, rendered client-side (modern-screenshot) from the `ShareViewModel`. Nothing leaves the machine.
- **"Export static share page"**: a self-contained HTML file rendered from the same view-model, which the user may host
  anywhere. The server never serves public pages.
- Rejected: the rev1 public share link (server-side token, expiry, revocation). It exposed an unauthenticated route on a
  single-user tool for little gain over an exported file.

**[Recommendation]**

### 7.6 Deletion and backups

| Action | Effect |
|---|---|
| Disconnect a connection | `AuthStrategy.revoke` where available (GitHub: §7.1 route categories), else a manual-revoke link (OQ-SEC1). Delete all `provider_credential` rows of the connection. Ask whether to keep or delete collected data |
| Delete a connection's data | Cascade delete of observations, `repo_seen_sha`, PRs, reviews, checkpoints for that `connection_id`. Rebuild canonical rows (§6.3 rebuild diff). Snapshots that reference it are marked stale |
| Delete everything | Drop all tables, `VACUUM`. Docs remind the user to delete backups |
| Export my data | JSON export of domain rows (no secrets), behind re-auth |

**Forensic traces (issue 92).** SQLite's `secure_delete` "is normally off", and applications "that wish to avoid
leaving forensic traces ... should enable the secure_delete pragma ... or else run VACUUM" **[Verified]**
[sqlite-pragma] (rev2). ODW sets `PRAGMA secure_delete=ON` at connection open and runs `PRAGMA
wal_checkpoint(TRUNCATE)` after disconnect, delete or a toggle downgrade. **[Recommendation]**

**Backups.** Default: a scheduled local `VACUUM INTO /backups/odw-<date>.db` with N-day rotation (N = 7
[Assumption]). Litestream is **opt-in**, with a docs warning that replicas hold plaintext private metadata and keep
deleted data until their retention expires; encrypt the target storage (Litestream's own encryption support not
checked, OQ-SEC3). The key file is backed up separately (14 line 97). **[Recommendation]**

### 7.7 Hardening defaults

| Area | Default | Tag |
|---|---|---|
| Auth | Always on, single user. Better Auth with passkey or password; `disableSignUp: true` after the first admin exists | [Recommendation] |
| First-admin bootstrap (issue 95) | Primary: `odw admin create` CLI via `docker compose exec`. Fallback setup token: written to `/data/setup-token` with mode 0600, single-use, expires after 30 min, never logged | [Recommendation] (resolves rev1 OQ-STACK1) |
| Session cookie | `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, 7-day sliding expiry, rotated on login | [Recommendation] |
| CSRF | `SameSite=Lax` + `Origin` check on every non-GET + `Content-Type: application/json` required on API writes. No double-submit token | [Recommendation] |
| Host validation | Every request, GET included, against `ODW_PUBLIC_URL` / `ODW_ALLOWED_HOSTS` | [Recommendation] |
| CSP | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'` (only if Motion needs it, OQ-UI2); `img-src 'self' data: blob:` (avatars proxied, §5.5); `connect-src 'self'`; `frame-ancestors 'none'`; `base-uri 'none'`; `form-action 'self'` plus provider authorize hosts | [Recommendation] |
| Other headers | HSTS (behind TLS), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, minimal `Permissions-Policy` | [Recommendation] |
| TLS | Terminated at a reverse proxy. `X-Forwarded-*` trusted only from a configured proxy CIDR | [Recommendation] |
| Bind | `127.0.0.1:3000` by default in compose | [Recommendation] |
| Login throttling | 5 failed attempts per 15 min per IP, then backoff | [Assumption] (values) |
| Telemetry | **None.** No outbound calls except to configured providers | [Recommendation] (BRIEF) |
| Logs (issue 91) | Provider errors, requests and job payloads are never passed to the logger directly. Only typed serializers (`serializeProviderError`, `serializeJob`, `serializeRequest`) with allow-listed fields. pino `redact` is a backstop with explicit deep paths (`*.headers.authorization`, `err.request.headers.authorization`, `*.token`, `*.access_token`, `*.refresh_token`, `*.client_secret`, `commit.message`, `pr.title`); no blanket `*.message`. A P2 test seeds tokens at depth ≥ 3 and asserts they are absent | [Recommendation]; pino redact path semantics **[Inferred]** per review, not re-checked |

---
## 8. Item 12: Sync architecture

### 8.1 Options considered

| Option | Verdict |
|---|---|
| **SQLite `sync_job` table, one in-process worker loop, boot requeue, croner for schedules** | **Chosen.** No extra services, survives restarts, testable. One process only; no leases or heartbeats (issue 96). (14 §4) [Recommendation] |
| pg-boss | Needs PostgreSQL; ODW is SQLite-only in v1 (14 §4) |
| BullMQ / Redis, or any broker | Violates "no Redis or brokers". One user, about 10⁴ requests a day |
| In-memory queue (p-queue only) | Loses work on restart, and there is no resume |
| Webhooks | Needs a public endpoint and admin rights on repos. Not used in v1; polling only |

### 8.2 Job model

**Sync defaults (issue 16).** Initial range = current year + previous year (so YoY and "continues from last year" work
on day one). Scheduled sync every 6 h [Assumption]; "Sync now" any time. The read path (dashboard, Wrapped, share)
**never calls providers**; a P3 test asserts zero outbound requests while rendering. **[Recommendation]**

| Job type | Unit of work | Enqueued by | Dedupe key |
|---|---|---|---|
| `connection.discover` | `validateConnection`, list repos, owners and branch tips. Mark `accessState` | "Sync now", schedule, connect | `discover:<conn>` |
| `repo.commits` | Per-branch walks of one repo (§8.4); behaviour chosen by `semantics.commitWalk` | `discover` (fan-out, rev4: only repos whose branch set or any branch tip differs from the last complete run, a deleted branch included, or whose last run was incomplete) | `commits:<repo>` |
| `prs` | Authored PRs: connection-level when `semantics.prListing='viewer_authored'`, else per repo | `discover` | `prs:<conn or repo>` |
| `pr.details` | Reviews, review comments, PR commits, merged-at activity for PRs whose `updatedAt` moved | after `prs` | `prd:<canonical pr>` |
| `repo.languages` | Language snapshot | `discover` when `pushedAt` changed, plus monthly | `lang:<repo>` |
| `commit.stats` | Stats for the user's authored SHAs (GitHub batch, opt-in Bitbucket diffstat); for SHAs promoted after an alias confirmation, every column the minimal row lacks (§8.4 step 4) | after `repo.commits` | `stats:<repo>:<batch>` |
| `connection.calendar` | GitHub `contributionsCollection` for one year | daily (current year); monthly or alias change (past years, §6.9) | `cal:<conn>:<year>` |
| `reconcile` | Sweeps (§8.5) | schedule | `recon:<repo>:<kind>` |
| `analytics.rebuild` | Rebuild canonical rows, `commit_attribution`, `ActivityEvent`, report cache | sync completion, alias change | `rebuild:<dev>` |
| `secrets.rotate` | Re-encrypt with the newest key | admin | `rotate` |

Token refresh is **not** a job: the connections module refreshes lazily when `expires_at < now + 5 min`, single-flight
per connection in process (§2.2). **[Recommendation]**

**Claiming.** One process, one worker loop. A job is claimed with `UPDATE sync_job SET state='running', attempt =
attempt + 1 WHERE id = (SELECT id … WHERE state='queued' AND run_after <= :now ORDER BY priority, run_after LIMIT 1)
RETURNING *`. On boot, every `running` row is set back to `queued` (the previous process is gone). The loop runs up to
4 jobs in parallel; a job gets a slot only if its connection has fewer than 2 running jobs. **[Recommendation]**

### 8.3 State machines

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running : claimed
  running --> queued : process restart (boot requeue)
  running --> succeeded : stream exhausted
  running --> partial : some items failed (PartialFailure)
  running --> waiting : RateLimited (run_after = resetAt)
  waiting --> queued : run_after reached
  running --> retry_scheduled : Transient (attempt < max)
  retry_scheduled --> queued : backoff elapsed
  running --> failed : Transient (attempt = max) / InvalidResponse
  running --> blocked_auth : AuthExpired not refreshable / Forbidden
  blocked_auth --> queued : user re-authorizes
  running --> cancelled : AbortSignal
  queued --> cancelled : user cancels
  succeeded --> [*]
  partial --> [*]
  failed --> [*]
  cancelled --> [*]
```

A `sync_run` (one per connection per trigger) is `ok`, `partial`, `failed` or `cancelled` once all its jobs are
terminal. Connection status (`active`, `needs_reauth`, `pending_approval`, `rate_limited`, `error`) is derived from the
latest run and from `blocked_auth` jobs. **[Recommendation]**

### 8.4 Commit walks, checkpoints and incremental strategy

Rev2 rewrites this section as one unit (issues 3, 49, 50, 51, 53, 54, 55, 64, 82). Rev1 walked GitHub history
**filtered by author** and **bounded by date**, then stopped by watermark. That broke three things: emails confirmed
later were never fetched (49), commits authored months ago but pushed late were skipped (50), and force-pushed-away
commits kept counting (51). Rev3 fixes the findings of an independent verification (§18.1): walks are crash-safe
(`closed` rows), the boundary has hysteresis, reachability is a local traversal, and filtered-mode and alias
re-walks are bounded by `rangeStart`. Rev4 fixes a second verification (§18.2): a Bitbucket fallback without
`exclude`, the walk tip in `queryHash`, fan-out on any branch change, and reachability from recorded tips.
**[Recommendation]** for the whole design below.

**Walk model: per-branch frontier closure.**

1. `discover` lists branch tips (GitHub `refs(refs/heads/)`, Bitbucket `refs/branches`, GitLab
   `/repository/branches`; §3). The **walk tip** (rev4) is the SHA this listing returns for the branch; the same SHA
   goes into the cursor's `queryHash` and becomes `lastTipSha` on completion. Each branch walk first evaluates step 3
   on stored rows only. If the pending set is
   already empty (for example, the tip equals `lastTipSha` and its row is `closed`), the walk completes with zero
   requests.
2. Otherwise walk from the walk tip with `fields:'graph'` (SHA, parents, author user ID, author email, author
   and committer dates; no stats). Each page's commits are upserted into `repo_seen_sha` (minimal row, all authors)
   in the page's transaction. The frontier is not persisted: step 3 derives it from stored rows, so a crash loses
   at most the open page.
3. **Termination (rev3).** A row is **old** if `committer_date < rangeStart − 30 d`. Committer dates are not
   monotonic (clock skew, `git am`, `--committer-date-is-author-date`), so one old commit must not end the walk.
   `old_run` is 0 for a row that is not old, else 1 + the smallest `old_run` among its children on the traversal
   from the walk tip (0 at the tip). It is computed as a fixpoint over the traversal, values only decrease, and
   it never rises above the stored value. A row is a **boundary** if it is old and `old_run ≥ K`, K = 100
   [Assumption]; its parents are not followed. A `closed` row is a **stop** unless this traversal lowers its
   `old_run`. The **pending set** M holds the walk tip if it is not stored, plus the unstored parents of
   traversed rows that are neither stops nor boundaries; paging continues while M ≠ ∅.
   - **Completion.** When M = ∅, one transaction sets `closed`, `old_run` and `is_boundary` on every traversed
     row that is not a stop (a `missing_parent` child, below, is written here as a boundary), writes `lastTipSha`
     and `highWatermark`, and clears the cursor. **Writers of these three columns (rev4, complete list):** this
     transaction, for every walk including sweeps and re-walks; a range change (below), which clears `closed`; and
     the full re-walk sweep (§8.5), which clears `closed` on rows with `committer_date ≥ sweepStart` when it
     starts. Page upserts never write them. Only completion *sets* `closed`, so a `closed` row has every ancestor
     stored down to a boundary. A crash or abort before completion leaves the new rows open, and the next attempt
     traverses through them (issue 50).
   - **Stream ends while M ≠ ∅ (rev4).** A stream stopped by Bitbucket's cost cap (`heuristic_stop`) or an abort
     has not ended: the walk stays incomplete and resumes next run. A stream that ends with M ≠ ∅ is handled in
     this order:
     1. If it resumed from a cursor, the cursor is discarded and the walk restarts from the walk tip. This counts
        as a restart for the limit below.
     2. Bitbucket non-main walks exclude `<mainbranch>`, and the main walk runs first. If a cursor-less excluded
        stream ends with M ≠ ∅, the branch is re-walked from the walk tip with `include=<branch>` only. Case A: the
        branch tip is a main commit below main's boundary, so the excluded stream is empty. Case B: the branch
        forked below main's boundary, so its fork parent is excluded and never stored. The re-walk is bounded by
        the same closed/K rule (typically one page), is not a restart, and happens once, because its completion
        closes those rows. The checkpoint records the fallback, so an interrupted re-walk resumes as the re-walk,
        not as the excluded stream. It runs only after main's walk completed in this run; otherwise the branch stays
        incomplete until the next run, so branches do not each re-stream main's unstored history.
     3. Only a cursor-less stream without `exclude` that ends with M ≠ ∅ raises `SyncIssue('missing_parent')` for
        each parent it never returned; that parent's child becomes a boundary. On a shallow or grafted repo this is
        found only at the end of the stream, so it costs a full stream of the branch, plus the resumed or excluded
        stream before it (§15 K12(d)).

     No cap closes rows silently. Treating excluded parents as boundaries instead (rejected) is safe only if each
     lies below a boundary of main's completed walk, and nothing proves that without a request: `exclude` is
     resolved when the request runs, so main may have moved since its walk, and in case A the empty stream does
     not say why the tip is absent.
   - **Why K = 100.** It equals one GitHub page, so hysteresis costs about one extra page per line of history. A
     run of ≥ K commits with falsely old committer dates still hides their ancestors (§15 K12).
   - **Range changes.** Moving `rangeStart` earlier clears `closed` and `lastTipSha` for the repo in one UPDATE;
     moving it later needs nothing.

   This bounds the initial walk and still reaches every commit newer than the boundary, including late-pushed old
   author dates (issue 50).
4. Full `CommitObservation` rows are written for SHAs whose author matches **any** alias (confirmed or suggested);
   stats are fetched afterwards only for SHAs attributed to the user (batched; §8.2 `commit.stats`). When an alias is
   confirmed later, matching `repo_seen_sha` rows are promoted to observations from stored data, and one small
   `commit.stats` batch fills every column the minimal row lacks (stats, message-derived columns, verification,
   raw author date and offset), so a promoted row equals the row a fresh sync would write. The minimal row stores
   `committer_date`, so `dateBasis='committer'` (§6.1) works for promoted rows. No re-walk is needed for
   unfiltered repos (issues 3, 49); filtered repos re-walk from `rangeStart − 30 d` (below).
5. **Reachability (rev3, issue 51; rev4).** A run of a repo is **complete** only if the branch listing paged to
   its end and every listed branch's walk completed; an interrupted `refs` listing makes the run incomplete. A
   complete listing drops the checkpoints of branches it no longer contains; an incomplete one drops nothing. After
   a complete run, a local traversal over stored `parents_json` from the `lastTipSha` each completed walk recorded
   (not the live tips) sets `reachable` on every row it reaches and clears it on all others. A second traversal
   from the default branch's recorded `lastTipSha` sets `on_default_branch`. Both pass through boundary rows, end
   at unstored parents and make no requests. New rows start with `reachable = 1`; only a complete run clears it.
   Given the stored graph, the result depends only on the recorded tips; for every SHA a
   fresh sync would store, it does not depend on the order or schedule of earlier runs (§12 P2; §15 K12).
   Unreachable rows are kept and not counted by default (§6.1 rule 3). Filtered repos
   use the rule under **Filtered mode** below.

**Why this terminates and is complete.** A branch walk ends when its pending set is empty: every path from the tip
reaches a row that is stored and closed, a boundary, or a root. A late-pushed branch reaches closed history at its
fork point, so all its new commits are visited whatever their dates. If the cursor is lost, the walk restarts from
the tip: stored open rows are re-streamed, which costs at most the pages already fetched. After 3 restarts without
completion, or when a repo's runs stay incomplete for 5 consecutive runs (rev4) [Assumption: both limits], the job
raises `SyncIssue('walk_not_converging')` (§15 K12). Cost-capped runs count as incomplete, so a very large first
Bitbucket sync can raise it alongside `heuristic_stop`. **[Recommendation]**

**Per provider.**

| Provider | Walk | Ordering and filters | Tag |
|---|---|---|---|
| GitHub | `Repository.ref(name).target.history(first: 100, after:)` per moved branch, **no `since`, no `until`, no author filter** in the default (unfiltered) mode | GraphQL connection; frontier closure terminates | Endpoints **[Verified]** 03 §7. Unfiltered walk and cost: **[Recommendation]**, cost OQ-PERF1 |
| GitHub, large repos | If a repo's unfiltered volume exceeds a threshold (default 20,000 commits/year [Assumption], OQ-PERF2), switch that repo to **filtered mode**: primary filter `author:{id}` (issue 55), plus one pass per confirmed email not linked to the account (`author:{emails:[…]}`); routine runs use `since = highWatermark − 30 d`; a **rangeStart-bounded re-walk** (`since = rangeStart − 30 d`, every branch and pass) runs weekly and inside the monthly sweep [Assumption]; no `until` | `CommitAuthor{id, emails}`, "id takes precedence" **[Verified]** 03 §7. A coverage caveat is shown on the repo. Alias confirmation changes `authorFilterHash` and enqueues a targeted re-walk of the new email pass with lower bound `rangeStart − 30 d`, never the watermark (issue 49) | [Recommendation] |
| Bitbucket | Per branch from `refs/branches`: `/commits?include=<branch>&exclude=<mainbranch>` for non-main branches, `/commits?include=<mainbranch>` for main; a non-main branch whose excluded stream ends with M ≠ ∅ is re-walked with `include=<branch>` only (step 3, rev4) | Topological, newest first, "similar to git log --all" for `/commits/` **[Verified]** [bb-spec] (rev2; issue 53). No date filter (04 §7). Frontier closure applies directly. The rev1 "page of old commits" rule is now only a **cost cap**, emitting `SyncIssue('heuristic_stop')`; a capped walk stays incomplete and resumes next run (step 3) | `include`/`exclude` **[Verified]** [bb-spec]; per-branch use **[Recommendation]** |
| GitLab (P7) | Per branch from `/repository/branches`: `/repository/commits?ref_name=<branch>&per_page=100` | No `since` (a server-side date filter would drop commits from the parent chain, so step 3 could not complete) and never `until` (issue 54); frontier closure as above | **[Verified]** 05 §7, §12; [gl-branches] |

**Filtered mode (rev3).** An author-filtered history does not return other authors' parents, so steps 3 and 5 do
not apply: a filtered walk pages until the provider's stream ends, and every returned row gets
`seen_run_id = runId`. Reachability comes only from the latest complete rangeStart-bounded re-walk of all branches
and passes (complete includes a complete branch listing, as in step 5; rev4): returned rows get `reachable = 1`, and rows whose author **and** committer dates are both
≥ `rangeStart − 30 d` but that were not returned get `reachable = 0`, whichever date `since` filters on (03 OQ4,
**[Unverified]**). The default-branch pass sets `on_default_branch` the same way. Routine runs and targeted
re-walks never clear reachability. Routine filtered runs skip a branch whose tip equals `lastTipSha`;
re-walks do not. Residual risk: late pushes older than the routine window, and force-pushes,
show up to 7 days late (§15 K13). **[Recommendation]**

**Initial range (issue 54).** No server-side `until` anywhere: future-dated and clock-skewed commits must still be
reached. The initial lower bound is the boundary rule above (`rangeStart − 30 d`); analytics filters on the chosen
date. **[Recommendation]**

**Checkpoint rules (issues 64, 82).**

- **Cursor.** Persisted **after** the page's rows are upserted, in the same transaction. A page never sets `closed`;
  only step 3's completion does. Each cursor stores the `queryHash` of the query that produced it; a mismatch on
  resume (changed branch, walk tip SHA (rev4), filter, page size or API version) discards the cursor and restarts that branch walk from
  the tip. Stored open rows are not stops, so nothing fetched before is skipped.
- **Watermark.** `highWatermark := walkStartedAt`, taken from the provider's `Date` header (`Page.serverDate`) or the
  local clock, set only when the walk completes. It never comes from commit dates, which can be in the future. The
  largest commit date seen is stored as `maxObservedDate` for diagnostics; a date > now + 1 day raises
  `SyncIssue('future_dated_commit')`.
- **Lists that are not graphs** (PRs, reviews) use `updatedSince = highWatermark − overlap`, overlap 7 days
  [Assumption].

**PRs and reviews.**

| Provider / stream | Initial | Incremental | Tag |
|---|---|---|---|
| GitHub PRs | `viewer.pullRequests(states: all, orderBy: CREATED_AT DESC)`, stop at `createdAt < rangeStart` | `orderBy: UPDATED_AT DESC`, stop at `updatedAt < highWatermark − overlap` (issues 38, 61); open PRs re-fetched each run | `orderBy` fields **[Verified]** 03 §8; authored semantics **[Inferred]**, client-side `author.id` filter (§3) |
| GitHub reviews | `PullRequest.reviews` per PR via `pr.details`; review contributions per year as a cross-check | Year windows are aligned to the **developer timezone** (`from`/`to` = local midnight converted to UTC). The previous year is refreshed until Jan 15 to catch late data (issue 62) | **[Verified]** 03 §9; windows [Recommendation] |
| GitHub calendar | One `contributionsCollection(from, to)` per calendar year (≤ 1 year span) | Current year daily; past years monthly or on alias change | **[Verified]** 03 §11; span observed live, not in docs (01 §4.2) |
| Bitbucket PRs | Per repo `/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&q=updated_on>=…&fields=%2Bvalues.participants&pagelen=50` | `q=updated_on>={highWatermark − overlap}` | **[Verified]** 04 §8, strategy |
| Bitbucket merged-at, reviews | `/pullrequests/{id}/activity` for merged PRs or PRs with the user as participant | Only PRs whose `updated_on` moved | **[Verified]** 04 §8-§9 |
| Bitbucket line stats (opt-in) | `/diffstat/{sha}` for the user's own non-merge commits; summed in the adapter | New SHAs only | **[Verified]** 04 §7, strategy. Opt-in [Recommendation] |
| GitLab MRs (P7) | `/merge_requests?scope=created_by_me&created_after` + per-project MRs for reviews | `updated_after` | **[Verified]** 05 §8 |
| All: languages | On first sight | When `pushedAt` / `updated_on` changed, plus a monthly snapshot | [Recommendation] |

### 8.5 Reconciliation sweeps

| Sweep | Schedule | Action |
|---|---|---|
| Reachability | Every complete commit run | §8.4 step 5: local traversal, no requests. Filtered repos use their rangeStart-bounded re-walk (§8.4 Filtered mode). Unreachable SHAs are kept, flagged, and excluded by default |
| Filtered re-walk | Weekly, and inside the monthly full re-walk [Assumption] | `since = rangeStart − 30 d` on every branch and pass of a filtered repo; recomputes its reachability (§8.4) |
| Full re-walk | Monthly, plus on demand ("Rebuild year") | **Sweep years** (rev3): the current year, the previous year, and every year named by a "Rebuild year" request or by a report created since the last sweep (years in the developer timezone). A sweep year before `rangeStart` first moves `rangeStart` (§8.4 step 3). With `sweepStart` = Jan 1 of the oldest sweep year − 30 d, the sweep clears `closed` on stored rows with `committer_date ≥ sweepStart` when it starts and treats them as unstored until the walk returns them again, so step 3 re-streams that part of every branch, even when its tip is unchanged; older closed rows stay stops. Detects missed history after outages |
| PR reconcile | Weekly | Re-fetch PRs open at the last sync; replace derived reviews per canonical PR (§4.3) |
| Snapshot staleness | After every rebuild | Snapshots whose numbers would change (late pushes, deletions, alias changes) get a "stale: N commits changed" note (§6.3) |
| Access check | Every discover | Repos missing from discovery for 2 consecutive runs **and** returning 404 → `accessState='lost'` |

**[Recommendation]**

### 8.6 Retries, backoff, governor interaction

- **Transient errors.** Exponential backoff with full jitter: base 2 s, factor 2, cap 15 min, max 6 attempts. Then
  `failed`, with a `SyncIssue`.
- **Rate limits.** `RateLimited` errors do **not** consume attempts. The job moves to `waiting` with
  `run_after = resetAt`. Without `resetAt` (Bitbucket), it waits for the governor's estimate, at least 60 s
  (**[Verified]** [rest-rl] for GitHub secondary limits).
- **Per-request retries** inside `HttpClient`: at most 2 immediate retries on network errors and 502/503/504. There is
  no Octokit and no throttling plugin; the governor is the only waiting mechanism (issue 99).

All values are **[Assumption]** tunables, not provider facts.

### 8.7 Error handling table

| Case | Detection | Job effect | Connection effect | User-visible message |
|---|---|---|---|---|
| **401** | Status 401, or OAuth `invalid_token` | One single-flight refresh, then retry; else `blocked_auth` | `needs_reauth` | "{displayName} connection expired. Reconnect." |
| **Refresh revoked** | `invalid_grant`, or refresh token expired (Bitbucket: 3 months unused, **[Verified]** 04 §2) | `blocked_auth` for all jobs of the connection | `needs_reauth`; credential rows cleared | "Access was revoked or expired" |
| **PAT pending approval** | `validateConnection` sees only public resources for a fine-grained PAT targeting an org (03 line 90) | Private repos skipped | `pending_approval`, `SyncIssue('pat_pending_approval')` | "Your token awaits org approval; only public repos are visible" |
| **403, permission** | §5.3 rows 5 and 11 | Job `partial` for that repo | `SyncIssue('missing_scope')` | "Token lacks permission X for repo Y" with a fix link |
| **403, SSO or org policy** | §5.3 row 4 | Repo or org skipped | `SyncIssue('sso_required')` | "Authorize this token for SSO in org Z" |
| **Rate limit** | §5.3 rows 1-3, 6-7, 10, 12 | `waiting` | `rate_limited`, ETA shown | "Paused until 14:05 (GitHub rate limit)" |
| **404** | Known repo or PR | Repo → recheck on next discover; PR → mark deleted | `SyncIssue('access_lost')` after confirmation | "Repo no longer accessible. Data kept." |
| **5xx / GraphQL timeout** | 500-504 | `retry_scheduled`; GraphQL page size halved | none unless persistent | Only after the final failure |
| **Network** | DNS, ECONNRESET, TLS, timeouts | `retry_scheduled` | After 3 failed runs: `error` | "Cannot reach gitlab.example.com" |
| **Repo deleted** | Discovery missing + 404 | Jobs cancelled | `accessState='deleted'`; history kept | Badge on the repo |
| **Bitbucket workspace-scoped token** | 403 on other workspaces' repos | Workspace skipped | `SyncIssue('workspace_scope')` | "This token only covers workspace W" — detection rule **[Assumption]** (04 line 341 [Inferred]; issue 47) |
| **Partial GraphQL data** | `data` + `errors` | Page accepted; paths recorded | `SyncIssue` | In "sync details" |
| **Schema mismatch** | zod failure | `failed` (no retry) | `SyncIssue('adapter_bug')` | "Unexpected response from provider; please report" |

**[Recommendation]**. Detection details are in §5.3.

### 8.8 Provider isolation, idempotency, cancel and resume

- **Isolation.** Each connection has its own job slots (≤ 2 running) and failure state; governor buckets are per
  provider user (§5.4). One provider's 429 or outage never blocks another provider. **[Recommendation]**
- **Idempotent upserts.** Natural keys (§4.2). `ON CONFLICT DO UPDATE` sets only provider-owned columns, never
  user-owned ones (exclusions, alias confirmations, groups). Immutable facets (createdAt, isFork, mergedAt) merge
  monotonically and raise `immutable_field_changed` instead of being overwritten (§6.3, issue 65). Canonical tables
  are derived and rebuildable.
  **[Recommendation]**
- **Cancel.** "Cancel sync" aborts the run's `AbortController`; in-flight fetches abort; jobs move to `cancelled`;
  checkpoints keep the last committed cursor.
- **Resume.** A resumed walk starts from the persisted cursor if its `queryHash` matches and it is younger than a TTL
  (GitHub cursor lifetime is not documented, **[Assumption]**); otherwise it restarts that branch walk from the tip.
  Rows of the lost attempt are open, not stops, so they are re-streamed; a restart costs at most the pages already
  fetched (§8.4 step 3). **[Recommendation]**
- **Restarts.** One process (issue 96). On boot, `running` jobs are requeued. Splitting web and worker into separate
  containers is out of scope for v1. **[Recommendation]**

---
## 9. Item 13: UI/UX concept

### 9.1 Information architecture

| Route | Purpose | Notes |
|---|---|---|
| `/setup` | First-run wizard: admin account (or `odw admin create`), confirm the key file is backed up, timezone, first connection, first-run email review (§6.4) | Closed after completion |
| `/` Dashboard | Period selector (year, month, custom), provider and repo filters, KPIs, heatmap, charts, per-provider panels | Default landing; reads local data only |
| `/wrapped/:reportId` | Full-screen story (11 screens); period and filters stored in `report_snapshot.config_json` (issue 4) | Keyboard, swipe and click navigation |
| `/reports/monthly/:yyyy-mm` | Monthly report: same metrics over a one-month period; screens with unmet preconditions skipped | |
| `/wrapped/:reportId/share` | Share composer with privacy toggles and a live preview | PNG card or static HTML export (§7.5) |
| `/repos` | Repo table: include or exclude (SHA-set or this copy), scope per repo, access state, filtered-mode badge, groups (mirror sets, lineages) | |
| `/identity` | Aliases: confirmed, suggested, rejected, with evidence counts | Changes trigger `analytics.rebuild` |
| `/connections` | Connect or disconnect, capabilities per connection (N/C/U with reasons), token expiry, opt-ins declared by the manifest (e.g. Bitbucket line stats) | |
| `/sync` | Runs, jobs, issues, rate-limit ETA, "Sync now", "Cancel", "Rebuild year" | |
| `/settings` | Privacy toggles (§7.4), share defaults (§7.5), theme, motion, data export and delete | Re-auth for destructive actions |
| `/about-data` | Plain-language methodology: scope, dates, dedup, languages, calendar vs commits | Linked from every caveat chip (02 §3 L8 "About this data") |

**[Recommendation]**

### 9.2 Dashboard layout

| Row | Content | Data | Unavailable behaviour |
|---|---|---|---|
| Header | Year selector, scope selector ("All branches" / "Default branch"), provider filter chips, last sync time + status | settings, `sync_run` | Stale sync gives an amber "as of" chip |
| KPI tiles (8) | Commits, active days, current streak, longest streak, active repositories, PRs merged, reviews given, lines changed (issue 20) | §6.2 | Tile states, see §9.5 |
| Activity heatmap | 53×7 SVG of active days (user timezone), with a toggle labelled by `semantics.calendarLabel` that switches the data source, never sums | `ActivityEvent`, `contribution_day` | The calendar toggle is hidden when no connection has `contributionCalendar` |
| Time charts | Monthly bars, weekday × hour punch-card (ECharts) | `activityAt` | Punch-card flags `dateKind:'unknown'` share |
| Repos and languages | Top repos (bar), languages (stacked bar + caption) | §6.6 | Coverage note |
| PRs and reviews | PR funnel (opened → merged), lifetime median/p90, review donut | §6.2 | Per-provider partial states |
| Provider split | Per-provider column cards with a capability legend | §6.2 cross-provider | Unavailable cells hatched |
| Sync issues | Collapsed list of `SyncIssue`s | `sync_issue` | — |

### 9.3 Wrapped screens

**Shared rules:**

- Every screen has a precondition. If the precondition fails, the screen is **skipped** rather than showing a zero
  superlative.
- Every screen has an "About this number" affordance that opens the method and coverage.

**[Recommendation]**

| # | Screen | Content | Data needed | Capability fallback | Animation (reduced-motion variant) |
|---|---|---|---|---|---|
| 1 | **Welcome** | "{name}'s {year} in code", avatar, connected-provider logos, scope label | profile, connections, settings | Always shown. If coverage < 1: "Some data could not be collected" | Logo stagger-in, gradient sweep (static fade) |
| 2 | **Total activity** | Commits (headline), active days, PRs, reviews; "at least" when coverage < 1 | §6.2 totals | If commits are unavailable everywhere: lead with PRs. If nothing is available: abort the Wrapped and show a "connect a provider" state. | Count-up numbers (final values shown at once) |
| 3 | **Busiest month** | Month name, count, mini 12-bar chart | monthly buckets | Skipped if total = 0, period < 2 months, or the coverage blocking rule fires (§6.2) | Bars grow, the peak glows (static chart) |
| 4 | **Busiest day** | Peak date + weekday distribution + hour-of-day | daily buckets, author times | Hour sub-panel hidden if > 50 % of commits have `dateKind:'unknown'` | Clock-hand sweep (static) |
| 5 | **Longest streak** | Streak length clipped to the period (§6.2), dates, mini heatmap; "continues from the previous period" flag (`continuesFromPreviousPeriod`); current streak if active | active days | Skipped if longest < 3. "May be longer" note if coverage gaps overlap | Heatmap cells light up in sequence (all lit) |
| 6 | **Top repositories** | Top 5 repos by commits with share bars; private names redacted per settings | per-repo counts | Shown if ≥ 2 repos with activity, otherwise a single-repo variant | Bars slide in (static) |
| 7 | **Languages** | Top 5 languages with shares + caption on method; `basisMix` note | §6.6 | Skipped if language coverage < 0.3. Repos whose provider reports `languageMeasure='label'` (today Bitbucket, §6.6) produce the "approximate" caption. | Donut draw (static donut) |
| 8 | **PR achievements** | PRs opened, merged, median time to merge, biggest PR (by lines if available, else by commits) | PRs, `mergedAt`, stats | Lifetime hidden when `mergedAt` is unavailable for > 50 %. "Biggest PR" hidden when stats are unavailable. Skipped if 0 PRs. | Funnel animation (static) |
| 9 | **Across your providers** (BRIEF's "GitHub vs Bitbucket", generalized) | Venn cells of commits (§6.2), PRs, reviews per provider; capability footnotes from manifests | per-provider aggregates | Shown only with ≥ 2 connected providers that each have activity. Unavailable metrics shown as hatched, not 0. | Split-screen slide (static) |
| 10 | **Archetype** | Archetype name, illustration, "because" line with the numbers, runners-up | §6.8 | Fallback "Builder" with an honest "not enough data for a specific archetype" when the minimum data is not met | Card flip (cross-fade) |
| 11 | **Final summary** | Shareable card: 6 KPIs, mini heatmap, top language, archetype. Buttons: Share, Download PNG, Print/PDF, Replay. | all above, via the `ShareViewModel` (§7.5) | Hides tiles whose data is unavailable rather than showing 0 | Collage assemble (static) |

The screen count is 11; with preconditions, a quiet year may show 4 to 6. **[Recommendation]**

### 9.4 Share cards and privacy controls

- **One renderer.** The same React components render on screen and into the export DOM (02 §3 L10, "one renderer for screen and export"). `modern-screenshot` captures them client-side to PNG. All fonts and images are same-origin:
  avatars are proxied through `/api/avatar/:conn` (14 §9, CORS) with the §5.5 guards.
- **Formats.**
  - 1080×1920 (story)
  - 1200×630 (link preview)
  - 1080×1080 (square)

  Print/PDF uses the browser print dialog with print CSS (14 §9).
- **Composer.**
  - Renders only from `ShareViewModel` (§7.5); "Export static share page" writes the same view-model into one HTML file.
  - Toggles from §7.5, plus a live preview.
  - A "what's in this image" checklist lists every text string the card will contain, so the user can verify that
    nothing private is included.
- **Rejected:**
  - Server-side Satori/resvg (MPL-2.0; 14 excludes it by default, conflict §14).
  - Playwright screenshots in production: a heavy image with a browser attack surface.
  - Remotion videos: licence risk (02 §0, §2.6).

**[Recommendation]**

### 9.5 Visual language: unavailable vs not collected vs zero

| State | Tile treatment | Text | Accessibility |
|---|---|---|---|
| Available, non-zero | Solid, accent colour, number | value | Number read as-is |
| Available, **zero** | Solid, neutral colour, **"0"** | "0 PRs merged" | "zero" |
| **Unavailable** | Diagonal hatch pattern, muted, icon `⊘`-style glyph (SVG, not an emoji), **no number** | "Not available on {displayName}" plus the reason string from the provider manifest (§5.2), e.g. "Not available on Bitbucket" | `aria-label` built from the same manifest strings, e.g. "Not available: Bitbucket does not provide language bytes" |
| **Not collected** (opt-in off / not synced yet) | Dashed outline, call to action | "Not collected. Enable line stats" | Button is focusable |
| Partial (coverage < 1) | Solid with a `≥` prefix and a corner badge | "≥ 1,204 commits, 3 repos missing" | Badge text included in the label |

Hatch plus text means the distinction never relies on colour alone (WCAG 1.4.1). **[Recommendation]**

### 9.6 Themes, accessibility, motion

| Area | Decision | Tag |
|---|---|---|
| Themes | Light, dark, system. Wrapped has its own palette set (per year) with WCAG AA contrast checked in CI by an axe-core Playwright test. | [Recommendation] |
| Heatmap colours | A sequential palette with ≥ 3:1 contrast between adjacent non-empty steps against the background; the empty level differs from the "unavailable" hatch | [Recommendation] |
| Keyboard | Wrapped: ←/→, Space, Esc; focus visible; every screen has an `h1` | [Recommendation] |
| Screen readers | Each screen has an `aria-live="polite"` summary sentence; charts have tabular fallbacks (`<table>` visually hidden) | [Recommendation] |
| Reduced motion | `MotionConfig reducedMotion="user"` plus `useReducedMotion()` for count-ups. No autoplay; the user advances screens. Final values are visible without animation. | [Verified] API exists, 14 §8 / OQ 9 (import path `motion/react` inferred). [Recommendation] use. |
| Autoplay | Off by default; optional with a pause control (WCAG 2.2.2) | [Recommendation] |
| Fonts | Inter + JetBrains Mono via Fontsource (self-hosted, OFL) | [Recommendation] (14 §9, §13) |
| i18n | English first; strings externalized; dates and numbers via `Intl` in the user's locale | [Recommendation] |

### 9.7 Responsive layout (issue 30)

| Breakpoint | Dashboard | Wrapped | Share composer |
|---|---|---|---|
| < 640 px (phone) | One column; KPI tiles 2 × 4; heatmap scrolls horizontally with the current month in view; punch-card becomes a weekday bar + hour bar | Full-screen, swipe navigation, safe-area insets | Preview above toggles; export sizes unchanged (fixed pixel canvases) |
| 640-1024 px (tablet) | Two columns; charts stack under KPIs | Full-screen, tap zones left and right | Side-by-side if ≥ 900 px |
| > 1024 px (desktop) | Grid as in §9.2 | Centred 9:16 stage with keyboard hints | Side-by-side |

Touch targets ≥ 44 × 44 px; no hover-only information; charts keep their tabular fallbacks at every size.
**[Recommendation]**

---
## 10. Item 14: Tech stack decision

Taken from file 14. Versions are as verified there on 2026-12-05 (npm, docs or tarball). The choice of each one is a
**[Recommendation]**. Constraint: **no Redis, no message broker, no second database service in the default
deployment.**

| Area | Choice | Version (14) | Licence | Main reason | Rejected alternatives | 14 § |
|---|---|---|---|---|---|---|
| Runtime | Node.js LTS | 26 (floor 24) | MIT | LTS; Vitest 5 and better-sqlite3 13 engine floors | Other runtimes not evaluated in 14 | §0 |
| HTTP framework | Hono + `@hono/node-server` | 4.13 / 2.1 (**not** the Hono 5 RC) | MIT | Small, explicit middleware, one process with the worker | Next.js 16 standalone (documented alternative; worker bundling unclear, 14 OQ 6), Fastify 5 (equal to Hono in 14; Hono chosen for the Better Auth handler style) | §1 |
| Frontend | Vite + React SPA, React Router | Vite 8, React 19, React Router 8 | MIT | Static build served by Hono; no SSR needed | Next.js (see above) | §1 |
| Database | SQLite via better-sqlite3, WAL, `secure_delete=ON` (§7.6) | 13.2 | MIT | Zero-ops, file backups, single user | PostgreSQL (not in v1; no Compose profile, no second dialect to test, issue 99), `node:sqlite` (still RC) | §2 |
| ORM | Drizzle ORM + drizzle-kit, SQLite dialect, behind repository interfaces | 0.45.4, **pinned** (1.0 RC changes migrations) | Apache-2.0 / MIT | Typed schema, SQL migrations | Kysely (reconsider if PG becomes v1), Prisma 7/8-RC (codegen, CLI/client version split) | §3 |
| Jobs | `sync_job` table, one process, boot requeue of `running` rows (§8.1) + `croner` (`protect: true`) + `p-limit` | croner 11 | MIT | No Redis; restart-safe without leases | pg-boss (PG 13+ only), graphile-worker (PG only), BullMQ (Redis), Workflow SDKs | §4 |
| GitHub client | Native `fetch` through `HttpClient` (§5.2) + zod 4 + persisted GraphQL documents | Node core / zod 4 | MIT | One retry and wait policy (the governor), route allow-list cannot be bypassed by a plugin (issue 99) | `@octokit/core` + throttling/retry/paginate plugins (14 §5's pick; rejected here because the plugins add a second waiting policy and their own request paths, §14 C17, ADR-018) | §5 |
| Bitbucket client | Native `fetch` + zod 4 + `openapi-typescript` types from `swagger.v3.json` | zod 4 | MIT | No official TS SDK found | A generated full client from Swagger 2.0 (openapi-typescript 7 does not accept 2.0) | §5 |
| App auth | Better Auth + passkey plugin, `disableSignUp` | 1.7 | MIT | Maintained; passkeys | Auth.js (now under Better Auth), Lucia (deprecated) | §6 |
| Crypto | `node:crypto` AES-256-GCM + HKDF (salt `odw/v1`), key from `APP_ENCRYPTION_KEY_FILE` (auto-generated) or `APP_ENCRYPTION_KEY`; `SESSION_SECRET` (name per 14 line 349; its use as the Better Auth secret is **[Inferred]**) | Node core | — | No dependency | SQLCipher (see §7.3) | §7 |
| Logging | pino; typed log serializers first, `redact` paths as a backstop (§7.7) | 10.4.0 (14 §13.1) | MIT | Structured logs with built-in redaction paths (**[Inferred]**: redact semantics not re-fetched, see §17 note) | Not compared in 14 | 14 §13.1 |
| Charts | Apache ECharts (tree-shaken `echarts/core`) + hand-rolled SVG heatmap for Wrapped and share | 6.1 | Apache-2.0 | Calendar heatmap + all chart types; SVG | Recharts (no heatmap), Nivo calendar (stale), visx (more code) | §8 |
| Animation | Motion (`MotionConfig reducedMotion="user"`) | 15 | MIT | Story transitions, reduced-motion support | CSS-only transitions (less control over shared-element transitions) | §8 |
| Share image / PDF | `modern-screenshot` (client PNG) + print CSS | 4.7 | MIT | Data stays in the browser | Satori + resvg (MPL-2.0, opt-in only), Playwright in prod, sharp (LGPL libvips) | §9 |
| Fonts | Fontsource Inter, JetBrains Mono | 5.3 | OFL-1.1 | Self-hosted, same-origin for screenshots | Third-party font CDN (outbound call; breaks same-origin capture) | §9 |
| Monorepo | pnpm workspaces + dependency-cruiser | pnpm 12, depcruise 18 | MIT | Fewest tools; enforced boundaries | Turborepo (later, for caching; `turbo boundaries` experimental), eslint-plugin-boundaries (optional IDE feedback) | §10 |
| Tests | Vitest, MSW (`msw/node`), fast-check, Playwright | 5 / 3 / 4 / 1.65 | MIT / Apache-2.0 | Standard; MSW intercepts the `fetch` used by every adapter's `HttpClient` | Not compared in 14 | §11 |
| Container | `node:26-trixie-slim`, multi-stage, `pnpm deploy --prod`, tini, `USER node`, node-fetch HEALTHCHECK, `read_only` + tmpfs, `/data` volume | — | — | Official image guidance | Alpine (possible; musl prebuilds exist) | §12 |
| Backup and restore | Scheduled `VACUUM INTO /backups/odw-<date>.db` (7-day rotation [Assumption]); restore = stop, copy file to `/data/odw.db`, start; the key file is backed up **separately** (§7.3). Optional Litestream (Compose profile `backup`, opt-in, plaintext replicas warning, OQ-SEC3) | Litestream 0.5.19 | Apache-2.0 | File-level, no service | Litestream on by default (replicas would hold plaintext metadata) | §2 / §12 |
| Project licence | Apache-2.0 + `THIRD_PARTY_NOTICES` | — | — | Patent grant | MIT (acceptable) | §13 |

Timezone handling in `@odw/domain` (ADR-011): IANA conversion is needed for bucketing. 14 does not select a library.
The options are `Intl.DateTimeFormat` with `timeZone` (no dependency, enough for "which local date is this instant"),
the `Temporal` API (whether it is available unflagged in Node 26 was **not found in the research files**,
OQ-STACK3), or `date-fns-tz`. **[Recommendation]** Use `Intl.DateTimeFormat#formatToParts` behind a tiny
`toLocalDate(instant, tz)` helper, with property tests over DST transitions. This adds no dependency.

---

## 11. Item 15: Repository structure

```text
open-developer-wrapped/
├─ apps/
│  ├─ server/                 # Hono API, Better Auth, composition root, job runner, croner schedules, static SPA serving
│  │  └─ src/
│  │     ├─ routes/  auth/  jobs/
│  │     ├─ connections/      # connect, refresh single-flight, disconnect, revoke (§2.2)
│  │     ├─ secrets/          # key bootstrap, seal/open, HKDF (§7.3); formerly packages/crypto
│  │     ├─ cli/              # odw admin create, odw keygen, odw credentials purge
│  │     ├─ providers.ts      # the only file that lists adapters (registry wiring)
│  │     └─ main.ts
│  └─ web/                    # Vite React SPA: dashboard, wrapped, share composer, settings
│     └─ src/
│        ├─ routes/  screens/  components/  share/  api-client/
│        ├─ ui/               # design tokens, tile states, heatmap SVG, chart wrappers (formerly packages/ui)
│        └─ capability-presentation/   # the only web folder that may name a provider (§5.7 gate)
├─ packages/
│  ├─ domain/                 # types incl. capability types, Availability<T>, identity rules, time utils (pure, no I/O)
│  ├─ analytics/              # pure metric functions, dedup, streaks, languages, insights, archetypes
│  ├─ reports/                # Wrapped + dashboard view-models, ShareViewModel (allow-list)
│  ├─ provider-sdk/           # contract, manifest, registry, errors, HttpClient, RateGovernor, paginators, testkit
│  ├─ provider-github/
│  ├─ provider-bitbucket/
│  ├─ provider-gitlab/        # P7
│  ├─ sync/                   # job handlers, frontier walks, checkpoints, normalization, upserts
│  └─ db/                     # Drizzle schema (SQLite), migrations, repository implementations
├─ fixtures/                  # synthetic and sanitized API responses (per provider), fixture personas
├─ scripts/                   # record-fixtures.ts (dev-only, redaction), licence audit, canary (opt-in, local)
├─ docs/                      # research/, adr/, and the BRIEF §15 set: architecture, provider-guide, auth-setup,
│                             #   github-setup, bitbucket-setup, self-hosting, docker, env-reference, security,
│                             #   privacy, api-limitations, dev-setup, testing, backup-restore, about-data
├─ docker/                    # Dockerfile, compose.yaml (profile: backup), Caddy example
├─ .dependency-cruiser.cjs
├─ .env.example               # names only, no values (14 line 349)
├─ pnpm-workspace.yaml
├─ LICENSE                    # Apache-2.0
├─ THIRD_PARTY_NOTICES
├─ README.md
├─ CONTRIBUTING.md            # includes "how to add a provider" and the fixture redaction rules
├─ CODE_OF_CONDUCT.md
└─ SECURITY.md                # private vulnerability reporting, supported versions
```

Rev1's `packages/crypto` and `packages/ui` were folded into `apps/server/src/secrets` and `apps/web/src/ui` (issue 99:
fewer packages, the same boundaries enforced by path rules). The Postgres Compose profile is gone (issue 99, OQ-PROD2).
**[Recommendation]**

**Dependency rules** (dependency-cruiser `forbidden` rules, checked in CI; violations fail the build):

| # | Rule | Reason |
|---|---|---|
| R1 | `packages/analytics` may import **only** `packages/domain` (plus pure utility deps on an allow-list) | Analytics is provider-agnostic and testable without I/O |
| R2 | `packages/domain` imports no workspace package and has no runtime dependency (Node built-ins and `Intl` only). No exceptions: capability types live here (§3.1) | Stable core |
| R3 | `packages/provider-*` may import only `provider-sdk` and `domain`; **no provider imports another provider** | Isolation; the GitLab demo gate |
| R4 | `packages/provider-*` must not import `db`, `sync`, `analytics`, `reports`, or anything under `apps/` | Adapters cannot persist, decide metrics or read secrets |
| R5 | `apps/web` must not import `db`, `sync`, `provider-*`, or `apps/server/**` (so not `secrets` or `connections`) | Secrets and server code never reach the bundle |
| R6 | `packages/reports` imports `analytics` and `domain` only | View-models stay pure |
| R7 | `packages/sync` must not import `analytics` or `reports` (it enqueues `analytics.rebuild` by job type, not by import) | Keeps sync and metrics independent |
| R8 | No package imports from `apps/*` | Apps are leaves |
| R9 | No circular dependencies (depcruise `no-circular`) | Hygiene |
| R10 | Only `provider-sdk`'s `HttpClient` may import `undici` or call global `fetch` in server code (lint rule `no-restricted-globals` + depcruise); the avatar proxy uses `HttpClient` too | Route allow-list cannot be bypassed |
| R11 | `apps/server/src/connections` may import `provider-sdk`, `db`, `domain` and `apps/server/src/secrets`; never `analytics` or `reports`. Only `connections` may import `secrets`. `packages/sync` never imports `apps/*` (R8); it receives credentials through an injected `CredentialSource` interface defined in `provider-sdk` and implemented by `connections` | Credentials stay in one module |
| R12 | Outside `packages/provider-*`, only `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/` may contain provider ids as literals (grep check, §5.7 step 12, issue 97) | The P7 gate is testable |

**[Recommendation]** (R1, R3 and R5 extend 14 §10's proposed rules; R11 and R12 are new in rev2).

---
## 12. Item 16: Roadmap

Phases are ordered by risk:

- The contract and the truth model come first.
- GitHub is the first provider: richest data, best documented.
- Analytics are validated on one provider before the hardest provider arrives.
- Bitbucket is next: hardest semantics.
- GitLab comes last, as the proof that the abstraction holds.

This order differs from BRIEF §17 (Analytics after Bitbucket); see the mapping table below and §14 C12.
Privacy enforcement starts in P2, not P6: the first real sync must already honour `SensitiveText` modes, log
redaction and disconnect isolation (issue 12, BRIEF §9.3-9.4). Durations are deliberately not given
(**[Assumption]**: one or two maintainers, unknown availability). **[Recommendation]**

**CI rule (all phases, issue 14).** CI runs on MSW fixtures only. A CI step fails if any provider credential env var
named in `.env.example` (ODW's own names, e.g. the provider OAuth client-secret and PAT variables; not the
`GITHUB_*` variables that GitHub Actions sets itself) is non-empty. Fixtures are synthetic or sanitized by
the recorder (BRIEF §14 "never real creds"). The K7 contract canary is an **opt-in local script**
(`scripts/canary`), never part of CI. **[Recommendation]**

| Phase | Milestones | Deliverables | Exit criteria | Test plan |
|---|---|---|---|---|
| **P1 Foundations and spikes** | M1.1 Repo scaffold, CI. M1.2 Domain and DB. M1.3 App shell. M1.4 Spikes. | pnpm workspace with the §11 layout and root OSS files (LICENSE, README, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, `.env.example`). depcruise rules R1-R12. `@odw/domain` types (§4.1). Drizzle schema and migrations (§4.2). `apps/server/src/secrets` key bootstrap (§7.3). `odw admin create`. Better Auth single admin. Hono serving the SPA. Dockerfile and Compose. `/healthz`. Docs: env-reference, dev-setup. Spike reports for OQ-GH1 (calendar under App token), OQ-GH5 (author email filter), OQ-GH7 (noreply format), OQ-BB1 (commit date semantics), OQ-BB2 (authenticated 429 shape). | `docker compose up` gives a login and an empty dashboard. First start on an empty DB generates the key file and the wizard asks for backup confirmation; a DB whose credentials use an unknown keyId refuses to start (§7.3). depcruise passes, and a deliberately bad import fails CI. Every spike answered or documented as unanswerable with a fallback chosen. | Unit: seal/open round-trip, AAD mismatch, wrong key fails closed. Key bootstrap (rev3): ciphertexts with an unknown keyId and no matching key → exit with `ODW_KEY_MISSING` and no key file written; a key file with other material at the same path → same exit (rev4); empty DB and no key → key generated. Property: `toLocalDate` across DST; `epochDay` adjacency for Feb 28 → Feb 29 (2028), Feb 28 → Mar 1 (2026), Dec 31 → Jan 1 (fast-check, issue 76). DB: migrations up on a temp file. E2E (Playwright): setup wizard, login, logout, CSRF rejection. Image: non-root user, read-only FS, healthcheck. CI credential-env guard. |
| **P2 Provider SDK, GitHub and privacy baseline** | M2.1 `provider-sdk` (contract, errors, HttpClient route allow-list, governor, paginators, testkit). M2.2 GitHub auth (App user token + fine-grained PAT). M2.3 Sync engine (jobs, boot requeue, checkpoints with `queryHash`, cancel and resume). M2.4 GitHub streams. M2.5 Privacy baseline. | `@odw/provider-sdk` v1.0.0. `@odw/provider-github`. `@odw/sync`. Fixture recorder with redaction. `/connections` and `/sync` UI. `SensitiveText` enforcement in the normalizer (commit messages `not_collected` by default, §7.4). Typed log serializers + pino `redact` backstop (§7.7). Disconnect (credential row deleted, revoke attempted, optional data delete). Docs: provider-guide, auth-setup, github-setup. | A real GitHub account syncs (manual, outside CI): discovery, all-branch commits via frontier walk, PRs, reviews, languages, calendar. A kill mid-sync resumes without duplicates. A forced 429 or secondary limit pauses and resumes. The HTTP client rejects every route not in the allow-list (contents, blobs, archive, any write) and every query parameter or value not allowed for the route, pagination URLs included. No commit message is stored with default settings. | Contract testkit on GitHub fixtures. MSW: 401→refresh→retry, refresh `invalid_grant`, 403 secondary vs forbidden, GraphQL 200 + `x-ratelimit-remaining: 0`, GraphQL partial `errors[]`, 502 page-halving, 404 repo. Private-repo visibility fixtures (private repo visible with access, `SyncIssue` without). Disconnect isolation: two connections, disconnect one, the other's rows and analytics are unchanged (BRIEF §14). Log-grep test for token and email patterns. Idempotency: run a sync twice, row counts equal. Abort test: `AbortSignal` mid-page. Governor unit tests with a fake clock. Frontier-walk property test: rebased and force-pushed branches, merge of an old branch; extended in rev3 with skewed committer dates, aborts at random pages with and without cursor loss, random sync schedules and branch orders, and branch create/delete; rev4 adds Bitbucket `exclude=<mainbranch>` fixtures for case A (branch tip on main below main's boundary) and case B (branch forked below main's boundary), an interrupted branch listing, and a pinned `today_tz`. It asserts that, for the SHAs a fresh sync of the final state stores above its boundary, attribution, `reachable`, `on_default_branch` and the analytics over them equal that fresh sync (§8.4). |
| **P3 Analytics and dashboard** | M3.1 Canonical build and identity UI. M3.2 Metrics (§6.2). M3.3 Dashboard with tile states. | `@odw/analytics`, `@odw/reports` (dashboard view-model), `/identity` (first-run email review), `/repos` (scope per repo, exclusions, lineages), dashboard (§9.2), `/about-data` | Numbers on the fixture personas match hand-computed expectations. Zero, unavailable and not-collected render differently. Alias confirmation recomputes without a re-walk (§6.4). Scope switch (all branches vs default) works per repo. | Property: dedup idempotence, order-independence, duplicate-insensitivity; streak invariants (longest ≥ current, clipping to the period); alias property (rev3): sync, then confirm an alias and rebuild, equals confirming first and syncing fresh, for unfiltered and filtered repos (§6.4); totals ≤ Σ per-repo. Every golden pins `today_tz` (rev4). Golden personas: empty year, single repo, night owl, polyglot, reviewer-heavy, partial coverage, merge-heavy, empty repo, same repo via two connections, commits missing dates or emails, custom range across a year boundary (issue 14). Year-edge streak goldens (issue 52; reconstructed in rev3): **A**, America/Los_Angeles, active days 2025-12-29 … 2026-01-03, where the only Dec 31 activity is a commit at 2026-01-01T07:30Z (Dec 31, 23:30 local): 2026 longest = 3 with `continuesFromPreviousPeriod = true`, 2025 longest = 3 with `continuesIntoNextPeriod = true`, unclipped run 6; with 2025 not collected, `previousPeriodDataAvailable` is unavailable and the tile says "may be longer". **B**, active days 2025-11-23 … 2026-01-02 (41 days) plus 2026-03-02 … 03-06: 2026 longest = 5 (March) with `continuesFromPreviousPeriod = false`, and the labelled unclipped run is 41; 2025 longest = 39 with `continuesIntoNextPeriod = true`. **Read path makes zero outbound requests**: MSW in `onUnhandledRequest: 'error'` mode while loading dashboard, Wrapped and share (issue 16). Visual regression for tile states. axe-core on the dashboard. |
| **P4 Bitbucket** | M4.1 API token + OAuth consumer. M4.2 Workspaces and repos. M4.3 Commits (per-branch walk with boundary). M4.4 PRs, activity, participants. M4.5 Opt-in diffstat. | `@odw/provider-bitbucket`; capability page; cost preview for line stats. Docs: bitbucket-setup, api-limitations. | Cross-provider SHA dedup verified on a mirrored repo. `dateKind:'unknown'` caveat visible. Workspace-scoped token yields a `SyncIssue`, not zeros. Diffstat job stays ≤ 80 % of the budget and resumes. | Contract testkit on Bitbucket fixtures. MSW: 429 text/plain without headers (governor budget clock), topological order with late old commits (boundary property test), PR default OPEN-only trap (explicit states asserted), activity-derived `mergedAt`, derived review keys stable across re-runs. Integration: GitHub only, Bitbucket only, and GitHub + Bitbucket runs give equal per-provider numbers; the mirror fixture counts each shared SHA once (issue 14). |
| **P5 Wrapped** | M5.1 Story engine and screens 1-11. M5.2 Insights. M5.3 Archetypes and threshold calibration. M5.4 Reduced motion and accessibility pass. M5.5 Monthly report. | `/wrapped/:reportId`, `/reports/monthly/:yyyy-mm`, insight templates (§6.7), archetype table (§6.8) with calibrated thresholds, `report_snapshot` | Every screen honours its precondition. The quiet-year variant has no fabricated superlatives. Archetype "because" text shows the numbers. Reduced motion yields no transform animations. | Golden view-model tests per persona (which screens appear, which are skipped). Playwright: keyboard navigation, `prefers-reduced-motion` emulation, screen reader labels (axe), phone viewport (§9.7). Snapshot tests for archetype selection order. |
| **P6 Share, self-hosting and v1.0** | M6.1 Share composer, PNG and static HTML export. M6.2 Print/PDF. M6.3 JSON export, delete-everything. M6.4 Backups and restore docs. M6.5 Release. | Share cards (3 sizes) from `ShareViewModel` (§7.5), static share page export, JSON export, delete flows, `VACUUM INTO` job, Litestream opt-in profile, docs: self-hosting, docker, security, privacy, backup-restore, testing; `THIRD_PARTY_NOTICES`, v1.0.0 image | No private repo name, email, message or title in any default share (asserted by test). Delete-everything leaves no rows and no plaintext in free pages (`secure_delete`, checkpoint). A restore from backup plus the key file works. The security checklist (§7) is fully ticked. | Share allow-list test: build `ShareViewModel` from a persona with private repos; assert at type level that only numbers, enum labels and `RevealedName` values exist, and at run time that no string from provider data appears unless revealed (issue 93). CSP header test. Restore drill test. Licence audit of the lockfile in CI. |
| **P7 GitLab (abstraction proof) and GHES** | M7.1 GitLab OAuth+PKCE and PAT. M7.2 Capability probing (`/metadata`, tier). M7.3 Streams. M7.4 GHES base URL for GitHub. | `@odw/provider-gitlab`; GHES `baseUrl` support | **Gate:** no diff in `packages/{analytics,domain,reports,db,sync}`, other `packages/provider-*`, or `apps/web/src` outside `capability-presentation/`, plus the provider-literal grep (CI check on the PR, §5.7 step 12, issue 97). Percentage languages render with the basis note. Email-only attribution works. | Contract testkit on GitLab fixtures (CE and EE variants). MSW: keyset pagination, no `x-total`, 429 with `Retry-After`, `insufficient_scope`. The full analytics suite reruns unchanged with a GitLab persona. |

**Mapping to BRIEF §17** (issue 27; [BRIEF §17](../BRIEF.md)):

| BRIEF phase | This roadmap | Note |
|---|---|---|
| P0 Research & Architecture | This document and files 01-05, 14 | Done in Phase 0 |
| P1 Core infra | P1 | Same |
| P2 GitHub | P2 | Plus the privacy baseline (BRIEF §9) |
| P3 Bitbucket | P4 | Moved after analytics (§14 C12) |
| P4 Analytics | P3 | Moved before Bitbucket: metrics are checked on one provider first |
| P5 Wrapped UI | P5 | Same |
| P6 Self-hosting & OSS | P1 (scaffold, OSS files) + P6 (backups, docs, release) | OSS files exist from day one |
| P7 Future providers | P7 | GitLab first, as the abstraction gate |

---

## 13. ADR list

Each ADR becomes `docs/adr/NNN-title.md` in P1. All of them are **[Recommendation]**.

**ADR-001: Single process, SQLite, no broker.**
- **Context:** ODW is a self-hosted, single-user app. BRIEF forbids Redis and brokers, and 14 §0-§4 verified that a
  Hono API, a Vite SPA, an in-process worker and better-sqlite3 in WAL mode all fit in one Node process.
- **Decision:** ship one container running **one** Node process (API, SPA, scheduler, job runner). SQLite in `/data`
  is the only datastore. There is no `ODW_ROLE` split in v1 (issue 96): a second process would need leases and a
  cross-process refresh lock.
- **Consequences:**
  - Backups are `VACUUM INTO` copies (§7.6).
  - CPU-heavy analytics must run in `worker_threads`.
  - A network filesystem is unsupported (WAL).
  - PostgreSQL is not offered in v1 (no Compose profile, issue 99). All SQL stays behind repository interfaces so a
    later switch remains possible.

**ADR-002: Observations plus canonical commits, deduplicated by SHA only.**
- **Context:** BRIEF §8 requires both provenance per source and one identity per commit. DevLake's SHA-keyed table
  loses provenance (02 §4.3).
- **Decision:** `commit_observation` is keyed by `(connection, repository, sha)`. `canonical_commit` is keyed by `sha`
  and is derived and rebuildable. Repositories and PRs get canonical keys too (`canonical_repository`,
  `canonical_pull_request`, §4.2, issues 2 and 56). Dedup never uses message, time or patch heuristics. Mirror groups
  and lineages need user confirmation.
- **Consequences:**
  - Storage grows with the number of observations.
  - Squash and rebase merges can double-count under the all-branches scope, which is mitigated by the per-repo scope
    option.
  - Totals are provably idempotent.

**ADR-003: Three-state availability.**
- **Context:** Providers differ (03, 04 and 05 capability tables), and BRIEF demands that missing data is not shown as
  zero.
- **Decision:** `Availability<T>` has the states available, unavailable (with a reason) and not_collected. In SQL it is
  a `<facet>_status` column plus nullable value columns with a CHECK constraint. Aggregates carry `coverage`.
- **Consequences:**
  - Every metric and UI tile handles three states, which means more code.
  - In exchange, the product never shows a fabricated zero.

**ADR-004: Default commit scope.**
- **Context:**
  - The task asks for all branches, while 03 recommends the default branch for profile parity.
  - Bitbucket dates are of unknown kind.
  - Git Wrapped buckets in UTC with host-local `getMonth()` shifting (01 §5.1, §8 L9).
- **Decision:** count commits authored by confirmed aliases, reachable from a current branch tip (computed locally
  after the latest complete run, §8.4 step 5; unreachable SHAs excluded by default, §6.1), deduplicated by SHA,
  bucketed by author date in the user's timezone, excluding merges. The scope is selectable per repo and stored
  with each snapshot.
- **Consequences:**
  - Cost grows with the number of branches; frontier-closure walks that stop at closed `repo_seen_sha` rows and
    the tip short-circuit keep each extra branch cheap (§8.4).
  - The squash double-count limitation is documented.
  - YoY is shown only within the same scope.

**ADR-005: Streaming provider contract with capability semantics.**
- **Context:** The three providers differ in pagination, ordering, date filters and identity (05 §18).
- **Decision:** versioned `ProviderContract`. Adapters expose `AsyncIterable<Page<DTO>>` with opaque cursors, an
  `AbortSignal`, `resolveCapabilities()` (support, cost and reason, plus a `semantics` block) and a typed
  `ProviderError`. HTTP, governor and refresh are injected. Registration is static.
- **Consequences:**
  - Adapters stay small and cannot persist data or compute metrics.
  - A contract change is a semver event.
  - Third-party runtime plugins are deferred.

**ADR-006: Auth defaults.**
- **Context:** 03 §1 (only a GitHub App gives read-only access across orgs), 04 §1-§3 (OAuth 1 removed 2026-03-14; app passwords
  scheduled for removal, see C11), 05 §1-§4.
- **Decision:**
  - GitHub: chosen by account shape in the setup wizard (§2.2, issue 100). Quick start is a fine-grained PAT (one
    token per resource owner). Several orgs use a self-registered App with user access tokens, **conditional on
    OQ-GH1**; if OQ-GH1 fails, the App path is offered only for public and commit data.
  - Bitbucket: an API token for single-user setups, an OAuth consumer for exposed or multi-user setups.
  - GitLab: OAuth+PKCE, with a PAT as fallback.
  - Classic PAT and OAuth `repo` only with a write-scope warning.
- **Consequences:**
  - The self-hoster registers an app (about 10 minutes, with docs).
  - Refresh is single-flight.
  - The consent screen states what the token could technically do.

**ADR-007: Per-field diff statistics.**
- **Context:** The Azure DevOps stress test (05 Appendix A) shows that providers can report file counts without line
  counts.
- **Decision:** `DiffStats` has an independent `Availability` for additions, deletions and changedFiles.
- **Consequences:**
  - Slightly wider tables (`lines_status`, `files_status`).
  - No adapter is ever tempted to put file counts in line fields.

**ADR-008: Jobs table in one process, no leases.**
- **Context:** No Redis is allowed, and pg-boss needs PostgreSQL 13+ (14 §4). v1 has exactly one process (ADR-001).
- **Decision:** `sync_job` with an in-process claim. On boot, rows left `running` are requeued (issue 96). No lease,
  no heartbeat, no `token.refresh` job: refresh is single-flight in memory (§2.2). `croner` schedules jobs.
  Per-connection slots. Typed state machine (§8.3).
- **Consequences:**
  - A small amount of custom code with a test burden.
  - Throughput is limited to one host, which is acceptable for a single user.

**ADR-009: Token encryption with an external key file.**
- **Context:** A DB-only leak, for example of a backup, must not reveal tokens (§7.1).
- **Decision:** AES-256-GCM with HKDF sub-keys (constant salt `odw/v1`), AAD bound to the row, versioned ciphertext.
  One bootstrap path (§7.3): `APP_ENCRYPTION_KEY_FILE` on a separate `/secrets` volume, auto-generated on first start
  only when the DB holds no ciphertext; `APP_ENCRYPTION_KEY` env as fallback. A ciphertext whose keyId (a fingerprint
  of the key material, rev4) matches no loaded key makes the server refuse to start (`ODW_KEY_MISSING`); it never generates a replacement key (rev3). Never in the
  DB. A rotate job re-encrypts rows.
- **Consequences:**
  - The user must back up the key file separately; losing it means reconnecting providers (collected data stays
    readable, because only credentials are encrypted).
  - The first-run wizard asks for backup confirmation.

**ADR-010: Client-side share rendering with redaction defaults.**
- **Context:** Privacy, and the licences of Satori/resvg (MPL-2.0) and Remotion (02, 14 §9).
- **Decision:**
  - The PNG is produced in the browser with `modern-screenshot` from `ShareViewModel`, a separate type built by
    allow-list (§7.5, issue 93), using the same components as the screens.
  - A static HTML share page can be exported from the same view-model; the user hosts it wherever they like.
  - **No server-hosted public link in v1** (issue 94): it would put the instance that holds every token on the internet.
- **Consequences:**
  - Browser rendering differences.
  - Same-origin assets are needed, so avatars are proxied.
  - There are no server-side OG images in v1.

**ADR-011: Timezone handling without a dependency.**
- **Context:** All bucketing must use the user's IANA timezone. `@odw/domain` should be dependency-free. Temporal
  availability in Node 26 was not found in the research files.
- **Decision:** a helper built on `Intl.DateTimeFormat#formatToParts`, covered by property tests.
- **Consequences:**
  - Small code to maintain.
  - Revisit and migrate to Temporal once its availability is verified.

**ADR-012: GitHub contribution calendar is a separate metric.**
- **Context:** The calendar counts only default and gh-pages branches, linked emails and non-forks, and its timezone
  semantics conflict (03 §11; 01 §10 Q1).
- **Decision:** store it in `contribution_day`, show it under a toggle with a caveat, and never sum it with commits.
- **Consequences:**
  - Users may see two different numbers.
  - The `/about-data` page explains why.

**ADR-013: Expensive capabilities are opt-in.**
- **Context:** Bitbucket diffstat costs one request per commit against 1,000/h (04 §13 and strategy "Per-commit additions and deletions (diffstat): cost"). GitLab signatures cost one
  request per commit (05 §7).
- **Decision:** These capabilities are `not_collected` by default, with a cost preview. The jobs are resumable and
  results are cached forever per SHA.
- **Consequences:**
  - Default Bitbucket Wrapped has no line stats.
  - The UI must explain this.

**ADR-014: Commit messages not collected by default.**
- **Context:** Messages can contain secrets and customer names, and BRIEF §9 asks for minimal collection. Rev1's HMAC
  mode added a key and a dictionary-attack surface for little value (issue 90).
- **Decision:** at ingest, parse length, conventional-commit type and co-author trailers into columns, then drop the
  text (`not_collected`). `store` is opt-in (§7.4).
- **Consequences:**
  - No message search and no message-based insights unless the user opts in.
  - Switching from `store` to `not_collected` deletes stored text (`secure_delete`, §7.6); the reverse needs a
    re-fetch of messages.

**ADR-015: Explicit identity confirmation.**
- **Context:** BRIEF §6 forbids assuming that cross-provider identities are the same person. DevLake's heuristic
  mapping is rejected (02 §4.4).
- **Decision:**
  - Only the connected accounts are confirmed automatically.
  - Provider-verified emails start `suggested` and are confirmed in a first-run review with "confirm all" (issue 23,
    §14 C14).
  - Observed emails are only suggested. Names are never matched.
- **Consequences:**
  - First-run needs an identity review step.
  - Recomputation is cheap, because observations are kept.

**ADR-016: Read-only HTTP allow-list.**
- **Context:** Several tokens technically allow writes or code reads (03 §4; 04 §4).
- **Decision:** a single `HttpClient` per connection that enforces the manifest's **route allow-list** (method + path
  pattern + category `read` / `graphql_read` / `token` / `revoke`, §5.2, issue 86), plus per-route query-parameter
  rules that are default-deny and also apply to pagination URLs (rev3), with full-match patterns and repeated names
  rejected unless the rule allows them (rev4). Anything not listed fails closed; there is no
  deny-list. GraphQL accepts only build-time persisted query documents. Host pinning, manual redirects
  and `baseUrl` SSRF checks apply (§5.5). Sync code can use only `read` and `graphql_read` routes.
- **Consequences:**
  - Adding an endpoint needs an allow-list change, which is reviewed.
  - The privacy claim becomes testable.

**ADR-017: Package names and dependency rules.**
- **Context:** The task's package names differ from 14 §10 (`provider-contract`, `report`).
- **Decision:** use `provider-sdk` and `reports` as listed in §1.1, with dependency-cruiser rules R1-R12 (§11).
- **Consequences:** The research file names must be mapped when reading 14.

**ADR-018: Native `fetch` for every provider, no Octokit.**
- **Context:** 14 §5 picked `@octokit/core` with throttling and retry plugins. Those plugins wait and retry on their
  own, beside the governor, and issue requests outside the route allow-list (issue 99).
- **Decision:** every adapter uses `HttpClient` (native `fetch`), zod for response parsing, and persisted GraphQL
  documents. The governor is the only waiting policy (§8.6).
- **Consequences:**
  - More hand-written pagination and type code for GitHub.
  - One retry and rate-limit policy for all providers; the allow-list is complete.
  - Recorded as a conflict with 14 (§14 C17).

---
## 14. Conflicts between research files

Contradictions between research files, or between a research file and the task or BRIEF. Each row says how this
proposal resolves the conflict, without picking a "truth" that the sources do not support.

| # | Conflict | Sources | Resolution here |
|---|---|---|---|
| C1 | **GitHub calendar timezone.** The reference page says commits are bucketed using the commit timestamp's timezone. The concepts page says contributions use UTC. A 2-day `+11:00` window also returned 4 calendar days, which is unexplained. | 01 §5.1, §10 Q1; 03 §11; [contrib-ref] vs [contrib-concepts] | The calendar is a separate, caveated metric (ADR-012). ODW buckets its own commit counts in the user's timezone from `authoredAt`. Never mix the two. |
| C2 | **Bitbucket OAuth access-token lifetime.** The intro says 1 hour; the support page says 2 hours and is stale. | 04 §2, OQ3; [bb-intro] vs [bb-oauth] | Rely on `expires_in`. Refresh proactively at 80 % of the lifetime. |
| C3 | **GitLab MR events.** The Events API says it does not return MR events, but `target_type=merge_request` exists. | 05 Q1; [gl-events] | MRs come from the MR API only. Events are **not used in v1** on any provider (§3.1); active days come from the derived `ActivityEvent` stream. |
| C4 | **Commit `since` date semantics.** Undocumented on GitHub (03 OQ4) and on GitLab (05 Q5, where `created_at` = `committed_date`). Bitbucket's `date` kind is unknown (04 OQ1). | 03, 05, 04 | Never send `until`. Unfiltered walks send no `since`: the boundary `rangeStart − 30 d` on committer date is applied client-side with hysteresis (§8.4 step 3). Only filtered mode sends `since` (`highWatermark − 30 d` on routine runs, `rangeStart − 30 d` on re-walks; §8.4, rev3); analytics buckets client-side on `authoredAt`, and the manifest's `dateCaveat` marks providers whose date kind is unknown (§6.1). Rev1's ±1 day over-fetch was dropped (issue 54). |
| C5 | **`contributionsCollection` 1-year span and `maxRepositories` 100.** 01 observed both live; 03 lists them as open (only community or default sources). | 01 §4.2 ([Verified], live observation, not in docs, 2026-12-05); 03 OQ2, OQ3 open | Treat both as **observed, not contractual** (issue 39). Query one window of at most one year at a time, aligned to the user's timezone (§8.4); if a call fails on span or repository count, record a `SyncIssue` instead of zeros. |
| C6 | **Satori/resvg (MPL-2.0).** 02 §3 L10 recommends one renderer for screen and export (Satori pattern), and 02 §6 calls MPL-2.0 "OK as an unmodified npm dependency". 14 §9 keeps it opt-in only. | 02 §3, §6, OQ8; 14 §9, OQ4 | Follow 14: client-side PNG by default; Satori is not in v1 (ADR-010). |
| C7 | **Default commit scope.** 03 recommends the default branch for profile parity. The task asks for all branches. | 03 strategy; task | All branches by default, deduplicated by SHA, switchable per repo (ADR-004), with the profile-parity scope offered as an option. |
| C8 | **Package names.** 14 §10 uses `provider-contract` and `report`; the task uses `provider-sdk` and `reports`. | 14 §10; task | Use the task's names (ADR-017). |
| C9 | **Bitbucket commit ordering.** The spec says both "reverse chronological" and "topological (newest first)". 04's fact-check downgraded "not strictly by date" to [Inferred]. | 04 §7, fact-check row 17; [bb-spec] | Assume non-monotonic dates. Walk each branch separately (`refs/branches`, [bb-spec]) with frontier closure and the `rangeStart − 30d` boundary rule (§8.4, issue 53), never "first older commit". |
| C10 | **GitHub permission names vs reality.** `Contents: read` is the only route to `/commits`, but it also unlocks source. "Read-only" is not "no code access". | 03 §4a | Enforced by the HTTP allow-list (ADR-016) and stated on the consent screen. |
| C11 | **Bitbucket app passwords.** Scheduled removal date 2026-07-28 (CHANGE-3222), but no "removed" entry was found. | 04 §3, OQ12 | Not supported in ODW at all. |
| C12 | **Roadmap order.** BRIEF §17 puts Bitbucket (P3) before Analytics (P4). | [BRIEF §17](../BRIEF.md); §12 | Analytics before Bitbucket: metrics are validated on one provider before the provider with the hardest semantics. Mapping table in §12 (issue 27). |
| C13 | **Mean vs median for PR lifetime.** BRIEF §7.3 asks for averages; medians resist outliers (a PR open for months). | BRIEF §7.3; §6.2 | Median and p90 are headline values; the mean is shown in the details table (issue 7). |
| C14 | **Auto-confirming provider-verified emails.** Rev1 ADR-015 confirmed them automatically; BRIEF §6 forbids assuming cross-provider identity. | BRIEF §6; §6.4 | Provider-verified emails start `suggested`; a first-run review offers "confirm all" (issue 23). Only connected accounts start confirmed. |
| C15 | **Optional local auth.** BRIEF §9.5 says "optional local auth". | BRIEF §9.5; §7.7 | Auth is always on. The instance holds provider tokens, and "loopback only" is easy to break with a port mapping (issues 24, 95). The single-user cost is one passkey or password at setup. |
| C16 | **Env var names.** Rev1 used `APP_ENCRYPTION_KEYS`; 14 uses `APP_ENCRYPTION_KEY(_FILE)` and `SESSION_SECRET`. | 14 line 349; §7.3 | Follow 14's names (issue 13). Extra rotation keys are files next to the key file, not a new env var. |
| C17 | **GitHub client library.** 14 §5 picks `@octokit/core` with throttling, retry and paginate plugins. | 14 §5; §10 | Native `fetch` through `HttpClient` (ADR-018, issue 99): one waiting policy and a complete route allow-list. |

---

## 15. Risks and limitations

| # | Risk | Likelihood / impact | Mitigation |
|---|---|---|---|
| K1 | **OQ-GH1 fails.** The GitHub App user token cannot see private or restricted contributions. | Medium / High | The wizard recommends fine-grained PATs (already the quick-start default, §2.2) for accounts that need the calendar. With an App token the calendar becomes `unavailable` with a reason. Commits are unaffected (repo history). |
| K2 | Org policies (SSO, OAuth app restrictions, PAT policy, Bitbucket IP allowlists) hide whole orgs silently. | High / Medium | Per-org `SyncIssue`. The coverage banner lists "orgs we could not read" with the cause where the provider tells us. |
| K3 | **Bitbucket budget.** 1,000/h, with no headers on authenticated calls (04 §13, OQ2). | High / Medium | Client-side budget clock at 80 %, resumable jobs, opt-in diffstat, cost preview. |
| K4 | All-branches scope double-counts squash/rebase-merged commits, and with them their lines changed and co-author credits, while the source branch exists. | High / Low-Medium | Documented limitation. Per-repo scope switch (default branch only for squash-merge teams). Scope stored on each snapshot. Unreachable SHAs are excluded by default, so deleting the merged branch removes the duplicates at the next complete run (§6.1). |
| K5 | Email-based attribution misses commits under unknown emails, or catches someone else's commits on a shared email. In large-repo filtered mode, commits under an email not yet confirmed are not fetched until the alias is confirmed (§8.4). | Medium / Medium | First-run identity review. Suggested aliases need confirmation. The "unattributed commits in your repos" count is shown (unfiltered repos only). Confirming an alias for a filtered repo triggers a targeted re-walk (`authorFilterHash`). |
| K6 | Archetype thresholds are uncalibrated (§6.8, [Assumption]). | High / Low | Calibrate on P5 personas. Show the numbers behind the label. Allow hiding the screen. |
| K7 | Provider API drift: GitHub REST versions, GitLab experiments (05 Q11), Bitbucket changelog removals. | Medium / Medium | Contract tests on recorded fixtures, `X-GitHub-Api-Version` pinned, provider changelog review before each release. A canary against live accounts exists only as an opt-in local script (`scripts/canary`), never in CI, never with maintainer credentials in the repo (§12). |
| K8 | Losing the encryption key. | Low / Medium | Key file on a separate volume, wizard backup confirmation, `odw doctor` warns when the key file sits inside `/data`. Loss means reconnecting providers: the server refuses to start (`ODW_KEY_MISSING`) until the key file is restored or `odw credentials purge` deletes the credentials, and it never generates a replacement key silently (rev3). Collected data stays readable (only credentials are encrypted, §7.3). |
| K9 | Single SQLite writer contention during big syncs. | Low / Low | One writer connection, batched transactions per page, WAL. |
| K10 | Timezone helper bugs (ADR-011). | Medium / Medium | Property tests over DST transitions in several IANA zones. |
| K11 | Copying UI or metrics from MIT projects without attribution. | Low / Medium | Reuse concepts only. `THIRD_PARTY_NOTICES` for any copied code (01 §1.3). |
| K12 | **Commit-walk residuals (rev3; findings 50(a), 50(c), 51; rev4 N5, N7).** (a) A run of ≥ K consecutive commits whose committer dates are falsely older than `rangeStart − 30 d` hides their newer ancestors. (b) Repeated cursor loss can keep a walk from completing. (c) Rows below the boundary that an earlier, deeper walk stored can count when their author date falls in range, although a fresh sync would not fetch them. One cause (rev4 N7): `old_run` only decreases, so a value lowered through a branch that is later deleted or force-pushed stays low and the boundary stays deeper than a fresh sync's. Walks over-fetch below it: the lowering walk fetches the extra old rows, they stay stored, and every re-walk that reopens them (range change, sweep) follows them down to the deeper boundary again. (d) On a shallow or grafted repo, a parent the provider never returns is found only when a cursor-less stream ends, so `missing_parent` costs a full stream of that branch (plus a resumed or excluded stream before it), again whenever a range change or sweep reopens the child (rev4 N5). | Low / Low | K = 100 [Assumption] (§8.4 step 3). `SyncIssue('walk_not_converging')` after 3 restarts or 5 consecutive incomplete runs. The monthly sweep re-streams the sweep years (§8.5). The P2 property test pins every SHA a fresh sync stores; it cannot detect (c), because it asserts only on SHAs a fresh sync stores above its boundary. (c) and (d) are documented. |
| K13 | **Filtered-mode staleness (rev3; finding 50(b)).** Routine filtered runs use `since = highWatermark − 30 d`, so late pushes older than that window and force-pushes are reflected only by the next rangeStart-bounded re-walk (up to 7 days). Whether GitHub `since` filters on author or committer date is open (03 OQ4). | Medium / Low | Weekly and monthly re-walks with `since = rangeStart − 30 d` (§8.5). Reachability is cleared only for rows whose author and committer dates are both inside that window. Coverage caveat on the repo. OQ-GH3 spike. |
| K14 | **Query-rule drift (rev3; finding 86).** Query rules are default-deny on provider-supplied pagination URLs too, so a provider that adds a parameter to its `next` / `Link` URLs makes `HttpClient` reject them and halts that stream. | Low / Medium | The rejection fails the job with `SyncIssue('adapter_bug')` naming the parameter; contract tests on recorded fixtures catch drift (K7); the fix is a reviewed allow-list change. |

**Limitations accepted for v1** (all **[Recommendation]**):

- No source code, file paths or patches.
- No language-by-lines.
- No issues, CI or deployments.
- No multi-user tenancy.
- No server-side share images and no server-hosted public share link (static export only).
- No PostgreSQL.
- No GitLab (including Self-Managed) and no GHES before P7.
- No Bitbucket Data Center.

---

## 16. Open questions

Items marked **spike** must be answered in P1 or before the phase that depends on them.

| ID | Question | Source | Blocks | Resolution plan |
|---|---|---|---|---|
| OQ-GH1 | Does `contributionsCollection` (including restricted and private contributions) return full data under a GitHub App user token vs a fine-grained PAT vs a minimal OAuth token? | 03 OQ1, OQ11 | ADR-006 App path for multi-org accounts; screen 10 | **spike** P1 with test accounts |
| OQ-GH2 | Exact max span of `contributionsCollection` and the `maxRepositories` ceiling | 03 OQ2, OQ3; 01 §8 L2 | None (one-year queries) | Probe in the P1 spike |
| OQ-GH3 | Does REST/GraphQL `since` filter on author or committer date? | 03 OQ4 | §6.1 bucketing | Probe with a rebased commit. Until then the §8.4 rules apply (no `until`; unfiltered walks send no `since`), so the answer affects only filtered mode (§15 K13). |
| OQ-GH4 | Name and shape of the SSO-required signal on a GitHub 403 | not found in 03 | §5.3 error classification | Probe against an SSO org. Fallback: classify by message text. |
| OQ-GH5 | Does `history(author:{emails})` match emails that are not linked to the account, and verified secondary or `noreply` addresses? | 03 OQ6 | §8.4 author filter | **spike** P1 |
| OQ-GH6 | `orderBy: UPDATED_AT` exists (03 §8). Does an `updatedAt` stop miss PRs whose only change is a review by someone else? | 03 §8 (ordering verified; semantics not researched) | §8.4 PR incremental | Check the schema in P2. Fallback: full re-walk of the year. |
| OQ-GH7 | Exact format of GitHub `noreply` commit emails (`ID+login@users.noreply.github.com` vs the older `login@…`) and whether `author:{id}` already covers them | not found in 03 | §6.4 suggested aliases | **spike** P1 |
| OQ-GH8 | Does `viewer.pullRequests` return only PRs the viewer authored, across orgs and forks? Signature verified, semantics [Inferred] (03 §8) | 03 §8 | §3 `pullRequests`, §8.4 | P2 fixture; client-side `author.id` filter regardless |
| OQ-GH9 | Safe `history(first:N)` batch size with `additions`/`deletions` on large repos | 03 OQ5 | Governor tuning | P2 load test |
| OQ-PERF1 | Real cost of the all-branches scope on GitHub for repos with hundreds of branches | [Assumption] in §8.4 | P2 performance | Measure on fixture repos. Cap branches per repo (configurable). |
| OQ-PERF2 | Threshold at which a GitHub repo switches to filtered mode (default 20,000 commits/year is an [Assumption]) | §8.4 | P2 performance, attribution completeness | Measure walk cost on large public repos in P2 |
| OQ-BB1 | Is Bitbucket commit `date` the author or committer date? | 04 OQ1 | `dateKind` | **spike** P1 with a rebased commit |
| OQ-BB2 | Status and headers of an authenticated 429; limits for `/user` and `/workspaces` | 04 OQ2 | Governor | **spike** P1 (test account, controlled burst) |
| OQ-BB3 | Does `commits?exclude=` accept raw SHAs? | 04 OQ7 | Cheaper incremental sync | P4 probe. Frontier closure works without it. |
| OQ-BB4 | Workspace-scoped API token: filtered list, 403 or 404 for other workspaces? `role=member` semantics? | 04 OQ14, OQ7b | Discovery issues | P4 probe |
| OQ-BB5 | Narrowed: `GET /repositories/{ws}/{repo}/refs/branches` exists ([bb-spec], rev2); open are its default and maximum `pagelen` and whether `target.hash` is always present | [bb-spec] | Per-branch walks | P4 fixtures |
| OQ-BB6 | Does any Bitbucket commit field expose signature status? | not found in 04 | `commitVerification` | Check the spec in P4. Keep `unavailable` until then. |
| OQ-BB7 | Shape of request-changes entries in PR `/activity`; `merge_commit` semantics for squash and fast-forward | 04 OQ7c, OQ9 | Review states, `mergedAt` | P4 fixtures |
| OQ-BB8 | Does Bitbucket OAuth support PKCE? Do workspace admins restrict third-party consumers? | 04 OQ4 | Hosted-mode auth | P4 |
| OQ-GL | Narrowed: `GET /projects/:id/repository/branches` exists with `commit.id` ([gl-branches], rev2); its default page size is not stated | [gl-branches] | Per-branch walks on GitLab | P7 fixtures |
| ~~OQ-GL2~~ | Resolved: a missing scope returns 403 `insufficient_scope`, and `WWW-Authenticate` lists acceptable scopes (05 line 57, [Verified]) | 05 §1 | — | Classify by status + header |
| OQ-GL3 | Does `read_api` alone allow `/events`? Which scope does `/user/emails` need? | 05 Q2, Q9 | Minimal scope set | P7 probe |
| OQ-GL4 | Commit `author` filter semantics; `since` date kind | 05 Q3, Q5 | Attribution, bucketing | P7 probe |
| OQ-GL5 | Full REST reviewer state set; per-plan rate limits from January 2027 | 05 Q16, Q10 | Review metrics, governor | P7 |
| OQ-GL6 | Is the `commits_api` rate limit flag enabled on GitLab.com, and at what value? | 05 Q4 | Governor bucket for `with_stats` | Watch 429s in P7 |
| OQ-SEC1 | Bitbucket token revoke endpoint (GitHub is covered by [gh-oauth-apps-api]; GitLab `/oauth/revoke` per 05 §2) | 04 (not found) | §7.6 disconnect | P2 (disconnect ships with the first sync). Show "revoke manually at …" for Bitbucket until an endpoint is found. |
| ~~OQ-STACK1~~ | Resolved (issue 95): `odw admin create` is primary; the setup token is a file-only fallback (§7.7) | 14 OQ16 | — | — |
| OQ-SEC3 | Does Litestream 0.5.x offer client-side encryption of replicas? Not checked | 14 §12 | Litestream docs warning | Check Litestream docs before P6 |
| OQ-STACK2 | Hono 4 vs 5 (RC) and `@hono/node-server` compatibility | 14 OQ17 | P1 scaffold | Check at scaffold time |
| OQ-STACK3 | Temporal availability in the targeted Node version | not found in 14 | ADR-011 | Check Node release notes in P1 |
| OQ-UI2 | Does Motion require `style-src 'unsafe-inline'` under a strict CSP? | not found in 14 | §7.7 CSP | P5 test with a strict CSP in Playwright |
| OQ-UI3 | Is ECharts or Observable Plot used for the heatmap? Observable Plot features unverified (HTTP 429) | 14 OQ8 | P3 charts | P3 prototype |
| OQ-LIC1 | Full lockfile licence audit; OFL/LGPL texts | 14 OQ10, OQ11 | Release | CI gate in P6 |
| OQ-PROD1 | Should a quiet-year user see the Wrapped at all, or only the dashboard? | design | P5 | User testing |
| OQ-PROD2 | Is PostgreSQL ever a v1 requirement? | 14 OQ3 | ADR-001 | Product decision; default no |
| OQ-ADO1 | Azure DevOps reviewer vote values (10, 5, 0, -5, -10) were not re-checked against the REST 7.1 docs (05 line 607, fact-check #43) | 05 App. A | §5.6 stress-test row only | Re-check before any ADO adapter; no v1 impact |

---

## 17. Sources

Source labels used in this document resolve to the original sources that the research files cite. The research
files hold the full fact-check logs.

**GitHub** (from 03 Sources; [contrib-concepts] from 01 Sources):

- [app-on-behalf]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user
- [app-user-token]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
- [app-refresh]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
- [app-public-private]: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private
- [app-install-3p]: https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party
- [app-request-org]: https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner
- [fg-perms]: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- [perm-apps]: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
- [oauth-scopes]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
- [oauth-authorize]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- [oauth-restrictions]: https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions
- [pat-manage]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
- [pat-policy]: https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization
- [pat-sso]: https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on
- [saml-apps]: https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps
- [token-revoke]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation
- [rest-orgs]: https://docs.github.com/en/rest/orgs/orgs
- [rest-installations]: https://docs.github.com/en/rest/apps/installations
- [rest-repos]: https://docs.github.com/en/rest/repos/repos
- [rest-commits]: https://docs.github.com/en/rest/commits/commits
- [rest-pulls]: https://docs.github.com/en/rest/pulls/pulls
- [rest-reviews]: https://docs.github.com/en/rest/pulls/reviews
- [rest-pr-comments]: https://docs.github.com/en/rest/pulls/comments
- [rest-stats]: https://docs.github.com/en/rest/metrics/statistics
- [rest-events]: https://docs.github.com/en/rest/activity/events
- [rest-search]: https://docs.github.com/en/rest/search/search
- [search-commits]: https://docs.github.com/en/search-github/searching-on-github/searching-commits
- [rest-rl]: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api (re-checked in rev2 for primary vs secondary 403/429 responses)
- [gql-rl]: https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
- [languages]: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages
- [contrib-ref]: https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference
- [contrib-concepts]: https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile
- [api-versions]: https://docs.github.com/en/rest/about-the-rest-api/api-versions
- [breaking]: https://docs.github.com/en/rest/about-the-rest-api/breaking-changes
- [gqlschema]: https://docs.github.com/public/fpt/schema.docs.graphql
- [ghes-rl]: https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api
- [ghes-releases]: https://docs.github.com/en/enterprise-server@latest/admin/all-releases

**Bitbucket Cloud** (from 04):

- [bb-intro]: https://developer.atlassian.com/cloud/bitbucket/rest/intro/
- [bb-spec]: https://api.bitbucket.org/swagger.json (also https://dac-static.atlassian.com/cloud/bitbucket/swagger.v3.json)
- [bb-rl]: https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/
- [bb-oauth]: https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/
- [bb-api-tokens]: https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/
- [bb-access-tokens]: https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/
- [bb-change-NNNN]: https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-NNNN. Used here: 3052 (token minting;
  no tokens in query or body), 3222 (app-password removal schedule), 2887 (OAuth 1 and implicit removal), 3387 (API
  token Bearer), 2770, 3022. Each entry's meaning is in 04.

**GitLab** (from 05):

- [gl-oauth2]: https://docs.gitlab.com/api/oauth2/
- [gl-oauth-provider]: https://docs.gitlab.com/integration/oauth_provider/
- [gl-pat]: https://docs.gitlab.com/user/profile/personal_access_tokens/
- [gl-fg]: https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/
- [gl-scopes]: https://docs.gitlab.com/security/tokens/access_token_scopes/
- [gl-auth]: https://docs.gitlab.com/api/rest/authentication/
- [gl-projects]: https://docs.gitlab.com/api/projects/
- [gl-commits]: https://docs.gitlab.com/api/commits/
- [gl-mrs]: https://docs.gitlab.com/api/merge_requests/
- [gl-approvals]: https://docs.gitlab.com/api/merge_request_approvals/
- [gl-discussions]: https://docs.gitlab.com/api/discussions/
- [gl-events]: https://docs.gitlab.com/api/events/
- [gl-calendar]: https://docs.gitlab.com/user/profile/contributions_calendar/
- [gl-rl-com]: https://docs.gitlab.com/user/gitlab_com/rate_limits/
- [gl-metadata]: https://docs.gitlab.com/api/metadata/
- [gl-graphql-objects]: https://docs.gitlab.com/api/graphql/reference/objects/

**Other providers** (05 Appendix A, used only for the §5.6 stress test):

- Gitea: https://gitea.com/swagger.v1.json
- Forgejo: https://code.forgejo.org/swagger.v1.json
- Azure DevOps commits: https://learn.microsoft.com/en-us/rest/api/azure/devops/git/commits/get-commits?view=azure-devops-rest-7.1
- Gitea OAuth2 provider: https://docs.gitea.com/development/oauth2-provider (as cited by 05 App. A; not re-fetched in rev2)

**Stack** (14): every package version and licence is cited inline in 14 §1-§13. This document does not restate them.

**Added in rev2** (checked 2026-12-05 against official docs, to answer review issues):

- [gl-branches]: https://docs.gitlab.com/api/branches/ (branch list, `commit.id`; OQ-GL narrowed)
- [gh-oauth-apps-api]: https://docs.github.com/en/rest/apps/oauth-applications (token delete endpoint for disconnect, §7.6)
- [sqlite-pragma]: https://www.sqlite.org/pragma.html (`secure_delete`, `wal_checkpoint(TRUNCATE)`, §7.6)
- [git-rebase]: https://git-scm.com/docs/git-rebase (author date kept, committer date reset on rebase; §8.4 boundary rationale)
- [bb-spec] `refs/branches` and `participated_on`: https://api.bitbucket.org/swagger.json (path `/repositories/{workspace}/{repo_slug}/refs/branches`; OQ-BB5 narrowed)

**[Inferred] references** (cited from memory of the tools' behaviour, not re-fetched in this revision): `git log`
semantics in §8.4 beyond the rebase page, and pino `redact` options in §7.7 and §10.

---

## 18. Review resolution

Resolution of the 101 critic issues (7 blockers, 55 majors, 39 minors, numbered in the order of the review JSON). "Adopted"
means the fix was applied as proposed. "Adopted, changed" means the problem was fixed in a different way, and the
reason is given. No blocker or major was rejected outright. **[Recommendation]** throughout.

| # | Sev | Issue | Resolution | Where |
|---|---|---|---|---|
| 1 | major | One connection per account blocks several fine-grained PATs | Adopted: `credentialScopeKey` added to the connection key (resource owner, workspace, or `*`) | §4.1, §4.2 |
| 2 | major | Only commits are deduplicated | Adopted: `canonical_repository`, `canonical_pull_request`, review dedup on native or derived keys | §4.1, §4.2, ADR-002 |
| 3 | major | Server-side author filter makes alias confirmation non-retroactive | Adopted: unfiltered graph walks by default; `repo_seen_sha` keeps every walked SHA, so confirmation promotes stored SHAs; filtered mode re-walks by `authorFilterHash` | §6.4, §8.4 |
| 4 | major | No monthly, custom-range or filtered reports | Adopted: `period {kind, start, endExclusive}` + provider, repo and group filters; `/wrapped/:reportId`, `/reports/monthly/:yyyy-mm` | §6, §9.1 |
| 5 | major | BRIEF §7.1 averages and inactive days undefined | Adopted: rows with numerator, denominator and zero rule | §6.2 |
| 6 | major | Verified commits, message stats, breakdowns missing | Adopted: verified share, message stats from stored columns, breakdowns table | §6.2 |
| 7 | major | PR metrics missing (closed, open, drafts, averages) | Adopted, plus mean-vs-median logged | §6.2, §14 C13 |
| 8 | major | P7 gate too narrow; provider names leak into domain and UI | Adopted: generic `authKind`, manifest display strings, gate widened to sync, reports, db and all web code except `capability-presentation/`, plus literal grep | §4.1, §5.7, §11 R12, §12 P7 |
| 9 | major | Contract incomplete as a spec | Adopted: §5.2a defines every DTO and query type | §5.2, §5.2a |
| 10 | major | Review comments and PR commits not modelled | Adopted: `ReviewComment` (count only, body never stored), PR-commit stream | §4.1, §5.2 |
| 11 | major | No owner/workspace entity, no Activity entity | Adopted: `Owner`, `Repository.ownerId`, derived `ActivityEvent` | §4.1, §4.2 |
| 12 | major | Privacy enforcement only in P6 | Adopted, changed: moved to P2; default is `not_collected` instead of `hash` (hash mode removed, issue 90) | §12 P2 |
| 13 | major | OSS files, docs set, backup row, env names missing | Adopted | §10, §11, §12, §14 C16 |
| 14 | major | BRIEF §14 test cases missing | Adopted: private access, disconnect isolation, new personas, GH/BB/GH+BB runs, CI credential guard, canary opt-in local | §12 |
| 15 | major | Fixtures recorded from real accounts | Adopted: synthetic or recorder-sanitized fixtures, CI deny-grep over `fixtures/` | §5.7 step 8 |
| 16 | major | Sync defaults undefined; read path may call providers | Adopted: current + previous year, 6 h schedule [Assumption], zero-outbound read-path test | §8.2, §12 P3 |
| 17 | minor | Revoke impossible under the method allow-list | Adopted: `revoke` route category, used only by `connections` | §5.2, §7.6 |
| 18 | minor | Bitbucket diffstat returns file paths | Adopted: reduced to sums inside the adapter | §5.2a, §7.2 |
| 19 | minor | `firstAvailablePerField` order-dependent | Adopted: deterministic sort, conflict flag | §4.1, §6.3 |
| 20 | minor | Dashboard lacks repo count and current streak | Adopted: 8 tiles | §9.2 |
| 21 | minor | Language trends impossible with replaced snapshots | Adopted: dated snapshots, monthly retention | §4.1, §4.2, §6.6 |
| 22 | minor | Insight rules for top provider/repo/language/period missing | Adopted | §6.7 |
| 23 | minor | Provider-verified emails auto-confirmed | Adopted (first option): `suggested` + "confirm all" | §4.1, §6.4, ADR-015, §14 C14 |
| 24 | minor | Mandatory auth deviates from BRIEF; multi-user readiness | Adopted, changed: auth stays always on, logged as conflict; `developer_id` FKs and `commit_attribution(developer_id, sha)` added | §4.1, §4.2, §14 C15 |
| 25 | minor | Authentication layer scattered | Adopted: named module `apps/server/src/connections` | §1.1, §11 |
| 26 | minor | Providers not independently deployable | Adopted, changed: each provider package has its own semver and contract range; registration stays a static import map (no runtime plugin loading, security) | §5.2, §5.7, ADR-005 |
| 27 | minor | Roadmap reorder not logged | Adopted: mapping table and C12 | §12, §14 C12 |
| 28 | minor | Greenfield status not stated | Adopted: checked locally | §0 item 7 |
| 29 | minor | Fork rule has no effect on totals | Adopted: totals rely on SHA dedup; `forkCredit` only for per-repo ranking | §6, §6.1 |
| 30 | minor | No responsive rules | Adopted: breakpoint table | §9.7 |
| 31 | major | `RATE_LIMITED` error type not in docs | Adopted: header-driven classification; type matching is [Assumption] | §5.3 |
| 32 | major | 403 with remaining 0 mapped to secondary | Adopted: primary per [rest-rl] | §5.3 |
| 33 | major | Governor keyed per connection, budgets are per user or app | Adopted: key (host, providerUserId, bucket) | §5.4 |
| 34 | major | GitLab governor row contradicts 05 §13 | Adopted: client-counted buckets, `commits_api` facts from 05 lines 188-191, OQ-GL6 | §5.4, §16 |
| 35 | major | GitLab review states inconsistent | Adopted: domain `reviewed` state; REST set [Unverified] | §3, §4.1, §5.6 |
| 36 | major | Branches marked U for GitLab | Adopted: [gl-branches] verified; Bitbucket `refs/branches` from [bb-spec]; OQs narrowed | §3, §16 |
| 37 | major | `pullRequests` authored semantics over-tagged | Adopted: signature [Verified], semantics [Inferred], client filter, OQ-GH8 | §3, §8.4, §16 |
| 38 | minor | PR incremental stop on wrong order | Adopted: `UPDATED_AT` order for incremental | §8.4 |
| 39 | minor | Inconsistent tags for span and repo cap | Adopted: one tag; C5 "observed, not contractual" | §3, §8.4, §14 C5 |
| 40 | minor | GitLab `insufficient_scope` tagged [Assumption] | Adopted: [Verified] 05 line 57; OQ-GL2 resolved | §5.3, §16 |
| 41 | minor | `RateLimit-Reset` vs `RateLimit-ResetTime` | Adopted | §5.3 |
| 42 | minor | Bitbucket workspace PR pagelen over-tagged | Adopted: per-repo list is the sync source; workspace list pagelen [Unverified] | §3 |
| 43 | minor | API token 1-year cap cited to the wrong page | Adopted: cited to [bb-intro] and 04 fact-check #2 | §2.1 |
| 44 | minor | PAT approval consequence omitted | Adopted: public-only until approved, `pat_pending_approval` issue | §2.1 |
| 45 | minor | CPU-time and OAuth-token secondary limits omitted | Adopted: serialized heavy `history`, per-app token bucket | §5.4 |
| 46 | minor | Language currency cited to an open question | Adopted: GitLab/Bitbucket currency re-tagged [Inferred] | §6.6 |
| 47 | minor | Workspace-scope detection over-tagged | Adopted: [Assumption], OQ-BB4 | §8.7 |
| 48 | minor | ADO vote values not re-checked in 05 | Adopted: tagged as not re-checked; open question OQ-ADO1 | §5.6, §16 |
| 49 | blocker | Retroactivity contradicts the author filter | Adopted: see 3; filtered mode stores `authorFilterHash` and triggers targeted re-walks. Refined in rev3: re-walk bounded by `rangeStart − 30 d`, promotion fills every column | §6.4, §8.4, §18.1 |
| 50 | blocker | Date-window incremental walks miss late-pushed history | Adopted: per-branch frontier closure against `repo_seen_sha`, no `since` on incremental walks; date bound only for the initial range. Refined in rev3: `closed` rows, boundary hysteresis, filtered re-walks, sweep years | §8.4, §8.5, §18.1 |
| 51 | blocker | Unreachable commits inflate totals | Adopted: unreachable SHAs excluded by default. Refined in rev3: rev2's "not seen in the latest complete run" rule is replaced by a local traversal from all current tips | §4.2, §6.1, §8.4, §18.1 |
| 52 | blocker | Streak definition contradictory at year edges | Adopted: clipped to the period, civil-date adjacency, "continues from last year" flag. Refined in rev3: period-neutral flags, golden tests A and B | §6.2, §12 P3, §18.1 |
| 53 | major | Bitbucket all-refs stop rule assumes date order | Adopted: per-branch walks via `refs/branches`, frontier closure + boundary | §8.4, §14 C9 |
| 54 | major | ±1 day over-fetch does not bound the error | Adopted: no upper bound (`until`) ever; lower bound only on the initial range with a 30-day margin | §5.2a, §8.4 |
| 55 | major | Email filter misses `noreply` commits | Adopted: `author:{id}` primary, email pass only for unlinked aliases; OQ-GH7 for the format | §8.4, §16 |
| 56 | major | PRs, reviews, repos keyed per connection | Adopted: canonical keys | §4.1, §4.2 |
| 57 | major | Provider account ID alone attributes commits | Adopted: `commit_attribution` with `attribution_path`; account-ID path requires a linked user | §4.1, §4.2, §6.1 |
| 58 | major | Unresolved identity renders as zero | Adopted: `identity_unresolved` reason | §4.1, §6.2 |
| 59 | major | Approvals dated by `updatedAt` | Adopted: immutable event date only; else "date unknown" bucket | §4.1, §4.3, §6.2 |
| 60 | major | `activityOrdinal` makes review keys unstable | Adopted: ordinal removed; `multiplicity` | §4.1, §4.3 |
| 61 | major | PR incremental stop inconsistent with order | Adopted: see 38 | §8.4 |
| 62 | major | Review windows in UTC vs user timezone | Adopted: windows aligned to the user's timezone; previous year refreshed until Jan 15 | §4.3, §8.4 |
| 63 | major | Single retroactive timezone; raw offset lost | Adopted: `authorDateRaw` kept, timezone stored per snapshot in the config hash | §4.1, §6 |
| 64 | major | Watermark semantics undefined | Adopted: `highWatermark = walkStartedAt` from the `Date` header | §4.1, §8.4 |
| 65 | major | Upsert can downgrade immutable facts | Adopted: monotonic merge for immutable facets, `immutable_field_changed` issue | §4.1, §6.3, §8.8 |
| 66 | major | Zero denominators in insights | Adopted: `zero_denominator` rule and count-only variants | §6.2, §6.5, §6.7 |
| 67 | major | Future days counted as inactive | Adopted: `periodEnd = min(end, now)`, YTD YoY | §6, §6.2, §6.5 |
| 68 | major | "New repos" undecidable without prior data | Adopted: decidable only when `rangeStart` precedes the period | §6.7 |
| 69 | major | Mirrors and renames inflate per-repo rankings | Adopted: lineages for ranking | §4.1, §6.2, §6.8 |
| 70 | major | Repo exclusion leaks through mirrors | Adopted: `sha_set` default, "this copy only" option | §6, §6.1 |
| 71 | major | Coverage denominator undefined | Adopted: coverage over (repo, month) cells; failing repos always listed | §6.2, §6.9 |
| 72 | major | Several BRIEF metrics without definitions | Adopted: see 5-7; PR lifetime cohort = merged in period | §6.2 |
| 73 | major | Merged PRs without a date have no year | Adopted: "merged, date unknown" bucket | §4.1, §6.2 |
| 74 | minor | Thresholds at chance baseline; night windows disagree | Adopted: lift-based thresholds, one night window, configurable weekend | §4.1, §6.7, §6.8 |
| 75 | minor | 52-week assumptions; 2026 has 53 ISO weeks | Adopted: thresholds as fractions of elapsed weeks | §6.2, §6.8 |
| 76 | minor | Day adjacency undefined | Adopted: `epochDay` arithmetic, P1 property tests | §6.2, §12 P1 |
| 77 | minor | Dedup not order-independent | Adopted: deterministic sort, `max(parentCount)` | §6.3 |
| 78 | minor | "Shared" bucket defined for two providers only | Adopted: Venn cells over in-scope observations | §6.2, §9.3 |
| 79 | minor | Co-authored commits | Adopted: authored and co-authored counted separately; co-authors excluded from the headline | §6.1 |
| 80 | minor | Calendar of past years can change | Adopted: re-fetch past years on alias change | §6.9 |
| 81 | minor | Deleting a connection moves commits between years | Adopted: rebuild diff shown to the user | §6.3, §7.6 |
| 82 | minor | Cursor resumed with changed query | Adopted: `queryHash` on cursors | §4.1, §8.4 |
| 83 | minor | Empty language map treated as unavailable | Adopted | §4.1, §6.6 |
| 84 | blocker | Type cycle domain ↔ provider-sdk | Adopted: capability types in `@odw/domain`, re-exported by provider-sdk; R2 has no exception | §3.1, §4.1, §5.2, §11 |
| 85 | blocker | Key bootstrap contradicts itself | Adopted: auto-generated key file on `/secrets`, wizard backup confirmation, env fallback, `odw keygen`. Refined in rev3: no key generation while ciphertexts with an unknown keyId exist | §7.3, ADR-009, §12 P1, §18.1 |
| 86 | blocker | Read-only enforcement weaker than claimed | Adopted: route allow-list with categories, persisted GraphQL, no deny-list, no Octokit. Refined in rev3: default-deny query-parameter rules | §1.2, §5.2, §7.1, ADR-016, §18.1 |
| 87 | major | Revocation incompatible with the allow-list | Adopted: `revoke` category; GitHub endpoint per [gh-oauth-apps-api]; Bitbucket revoke still not found (OQ-SEC1) | §5.2, §7.1, §7.6 |
| 88 | major | Diffstat paths and `raw_cache` | Adopted: `raw_cache` removed, paths reduced in adapter | §4.2, §7.2 |
| 89 | major | Host checks only in one paginator | Adopted: host pinning, manual redirects, `baseUrl` SSRF checks in `HttpClient` for every request | §5.5 |
| 90 | major | HMAC mode has no consumer | Adopted: `SensitiveText` = stored or not_collected; derived columns at ingest | §4.1, §7.3, §7.4, ADR-014 |
| 91 | major | Redact paths only one level deep | Adopted: typed serializers first, explicit deep paths as backstop, depth-3 test; pino semantics [Inferred] | §7.7 |
| 92 | major | Deleted rows remain in the SQLite file and replicas | Adopted: `secure_delete=ON`, `wal_checkpoint(TRUNCATE)`, Litestream opt-in with warning, OQ-SEC3 | §7.6, §10 |
| 93 | major | Share redaction tested with a deny-list | Adopted: `ShareViewModel` built by allow-list, `RevealedName`, type and runtime tests | §7.5, §9.4, §12 P6 |
| 94 | major | Public link exposes the token-holding instance | Adopted: removed from v1; static HTML export instead | §7.5, ADR-010, §15 |
| 95 | major | Setup token in logs; `AUTH_MODE=none` | Adopted: `odw admin create` primary, file-only token fallback, auth always on, Host validation on every request | §7.7, §14 C15, §16 |
| 96 | major | `ODW_ROLE` split contradicts single process | Adopted: one process, boot requeue, no leases, no `token.refresh` job | §2.1, §8.1, §8.2, §8.8, ADR-001, ADR-008 |
| 97 | major | Extensibility verdict: sync and UI are provider-shaped | Adopted: `semantics.commitWalk` / `prListing`, manifest display strings, widened gate and literal grep | §4.1, §5.2, §5.7, §11 R12, §12 P7 |
| 98 | minor | Credential inventory inconsistent | Adopted: instance app credentials env/`_FILE` only; per-connection secrets listed and encrypted | §7.2 |
| 99 | minor | Too many packages; Octokit plugins; dead Postgres profile | Adopted, extended: crypto and ui folded; Octokit dropped completely (not only plugins); Postgres profile removed | §1.1, §10, §11, ADR-018, §14 C17 |
| 100 | minor | GitHub default auth inconsistent with self-hosting simplicity | Adopted: default chosen by account shape (PAT quick start, App for several orgs) | §0, §2.2 |
| 101 | minor | Gitea/Forgejo traps not guarded | Adopted: query-token rejection, `forbiddenScopes`; rev3 pins `files=false` as a required query rule | §5.6, §5.7, §18.1 |

### 18.1 rev3 (independent verification)

An independent verification of rev2 found the defects below in the fixes listed above. Rev3 resolves each one.
**[Recommendation]** throughout; K, the restart limit and the re-walk cadence are **[Assumption]** tunables. New
residual risks are K12-K14 (§15).

| Finding | Defect in rev2 | Rev3 resolution | Where |
|---|---|---|---|
| 50(a) | A restart after a crash or lost cursor stopped at rows the lost attempt had stored, truncating history | `repo_seen_sha.closed`, set only by a walk's completion transaction; open rows are never stops; the frontier is derived from stored rows, not persisted | §4.2, §8.4 steps 2-3, §8.8 |
| 51 | Walks stop at stored history, so commits below the stop were "not seen in the run" and became falsely unreachable | After each complete run, a local traversal over `parents_json` from all current tips sets `reachable` and `on_default_branch`; `commit_branch_seen` removed; property test: for the SHAs a fresh sync stores, the final state is independent of sync schedule and order (K12) | §4.2, §6.1, §8.4 step 5, §12 P2 |
| 50(b) | Filtered mode used only `since = highWatermark − 30 d`, so late pushes older than the window were never fetched | Weekly and monthly rangeStart-bounded re-walks, which alone set filtered-mode reachability; residual risk K13 | §8.4, §8.5, §15 |
| 50(c) | The boundary used committer dates, which are not monotonic; one skewed commit ended the walk | Hysteresis: a boundary needs `old_run ≥ K` consecutive old commits, K = 100 (one page); residual risk K12 | §8.4 step 3 |
| 50(d) | The monthly sweep did not say which years it re-walks | Current year, previous year, and every year named by a "Rebuild year" request or by a report created since the last sweep | §8.5 |
| 49 | The filtered targeted re-walk after alias confirmation was bounded by the watermark; `dateBasis='committer'` needed a date the minimal row lacked | Lower bound `rangeStart − 30 d`; `committer_date` stored in `repo_seen_sha`; the promotion batch fills every missing column; property "confirm alias + rebuild = fresh sync" | §4.2, §6.4, §8.4 step 4, §12 P3 |
| 52 | Year-edge counterexamples A and B were not in the test plan; flag names were year-specific | Flags renamed `continuesFromPreviousPeriod`, `continuesIntoNextPeriod`, `previousPeriodDataAvailable`, and tied to the reported run; golden tests A and B (reconstructed in rev3 from the review) | §6.2, §9.3, §12 P3 |
| 85 | A missing key file was silently regenerated while the DB still held ciphertexts under the old keyId | Boot reads ciphertext keyIds first; an unknown keyId exits with `ODW_KEY_MISSING` and writes no key; a key is generated only for an empty DB; `odw credentials purge` | §7.3, §11, ADR-009, §12 P1, §15 K8 |
| 86 | The allow-list checked method and path only, so query parameters such as Gitea `files=true` passed | Per-route default-deny `query` rules, also on pagination URLs; Gitea commit lists pin `files=false`; residual risk K14 | §5.2, §5.5, §5.6, §7.1, ADR-016, §12 P2 |

### 18.2 rev4 (second independent verification)

A second independent verification reviewed the rev3 sync design (frontier-closure walks, the `closed` and `old_run`
columns, K = 100 hysteresis, the step 5 traversal) and found the defects below. Rev4 resolves each one.
**[Recommendation]** throughout; the 5-run limit is an **[Assumption]** tunable. The new residuals are letters
under K12, so the K numbering is unchanged.

| Finding | Defect in rev3 | Rev4 resolution | Where |
|---|---|---|---|
| N1 (high) | A Bitbucket non-main walk (`include=B&exclude=main`) never completed when B's tip is a main commit below main's boundary (case A: empty stream) or B forked below that boundary (case B: the excluded fork parent is never stored). M stayed non-empty, the repo never had a complete run, step 5 never ran and no SyncIssue was raised | If a cursor-less excluded stream ends with M ≠ ∅, the branch is re-walked with `include=<branch>` only. The closed/K rule bounds it, it runs once, and only after main's walk completed in the run. Rejected alternative: treating excluded parents as boundaries is safe only if each lies below a boundary of main's completed walk, which nothing proves without a request (`exclude` is resolved at request time; an empty stream gives no reason). P2 fixtures for cases A and B | §8.4 step 3 and Bitbucket row, §12 P2 |
| N2 (medium) | A cursor survived a moved tip, and a stream ending with M ≠ ∅ after a resumed cursor could raise `missing_parent` | Walk tip SHA in `queryHash`. A stream that ends with M ≠ ∅ discards the cursor and restarts from the tip; `missing_parent` is raised only after a cursor-less full stream | §4.1, §8.4 step 3, checkpoint rules |
| N3 (medium) | `repo.commits` fanned out only for moved tips, so deleting a branch triggered no run | Fan-out when the branch set or any tip differs from the last complete run (a deleted branch included), or the last run was incomplete | §8.2 |
| N4 (low-medium) | Step 5 traversed the live tips, not the tips the walks stored; a run counted as complete after an interrupted `refs` listing | Traversal from each completed walk's `lastTipSha`. A complete run, and the filtered re-walk that sets filtered-mode reachability, need a complete branch listing; only such a listing drops a deleted branch's checkpoint. Supersedes "all current tips" in row 51 of §18.1 | §8.4 step 5 |
| N5 (low) | `missing_parent` on a shallow or grafted repo is detected only at the end of a stream | Documented: a full stream of that branch (plus a resumed or excluded stream before it), repeated when a range change or sweep reopens the child | §15 K12(d) |
| N6 (low, wording) | "Nothing else writes these three columns" was false | Complete writer list: the completion transaction (including the `missing_parent` child boundary), a range change and the start of the full re-walk sweep (both clear `closed`). Page upserts never write them. The invariant now reads "only completion sets `closed`" | §4.2, §8.4 step 3, §8.5 |
| N7 (low) | `old_run` only decreases, so a value lowered through a later deleted or force-pushed branch stays low and keeps the boundary too deep | Kept decrease-only: a recompute would raise `old_run` and move `is_boundary` on closed rows, against step 3's monotone fixpoint. Named as a cause of K12(c); the P2 property test cannot detect it, because it asserts only on SHAs a fresh sync stores above its boundary | §15 K12(c) |
| Minor | Goldens did not pin the date; `keyId` was not bound to the key material; query patterns were not anchored and duplicate parameters passed; `walk_not_converging` counted only restarts | Goldens and the P2 property test pin `today_tz`. `keyId` is an HKDF fingerprint of the key, so a wrong key fails the boot check. Patterns are full-match; a repeated parameter is rejected unless its rule sets `repeatable` (deviation: Bitbucket's PR request repeats `state=`, so a blanket rejection would break it). `walk_not_converging` also fires after 5 consecutive incomplete runs | §5.2, §5.5, §7.3, ADR-009, ADR-016, §8.4, §12 P1-P3, §15 K12 |

---

## P1 amendments (2026-12-05)

Phase 1 deviations and schema changes (TypeScript 6.0.3 pin, `/healthz` Host exemption, cookie names, 415 rule, login
throttle and `ODW_TRUSTED_PROXIES`, key rotation by mtime, extra schema columns and CHECKs, open `sync_job` dedupe
question, spikes, Phase 2 follow-ups) are listed with reasons and status in the final section of
[the consolidated report](../RESEARCH_AND_ARCHITECTURE_REPORT.md), "P1 amendments (2026-12-05)". The text above is unchanged.
