# Project Brief: Open Developer Wrapped (condensed from the original brief)

## 1. Overview
Open-source, self-hostable, provider-agnostic developer analytics and year-in-review platform (Spotify Wrapped-inspired). Initial providers: GitHub, Bitbucket Cloud. Future: GitLab.com, GitLab Self-Managed, Azure DevOps, Gitea, Forgejo, others.
Not a centralized SaaS. Primary distribution: open-source, self-hosted. Anyone can fork, configure own provider credentials, deploy own instance. No dependency on maintainer accounts, credentials, infra, DB, or services.

## 2. Philosophy
Open source; self-hosted first; privacy first; provider agnostic; read-only integrations; no unnecessary permissions; no source code collection; no mandatory third-party backend; no mandatory centralized auth; extensible; accurate & transparent analytics; beautiful shareable reports. Users own their data. A developer can deploy on a VPS, connect GitHub and Bitbucket, generate a report without contacting any maintainer-operated service.

## 3. Research Phase (mandatory, before coding)
3.1 Git Wrapped reference: https://git-wrapped.com/ and https://github.com/gabriel-pineda/git-wrapped-api (MIT). Understand: GitHub auth, repo retrieval, commit stats calculation, yearly aggregation, endpoints used, response structure, direct vs derived stats, conceptual reuse, limitations. Do not assume website and API repo share a license; check actual LICENSE files; don't copy code with incompatible licenses.
3.2 Alternatives: https://github.com/topics/year-in-review, https://github.com/topics/github-wrapped, plus discover more (git history analytics, GitHub Wrapped, git activity visualization, dev productivity analytics, contribution stats, history aggregation, self-hosted dev dashboards). Evaluate architecture, data collection, UI, licenses, reusable components. Produce comparison table.
3.3 Official provider APIs (official docs primary):
GitHub: docs.github.com/en/rest, /en/graphql, /rest/commits/commits, /rest/repos/repos, /rest/pulls/pulls, /rest/metrics/statistics, /rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
Bitbucket: developer.atlassian.com/cloud/bitbucket/rest/intro/, /bitbucket-cloud-rest-api-scopes/, /rest/api-group-repositories/, /rest/api-group-commits/, /rest/api-group-pullrequests/
GitLab: docs.gitlab.com/api/, /api/commits/, /api/merge_requests/, /api/projects/
Per provider document: 1 auth options, 2 OAuth, 3 PAT, 4 required read-only scopes, 5 repo discovery, 6 private repo access, 7 commit history, 8 PR/MR access, 9 review info, 10 language stats, 11 contribution/activity info, 12 pagination, 13 rate limits, 14 API restrictions, 15 historical data availability, 16 self-hosted considerations. Don't assume equivalence. Capability matrix: native / calculated / unavailable. Document limitations rather than inventing metrics.

## 4. Architecture: provider-agnostic core (most important)
Layers: Authentication (provider connections, credential mgmt) → Provider Registry (GitHub, Bitbucket, GitLab future, others) → Provider Abstraction (repo discovery, commit/PR/review collection, language stats) → Normalized Domain (Repository, Commit, PullRequest, Review, Contributor, Activity) → Analytics Engine (activity, commit, PR, language, streaks, insights) → Report Generator (yearly, monthly, custom range, share cards) → Presentation (dashboard, interactive wrapped, export).
4.1 Provider contract (illustrative IGitProvider: id, name, capabilities, authenticate, getCurrentUser, getRepositories AsyncIterable, getCommits AsyncIterable, optional getPullRequests/getReviews/getLanguages, validateConnection). Final interface must handle capabilities, optional endpoints, pagination, rate limiting, cancellation, partial failures, auth expiration, provider API versions, different visibility models. No raw provider responses to analytics; normalize everything.
4.2 Capability model (repositories, privateRepositories, commits, pullRequests, reviews, reviewComments, languages, branches, fileStatistics, contributionCalendar). UI adapts dynamically; never fabricate unavailable stats; communicate limitations.

## 5. Providers
5.1 GitHub first: github.com; user-owned, org repos accessible, public, private; multiple accounts if feasible. Preferred auth: GitHub App with user authorization + granular repo permissions; OAuth where appropriate; fine-grained PAT optional for self-hosted. Avoid broad classic PAT. Metrics: profile, repos, metadata, commit history, author/committer, timestamps, messages, verification, PRs, state, created/merged dates, PR commits, reviews, review comments, changed files, additions/deletions, languages, branches, contributions. Distinguish repo commit history from contribution graph (default branch, verified emails, forks, visibility rules) — not equivalent.
5.2 Bitbucket Cloud: user repos, workspace repos, public, private, multiple workspaces. OAuth 2.0; investigate API token auth for self-hosted. Minimum scopes (investigate `repository`, `pullrequest`), no write/admin. Collect account, workspaces, repos, metadata, commits, authors, timestamps, messages, PRs, states, dates, participants, review/approval, changed files/stats where supported, branches, language where available. Verify endpoints; don't assume GitHub-equivalent semantics.
5.3 Future: GitLab (gitlab.com + self-managed, private projects, groups, commits, MRs, approvals, discussions, languages) without modifying analytics. Configurable base URL. Registry/DI. Adding provider = auth impl + API client + adapter + capability declaration + mapping + tests. Analytics/reports unchanged.

## 6. Normalized domain model
ProviderConnection(Id, ProviderType, ExternalAccountId, Username, DisplayName, ConnectedAt, LastSyncAt, ConnectionStatus); Repository(Id, ProviderType, ExternalRepositoryId, Name, FullName, Description, Visibility, DefaultBranch, CreatedAt, UpdatedAt, WebUrl, IsFork, IsArchived); Commit(Id, ProviderType, ExternalCommitId, RepositoryId, AuthorIdentity, CommitterIdentity, AuthorDate, CommitDate, Message, ParentCommitIds, IsMergeCommit, Additions?, Deletions?, ChangedFiles?); PullRequest(Id, ProviderType, ExternalPullRequestId, RepositoryId, AuthorIdentity, Title, State, CreatedAt, UpdatedAt, MergedAt, ClosedAt, CommitCount, Additions, Deletions, ChangedFiles); Review(Id, ProviderType, ExternalReviewId, PullRequestId, ReviewerIdentity, State, SubmittedAt); ContributorIdentity(Id, ProviderType, ExternalUserId, Username, DisplayName, Email?). Manual identity mapping of multiple commit identities/emails to one developer identity; never auto-assume cross-provider usernames are the same person. Preserve provenance. Provider IDs are not globally unique.

## 7. Analytics engine (independent of provider APIs, consumes normalized data)
7.1 Overall activity: total commits, active/inactive days, longest/current streak, avg commits per active day/week/month, busiest month/weekday/date, distribution by hour/weekday, monthly trends, YoY.
7.2 Commits: totals, by repo/provider/month/weekday/hour, merge vs non-merge, signed/verified where available, most active repos, avg frequency, commit message stats. Don't equate volume with quality.
7.3 PRs: created, merged, closed unmerged, open, avg/median lifetime, by month/repo/provider, avg commits per PR, avg files changed, avg additions/deletions, drafts, review participation, approvals where supported. Distinguish authored vs reviewed.
7.4 Languages: most used, distribution, by repo, trends where reliable. Provider language stats not comparable across providers; explain calculation.
7.5 Insights: most active month/weekday, longest streak, top repo, top language, top provider, busiest period, PR merging patterns, YoY change. No unsupported productivity/quality claims.

## 8. Data accuracy & dedup
Mirrors across GitHub/Bitbucket; same SHA in multiple providers. Preserve every source record; canonical identity by SHA; detect cross-provider duplicates; dedupe in aggregates; keep provider-specific stats; never merge on author+timestamp+message match alone. Merge commits special handling; commit on multiple branches not counted multiple times. Define/document scope: all branches vs default branch vs selected branch; user-authored vs all contributors. Consistent defaults. Author date vs committer date chosen deliberately and documented. UTC internally; user timezone for presentation and calendar stats.

## 9. Privacy & security
9.1 Maintainers receive nothing (tokens, repo metadata, commits, private repo names, personal info, analytics). No mandatory telemetry.
9.2 Read-only: never push, branch, modify repos, create/merge PRs, modify issues, permissions, settings.
9.3 No source code collection in v1; metadata via APIs. Commit messages/PR titles may be sensitive → configurable collection. No diffs/file contents unless future opt-in.
9.4 Credentials encrypted at rest; never to frontend; never logged; expiration/refresh; disconnect removes credentials; delete collected data; secrets outside repo; .env.example.
9.5 No central account system. Local-first: single-user mode, optional local auth, optional future multi-user. Internet-exposed → auth mechanism + secure defaults.

## 10. Sync & collection
Initial full sync, incremental, manual, scheduled, retry on transient errors, rate-limit awareness, pagination, cancellation, partial recovery. Don't refetch on dashboard open. Checkpoints per provider & repo. Cursors/dates but don't permanently miss historical updates. Handle rate limits, 401, 403, 404, 429, 5xx, network failures, expired refresh tokens, deleted repos, revoked permissions. One provider failing doesn't block others. Idempotent.

## 11. Reporting & Wrapped
Dashboard: providers, repo count, total commits, active days, current/longest streak, PR stats, language distribution, monthly graph. Yearly Wrapped: select year/custom range/providers/repos/repo groups. Story screens: welcome, total activity, busiest month, busiest day, longest streak, top repos, languages, PR achievements, GitHub vs Bitbucket, archetype (transparent explainable rules, not AI judgments), final summary. Sharing: image cards, PNG, PDF where practical, responsive pages, social layouts. Private repo names/sensitive info never in shared output by default; field selection before export; sharing explicit; no centralized hosted profile.

## 12. UI/UX
Modern, responsive, polished. Inspiration: Spotify Wrapped, GitHub Wrapped, Linear, Raycast. Dark/light, smooth transitions, heatmaps, interactive charts, animated stories, good typography, metric explanations. Distinguish unavailable vs zero. Don't overwhelm.

## 13. Stack
Inspect existing repo (greenfield vs extension). Prioritize strong typing, domain boundaries, modularity, DI, testability, maintainability, simplicity, easy self-hosting. Candidates: TypeScript, Next.js or other, Node backend, PostgreSQL or SQLite, Drizzle or Prisma if justified, charting lib, Docker + Compose, Playwright, Vitest. No Redis/brokers/K8s without demonstrated need. Provide Dockerfile, Compose, env docs, migrations, health checks, backup/restore, production deployment instructions.

## 14. Testing
Provider tests (auth, discovery, private access, commit/PR pagination, rate limiting, errors, token expiry, capabilities) with mocked responses/fixtures; never real creds. Analytics tests (dedup, merge commits, identity mapping, timezone, leap years, year boundaries, streaks, missing metadata, partial provider failures, empty repos, multiple providers, duplicate repos, incomplete history). Integration (connect GH/BB independently and together, normalization, combined stats, disconnect one without affecting other, new provider without analytics changes).

## 15. Docs & OSS readiness
README, architecture, provider implementation guide, auth setup, GitHub setup, Bitbucket setup, self-hosting, Docker deployment, env reference, security, privacy, API limitations, contributing, dev setup, testing guide. LICENSE, CONTRIBUTING.md, CODE_OF_CONDUCT.md, SECURITY.md, .env.example, Compose. MIT or Apache-2.0 after dependency/reuse compatibility check. No maintainer OAuth creds/usernames/emails/repo names/deployment info. Fork independently configurable.

## 16. Extensibility
Providers as independently deployable modules architecturally. New providers must not change analytics, reports, shared entities, existing providers, dashboard logic (except new capability presentation). Provider dev guide, registry, runtime-discoverable capabilities, versioned provider contract.

## 17. Roadmap
P0 Research & Architecture (deliverables: research report, API comparison, architecture diagram, domain model, provider interface spec, initial plan). P1 Core infra. P2 GitHub. P3 Bitbucket. P4 Analytics. P5 Wrapped UI. P6 Self-hosting & OSS. P7 Future providers.

## 18. Non-negotiables
1 provider isolation from analytics; 2 normalization; 3 explicit capabilities; 4 private access via user-authorized auth; 5 no maintainer creds/central backend; 6 no source download by default; 7 reproducible testable analytics; 8 commit counts clearly defined; 9 conservative cross-provider dedup; 10 documented API limits; 11 missing ≠ zero; 12 works with one provider; 13 new providers don't rewrite analytics; 14 security/privacy from start; 15 straightforward self-hosting.

## 19. Expected first deliverable (research & architecture report, NO implementation)
1 Git Wrapped source analysis; 2 alternative OSS comparison; 3 GitHub API capability analysis; 4 Bitbucket API capability analysis; 5 GitLab API analysis (future); 6 auth & permission comparison; 7 provider capability matrix; 8 normalized domain model; 9 provider abstraction; 10 analytics definitions; 11 security & privacy model; 12 sync architecture; 13 UI/UX concept; 14 tech stack recommendation; 15 repo structure; 16 roadmap; 17 risks, limitations, unresolved questions. Distinguish verified facts / recommendations / assumptions. Cite official docs and source repos. Then propose architecture & plan; wait for approval before large-scale implementation.

Vision: One developer identity, multiple Git providers, one unified development history.
