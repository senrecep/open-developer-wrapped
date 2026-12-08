# Open Developer Wrapped: Phase 0 Research and Architecture Report

> Status: Phase 0 deliverable (research and architecture only, **no implementation code**). Date: 2026-12-05.
> Brief: [BRIEF.md](BRIEF.md). Detailed research files: [docs/research/](research/). This report assembles them into
> the 17 sections listed in BRIEF §19 and awaits approval by the project owner before Phase 1.

## Executive summary

Open Developer Wrapped (ODW) is an open-source, self-hosted, provider-agnostic year-in-review for developers
([BRIEF](BRIEF.md)). Phase 0 produced five provider and reference studies (01-05), a stack study (14) and an
architecture proposal (07) that went through a 101-issue critic review
([07 §18](research/07-architecture.md#18-review-resolution)). On 2026-12-05 the project directory contained only
`docs/`, so no existing code constrains the design **[Verified]** (local check, [07](research/07-architecture.md)).

**Key decisions proposed** (all **[Recommendation]**; each needs approval, see "Decisions needing approval"):

| # | Decision | Where |
|---|---|---|
| 1 | **One container, one Node process**: Hono API + Vite React SPA + in-process job worker over SQLite (WAL). No Redis, no broker, no PostgreSQL in v1. | §14, ADR-001 (§16.1) |
| 2 | **Truth model**: every provider response becomes a `SourceRecord`-backed observation; analytics counts canonical commits keyed by SHA, so two connections never double-count. Every optional metric is `Availability<T>` (available / unavailable with reason / not collected), so missing data is never shown as zero. | §8, ADR-002, ADR-003 |
| 3 | **Default commit scope**: commits by the user's *confirmed* aliases, reachable from any collected branch, deduplicated by SHA, bucketed by author date in the user's timezone, merges excluded; switchable per repo. | §10.1, ADR-004 |
| 4 | **Auth by account shape**: GitHub fine-grained PAT as quick start, self-registered GitHub App with user tokens for several orgs (conditional on spike OQ-GH1); Bitbucket API token (single user) or OAuth consumer (exposed or multi-user); GitLab OAuth + PKCE in P7. | §6.2, ADR-006 |
| 5 | **Read-only enforced in code**: one `HttpClient` per connection with a fail-closed route allow-list, native `fetch` (no Octokit), persisted GraphQL documents only. | §9.2, §9.5, ADR-016, ADR-018 |
| 6 | **Privacy by default**: tokens encrypted with AES-256-GCM and a key file kept outside the database volume; commit messages not collected by default; share images rendered in the browser from an allow-listed view-model; no server-hosted share link in v1; app login always on. | §11, ADR-009, ADR-010, ADR-014 |
| 7 | **Capability honesty**: provider gaps are surfaced, not papered over (see below). Expensive capabilities are opt-in with a cost preview. | §7, ADR-012, ADR-013 |
| 8 | **Roadmap** ordered by risk: P1 foundations and spikes, P2 provider SDK + GitHub + privacy baseline, P3 analytics + dashboard, P4 Bitbucket, P5 Wrapped, P6 share + self-hosting + v1.0, P7 GitLab + GHES. This moves analytics before Bitbucket, unlike BRIEF §17. | §16, C12 (§17.3) |

**Provider facts that shape these decisions** (the Events API is not a history source, Bitbucket has a
1,000/h budget and no language or calendar data, GitLab reports languages as percentages) are summarised with
citations in the synthesis tables at the start of §3, §4 and §5.

**Top risks** (full register in §17.1):

| Risk | Likelihood / impact | Mitigation |
|---|---|---|
| K1: a GitHub App user token cannot see private or restricted contributions (spike OQ-GH1 fails) | Medium / High | Fine-grained PAT is already the quick-start default; calendar becomes `unavailable` with a reason under an App token |
| K2: org policies (SSO, OAuth app restrictions, PAT approval, IP allowlists) silently hide whole orgs | High / Medium | Per-org sync issue and a coverage banner listing the orgs that could not be read |
| K3: Bitbucket budget of 1,000/h without rate-limit headers on authenticated calls | High / Medium | Client-side budget clock, resumable jobs, opt-in diffstat, cost preview |
| K4: the all-branches scope double-counts squash- or rebase-merged commits while the source branch exists | High / Low-Medium | Documented limitation, per-repo scope switch, scope stored on every snapshot |
| K7: provider API drift (GitHub REST versions, GitLab experiments, Bitbucket removals) | Medium / Medium | Contract tests on recorded fixtures, pinned `X-GitHub-Api-Version`, changelog review before each release |

Open questions that must be answered by a P1 spike are marked **spike** in §17.4. The most consequential is OQ-GH1,
which decides whether the GitHub App path delivers the full contribution calendar (K1).

## How to read this report

**Structure and sources.**

| Report part | Built from | How |
|---|---|---|
| Executive summary, this guide, Decisions needing approval | All files | Written for this report |
| §1 Git Wrapped source analysis | [research/01-git-wrapped-source-analysis.md](research/01-git-wrapped-source-analysis.md) | Short synthesis, then the file's §0-§9 |
| §2 Alternative open-source project comparison | [research/02-alternatives.md](research/02-alternatives.md) | Short synthesis, then the file's §0-§6 |
| §3 GitHub API capability analysis | [research/03-github-api-capabilities.md](research/03-github-api-capabilities.md) | Short synthesis, then the file's §1-§16, strategy and capability table |
| §4 Bitbucket API capability analysis | [research/04-bitbucket-api.md](research/04-bitbucket-api.md) | Short synthesis, then the file's §1-§16 and strategy |
| §5 GitLab API capability analysis (future) | [research/05-gitlab-api-analysis.md](research/05-gitlab-api-analysis.md) | Short synthesis, then the file's §0-§18 and Appendix A |
| §6-§16 | [research/07-architecture.md](research/07-architecture.md) | 07 §2-§12 become report §6-§16; 07 §1 (system overview) becomes §6.0; the 07 ADR list becomes §16.1 |
| §14 (additions) | [research/14-tech-stack-and-self-hosting.md](research/14-tech-stack-and-self-hosting.md) | Deviations from file 14 and its licence check |
| §17 | All files | 07 risks, limitations, conflicts and open questions, plus a ledger of every per-file open question |

**What "condensed" means.** Sections 1-5 keep every table, endpoint, number, citation and claim tag of the research
files. Removed from the embedded text: each file's tag legend (replaced by the legend below), its fact-check log, its
source list (all cited URLs are in References) and its open-question list (consolidated in §17.4-§17.6). The
research files remain the full record, including the fact-check logs.

**Section references.**

- In §6-§17, a bare `§N` refers to **this report**. The architecture text was renumbered from 07 (07 §N became
  report §N+4 for N = 2-12; 07 §1 became §6.0; 07 §13 became §16.1; 07 §14 became §17.3; 07 §15 became §17.1-§17.2;
  07 §16 became §17.4; 07 §17 became References).
- Inside §1-§5, a bare `§N` refers to the **embedded research file's own numbering**, which is the report's §k.N
  (for example, inside §3, "§4b" is §3.4b and "§11a" is §3.11a). Exceptions: the "Brief ref" column in §1.9, the
  BRIEF references in §2.5, and lowercase "brief §" always mean BRIEF.
- `BRIEF §N` means [BRIEF.md](BRIEF.md). `0k §N` or `14 §N` means section N of research file 0k or 14; for 01-05 that
  is report §k.N. File-prefixed open questions (for example "04 OQ1", "05 Q3", "03 OQ4") are listed in the ledger
  in §17.5.
- `(issue N)` points to the critic review of the architecture proposal, resolved in
  [07 §18 Review resolution](research/07-architecture.md#18-review-resolution). "rev1" and "rev2" are the first and
  second revisions of that proposal; rev2 answered the review, and "rev3" fixed the findings of an independent
  verification of rev2 ([07 §18.1](research/07-architecture.md#181-rev3-independent-verification)); "rev4" fixed the
  findings of a second verification of rev3 ([07 §18.2](research/07-architecture.md#182-rev4-second-independent-verification)).
- ADR-001 to ADR-018 are in §16.1, conflicts C1-C18 in §17.3, risks K1-K14 and S1-S8 in §17.1, open questions
  (OQ-…) in §17.4.

**Claim tags.** Tags are kept exactly as each source file wrote them.

| Tag | Meaning |
|---|---|
| **[Verified]** | In §1-§5 and file 14: read during research in the linked primary source (official doc, OpenAPI spec, cloned source file, npm registry, tarball), or observed in a live response. In 01 this includes live GraphQL schema introspection; in 04 it includes anonymous live probes P1-P8 (listed in §4). In §6-§17 (from 07): stated as verified in a research file, cited by file and section plus a source link. Live probes not backed by docs are written "[Verified], live observation, not in docs". |
| **[Verified-empirical]** | (01) Observed from a live API call on 2026-12-05, not stated as such in the docs found. |
| **[Verified: …]** | (02) Verified, with the evidence kind named (README, grep, LICENSE, PR diff, …). README and grep cells are the project's own claims. |
| **[Inferred]** | Reasoned from verified facts; not tested and not stated by a source. The architecture never promotes an [Inferred] research claim to [Verified]. |
| **[Unverified/Assumption]**, **[Unverified]** | Third-party or community claim, or could not be confirmed. Must be validated before it is relied on. |
| **[Assumption]** | (07) A design belief or tunable default not yet proven; each one is in §17.4 or is a tunable default. |
| **[Recommendation]** | (07 and this report) A proposed design decision that the project owner must approve; rejected alternatives are listed next to it. |
| **not found in docs** | The research looked for the fact in official docs and did not find it; it is recorded as an open question. |
| **not researched** | (Capability matrix, §7) No research file checked this cell. Different from **U** (no documented way). |

## Approval record (2026-12-05)

The project owner approved all 17 decisions below with these clarifications:

- **Decision 1 (GitHub auth), approved with an amendment.** Requirement: full coverage of the user's own repos, org repos and contributions to other owners' repos, both public and private. Because no read-only GitHub credential covers private repos owned by others (see §3.4b and §6), the default is a read-only fine-grained PAT per resource owner, or the GitHub App on the multi-org path. The setup wizard also offers an opt-in **"Full coverage" mode** that uses a classic PAT with `repo` scope. In that mode the UI shows a persistent write-scope warning; the fail-closed route allow-list (ADR-016) still limits the app to read requests; and the coverage report lists every repo that cannot be reached under the selected credential. Public repos contributed to outside the user's memberships are discovered through `contributionsCollection` and PR search, and their commits are read through public API access.
- **Decision 4 (roadmap order):** approved as recommended (analytics and dashboard before Bitbucket; privacy baseline in P2).
- **Decision 10 (app login):** approved as recommended (always on).
- **Decisions 2, 3, 5-9 and 11-17:** accepted as recommended.

Status: the sync design (§12.4-§12.5) passed one independent verification at rev3. The rev4 fixes (07 §18.2) have not yet been verified independently; P2 property tests must cover them.

## Decisions needing approval

Each decision below must be approved, changed or rejected by the project owner before Phase 1 starts. The
recommended option comes from the architecture (§6-§16); alternatives are those the research files considered.

1. **GitHub authentication default.** *Recommended:* choose by account shape in the setup wizard: a fine-grained PAT
   (one per resource owner) as the quick start, and a self-registered GitHub App with user access tokens for
   accounts spanning several orgs, conditional on spike OQ-GH1 (§6.2, ADR-006). *Alternatives:* GitHub App as the
   primary path for everyone (03 strategy, 02 L4; BRIEF §5.1's preference); OAuth App (rejected: `repo` grants write
   access, §3.4b); classic PAT only as a last resort with a write-scope warning.
2. **Bitbucket authentication.** *Recommended:* API token with the four `read:*:bitbucket` scopes for single-user
   self-hosting; OAuth 2.0 consumer registered by the self-hoster for internet-exposed or multi-user setups (§6.2,
   ADR-006). *Alternatives:* OAuth only; app passwords are not supported in any case (C11, C18).
3. **Default commit scope.** *Recommended:* all collected branches, SHA dedup, author date in the user's timezone,
   merges excluded, confirmed aliases only, switchable per repo (§10.1, ADR-004, C7). *Alternative:* default branch
   only, matching the GitHub profile graph (03 strategy), at the cost of missing work on long-lived branches.
4. **Roadmap order.** *Recommended:* analytics and dashboard (P3) before Bitbucket (P4), with the privacy baseline in
   P2 (§16, C12). *Alternative:* the BRIEF §17 order (Bitbucket before analytics, privacy in P6).
5. **Runtime and datastore.** *Recommended:* one container and one Node process with SQLite in WAL mode; no Redis,
   no broker, no PostgreSQL or Compose `postgres` profile in v1 (§14, ADR-001, ADR-008, OQ-PROD2). *Alternatives:*
   an optional PostgreSQL profile (14 §0, §2), which needs a second dialect in CI and Kysely reconsidered (14 OQ3);
   a split API/worker process (needs leases).
6. **Application framework.** *Recommended:* Hono API + Vite React SPA served by the same process (§14; 14 Option
   1-A). *Alternatives:* Next.js 16 standalone (14 Option 1-B; second worker entry bundling unclear, 14 OQ6);
   Fastify 5 (rated equal to Hono in 14).
7. **Provider HTTP client.** *Recommended:* native `fetch` through the allow-listed `HttpClient` for every provider,
   zod parsing and persisted GraphQL documents, with the governor as the only waiting policy (ADR-016, ADR-018, C17).
   *Alternative:* `@octokit/core` with throttling, retry and paginate plugins (14 §5's pick), which adds a second
   retry policy and request paths outside the allow-list.
8. **Commit message collection.** *Recommended:* parse length, conventional-commit type and co-author trailers at
   ingest, then drop the text (`not_collected` by default); storing messages is an opt-in (§11.4, ADR-014).
   *Alternatives:* store messages by default; rev1's HMAC mode (rejected in review, issue 90).
9. **Sharing model.** *Recommended:* PNG rendered in the browser with `modern-screenshot` from an allow-listed
   `ShareViewModel`, plus a static HTML export the user hosts; no server-hosted public link and no server-side OG
   images in v1; Satori/resvg (MPL-2.0) and Remotion excluded (§11.5, §13.4, ADR-010, C6). *Alternatives:* server-side
   Satori/resvg share cards (needs an MPL-2.0 licence exception, 02 Q8, 14 OQ4); a hosted public share link.
10. **App login.** *Recommended:* authentication always on (Better Auth with passkey or password, single admin
    created with `odw admin create`), because the instance stores provider tokens (§11.7, C15). *Alternative:*
    BRIEF §9.5's "optional local auth" (loopback-only mode).
11. **PR lifetime headline statistic.** *Recommended:* median and p90 as headline values, mean in the details table
    (§10.2, C13). *Alternative:* mean as the headline, as BRIEF §7.3 words it.
12. **GitHub contribution calendar.** *Recommended:* a separate, caveated "GitHub contributions" metric, never added
    to commit counts (§7.1, ADR-012, C1). *Alternatives:* use the calendar as the commit source (the Git Wrapped
    approach, §1.0); omit it.
13. **Expensive capabilities.** *Recommended:* Bitbucket diffstat line stats and GitLab signature checks are
    `not_collected` by default, opt-in per connection with a cost preview, cached forever per SHA (§7.1, ADR-013).
    *Alternative:* collect by default and accept multi-hour first syncs on Bitbucket.
14. **Identity matching.** *Recommended:* only connected accounts are confirmed automatically; provider-verified
    emails start `suggested` and are confirmed in a first-run review ("confirm all" available); names are never
    matched (§10.4, ADR-015, C14). *Alternatives:* auto-confirm provider-verified emails (rev1); DevLake-style
    heuristic email/name matching (rejected, §2.4.4).
15. **Encryption key handling.** *Recommended:* AES-256-GCM with HKDF sub-keys; key auto-generated into
    `APP_ENCRYPTION_KEY_FILE` on a separate `/secrets` volume, `APP_ENCRYPTION_KEY` env as fallback; never in the
    database; backups of the key are separate (§11.3, ADR-009, C16). *Alternatives:* SQLCipher full-database
    encryption; a versioned key ring in an env var (14 §7).
16. **Project licence.** *Recommended:* Apache-2.0 with a `THIRD_PARTY_NOTICES` file (explicit patent grant, §14.2.4).
    *Alternative:* MIT (acceptable per 14 §13.4).
17. **Package names and boundaries.** *Recommended:* the task's names (`@odw/domain`, `analytics`, `reports`,
    `provider-sdk`, `provider-github`, `provider-bitbucket`, `provider-gitlab`, `sync`, `db`) with dependency-cruiser
    rules R1-R12 (§15, ADR-017, C8). *Alternative:* file 14's names (`provider-contract`, `report`).

## Non-negotiables traceability (BRIEF §18)

Each [BRIEF §18](BRIEF.md#18-non-negotiables) item mapped to where this report addresses it. All rows are
**[Recommendation]** (design commitments, not yet implemented); row 12 is **[Inferred]** from the cited sections, as
no section states it as a standalone rule.

| # | Non-negotiable | Where addressed |
|---|---|---|
| 1 | Provider isolation from analytics | §6.0.1 layers; §15 dependency rule R1 (`analytics` imports only `domain`); §9.6 |
| 2 | Normalization | §8 domain model; §9.2 adapters return neutral DTOs, never raw provider responses |
| 3 | Explicit capabilities | §7 matrix (N/C/U); §9.2 manifest capabilities; §13.5 UI states |
| 4 | Private access via user-authorized auth | §6.1-§6.2 (fine-grained PAT, GitHub App user tokens, Bitbucket API token / OAuth consumer) |
| 5 | No maintainer credentials or central backend | §3.1 "Who registers" (self-hoster registers own app); §6.0.2 (no maintainer-operated service); §11.7 (no telemetry) |
| 6 | No source download by default | §3.4 (never call contents/blob endpoints); §9.5 / §11.7 route allow-list; §11.4 sensitive-field toggles |
| 7 | Reproducible, testable analytics | §10 (pure functions, injected `now`); §9.7 fixtures |
| 8 | Commit counts clearly defined | §10.1 default commit scope; §10.2 metric definitions |
| 9 | Conservative cross-provider dedup | §10.3 (SHA only; no message/author/timestamp matching); §10.4 identity rules |
| 10 | Documented API limits | §3.13-§3.15, §4.13-§4.15, §5.13-§5.15; §17.2 limitations |
| 11 | Missing is not zero | §10.9 missing-data semantics; §13.5 unavailable vs not collected vs zero |
| 12 | Works with one provider | §12.8 (one provider's failure never blocks another); §16 (analytics validated on GitHub alone before Bitbucket) |
| 13 | New providers do not rewrite analytics | §9.6 GitLab demonstration; §9.7 checklist; §15 R1 |
| 14 | Security and privacy from the start | §11 (STRIDE-lite, encryption, redaction, deletion); privacy baseline in P2 (§16) |
| 15 | Straightforward self-hosting | §14 single container + SQLite; §15 repository layout |

---

## 1. Git Wrapped source analysis

Detailed research: [research/01-git-wrapped-source-analysis.md](research/01-git-wrapped-source-analysis.md).

**Synthesis.**

| Finding | Tag and source |
|---|---|
| The analysed reference is `gabriel-pineda/git-wrapped-api` (MIT) at commit `ca2b9650103f8383d21229f552cbfe3cfd09720c`. git-wrapped.com serves a different API (`/api/github/wrapped`) whose source and licence were not found. | **[Verified]** [commit](https://github.com/gabriel-pineda/git-wrapped-api/commit/ca2b9650103f8383d21229f552cbfe3cfd09720c); **[Verified-empirical]** for the website (§1.0, §1.1.2) |
| The whole data model is **one GraphQL query** (`contributionsCollection` + `repositories(first:100)`) with one shared server token: no OAuth, no REST, no pagination, no caching. | **[Verified]** [stats.ts#L167-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L167-L214) |
| Its "commits", streak, best month and best weekday are **contribution-calendar day counts**, which also include PRs, issues, reviews, repository creation and restricted contributions. | **[Verified]** [stats.ts#L271-L274](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L271-L274), [GitHub contributions reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) |
| Consequence for ODW: Git Wrapped is a UX and metric-catalogue reference, not an architecture reference. ODW keeps the calendar as a separate metric (ADR-012, §16.1) and reuses concepts only, with attribution for any copied code (§1.1.3, K11 in §17.1). | From 01 §0 item 4 and §9; **[Recommendation]** in 07 |

The research file's §0-§9 follow, renumbered as §1.0-§1.9.

### Scope and method (from file 01)

> Phase 0 research deliverable #1 (see [BRIEF.md §3.1, §19](BRIEF.md)). Research only. No implementation code.
> Analysis date: 2026-12-05. Analyst: research subagent.
>
> **Snapshot analysed:** `gabriel-pineda/git-wrapped-api` at HEAD commit
> [`ca2b9650103f8383d21229f552cbfe3cfd09720c`](https://github.com/gabriel-pineda/git-wrapped-api/commit/ca2b9650103f8383d21229f552cbfe3cfd09720c)
> (committed 2026-12-01, four days before this analysis). That commit changed the year-window, `totalCommits` and
> language semantics. Open PRs [#10](https://github.com/gabriel-pineda/git-wrapped-api/pull/10) and
> [#13](https://github.com/gabriel-pineda/git-wrapped-api/pull/13) would change them again. Everything below describes
> **this snapshot only**. All line references point at permalinks pinned to that SHA.

Permalink shorthand used below: `stats.ts#Lx-Ly` =
`https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#Lx-Ly`.

Live tests were run with the analyst's own `gh` CLI token, not with the Git Wrapped server token. Visibility-dependent
results (private repos, restricted counts) can differ for another token. Public users (`torvalds`, `archiewood`) were used
as test subjects.

### 1.0 Headline findings (read this first)

1. **The public repo is not what git-wrapped.com serves.** git-wrapped.com exposes `/api/github/wrapped` and
   `/api/github/wrapped-card`. Neither exists in the repo, and the live `/api/github/wrapped` response has a different
   schema (`username, name, avatarUrl, year, calendar[{date,count,weekday}], stars, languages[]`) from the repo's
   `/api/stats` **[Verified-empirical]** (see §1.2). The website's source code and licence were **not found**. Only the
   API repo is MIT. Note the README still says "Git Wrapped is the API that powers [git-wrapped.com]" **[Verified]**
   ([README.md#L3](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L3)),
   but `GET https://git-wrapped.com/api/stats?username=torvalds&year=2025` returns **HTTP 404** (Next.js 404 page) on
   2026-12-05 **[Verified-empirical]**, so the README statement is at best historical (added in fact-check).
2. **The whole data model is one GraphQL query** against `user(login:)` → `contributionsCollection` +
   `repositories(first:100)`. No REST calls, no repository enumeration, no commit listing, no pagination, no caching,
   no OAuth, one shared server token **[Verified]** ([stats.ts#L6-L13](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L6-L13), [#L167-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L167-L214)).
3. **"Commits" are contributions.** `totalCommits`, the streak, the best month and the best weekday are all computed from
   `contributionCalendar` day counts. Those counts include PRs, issues, reviews, repo creation, forks, discussions
   opened/answered (discussions and forks added in fact-check) and restricted private
   contributions, not only commits **[Verified]** (code [#L271-L274](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L271-L274); semantics per [GitHub "What counts as a contribution"](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). Reproduced for `torvalds` 2025: calendar total 2925 = 2922 `totalCommitContributions` + 1 `totalIssueContributions` + 2 `totalRepositoryContributions` (PRs and reviews were 0) **[Verified-empirical]**. That PRs, reviews and restricted counts also enter the calendar is from the docs and schema, not this reproduction.
4. For Open Developer Wrapped, Git Wrapped is a **UX/metric-catalogue reference**, not an architecture reference.
   Its approach (contribution-graph aggregation via a server token) contradicts the brief's own rules:
   [BRIEF §5.1](BRIEF.md) says repo commit history and the contribution graph are not equivalent, and BRIEF §9 is
   the privacy model.

---

### 1.1 License findings

#### 1.1.1 API repository — `gabriel-pineda/git-wrapped-api`

| Item | Finding | Tag / source |
|---|---|---|
| License file | `LICENSE` at repo root, MIT License | **[Verified]** [LICENSE](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE) |
| Copyright line (verbatim) | `Copyright (c) 2024 gabriel-pineda` | **[Verified]** [LICENSE#L3](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE#L3) |
| GitHub-detected SPDX | `MIT` (via `GET /repos/gabriel-pineda/git-wrapped-api/license`) | **[Verified-empirical]** |
| README statement | "The code in this repository is licensed under the MIT License." | **[Verified]** [README.md#L81-L83](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L81-L83) |
| `package.json` | `"private": true`, no `license` field | **[Verified]** [package.json](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json) |
| Repo metadata (2026-12-05) | created 2024-12-21, 1358 stars (1359 at fact-check re-read the same day; normal drift), 31 forks, 11 open issues/PRs, 3 commits total | **[Verified-empirical]** (`gh api repos/...`) |

Verbatim LICENSE text (21 lines):

```text
MIT License

Copyright (c) 2024 gabriel-pineda

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Note: the 2026-12-01 commit did not update the copyright year. That is irrelevant to the licence's validity.

#### 1.1.2 Website — git-wrapped.com

| Item | Finding | Tag / source |
|---|---|---|
| Separate public frontend repo by the author | **Not found.** The author's public repos (`gh api users/gabriel-pineda/repos`) are `ai-rewind-skill, ascii-flowers, ascii-gift, basic-x, git-wrapped-api, hoop-upload, shopify-app-feedback-board, terminal-hub`. None is the website. | **[Verified-empirical]** |
| GitHub search for the site's code | `gh search repos git-wrapped` and `gh search code "git-wrapped.com"` / `"api/github/wrapped"` only return profile READMEs embedding the card, unrelated "wrapped" clones, and this API repo. | **[Verified-empirical]** |
| Licence / OSS statement on site | None. Footer reads "© 2026 GitHub Wrapped · Request a feature · Sponsor · 2025 edition". No repo links, privacy policy or terms links. | **[Verified]** (fetched [git-wrapped.com](https://git-wrapped.com/) 2026-12-05) |
| Site endpoints not in repo | `https://git-wrapped.com/api/github/wrapped-card?username=<u>&theme=0` (embedded in e.g. [Xe/Xe README](https://github.com/Xe/Xe)), `https://git-wrapped.com/api/github/wrapped?username=<u>&year=<y>` (named in [issue #11](https://github.com/gabriel-pineda/git-wrapped-api/issues/11)) | **[Verified-empirical]**: `GET /api/github/wrapped?username=torvalds&year=2025` → HTTP 200, keys `username, name, avatarUrl, year, calendar(365 × {date,count,weekday}), stars, languages(8)` |
| README claim vs live site (added in fact-check) | README L3: "Git Wrapped is the API that powers git-wrapped.com". The live site returns **404** for the repo's route `/api/stats?username=torvalds&year=2025`, while `/api/github/wrapped-card?username=torvalds&theme=0` returns `200 image/png`. | README **[Verified]** [README.md#L3](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L3); HTTP codes **[Verified-empirical]** (curl, 2026-12-05) |
| Conclusion | The website's code is **not public**, and its licence is **unknown/proprietary by default**. Do **not** treat the site's UI, copy, card designs, or `/api/github/*` behaviour as MIT. | **[Inferred]** from the rows above |
| Site uses a GitHub sign-in? | The homepage asks only for a username, with no OAuth prompt. [Issue #4](https://github.com/gabriel-pineda/git-wrapped-api/issues/4) (closed) complained about being "forced to star to use the service" at some point. | **[Verified]** page fetch; #4 is **[Unverified/Assumption]** about historical site behaviour |

#### 1.1.3 What MIT requires if we reuse anything

| Requirement | Detail | Tag |
|---|---|---|
| Keep notice | "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software." So any copied substantial portion must carry `Copyright (c) 2024 gabriel-pineda` plus the full permission text (e.g. in `THIRD_PARTY_NOTICES.md` or a header in the copied file). | **[Verified]** [LICENSE#L12-L13](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE#L12-L13) |
| Compatibility | MIT code can be included in an MIT or Apache-2.0 project ([BRIEF §15](BRIEF.md)) if the notice is kept. | **[Inferred]** (standard permissive-licence compatibility; no legal review done) |
| Ideas / metrics | Re-implementing the *concepts* (streak, best month, sqrt weighting) without copying expression needs no attribution. A credit line in the docs is still courteous. | **[Inferred]** |
| Recommendation | **Do not copy code.** The single 303-line file has nothing worth copying verbatim (see §8). Reuse concepts only and credit Git Wrapped in `docs/` as inspiration. | Recommendation |

---

### 1.2 Architecture

#### 1.2.1 File inventory (all 17 tracked files read)

`git ls-files` returns 17 files **[Verified-empirical]**.

| File | Lines | Role | Notes |
|---|---|---|---|
| [`src/pages/api/stats.ts`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts) | 303 | **The entire backend**: one Edge API route | All logic analysed below |
| [`src/pages/index.tsx`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/index.tsx) | 230 | Demo page: username input, raw JSON viewer (`react-json-view`) | Not the git-wrapped.com UI. No year selector. |
| [`src/pages/_app.tsx`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/_app.tsx) | 6 | Next.js boilerplate | |
| [`src/pages/_document.tsx`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/_document.tsx) | 13 | Next.js boilerplate | |
| [`src/styles/globals.css`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/styles/globals.css) | 27 | create-next-app default CSS | |
| [`README.md`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md) | 95 | Setup + API doc | Token instructions (§3) |
| [`LICENSE`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE) | 21 | MIT | §1 |
| [`package.json`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json) | 29 | Deps | No lockfile committed |
| [`next.config.js`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/next.config.js) | 9 | `reactStrictMode`, image domain `ph-files.imgix.net` (logo) | |
| [`tsconfig.json`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/tsconfig.json) | 22 | `strict: true`, target es5 | The API code uses `any` extensively anyway |
| [`tailwind.config.ts`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/tailwind.config.ts) | 20 | Tailwind defaults | |
| [`postcss.config.js`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/postcss.config.js) | 6 | Tailwind/autoprefixer | |
| [`.eslintrc.json`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/.eslintrc.json) | 3 | `next/core-web-vitals` | |
| [`.gitignore`](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/.gitignore) | 35 | Ignores `.env*.local` | Token file is not committed |
| `public/favicon.ico`, `public/next.svg`, `public/vercel.svg` | binary/SVG | Boilerplate assets | |

#### 1.2.2 Tech stack

| Layer | Choice | Source |
|---|---|---|
| Framework | Next.js **13.5.7**, **Pages Router** (`src/pages`) | **[Verified]** [package.json](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json) |
| Runtime | API route declares `export const runtime = "edge"` | **[Verified]** [stats.ts#L4](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L4). Next 13.5.7 honours a top-level `runtime` export in `pages/` (`resolvedRuntime = runtime \|\| config.runtime`) **[Verified]** [next.js v13.5.7 get-page-static-info.ts](https://github.com/vercel/next.js/blob/681d59f76004734c98d5e4e257b75870b50c2402/packages/next/src/build/analysis/get-page-static-info.ts#L563-L572) |
| GitHub client | `@octokit/rest` ^21.0.2, used **only** for `octokit.graphql(...)`. No REST method is called anywhere. | **[Verified]** [stats.ts#L2](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L2), [#L210](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210) (only Octokit call site; grep for `octokit.` finds L11 and L210 only) |
| UI | React 18, Tailwind 3, `react-json-view` 1.21.3 | **[Verified]** package.json |
| Persistence | None (no DB, KV, files) | **[Verified]** (no imports besides `next/server` and `@octokit/rest` in stats.ts L1-L2) |
| Tests / CI | None in repo | **[Verified]** (17-file inventory) |
| Deploy target | Vercel implied (`.vercel` in `.gitignore`, `vercel.svg`) | **[Inferred]** |

#### 1.2.3 Request flow

```
Browser ──GET /api/stats?username=U[&year=Y]──► Edge route (stats.ts)
   validate username present (400)          L141-L149
   validate year ∈ [2008, currentUTCYear] (400)   L151-L158
   window = [Y-01-01T00:00:00Z, min(now, Y-12-31T23:59:59Z)]   L161-L164
   ONE GraphQL POST (server token) ───────► api.github.com/graphql   L167-L214
   filter calendar days to window           L217-L223
   aggregate month / weekday / streak / sums / languages / rank   L225-L274
   ◄── JSON GitHubStats (200) or {error} (500)   L276-L302
```

**[Verified]** line refs in [stats.ts](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts).

---

### 1.3 Auth flow

| Question | Answer | Tag / evidence |
|---|---|---|
| OAuth / GitHub App / user sign-in? | **None.** No OAuth routes, callback, session or cookie handling exist in any of the 17 files. | **[Verified]** (file inventory; stats.ts has no auth logic besides L6-L13) |
| Credential | One server-wide env var `GITHUB_TOKEN`, read at module load. Throws at import if missing. | **[Verified]** [stats.ts#L6-L9](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L6-L9) |
| Client construction | `new Octokit({ auth: GITHUB_TOKEN })`, module-level singleton | **[Verified]** [stats.ts#L11-L13](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L11-L13) |
| Token type documented | "GitHub Personal Access Token (Classic)", "Required permissions: `public_repo`, `read:user`", stored in `.env.local` as `GITHUB_TOKEN=ghp_...` | **[Verified]** [README.md#L12-L22](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L12-L22) |
| Are those scopes minimal? | `public_repo` is documented as granting **read/write** access to public repositories (code, commit statuses, …). "(no scope)" grants "read-only access to public information (including user profile info, repository info, and gists)". The route only reads public user/repo/contribution data, so a no-scope classic PAT or a fine-grained PAT with public read access would likely suffice. | Scope text **[Verified]** [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps); sufficiency **[Inferred]**, not tested |
| Whose data is visible? | The **token owner** is the GraphQL "viewer". Anything the token owner can see is visible to every anonymous caller of `/api/stats`, including private repos of users who share orgs/repos with the token owner. | **[Inferred]** from GraphQL viewer semantics. The README's documented scopes (`public_repo`, `read:user`) lack `repo`, so private-repo visibility should only arise if a deployer over-scopes the token (or uses a fine-grained PAT with private access) **[Inferred]**. `restrictedContributionsCount` is "A count of contributions made by the user that the viewer cannot access" **[Verified]** (live schema introspection) |
| API caller authentication | None. Any client can query any username, so the API is an open proxy spending the server token's rate limit. | **[Verified]** (no auth check in [stats.ts#L138-L149](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L138-L149)) |
| Community note on private repos | PR #1 claims private repo commit visibility needs `repo:status`/`repo`. | **[Unverified/Assumption]** [PR #1](https://github.com/gabriel-pineda/git-wrapped-api/pull/1) |

**Relevance to Open Developer Wrapped:** this model (one shared token, user-supplied username, no consent) is the
opposite of [BRIEF §5.1/§9](BRIEF.md) (user-authorized GitHub App/OAuth, least privilege, per-user credentials).
Do not adopt it.

---

### 1.4 Data collection (endpoint table)

There is exactly **one** upstream call per request **[Verified]** ([stats.ts#L210-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210-L214)).

| # | Transport | Endpoint | Variables | Pagination | Source |
|---|---|---|---|---|---|
| 1 | GraphQL POST via `octokit.graphql` | `https://api.github.com/graphql` (Octokit default base URL) | `username` (raw query param), `from` = `Y-01-01T00:00:00.000Z`, `to` = `min(now, Y-12-31T23:59:59.000Z)` ISO strings | **None.** No `pageInfo`/`after` requested anywhere | [stats.ts#L167-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L167-L214) |
| — | REST | **none** | — | — | grep: no `octokit.rest`/`octokit.request`/`fetch(` in stats.ts |

#### 1.4.1 The actual query (verbatim fields, [stats.ts#L168-L207](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L168-L207))

```graphql
query($username: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $username) {
    contributionsCollection(from: $from, to: $to) {
      commitContributionsByRepository(maxRepositories: 100) {
        contributions { totalCount }
        repository {
          languages(first: 6, orderBy: {field: SIZE, direction: DESC}) {
            totalSize
            edges { size node { name } }
          }
        }
      }
      contributionCalendar {
        totalContributions
        weeks { contributionDays { contributionCount date weekday } }
      }
    }
    repositories(first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
      nodes { stargazerCount primaryLanguage { name } }
    }
  }
}
```

(Quoted as an excerpt of a third-party file for analysis. MIT notice in §1.1.)

#### 1.4.2 Field semantics (from the live GitHub GraphQL schema, introspected 2026-12-05)

| Field used | Official description (introspection) | Tag |
|---|---|---|
| `User.contributionsCollection(from,to)` | `from`: "Only contributions made at this time or later will be counted. If omitted, defaults to a year ago." `to`: "Only contributions made before and up to (including) this time will be counted. If omitted, defaults to the current time or one year from the provided from argument." | **[Verified]** schema; also [GraphQL Users reference](https://docs.github.com/en/graphql/reference/users) |
| Max span of `from`..`to` | Hard error `"The total time spanned by 'from' and 'to' must not exceed 1 year"` (type `VALIDATION`) for `2024-01-01..2025-06-01`. A leap-year span `2024-01-01T00:00:00Z..2024-12-31T23:59:59Z` is accepted (366 days returned). **Not found as a hard cap in the docs.** | **[Verified-empirical]** |
| `commitContributionsByRepository(maxRepositories)` | "Commit contributions made by the user, grouped by repository." `maxRepositories` default **25**: "How many repositories should be included." `maxRepositories: 101` → error `"Only up to 100 repositories is supported."` (type `ARGUMENT_LIMIT`). The max is **not found in docs**. | Description **[Verified]** schema; cap **[Verified-empirical]** |
| `contributions { totalCount }` (per repo) | Count of the user's commit contributions in that repo within the window | **[Verified]** schema type name; semantics **[Inferred]** |
| `Repository.languages(first:6, orderBy SIZE DESC)` | "A list containing a breakdown of the language composition of the repository." Repo-level, current state, not per-commit. | **[Verified]** schema |
| `contributionCalendar` | "A calendar of this user's contributions on GitHub." | **[Verified]** schema |
| `ContributionCalendar.totalContributions` | "The count of total contributions in the calendar." **Fetched but unused at HEAD** (only referenced in the query, L188) | **[Verified]** schema + [stats.ts#L188](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L188) |
| `ContributionCalendarDay.contributionCount` | "How many contributions were made by the user on this day." | **[Verified]** schema |
| `ContributionCalendarDay.weekday` | "A number representing which day of the week this square represents, e.g., 1 is Monday." (So 0 = Sunday, which matches `WEEKDAY_NAMES` L101-L109.) | **[Verified]** schema; 0=Sunday also observed (`2025-01-05` → `weekday: 0`) **[Verified-empirical]** |
| `User.repositories(first:100, orderBy STARGAZERS)` | "A list of repositories that the user owns." `ownerAffiliations` default **`[OWNER, COLLABORATOR]`**. `isFork`, `privacy` not set, so forks and (viewer-visible) private repos are included. | **[Verified]** schema |
| Connection limits | "Values of `first` and `last` must be within 1-100." | **[Verified]** [GraphQL rate & query limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) |

#### 1.4.3 What is *not* collected (negative findings)

| Not collected | Evidence |
|---|---|
| Individual commits (SHA, message, author/committer date, additions/deletions) | No `history`, `Commit`, or REST `/repos/{o}/{r}/commits` in query/code **[Verified]** |
| Repository list beyond top-100-by-stars, or repo names at all | `nodes { stargazerCount primaryLanguage { name } }` only; no `nameWithOwner` **[Verified]** L198-L205 |
| Pull requests, reviews, issues (as entities) | Not in query **[Verified]** |
| Hour-of-day data | Calendar is day-granular. No hourly stats possible **[Inferred]** |
| User profile (name, avatar) | Not in query. The git-wrapped.com API returns `name`/`avatarUrl`, which is more evidence of a separate backend **[Verified-empirical]** |
| Any source code / diffs | Not collected **[Verified]** |

---

### 1.5 Metric derivation table

| Output metric | Source field(s) | Direct / Derived | How (file:line) | Caveats |
|---|---|---|---|---|
| `calendarData` | `contributionCalendar.weeks[].contributionDays[]` | **Direct** (filtered) | Flatten + keep `fromDay <= date <= toDay` (string compare on `YYYY-MM-DD`) [L218-L223](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L218-L223) | Day counts are **all contribution types** (§0.3). The comment says GitHub "pads the calendar to full weeks". Padding was **not observed** for 2024/2025 full-year windows (first day = Jan 1, last = Dec 31) **[Verified-empirical]**, so the filter is defensive. |
| `totalCommits` | Sum of filtered `contributionCount` | **Derived** | [L271-L274](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L271-L274) | **Misnamed.** These are contributions (commits + PRs opened + issues opened + PR reviews + discussions opened/answered (added in fact-check) + repos created/forked + restricted private counts if the user opted in). Per [What counts as a contribution](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference), commits only count if made with an email linked to the account, in a non-fork, on the default or `gh-pages` branch, plus extra conditions. The schema offers `totalCommitContributions` ("How many commits were made by the user in this time span."), but the code does not use it. |
| `commitRank` | `totalCommits` | **Derived (heuristic)** | Hard-coded thresholds 5000/2000/1000/500/200/50 → "Top 0.5%-1%" … "Bottom 30%" [L90-L98](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L90-L98) | No data source cited. The comment says "approximations based on general GitHub activity patterns". The percentile claim is **unsupported**, so it breaks the [BRIEF §7.5](BRIEF.md) "no unsupported claims" rule. Also inherits the contribution-vs-commit inflation. |
| `longestStreak` | Filtered calendar days | **Derived** | Consecutive days with `contributionCount > 0` within the window [L260-L269](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L260-L269) | Capped at the year (a streak crossing Jan 1 is cut). Contribution-based. No `currentStreak` in the output (the `currentStreak` variable is a loop temp). The old >366-day bug (closed PR [#6](https://github.com/gabriel-pineda/git-wrapped-api/pull/6) "[Bug] streak greater than 366 days"; it is a PR, not an issue (corrected in fact-check)) is prevented by the year filter at HEAD **[Inferred]**. |
| `mostActiveMonth.name` / `.commits` | Filtered calendar days | **Derived** | Month via `new Date(day.date).getMonth()+1`, summed, sorted desc, first [L226-L244](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L226-L244), [L286-L289](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L286-L289) | `new Date("YYYY-MM-DD")` parses as UTC midnight, while `getMonth()` uses the **runtime's local** time zone. On a host west of UTC, the 1st of each month falls into the previous month's bucket, and Jan 1 falls into the December bucket (`TZ=America/Los_Angeles node -e 'new Date("2025-01-01").getMonth()+1'` → `12`; `"2025-03-01"` → `2`) **[Verified-empirical]** (Node, local test). On a UTC runtime (e.g. Edge) this is benign **[Inferred]**. Ties: keys `"10"`,`"11"`,`"12"` are canonical integer keys and iterate before `"01"`…`"09"`, so after the stable sort a tie (e.g. a zero-activity full year) resolves to **October** (or to the earliest-inserted month if the window ends before October) **[Verified-empirical]** (Node test of the same `Object.entries(...).sort` pattern). Contribution-based. |
| `mostActiveDay.name` | Filtered calendar days | **Derived** | Sum per `weekday` (0-6), sorted desc, first [L235-L248](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L235-L248), name via `WEEKDAY_NAMES` [L283](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L283) | Ties resolve to the lowest weekday index (Sunday) because integer-like object keys iterate ascending **[Verified-empirical]** (Node test of the same pattern returned `'0'`). A user with zero activity gets "Sunday"/"October" rather than "no data", which breaks the BRIEF "missing ≠ zero" rule. |
| `mostActiveDay.commits` | Same | **Derived** | `round(sumForWeekday / (days/7))`, i.e. the **average per occurrence** of that weekday, not a total [L284](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L284) | Field name implies a count, but the value is an average. Approximate divisor (`days/7`, not the exact number of that weekday). |
| `starsEarned` | `repositories(first:100, orderBy STARGAZERS).nodes[].stargazerCount` | **Derived** (sum) | [L251-L254](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L251-L254) | **Not year-scoped**: lifetime stars, not "earned" this year. Top 100 repos only. Default `ownerAffiliations: [OWNER, COLLABORATOR]` could include repos the user doesn't own **[Verified]** default; whether that explains [#5](https://github.com/gabriel-pineda/git-wrapped-api/issues/5) ("5000+ stars") is **[Unverified]**. A test with `archiewood` using the analyst's token returned only self-owned repos for the default affiliation, so #5 was not reproduced at HEAD **[Verified-empirical]**. #5 may have concerned the website's separate backend. Includes forks and viewer-visible private repos. |
| `topLanguages` (primary path) | `commitContributionsByRepository[].contributions.totalCount` + `repository.languages(first:6)` | **Derived** | Only if window commit total ≥ `MIN_YEAR_COMMITS` (3). For each repo: `Σ_lang (edge.size/totalSize) × sqrt(repoCommits)`, top 3 [L40-L69](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L40-L69), [L80-L83](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L80-L83) | Max 100 repos, max 6 languages per repo. `totalSize` covers all languages, but only 6 edges are summed. Uses **current** repo composition, not what the user changed. Repos the viewer cannot see are absent. The sqrt weighting is a design choice with no cited basis. |
| `topLanguages` (fallback) | `repositories(first:100).nodes[].primaryLanguage.name` | **Derived** | Count of repos per primary language, top 3 [L71-L78](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L71-L78) | Used when fewer than 3 visible commit contributions exist, or when no language sizes resulted. **Not year-scoped**, top 100 by stars. The response does not tell the caller which path was used (no provenance flag). |
| `year` | Query param or current UTC year | **Direct** (input echo) | [L151-L158](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L151-L158), [L292](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L292) | Range 2008..current UTC year. `parseInt` accepts trailing garbage (`"2025abc"` → 2025) **[Inferred]**. |

#### 1.5.1 Yearly aggregation summary

- Window: `[YYYY-01-01T00:00:00Z, min(now, YYYY-12-31T23:59:59Z)]`, passed to `contributionsCollection(from,to)` **[Verified]** [L161-L164](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L161-L164), [L210-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210-L214).
- The window is UTC. GitHub buckets commits using "the time zone information in the commit timestamp". PRs/issues opened on GitHub use "your browser's time zone" **[Verified]** [What counts as a contribution](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference). The user's local timezone is never considered by Git Wrapped **[Verified]** (no tz input).
- **Conflicting official text (added in fact-check):** the concepts page states "Contributions are timestamped according to Coordinated Universal Time (UTC) rather than your local time zone." **[Verified]** ([Contributions on your profile](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile)), while the reference page says commits "use the time zone information in the commit timestamp" **[Verified]** ([reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). The two docs do not agree on how calendar days are bucketed; the observation below is consistent with neither being a simple UTC-day rule. Not resolved; see open question 1.
- Unexplained observation: a window `2025-03-01T00:00:00+11:00 .. 2025-03-03T00:00:00+11:00` (normalised by GitHub to `startedAt 2025-02-28T13:00:00Z, endedAt 2025-03-02T13:00:00Z`) returned **four** calendar days (02-28 … 03-03) **[Verified-empirical]**. The calendar's day bucketing relative to `from/to` is therefore **not** simply UTC-day aligned. This is recorded as an open question; no claim is made.
- Before HEAD (commit `695a295`), the route queried the default last-365-days window and filtered from a hard-coded `2024-01-01`, so 2025 commits leaked into "2024" ([#8](https://github.com/gabriel-pineda/git-wrapped-api/issues/8)) **[Verified]** via `git show ca2b965` diff and the commit message.

---

### 1.6 Response schema

#### 1.6.1 Success — HTTP 200 (`GitHubStats`, [stats.ts#L21-L37](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L21-L37), built at [L277-L293](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L277-L293))

| Field | Type | Meaning (actual) | Direct/Derived |
|---|---|---|---|
| `longestStreak` | number | Longest run of days with ≥1 contribution inside the window | Derived |
| `totalCommits` | number | Sum of calendar contributions in the window (**not** commits only) | Derived |
| `commitRank` | string | Heuristic bucket label from `totalCommits` | Derived (heuristic) |
| `calendarData` | `{contributionCount:number, date:"YYYY-MM-DD", weekday:0-6}[]` | Raw calendar days in the window | Direct |
| `mostActiveDay.name` | string (`"Sunday"`…`"Saturday"`) | Weekday with the highest summed contributions | Derived |
| `mostActiveDay.commits` | number | Average contributions per occurrence of that weekday (rounded) | Derived |
| `mostActiveMonth.name` | string (`"January"`…) | Month with the highest summed contributions | Derived |
| `mostActiveMonth.commits` | number | Total contributions in that month | Derived |
| `starsEarned` | number | Lifetime stargazers summed over the top-100 repos by stars | Derived |
| `topLanguages` | string[] (≤3) | Weighted top languages (see §5) | Derived |
| `year` | number | Echo of the resolved year | Direct |

#### 1.6.2 Errors

| Case | HTTP | Body | Source |
|---|---|---|---|
| Missing `username` | 400 | `{"error":"Username parameter is required"}` | [L144-L149](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L144-L149) |
| Bad `year` | 400 | `{"error":"Year must be between 2008 and <currentYear>"}` | [L153-L158](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L153-L158) |
| Anything else (unknown user, GitHub error, rate limit, network, runtime TypeError) | **500** | `{"error": error.message \|\| "Failed to fetch GitHub statistics"}` | [L296-L302](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L296-L302) |
| Unknown user specifically | 500 | Octokit throws `GraphqlResponseError` whenever `errors` is present, with message `"Request failed due to following response errors:\n - Could not resolve to a User with the login of '<u>'."` | Throw behaviour **[Verified]** on octokit/graphql.js `main`. Resolved version (fact-check, npm registry 2026-12-05, no lockfile so this can change): `@octokit/rest ^21.0.2` → 21.1.1 → `@octokit/core ^6.1.4` (6.1.6) → `@octokit/graphql ^8.2.2`; the same `if (response.data.errors) … throw new GraphqlResponseError` exists at [graphql.js v8.2.2 graphql.ts#L76-L84](https://github.com/octokit/graphql.js/blob/v8.2.2/src/graphql.ts#L76-L84) **[Verified]** (corrected in fact-check: was "resolved version not checked") [octokit/graphql.js graphql.ts#L75-L84](https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/graphql.ts#L75-L84) and [error.ts](https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/error.ts); GitHub error text (`type: NOT_FOUND`) **[Verified-empirical]**. The 404-vs-500 mapping is missing. |

---

### 1.7 Caching, rate limits, errors, privacy

| Concern | Finding | Tag / evidence |
|---|---|---|
| Caching | **None.** No `Cache-Control` header on the `NextResponse.json`, no memoisation, no store. Every request hits GitHub. | **[Verified]** [L295](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L295) |
| Rate-limit awareness | **None.** No `rateLimit` field queried, no header inspection, no retry/backoff, no 429/403 handling. | **[Verified]** (whole file) |
| Applicable GitHub limits | User token: "5,000 points per hour per user". Connection `first`/`last` "within 1-100". "Individual calls cannot request more than 500,000 total nodes". 10 s timeout → 502/504. Secondary: 100 concurrent requests, 2,000 points/minute for GraphQL. Also (added in fact-check): "No more than 90 seconds of CPU time per 60 seconds of real time is allowed. No more than 60 seconds of this CPU time may be for the GraphQL API." GitHub App installations: 5,000 points/hour base, scaling, capped at 12,500; 10,000/hour on Enterprise Cloud. The page states **no** limit on `contributionsCollection` date spans. | **[Verified]** [GraphQL rate & query limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) |
| Consequence | All anonymous visitors share one token's hourly budget. Popular deployments will exhaust it and return 500s. | **[Inferred]** |
| Partial data | Any GraphQL `errors` entry makes Octokit throw, so partial `data` is discarded. | **[Verified]** on octokit/graphql.js `main` (graphql.ts L76-L84) and on the version `^21` currently resolves to, `@octokit/graphql` v8.2.2 ([graphql.ts#L76-L84](https://github.com/octokit/graphql.js/blob/v8.2.2/src/graphql.ts#L76-L84)) (corrected in fact-check: was "resolved version not checked") |
| Token exposure to browser | Token is server-only (Edge route, env var). The demo page calls `/api/stats` without credentials. | **[Verified]** [index.tsx#L22](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/index.tsx#L22) |
| Token in logs | `console.error("Error fetching GitHub stats:", error)` logs the full error object [L297](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L297). Octokit's `RequestError` redacts the `authorization` header ([request-error.js index.ts#L48-L65](https://github.com/octokit/request-error.js/blob/7302ac8a07cbcdd85d004e7e195f03da62550d23/src/index.ts#L48-L65)). `GraphqlResponseError` stores GraphQL request options (query/variables) and response headers. | Redaction **[Verified]**; that the token never reaches logs via `GraphqlResponseError` is **[Inferred]** (auth is added by a hook downstream of the stored options) |
| Upstream message leakage | `error.message` is returned verbatim to the client (L299). | **[Verified]** |
| Third-party privacy | Anyone can generate stats for any username without consent. Private-repo visibility depends on the deployer's token. [PR #10](https://github.com/gabriel-pineda/git-wrapped-api/pull/10)/[#11](https://github.com/gabriel-pineda/git-wrapped-api/issues/11) claim private repos were counted "whenever the server token could see them". | Open access **[Verified]**; #10/#11 claim **[Unverified/Assumption]** |
| Input hygiene | The demo page interpolates `username` into the URL without `encodeURIComponent` (`/api/stats?username=${username}`), so `&year=...` can be smuggled in. Harmless but sloppy. The page never sends `year`. | **[Verified]** [index.tsx#L22](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/index.tsx#L22) |
| Missing env | Throws at module load, so every request fails rather than getting a clean 503. | **[Verified]** [L6-L9](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L6-L9) |

---

### 1.8 Limitations & bugs

| # | Limitation / bug | Severity for our use | Evidence / tag |
|---|---|---|---|
| L1 | **Contributions reported as commits** (`totalCommits`, `commitRank`, streak, best month/day) | High | §5; [#12](https://github.com/gabriel-pineda/git-wrapped-api/issues/12)/[#13](https://github.com/gabriel-pineda/git-wrapped-api/pull/13) (open). Reproduced 2925 vs 2922 for `torvalds` 2025 **[Verified-empirical]** |
| L2 | **1-year window** on `contributionsCollection`. Multi-year or YoY needs multiple queries. The code does one year per request, so this is fine today, but no YoY is possible. | Medium | **[Verified-empirical]** error text §4.2 |
| L3 | **100-repo cap** on `commitContributionsByRepository`. No splitting of the window, so heavy contributors lose repos silently. PR #10 claims 136 repos in one user's 2026 **[Unverified]**. | Medium | **[Verified-empirical]** cap |
| L4 | **6-language cap per repo** and current composition used for past work (a repo that migrated TS→Rust counts as Rust all year) | Medium | **[Verified]** L176; migration example from #10 **[Unverified]** |
| L5 | **`repositories(first:100)` without pagination**: stars and fallback languages ignore repos beyond 100 | Low-Med | **[Verified]** L198 |
| L6 | **`starsEarned` is lifetime, not yearly**, and is not filtered for forks | Medium (misleading label) | **[Verified]** §5 (no year filter, no `isFork` arg). Inclusion of collaborator-owned or viewer-visible private repos is **[Inferred]** from the `ownerAffiliations` default and was not reproduced. |
| L7 | **Private contributions**: with a server token, private-repo contributions of other users appear only as anonymous counts in the calendar, and only if the user enabled "private contributions" (`restrictedContributionsCount` "Only non-zero when the user has chosen to share their private contribution counts"). They are invisible in per-repo/language data. [#14](https://github.com/gabriel-pineda/git-wrapped-api/issues/14) reports 171 private commits showing as 1 on the website. Added in fact-check: for SAML SSO orgs, "you won't be able to see contribution activity from the organization on your profile if you do not have an active SSO session", and "People viewing your profile from outside your organization will see anonymized contribution activity" **[Verified]** ([Contributions on your profile](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile)). | High (for private-heavy devs) | Schema text **[Verified]**; #14 numbers **[Unverified]** (website backend, not reproduced) |
| L8 | **Contribution-graph eligibility rules**: only default/`gh-pages` branch, non-fork, linked-email commits count. Feature-branch work, unlinked emails and fork-only work are invisible. | High | **[Verified]** [contributions reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) |
| L9 | **Timezone**: UTC window. Local-time `getMonth()` shifts month-boundary days on non-UTC hosts (Jan 1 → December bucket). No user timezone. Calendar bucketing vs window unexplained (§5.1). | Medium | Mixed (§5) |
| L10 | **No pagination anywhere**, no `pageInfo` | Medium | **[Verified]** |
| L11 | **All errors → 500**, including unknown user and rate limit. Upstream messages leaked. | Low | **[Verified]** §6.2 |
| L12 | **No caching / no rate-limit handling** with a shared token | High for hosted, N/A for us | **[Verified]** §7 |
| L13 | **Zero-activity users get "October"/"Sunday"** (full-year window) instead of "no data" | Low | **[Verified-empirical]** (Node test of the tie pattern; not run against the route) |
| L14 | **`mostActiveDay.commits` is an average** despite its name | Low | **[Verified]** L284 |
| L15 | **`commitRank` percentiles unsupported by data** | Medium (credibility) | **[Verified]** L86-L98 |
| L16 | **Provenance not exposed**: which language path, truncation, restricted counts. Callers can't tell missing from zero. | Medium | **[Verified]** (schema §6.1) |
| L17 | Outdated stack (Next 13.5.7) and no tests. PR #13 mentions an existing `tsc` error in `index.tsx` `<style jsx>`. | Low | package.json **[Verified]**; tsc error **[Unverified]** (not run, per instructions) |
| L18 | Public repo ≠ deployed site (§1.2). Website-reported bugs (#5, #11, #14) may not apply to this code. | — | **[Verified-empirical]** |

---

### 1.9 What can be reused conceptually

No code copy is recommended (§1.3). Concepts worth keeping, with how Open Developer Wrapped should do them differently:

| Concept from Git Wrapped | Keep? | How ODW should do it (recommendation) | Brief ref |
|---|---|---|---|
| Story metrics: total, longest streak, best month, best weekday, top languages, stars, calendar heatmap | Yes (catalogue) | Compute in the provider-agnostic Analytics Engine from **normalized commits/PRs**. Label contribution-graph numbers as contributions, separate from commits. | §7.1, §11 |
| Explicit year window `[Y-01-01, min(now, Y-12-31)]` | Yes | Store UTC. Compute day buckets in the **user-configured timezone**. Support custom ranges by splitting into ≤1-year GitHub windows where the contribution API is used. | §8, §11 |
| GitHub `contributionsCollection` as a data source | Optional, as a **separate capability** (`contributionCalendar`) | Fetch it with the user's own token (viewer = user, so their private contributions are visible). Expose `totalCommitContributions`, `restrictedContributionsCount` and the calendar separately. Never mix it into commit counts. Caveat (added in fact-check): even with the user's own token, org contributions behind SAML SSO may be hidden without an active SSO session / SSO-authorized token, per the [profile docs](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile) **[Verified]** for the profile UI; that the same applies to the GraphQL API with a PAT/App token is **[Inferred]**, not tested. | §4.2, §5.1 |
| `commitContributionsByRepository` as a cheap "repos I committed to in year Y" list | Yes, as a **repo-discovery hint** | Bisect the window when 100 repos are returned (the 100 cap is verified). Then enumerate commits per repo via REST/GraphQL history with author filters. | §5.1, §10 |
| sqrt-weighted language share (`Σ share × √commits`) | Maybe, as one documented option | Prefer file-extension-based language attribution from the user's own changed files (where the capability exists), else repo-level languages with a disclosed method. Show the method in the UI. | §7.4 |
| Fallback to repo primary languages when activity is low | Yes, with **provenance flag** | Return `method: "commit-weighted" \| "repo-primary-fallback"` so the UI can explain. | §4.2, §12 |
| `commitRank` percentiles | **No** | Drop it, or replace it with transparent, rule-based archetypes that make no population-percentile claims. | §7.5, §11 |
| `starsEarned` | Only if correctly scoped | Label it "stars on owned repos (lifetime)". A yearly "stars earned" needs stargazer timestamps (out of scope for now). | §7 |
| Single-call, stateless design | **No** | Sync + persisted normalized store + incremental checkpoints + rate-limit-aware client. | §10 |
| Server-wide token, anonymous username lookup | **No** | Per-user GitHub App / OAuth / fine-grained PAT, local-first, explicit consent. | §5.1, §9 |

---

## 2. Alternative open-source project comparison

Detailed research: [research/02-alternatives.md](research/02-alternatives.md).

**Synthesis.**

| Finding | Tag and source |
|---|---|
| No surveyed open-source project offers a self-hosted, provider-agnostic, privacy-first *personal* year-in-review across GitHub and Bitbucket with a normalized model. Wrapped apps are almost all GitHub-only and hosted-first. | **[Inferred]** from 02 §1-§3 (§2.0) |
| The only Bitbucket Wrapped found has no licence file. | **[Verified]** [emmybxt/bitbucket-wrapped](https://github.com/emmybxt/bitbucket-wrapped) |
| Apache DevLake is the closest architectural precedent (raw, tool and domain layers; collector/extractor/converter split; prefixed string domain IDs). Borrow the concepts, not its automatic email/name identity matching, and never default missing fields to `0`. | §2.4; adopted in ADR-002, ADR-003, ADR-015 (§16.1) |
| Remotion requires a paid company licence for for-profit organisations with more than 3 employees, so it is at most an optional plugin; Satori (MPL-2.0) is common for share cards. | **[Verified]** §2.0 item 4; Satori is excluded from v1 by ADR-010 (C6 in §17.3) |
| Competitor mistakes to avoid: broad `repo` OAuth scope, commit-search caps (1,000 results, default branch only), scraping undocumented calendar endpoints, GitLab events purged after 3 years, UTC-only timestamps. | **[Verified]** [GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps), [search REST docs](https://docs.github.com/en/rest/search/search) (§2.0 item 5, §2.3) |

The research file's §0-§6 follow, renumbered as §2.0-§2.6.

### Scope and method (from file 02)

> Phase 0 research for **Open Developer Wrapped** (see [`../BRIEF.md`](BRIEF.md) §3.2 and §19 item 2). This file contains research only, with no implementation code.
> **Retrieval date:** 2026-12-05. Repository metadata was pulled with `gh api repos/{owner}/{repo}`, `gh api repos/{owner}/{repo}/license`, and `gh api repos/{owner}/{repo}/commits?per_page=1&sha={default_branch}`.

> **Default tags in §2 tables:** the License column restates §1 (**[Verified]**). Stack, Providers and UI cells marked "README" or "grep" were read from the linked repository's README or source on the retrieval date (**[Verified]**, but as the project's own claims). Cells in the "Reusable ideas" and "Caveats" columns are this author's judgement (**[Inferred]**) unless they carry their own tag.
> **Caveat on doc summaries:** text from official web docs was read through a summarising fetcher. Where it is paraphrased below it is not presented as a verbatim quote. Where docs and code disagree, the code permalink wins.
> **Fact-check (2026-12-05):** this file was independently re-checked against GitHub API responses, pinned source files, raw GitHub docs source and official GitLab/Atlassian pages (fetched with curl and grepped, not summarised). Corrections are marked "(corrected in fact-check)" or "(added in fact-check)". See [Fact-check log](research/02-alternatives.md#fact-check-log). The fact-check task referred to this file as `02-alternatives-comparison.md`; the actual file is `docs/research/02-alternatives.md`, and no other doc links to either name.

### 2.0 TL;DR

1. **No existing OSS project does what the brief asks**: a self-hosted, provider-agnostic, privacy-first *personal* year-in-review across GitHub **and** Bitbucket with a normalized domain. **[Inferred]** from §1–§3.
   - Wrapped apps are almost all **GitHub-only** and **hosted-first**.
   - Multi-provider tools are either **team DORA/engineering platforms** (DevLake, Middleware, Deckgauge) or **toy calendar mergers** that only sum daily counts (Commitoria, pellouin/contributions, commit-sync).
   - The only Bitbucket Wrapped found ([emmybxt/bitbucket-wrapped](https://github.com/emmybxt/bitbucket-wrapped)) has **no license file** **[Verified]**.
2. **Apache DevLake** is the closest architectural precedent: a provider plugin, then raw, tool and domain layers, then SQL dashboards. Borrow its **concepts**: raw-response retention, the collector/extractor/converter split, string domain IDs with a provider/connection prefix, `repo_commits` join tables, and `accounts`/`users`/`user_accounts`. Do **not** borrow its automatic email/name identity matching, and do not let unpopulated fields default to `0`. Apache-2.0 is compatible, but nothing here needs to be copied. See §4.
3. **Middleware** (Apache-2.0) has a small, readable `CodeProviderETLHandler` ABC with bookmark-based incremental sync. It is a good mental model for the provider contract. **[Verified]**
4. **Rendering stack**:
   - **Satori** (JSX to SVG) plus resvg for share cards is the de-facto pattern. It is used by [git2026](https://github.com/camilocbarrera/git2026) and [middlewarehq/unwrapped](https://github.com/middlewarehq/unwrapped). Satori is **MPL-2.0**, which is fine as an unmodified dependency. **[Verified]** license, **[Inferred]** compatibility.
   - **Remotion** video is attractive but its license requires a **paid company license** for for-profit orgs with more than 3 employees. That conflicts with "anyone can self-host", so treat it as an **optional plugin at most**. **[Verified]** A proposed Remotion 5.0 license ([open PR #3750](https://github.com/remotion-dev/remotion/pull/3750), not merged, so not in force) would count contractors toward the 3-person limit, bind company licensees to Remotion's terms, and forbid any rendering service that lets end-users bring their own Remotion code **[Verified: PR diff]** (added in fact-check).
5. **Lessons from competitors' mistakes:**
   - Broad `repo` OAuth scope (middlewarehq/unwrapped). GitHub describes `repo` as granting "full access to public and private repositories including read and write access to code" ([GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps); quoted in [03-github-api-capabilities.md](research/03-github-api-capabilities.md)). **[Verified]**
   - Commit-search APIs capped at 1,000 results, or self-capped at 300 commits (github-unwrapped). **[Verified]** GitHub commit search also searches **only the default branch** of each repository and at most **4,000 matching repositories** ([search REST docs](https://docs.github.com/en/rest/search/search), [searching commits](https://docs.github.com/en/search-github/searching-on-github/searching-commits)) **[Verified]** (added in fact-check).
   - Scraping undocumented contribution-calendar endpoints (github-contributions-api, Commitoria). **[Verified]**
   - GitLab events purged after 3 years. **[Verified]**
   - UTC-only timestamps losing local time. git2026 samples patches to recover offsets. **[Verified]** (project claim)

---

### 2.1 Verified repository metadata (38 + 7 projects)

All values below are **[Verified]** from the GitHub REST API on 2026-12-05. "Last commit" is the committer date of the newest commit on the **default branch**, which is not `pushed_at`. The two can differ by years: lowlighter/metrics was pushed in 2026-05, but its last default-branch commit is 2023-12. The License column is the SPDX id that `GET /repos/{o}/{r}/license` returned, or "no LICENSE file" when that endpoint returned 404.

| # | Project | Stars | Last default-branch commit | Archived | License (API) | Primary language |
|---|---|---:|---|---|---|---|
| 1 | [remotion-dev/github-unwrapped](https://github.com/remotion-dev/github-unwrapped) | 1338 | 2026-12-04 | no | **no LICENSE file**. The README says "code … Licensed under MIT" | TypeScript |
| 2 | [gabriel-pineda/git-wrapped-api](https://github.com/gabriel-pineda/git-wrapped-api) | 1358 | 2026-12-01 | no | MIT | TypeScript |
| 3 | [middlewarehq/unwrapped](https://github.com/middlewarehq/unwrapped) | 80 | 2024-08-08 | no | MIT | TypeScript |
| 4 | [middlewarehq/middleware](https://github.com/middlewarehq/middleware) | 1634 | 2026-08-03 | no | Apache-2.0 | TypeScript + Python |
| 5 | [apache/devlake](https://github.com/apache/devlake) (formerly `incubator-devlake`) | 3214 | 2026-12-02 | no | Apache-2.0 | Go |
| 6 | [dora-team/fourkeys](https://github.com/dora-team/fourkeys) | 2232 | 2024-01-23 | **yes** | Apache-2.0 | Python |
| 7 | [anuraghazra/github-readme-stats](https://github.com/anuraghazra/github-readme-stats) | 79846 | 2026-06-30 | no | MIT | JavaScript |
| 8 | [vn7n24fzkq/github-profile-summary-cards](https://github.com/vn7n24fzkq/github-profile-summary-cards) | 3711 | 2026-10-25 | no | MIT | TypeScript |
| 9 | [DenverCoder1/github-readme-streak-stats](https://github.com/DenverCoder1/github-readme-streak-stats) | 7217 | 2026-11-26 | no | MIT | PHP |
| 10 | [lowlighter/metrics](https://github.com/lowlighter/metrics) | 17508 | **2023-12-18** | no | MIT | JavaScript |
| 11 | [avgupta456/github-trends](https://github.com/avgupta456/github-trends) (githubwrapped.io) | 15914 | 2025-01-25 | **yes** | MIT | Python |
| 12 | [jasonlong/isometric-contributions](https://github.com/jasonlong/isometric-contributions) | 3711 | 2026-12-03 | no | MIT | JavaScript |
| 13 | [github/gh-skyline](https://github.com/github/gh-skyline) | 1384 | 2026-05-22 | no | MIT | Go |
| 14 | [grubersjoe/github-contributions-api](https://github.com/grubersjoe/github-contributions-api) | 201 | 2026-11-27 | no | MIT | TypeScript |
| 15 | [grubersjoe/react-github-calendar](https://github.com/grubersjoe/react-github-calendar) | 665 | 2026-09-30 | no | MIT | TypeScript |
| 16 | [Platane/snk](https://github.com/Platane/snk) | 6211 | 2026-04-25 | no | **no LICENSE file** | TypeScript |
| 17 | [grafana/github-datasource](https://github.com/grafana/github-datasource) | 311 | 2026-12-01 | no | Apache-2.0 | Go |
| 18 | [o2sh/onefetch](https://github.com/o2sh/onefetch) | 12096 | 2026-12-04 | no | MIT | Rust |
| 19 | [git-quick-stats/git-quick-stats](https://github.com/git-quick-stats/git-quick-stats) (formerly `arzzen/…`) | 7014 | 2026-04-18 | no | MIT | Shell |
| 20 | [hoxu/gitstats](https://github.com/hoxu/gitstats) | 1673 | **2016-01-08** | no | **GPLv2/GPLv3** per [`doc/LICENSE`](https://github.com/hoxu/gitstats/blob/master/doc/LICENSE). The API sees no root license | Python |
| 21 | [tomgi/git_stats](https://github.com/tomgi/git_stats) | 1082 | 2025-11-07 | no | MIT | Ruby |
| 22 | [src-d/hercules](https://github.com/src-d/hercules) | 2808 | 2022-11-29 | no | Apache-2.0 (API: NOASSERTION; the [LICENSE.md](https://github.com/src-d/hercules/blob/master/LICENSE.md) text is Apache 2.0) | Go |
| 23 | [ejwa/gitinspector](https://github.com/ejwa/gitinspector) | 2516 | 2026-10-25 | no | **GPL-3.0** | Python |
| 24 | [acaudwell/Gource](https://github.com/acaudwell/Gource) | 13227 | 2026-03-06 | no | **GPL-3.0** | C++ |
| 25 | [mergestat/mergestat-lite](https://github.com/mergestat/mergestat-lite) | 3515 | 2024-03-08 | no | MIT | Go |
| 26 | [mergestat/mergestat](https://github.com/mergestat/mergestat) | 542 | 2024-05-28 | no | MIT | TypeScript/Go |
| 27 | [ishandeveloper/github-wrapped](https://github.com/ishandeveloper/github-wrapped) | 412 | 2022-12-11 | **yes** | MIT | JavaScript |
| 28 | [neat-run/wrapped](https://github.com/neat-run/wrapped) | 298 | 2023-01-10 | **yes** | MIT | TypeScript |
| 29 | [PankajKumardev/Gitstory](https://github.com/PankajKumardev/Gitstory) | 178 | 2026-12-02 | no | **MIT plus an extra "ATTRIBUTION REQUIREMENT"** (API: NOASSERTION) | TypeScript |
| 30 | [mikelane/git-rewind](https://github.com/mikelane/git-rewind) | 3 | 2026-11-18 | no | MIT | TypeScript |
| 31 | [camilocbarrera/git2026](https://github.com/camilocbarrera/git2026) | 28 | 2026-12-04 | no | MIT | TypeScript |
| 32 | [habibiahmada/wrapyourgit](https://github.com/habibiahmada/wrapyourgit) | 9 | 2026-12-02 | no | MIT | TypeScript |
| 33 | [alexandear/import-gitlab-commits](https://github.com/alexandear/import-gitlab-commits) | 209 | 2026-12-01 | no | MIT | Go |
| 34 | [ndkprd/gitlab-wrapped-api](https://github.com/ndkprd/gitlab-wrapped-api) | 0 | 2026-12-04 | no | **no LICENSE file** | Go |
| 35 | [emmybxt/bitbucket-wrapped](https://github.com/emmybxt/bitbucket-wrapped) | 0 | 2026-12-04 | no | **no LICENSE file** | TypeScript |
| 36 | [Codpal-Limited/deckgauge](https://github.com/Codpal-Limited/deckgauge) | 33 | 2026-11-06 | no | **FSL-1.1-ALv2** (source-available) | TypeScript |
| 37 | [vercel/satori](https://github.com/vercel/satori) | 14242 | 2026-12-01 | no | **MPL-2.0** | TypeScript |
| 38 | [remotion-dev/remotion](https://github.com/remotion-dev/remotion) | 77710 | 2026-12-05 | no | **Remotion License** (custom; API: NOASSERTION) | TypeScript |
| 39 | [thomas-zahner/commitoria](https://github.com/thomas-zahner/commitoria) | 10 | 2026-09-01 | no | **no LICENSE file** | HTML per API; the README describes a Rust library (corrected in fact-check) |
| 40 | [pellouin/contributions](https://github.com/pellouin/contributions) (`chunk-so/contributions` and `mpellouin/contributions` redirect here) | 4 | 2025-02-22 | no | MIT | TypeScript |
| 41 | [Adam014/commit-sync](https://github.com/Adam014/commit-sync) | 1 | 2026-01-02 | no | MIT | TypeScript |
| 42 | [thainapires/gitfusion](https://github.com/thainapires/gitfusion) | 2 | 2026-09-20 | no | MIT | TypeScript |
| 43 | [jubalh/gontributions](https://github.com/jubalh/gontributions) | 26 | 2023-01-26 | no | MIT | Go |
| 44 | [alpvelioglu/git-contribution-calendar-angular](https://github.com/alpvelioglu/git-contribution-calendar-angular) | 0 | 2025-01-26 | no | **no LICENSE file** | TypeScript |
| 45 | [linear-b/gitstream](https://github.com/linear-b/gitstream) (LinearB OSS) | 344 | 2026-08-30 (filled in fact-check) | no | Apache-2.0 | JavaScript |

Notes:
- **Topic pages.** [`topic:github-wrapped`](https://github.com/topics/github-wrapped) and [`topic:year-in-review`](https://github.com/topics/year-in-review) were browsed with `gh search repos --topic … --sort stars`. **[Verified]**
  - The top results by stars were github-trends (15.9k), github-unwrapped (1.3k), Gitstory, git2026 and middlewarehq/unwrapped.
  - Most other topic repos have fewer than 30 stars, and many are 2025/2026 seasonal one-offs.
  - `year-in-review` is dominated by non-dev projects (Douyin, Trakt, Home Assistant, KOReader). **[Verified]**
- **Hatica.** No open-source repository was found with `gh search repos hatica`. **[Verified: not found]**
- **LinearB.** LinearB's public OSS is gitStream, a PR workflow-automation tool, not an analytics product. **[Verified]** from the org repo list.
- **Multi-word searches.** `gh search repos` returned nothing for multi-word multi-provider queries. Those projects (rows 39–44) were found with one WebSearch and then verified via `gh api`.

---

### 2.2 Comparison table

The **Providers** and **Data collection** columns are tagged per cell where they were not read directly in a source file or README. Projects are grouped by category.

#### 2.2.1 Wrapped / year-in-review apps

| Project | URL | License | Stack | Providers | Data collection | Self-hosted? | UI / sharing | Reusable ideas | Caveats |
|---|---|---|---|---|---|---|---|---|---|
| GitHub Unwrapped (Remotion) | [repo](https://github.com/remotion-dev/github-unwrapped) | README says MIT; **no LICENSE file**; **Remotion License** for the framework; audio licensed from SmartSound **[Verified: README]** | Vite 5, Remotion, AWS Lambda, MongoDB, Render **[Verified: README]** | GitHub | GraphQL `contributionsCollection`/`contributionCalendar` **[Verified: grep]**. REST **Search commits**: `author:{u} merge:false author-date:{year}`, `per_page=100`, **max 3 pages, so 300 commits**, forks filtered out **[Verified: [github-commits.ts](https://github.com/remotion-dev/github-unwrapped/blob/128d9bdd72ea4bb6d05447c11208707378765724/src/server/commits/github-commits.ts)]**. A fine-grained PAT with public repos read-only is used for the server token **[Verified: README]**. User login scopes: **not found** | Fork-as-template is possible, but it needs AWS Lambda, MongoDB, Discord and Sentry **[Verified: README]** | **MP4 video** per user, rendered on Lambda across many AWS regions/accounts, with DB-lock dedupe of renders **[Verified: README]** | Video-story concept; render cache and lock; scene-per-stat storyboard | Commit sample capped at 300. Search API max is 1,000 results/search and 30 req/min authenticated ([GitHub docs](https://docs.github.com/en/rest/search/search)) **[Verified]**. Commit search covers only default branches ([docs](https://docs.github.com/en/search-github/searching-on-github/searching-commits)) **[Verified]** (added in fact-check). Heavy cloud dependency. Remotion company license. Audio not redistributable |
| git-wrapped-api | [repo](https://github.com/gabriel-pineda/git-wrapped-api) | MIT **[Verified]** | TypeScript | GitHub | Analysed in a separate Phase-0 doc (Git Wrapped reference, brief §3.1) | — | — | — | Covered elsewhere; listed here for completeness |
| Unwrapped by Middleware | [repo](https://github.com/middlewarehq/unwrapped) | MIT **[Verified]** | Next.js, NextAuth, `@vercel/og` **[Verified: package.json]**, which itself depends on satori and `@resvg/resvg-wasm` ([npm registry](https://registry.npmjs.org/@vercel/og/0.5.20)) **[Verified]**. html2canvas is **not** in package.json **[Unverified/Assumption]** (corrected in fact-check) | GitHub | GraphQL `contributionsCollection`, `contributionCalendar`, `pullRequestReviewContributions` **[Verified: grep]**. OAuth scope **`read:user user:email repo`** **[Verified: [nextauth.ts L58](https://github.com/middlewarehq/unwrapped/blob/9656fa5a817eb731eb7c1b4ef5f30a613b4089f9/src/pages/api/auth/%5B...nextauth%5D.ts#L58)]**. Tokens are RSA-encrypted (`TOKEN_ENC_PUB_KEY`) **[Verified: README]** | Yes (Next.js app + GitHub OAuth app), but it has optional Mixpanel env vars, and `mixpanel`/`mixpanel-browser` plus `@sentry/nextjs` are hard dependencies in package.json **[Verified: README, package.json]** (added in fact-check) | OG image cards, downloadable images | Review-wait time, "top reviewers", review-vs-push "contribution style" **[Verified: README features]** | **The `repo` scope grants read and write access to code in all public and private repos** ([GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)) **[Verified]**. The same doc says `repo` also grants access to manage organization-owned resources (projects, invitations, team memberships, webhooks) **[Verified]** (added in fact-check). Anti-pattern for us. Unmaintained since 2024-08 |
| Git Rewind | [repo](https://github.com/mikelane/git-rewind) | MIT | Next.js, pnpm | GitHub | **GitHub App** with Contents, Metadata, Pull requests and Issues all **read-only**, webhook disabled **[Verified: README]**. GraphQL contributions + REST `/repos/{r}/languages` and `/repos/{r}/commits?author=&since=` **[Verified: grep]** | **Yes, designed for it** (create your own GitHub App) **[Verified: README]** | Shareable stats card, downloadable HTML summary, YoY comparison | **The closest match to our GitHub auth model**: per-instance GitHub App with user authorization and read-only permissions | Tiny project (3 stars). Its claim that "GitHub doesn't offer a read-only OAuth scope for private repos" is consistent with GitHub's full OAuth scope table: `repo` is read/write, `public_repo` is read/write and public-only, and no read-only code scope for private repos is listed **[Inferred from the Verified scope table]** (resolved in fact-check) |
| WrapYourGit | [repo](https://github.com/habibiahmada/wrapyourgit) | MIT (README asks for extra attribution, not legally binding beyond MIT) | Bun, Node 22, monorepo (`packages/github`, `packages/video`), Postgres in Docker, Remotion + Puppeteer **[Verified: README/grep]** | GitHub | GraphQL `contributionsCollection` **[Verified: grep]**. GitHub App user authorization with PKCE. Token encrypted **AES-256-GCM**, server-only **[Verified: README]**. Its setup guide requests **no repository permissions** and no account permissions for the MVP, with the webhook inactive ([setup.md](https://github.com/habibiahmada/wrapyourgit/blob/a80be3cbc9c5c16874b844a6bc49c12a9f7a925c/docs/development/setup.md)) **[Verified]** (added in fact-check) | Yes (Docker/Podman DB) | Animated story, cards, video. Public page never names private repos **[Verified: README]** | Privacy defaults: private repos as anonymous counts, opt-in naming, per-user Settings toggle | Uses Remotion (company license caveat noted in its own README **[Verified]**) |
| git2026 | [repo](https://github.com/camilocbarrera/git2026) | MIT | Node 24, React, satori + resvg, WebGPU/WGSL shader, Postgres **[Verified: README]** | GitHub | OAuth app with **no scopes** (public data only). About 100 GraphQL requests per active account against the user's own limit. Token dropped after save **[Verified: README]** | Yes (`npm run dev`); hosted at git2026.com | 1080×1920 story slides. The same `layoutSlide`/`paintOps` paints both screen and exported image. satori OG preview per story **[Verified: README]** | **"One layout, one painter"**: what you share equals what you saw. **Local-time recovery**: samples about 40 patches for the author's UTC offset. Languages weighted by commits, not repo bytes. Slides with nothing to say are skipped **[Verified: README]** | Public data only. Private work appears only as anonymous daily counts |
| Gitstory | [repo](https://github.com/PankajKumardev/Gitstory) | **MIT + custom attribution clause** **[Verified: LICENSE]** | Next.js, html-to-image **[Verified: grep]** | GitHub | GraphQL `contributionsCollection` + REST commits **[Verified: grep]**. OAuth "private & org repos automatically included" **[Verified: README]**. Scopes not read | Hosted-first | Slides, "movie-poster" PNG export, social share buttons | Poster export layout | **Non-standard license**: do not copy code |
| GitHub Trends / githubwrapped.io | [repo](https://github.com/avgupta456/github-trends) | MIT | Python | GitHub | Per-commit analysis to compute **LOC by language** **[Verified: README]**. Exact endpoints not read | Hosted API + site | SVG cards | LOC per language from the user's own commits | **Archived** |
| ishandeveloper/github-wrapped | [repo](https://github.com/ishandeveloper/github-wrapped) | MIT | React, webpack | GitHub | `api/` folder; endpoints not read **[Unverified]** | Hosted | "Save report as image" | — | **Archived** (2022) |
| neat-run/wrapped | [repo](https://github.com/neat-run/wrapped) | MIT | Next.js, Supabase **[Verified: README]** | GitHub | Not read **[Unverified]** | Fork + Supabase | — | — | **Archived** |
| Bitbucket Wrapped | [repo](https://github.com/emmybxt/bitbucket-wrapped) | **no LICENSE file** | Next.js, Vitest | **Bitbucket Cloud** | **Hybrid**: local `git log` over discovered clones with a `bitbucket.org` remote, plus the Bitbucket API via `git credential fill`. Claims these Atlassian API-token scopes: `read:user:bitbucket`, `read:workspace:bitbucket`, `read:repository:bitbucket`, `read:pullrequest:bitbucket` **[Verified: README]**. All four scope names exist in the [official Bitbucket REST intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) **[Verified]**. Per that page, `read:pullrequest:bitbucket` also allows commenting on PRs and does not imply `read:repository:bitbucket`, and `read:repository:bitbucket` includes access to source code **[Verified]** (added in fact-check) | Yes. Local mode binds to 127.0.0.1 only | Story + card. **Stateless share links** with stats compressed and HMAC-signed, so no DB. "Hide private repo names" on by default **[Verified: README]** | Graceful degradation ("if a scope is missing, that section is skipped" + "About this data" note). Dedupes the same commit across clones and rebases | **Do not copy** (no license). Its rebase dedupe (same author date + subject) conflicts with our brief §8 ("never merge on author+timestamp+message alone") |
| gitlab-wrapped-api | [repo](https://github.com/ndkprd/gitlab-wrapped-api) | **no LICENSE file** | Go service. The companion [gitlab-wrapped-web](https://github.com/ndkprd/gitlab-wrapped-web) is a separate repo, Vue per the GitHub API, also without a license **[Verified]** (corrected in fact-check) | **GitLab.com and self-managed** | GitLab REST v4: `/users?username=`, `/users/:id/events`, `/users/:id/projects`, `/projects/:id`, `/projects/:id/languages` **[Verified: [client.go](https://github.com/ndkprd/gitlab-wrapped-api/blob/67b9fce903dcda729768aa70c6452504e055c5c6/internal/gitlab/client.go)]** (corrected in fact-check). One PAT with `read_api` and `read_user` for every call. `totalCommits` = sum of push-event commit counts. Bulk pushes report 0 **[Verified: README]**; the [Events API doc](https://docs.gitlab.com/api/events/) confirms bulk push events carry `commit_count: 0` **[Verified]** | Yes (Docker) | JSON API with a separate web app | Maps GitLab 429 to 503 with Retry-After; 60 s collection budget | **Do not copy.** Events-based counts are lossy: bulk pushes count 0, and GitLab removes user activity events older than 3 years ([GitLab docs](https://docs.gitlab.com/user/profile/contributions_calendar/)) **[Verified]**. A private profile and a quiet year both return 200 with zero values, which conflates missing with zero (brief §18 item 11) **[Verified: README]** (added in fact-check) |

#### 2.2.2 Profile cards and contribution-calendar tools

| Project | URL | License | Stack | Providers | Data collection | Self-hosted? | UI / sharing | Reusable ideas | Caveats |
|---|---|---|---|---|---|---|---|---|---|
| github-readme-stats | [repo](https://github.com/anuraghazra/github-readme-stats) | MIT | Node serverless (Vercel) | GitHub | GraphQL (`totalCommitContributions`) + REST `search/commits?q=author:` **[Verified: [stats.js](https://github.com/anuraghazra/github-readme-stats/blob/54a7985aeefda00d5eadb55b80c17c7f976c37d2/src/fetchers/stats.js)]** | **Recommended** self-host with your own PAT; the public instance is "best-effort" **[Verified: README]** | SVG cards with themes and query-param customization | Card theming, `hide=`/`show=` field selection, per-year commit filter | Private stats only with self-host + PAT |
| github-profile-summary-cards | [repo](https://github.com/vn7n24fzkq/github-profile-summary-cards) | MIT | TypeScript | GitHub | Hosted API on Vercel aggregates only the **top 100 repos by stars** to stay in serverless limits. The GitHub Action uses your token for all repos **[Verified: README]** | GitHub Action or hosted | SVG cards (profile, repos per language, most-commit language, stats, productive time) | "Productive time" (hour-of-day) card; explicit disclosure of sampling limits | Hosted mode truncates data |
| github-readme-streak-stats | [repo](https://github.com/DenverCoder1/github-readme-streak-stats) | MIT | PHP | GitHub | GraphQL `contributionsCollection(from,to){contributionCalendar}` **one request per year** since `createdAt` **[Verified: [stats.php](https://github.com/DenverCoder1/github-readme-streak-stats/blob/74c6ece2c615b8efbbee6f39be302c74749eae45/src/stats.php)]**. PAT "no scopes required" for public data **[Verified: README]** | Yes (Heroku/Vercel/Actions) | SVG/PNG streak card | Streak algorithm over calendar days | Streaks based on the GitHub contribution calendar, not commits |
| lowlighter/metrics | [repo](https://github.com/lowlighter/metrics) | MIT | JavaScript | GitHub (users, orgs, repos) | GitHub API + an optional "**Indepth analysis (clone and analyze repositories)**" plugin **[Verified: README]** | GitHub Action, Docker CLI, self-hosted runners **[Verified: README]** | SVG infographics, 47 plugins / 335 options **[Verified: README]** | **Plugin architecture** for metrics; Action-generated static output | Last default-branch commit **2023-12**, so effectively unmaintained |
| github-contributions-api | [repo](https://github.com/grubersjoe/github-contributions-api) | MIT | TypeScript | GitHub | **Scrapes the profile contribution calendar**, cached 1 h, returns `{date,count,level 0-4}` **[Verified: README]** | Yes | JSON API | Simple calendar JSON shape | Scraping an undocumented page. **Avoid**: brittle and returns only GitHub's contribution-graph semantics |
| react-github-calendar | [repo](https://github.com/grubersjoe/react-github-calendar) | MIT | React | GitHub | Client-side fetch from github-contributions-api **[Verified: README]** | n/a (component) | Heatmap component | Heatmap UX reference | Couples to the scraping API |
| isometric-contributions | [repo](https://github.com/jasonlong/isometric-contributions) | MIT | Browser extension, obelisk.js **[Verified: README]** | GitHub (fork adds GitCode) | Reads the rendered GitHub profile page DOM **[Inferred]** (it is an extension toggling the profile chart) | n/a | Isometric 3D pixel-art calendar | Isometric heatmap visual idea | Not a data tool |
| gh-skyline | [repo](https://github.com/github/gh-skyline) | MIT | Go `gh` extension | GitHub | Uses `gh auth`. Exact API not read **[Unverified]**, likely GraphQL contributions **[Inferred]** | Local CLI | **3D-printable STL** of the contribution graph; ASCII preview **[Verified: README]** | "Physical/ASCII" fun outputs; multi-year mode | GitHub-official but niche |
| snk | [repo](https://github.com/Platane/snk) | **no LICENSE file** | TypeScript, GitHub Action | GitHub | "Pull a github user's contribution graph" **[Verified: README]** | Action | Snake-game SVG/GIF | Animated calendar idea | **Do not copy** (no license) |

#### 2.2.3 Local git-history analytics (clone-based)

| Project | URL | License | Stack | Providers | Data collection | Self-hosted? | UI / sharing | Reusable ideas | Caveats |
|---|---|---|---|---|---|---|---|---|---|
| onefetch | [repo](https://github.com/o2sh/onefetch) | MIT | Rust | Any git (local) | Local repository, "completely offline" **[Verified: README]** | Local CLI | Terminal card (neofetch-style) | Language detection on local trees | Needs source checkout, which conflicts with our "no source code" v1 |
| git-quick-stats | [repo](https://github.com/git-quick-stats/git-quick-stats) | MIT | Shell | Any git | `git log` with since/until/limit **[Verified: README]** | Local | Terminal | Stat menu (per-author, per-weekday, per-hour) as a checklist of metrics | — |
| gitstats | [repo](https://github.com/hoxu/gitstats) | **GPLv2/GPLv3** | Python 2, gnuplot **[Verified: doc/README]** | Any git | Local repo (bare clone OK) | Local | Static HTML + graphs | Activity by hour/weekday/month report layout | **GPL; do not copy.** Dormant since 2016 |
| git_stats | [repo](https://github.com/tomgi/git_stats) | MIT | Ruby | Any git | Browses the local repository and outputs HTML **[Verified: README]** | Local | Static HTML | — | Dormant |
| hercules | [repo](https://github.com/src-d/hercules) | Apache-2.0 | Go | Any git | DAG of analysis tasks over the full commit history **[Verified: README]** | Local / Action | Plots (burndown, ownership, couples) | DAG pipeline of analysis items | Dormant since 2022 (src-d defunct **[Unverified]**) |
| gitinspector | [repo](https://github.com/ejwa/gitinspector) | **GPL-3.0** | Python | Any git | Local repo statistics per author + timeline **[Verified: README]** | Local | HTML/text/XML | Per-author timeline idea | **GPL; do not copy** |
| Gource | [repo](https://github.com/acaudwell/Gource) | **GPL-3.0** | C++/OpenGL | git, svn, hg… | Local VCS log **[Verified: README]** | Local | Animated tree **video** | "Replay the year" animation concept | **GPL; do not copy** (could be invoked as an external binary, but not needed) |
| mergestat-lite | [repo](https://github.com/mergestat/mergestat-lite) | MIT | Go | Local git (+ related sources) | **SQL over git repos** (`SELECT count(*) FROM commits WHERE author_email=…`) **[Verified: README]** | Local CLI | — | SQL as the analytics interface over normalized commit tables | Low activity since 2024 |
| mergestat | [repo](https://github.com/mergestat/mergestat) | MIT | Go worker + TS UI, docker-compose | GitHub (API) + git | Git + GitHub API sync into SQL; **single PAT per instance** **[Verified: README]** | Yes (docker-compose) | Management UI + SQL | "Sync types" per repo | Low activity since 2024; PAT-only auth |

#### 2.2.4 Self-hosted engineering / DORA analytics (multi-provider)

| Project | URL | License | Stack | Providers | Data collection | Self-hosted? | UI / sharing | Reusable ideas | Caveats |
|---|---|---|---|---|---|---|---|---|---|
| **Apache DevLake** | [repo](https://github.com/apache/devlake) | Apache-2.0 | Go (+ Python plugins), MySQL/Postgres, Grafana, Config UI **[Verified: [Architecture doc](https://devlake.apache.org/docs/Overview/Architecture)]** | Plugins dir includes `github`, `github_graphql`, `gitlab`, `bitbucket`, `bitbucket_server`, `gitee`, `azuredevops_go`, `gitextractor`, `jira`, … **[Verified: [plugins dir](https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins)]** | Per plugin: REST/GraphQL collectors save raw JSON, then extractors (tool tables), then converters (domain tables). `gitextractor` runs git against a local clone **[Verified: [gitextractor doc](https://devlake.apache.org/docs/Plugins/gitextractor)]** | Yes (Docker/K8s) | Grafana SQL dashboards | **See §4: the reference architecture** | Team/org oriented; heavy (Grafana + MySQL); no wrapped/share UX |
| **Middleware** | [repo](https://github.com/middlewarehq/middleware) | Apache-2.0 | Next.js + Python analytics/sync server, Postgres, Redis, single Docker image **[Verified: README]** | GitHub, GitLab (`exapi/github.py`, `exapi/gitlab.py`, `etl_github_handler.py`, `etl_gitlab_handler.py`) **[Verified: repo tree]**. No Bitbucket file found | PAT per provider. `CodeProviderETLHandler` ABC with `check_pat_validity`, `get_org_repos`, `get_repo_pull_requests_data(org_repo, bookmark)`, `get_revert_prs_mapping` **[Verified: [etl_provider_handler.py](https://github.com/middlewarehq/middleware/blob/844eb425ff95fcd408e408d78f21b8df860503fc/backend/analytics_server/mhq/service/code/sync/etl_provider_handler.py)]** | Yes (`docker run`) | DORA dashboards | Small provider ABC; **bookmark-based incremental sync** per repo; factory per provider | DORA/team focus; Redis added (brief says no Redis without need) |
| Four Keys | [repo](https://github.com/dora-team/fourkeys) | Apache-2.0 | GCP Cloud Run, Pub/Sub, BigQuery **[Verified: README]** | GitHub, GitLab (webhooks) | **Webhook ingestion**, raw events to BigQuery, then views **[Verified: README]** | GCP only | Data Studio dashboard | Raw-event table + SQL views pattern | **Archived**; GCP lock-in; webhooks need repo admin, which violates our read-only constraint **[Inferred]** |
| Grafana GitHub data source | [repo](https://github.com/grafana/github-datasource) | Apache-2.0 | Go Grafana plugin | GitHub | GraphQL v4 via `githubv4`; aggressive caching (up to ~5 min lag) because of rate limits **[Verified: README]** | Yes (Grafana) | Grafana panels | Query-time caching to respect rate limits | Query-on-view, which is the opposite of our "don't refetch on dashboard open" rule |
| Deckgauge | [repo](https://github.com/Codpal-Limited/deckgauge) | **FSL-1.1-ALv2** (source-available, becomes Apache-2.0 later) | Next.js/Node, Postgres, Redis, **ClickHouse**, Keycloak, Prisma **[Verified: README]** | Jira, GitHub, GitLab, Bitbucket, Azure DevOps **[Verified: README]** | Not read in detail **[Unverified]**. README says provider credentials are encrypted at rest **[Verified]** | Yes (heavy compose) | Monday-style boards | Credential-encryption migration script; backup script | **Not OSI open source; do not copy.** Very heavy infra |
| GitLab Contribution analytics (built-in) | [docs](https://docs.gitlab.com/user/group/contribution_analytics/) | proprietary tier | — | GitLab | Push/issue/MR events; ClickHouse-backed on GitLab.com **[Verified: docs]** | Self-managed GitLab | Group charts | — | **Premium/Ultimate only** **[Verified]** |
| LinearB / Hatica | [gitstream](https://github.com/linear-b/gitstream) | Apache-2.0 | — | — | gitStream is PR workflow automation, not analytics **[Verified]** | — | — | — | No OSS analytics product found **[Verified: not found]** |

#### 2.2.5 Multi-provider contribution aggregation

| Project | URL | License | Stack | Providers | Data collection | Self-hosted? | UI / sharing | Reusable ideas | Caveats |
|---|---|---|---|---|---|---|---|---|---|
| Commitoria | [repo](https://github.com/thomas-zahner/commitoria) | **no LICENSE file** | Rust library + HTTP server **[Verified: README]** | GitHub, GitLab, Gitea/Forgejo/Codeberg, bare git **[Verified: README]** | GitLab: unauthenticated REST calendar JSON. GitHub: **scrapes the public contribution calendar ("undocumented endpoint which might change without notice")** **[Verified: README]**. Aggregates **daily counts only** | Yes | SVG calendar (Rust port of GitLab's calendar JS) | Provider list incl. bare git; SVG server-side | **Do not copy** (no license); counts only; scraping |
| contributions (pellouin) | [repo](https://github.com/pellouin/contributions) | MIT | TypeScript | GitHub + GitLab **[Verified: README]** | `GET /contributions?github_id=&gitlab_id=` and a heatmap endpoint **[Verified: README]** | Yes | Heatmap | — | Calendar merge only; small |
| commit-sync | [repo](https://github.com/Adam014/commit-sync) | MIT | TypeScript | GitHub + GitLab **[Verified: description]** | Not read **[Unverified]** | — | SVG heatmap | — | Tiny |
| Git Fusion | [repo](https://github.com/thainapires/gitfusion) | MIT | Next.js | GitHub + GitLab **[Verified: description]** | Not read **[Unverified]** | — | Unified graph | — | Tiny |
| import-gitlab-commits | [repo](https://github.com/alexandear/import-gitlab-commits) | MIT | Go, Docker Compose | GitLab to GitHub | Copies **anonymized commits** from private GitLab into a GitHub repo so they show on the GitHub graph **[Verified: README]** | Yes | GitHub graph | Shows the *demand* for cross-provider history | Writes fake commits. This is the opposite of our approach (we aggregate instead of mirroring) |
| git-contribution-calendar-angular | [repo](https://github.com/alpvelioglu/git-contribution-calendar-angular) | **no LICENSE file** | Angular, D3 | GitHub + Bitbucket (per web-search summary) **[Unverified]** | Not read | — | D3 heatmap | — | No license |
| gontributions | [repo](https://github.com/jubalh/gontributions) | MIT | Go | Lists OSS contributions across sources **[Verified: description]** | Not read | Local | — | — | Dormant |

#### 2.2.6 Rendering building blocks

| Project | URL | License | What it gives us | Caveats |
|---|---|---|---|---|
| Satori | [repo](https://github.com/vercel/satori) | **MPL-2.0** **[Verified]** | HTML/CSS (JSX) to **SVG**; to PNG via resvg or Sharp **[Verified: README]**. Used by git2026 and middlewarehq/unwrapped **[Verified]** | MPL-2.0 is file-level copyleft: modifications to Satori's own files must be released under MPL. Using it unmodified as an npm dependency in an MIT/Apache app is the usual, compatible arrangement **[Inferred]**. Check the license text before vendoring |
| Remotion | [repo](https://github.com/remotion-dev/remotion) | **Remotion License** **[Verified: [LICENSE.md](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md)]** | Programmatic React video (MP4) | Free for individuals, for-profits with **up to 3 employees**, non-profits, and evaluation. Otherwise a **Company License** is needed. Forbids selling/relicensing derivatives **[Verified]**. LICENSE.md also says "In Remotion 5.0, the license will slightly change" **[Verified]**. The proposed text in [open PR #3750](https://github.com/remotion-dev/remotion/pull/3750) changes eligibility to "an organization or team of individuals with up to 3 people" (contractors count), binds users to Remotion's Terms and Conditions, and forbids operating a rendering service that lets end-users upload their own Remotion code **[Verified: PR diff, not merged]** (added in fact-check) |

---

### 2.3 Key lessons

| # | Lesson | Evidence | Implication for Open Developer Wrapped |
|---|---|---|---|
| L1 | **GitHub-only is the norm.** Bitbucket support in OSS wrapped tools is essentially absent. The single Bitbucket Wrapped found is unlicensed | §1 rows 1–35; [bitbucket-wrapped](https://github.com/emmybxt/bitbucket-wrapped) **[Verified]** | Bitbucket support is a genuine differentiator. Our Bitbucket adapter is greenfield **[Inferred]** |
| L2 | **"Contributions" is not "commits".** Many tools use GitHub's `contributionsCollection`/calendar, which has its own counting rules (brief §5.1 lists default branch, verified emails, forks and visibility; see [GitHub contributions reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) and [03-github-api-capabilities.md](research/03-github-api-capabilities.md)), or scrape it | streak-stats, git2026, git-rewind, wrapyourgit, Gitstory, Commitoria **[Verified: grep/README]** | Model `ContributionCalendar` as a **separate capability** from `Commit` (brief §5.1) **[Inferred]** |
| L3 | **Search-based commit collection is capped.** github-unwrapped self-caps at 300 commits. GitHub search returns at most 1,000 results per search and allows 30 req/min authenticated. Commit search only searches default branches and at most 4,000 repositories (added in fact-check) | [github-commits.ts](https://github.com/remotion-dev/github-unwrapped/blob/128d9bdd72ea4bb6d05447c11208707378765724/src/server/commits/github-commits.ts); [GitHub Search docs](https://docs.github.com/en/rest/search/search); [searching commits](https://docs.github.com/en/search-github/searching-on-github/searching-commits) **[Verified]** | Do not rely on `search/commits` for totals. Prefer per-repo commit listing with author filters + checkpoints **[Inferred]**. Details belong in the GitHub API research doc |
| L4 | **Scope creep is common.** middlewarehq/unwrapped asks for `repo` (read/write). git-rewind uses a GitHub App with read-only permissions. wrapyourgit's GitHub App requests no repository permissions at all (corrected in fact-check) | [nextauth.ts L58](https://github.com/middlewarehq/unwrapped/blob/9656fa5a817eb731eb7c1b4ef5f30a613b4089f9/src/pages/api/auth/%5B...nextauth%5D.ts#L58); git-rewind README; [GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) **[Verified]** | Default to a per-instance **GitHub App with user authorization** and read-only permissions. Document the exact permission list (brief §5.1) |
| L5 | **Event APIs are lossy.** GitLab removes user activity events older than 3 years. Bulk pushes report 0 commits | [GitLab contributions calendar docs](https://docs.gitlab.com/user/profile/contributions_calendar/); [GitLab Events API](https://docs.gitlab.com/api/events/); gitlab-wrapped-api README **[Verified]** | For GitLab, prefer the Commits/MR APIs over Events for historical years. Mark years older than 3 as "events unavailable" **[Inferred]** |
| L6 | **Timezones are hard.** The GitHub API returns UTC; git2026 recovers the author's offset by sampling raw patches | git2026 README **[Verified, project claim]** | Store `authorDate` with its original offset where the provider exposes it. Otherwise flag "timezone unknown" and use the user-configured timezone (brief §8) **[Inferred]** |
| L7 | **Hosted-first designs leak data or need infra.** github-unwrapped needs AWS Lambda + MongoDB + Discord + Sentry. middlewarehq/unwrapped ships Mixpanel (enabled via env, but a package dependency; corrected in fact-check). Deckgauge needs ClickHouse + Keycloak + Redis | READMEs **[Verified]** | Keep a single container + SQLite/Postgres; no telemetry by default (brief §9.1, §13) |
| L8 | **Good privacy UX exists to borrow.** Private repos shown as anonymous counts, opt-in naming, hide-private-names on by default, "About this data" notes when a scope is missing | wrapyourgit, git2026, bitbucket-wrapped READMEs **[Verified]** | Adopt these as defaults. They map directly to brief §11 and the "missing ≠ zero" rule (brief §18 item 11) |
| L9 | **Stateless share links** (stats compressed + HMAC-signed in the URL) avoid a hosted profile DB | bitbucket-wrapped README **[Verified]** | Good fit for "no centralized hosted profile". Concept only; the code is unlicensed **[Inferred]** |
| L10 | **One renderer for screen and export** avoids "share looks different" bugs | git2026 README **[Verified]** | Design story slides as data, then a layout pass, then paint to DOM and to satori/resvg **[Inferred]** |
| L11 | **Hosted card services truncate.** profile-summary-cards' hosted mode only uses the top 100 repos by stars | README **[Verified]** | Always disclose sampling in the UI (brief §7, "accurate & transparent") |
| L12 | **Provider fidelity is uneven even in mature normalizers.** DevLake's Bitbucket API commit converter sets no committer name, email or id (only `CommittedDate`) and uses the author **email** as `AuthorId` (corrected in fact-check). For the CODE domain the Bitbucket blueprint also schedules a `gitextractor` clone stage ([blueprint_v200.go L134](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/api/blueprint_v200.go#L134)), so full commit data comes from cloning the repo **[Verified]** | [bitbucket commit_convertor.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/tasks/commit_convertor.go) **[Verified]** | Nullable fields + an explicit capability model, never zero-fill (brief §4.2, §18 item 11) |

---

### 2.4 Deep dive: Apache DevLake domain layer and plugin architecture

Source pinned at commit [`825a151`](https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d) (2026-12-02). All code facts below are **[Verified]** by reading the files in a sparse clone. Doc facts come from the [Architecture](https://devlake.apache.org/docs/Overview/Architecture), [Domain Layer Schema](https://devlake.apache.org/docs/DataModels/DevLakeDomainLayerSchema) and [Team Configuration](https://devlake.apache.org/docs/Configuration/TeamConfiguration) pages, read via a summarising fetcher.

#### 2.4.1 Three data layers

| Layer | What it stores | Why (per docs) | Borrow? |
|---|---|---|---|
| **Raw** (`_raw_*` tables) | Provider API responses as JSON | Calling source APIs is the slowest step, so keeping raw responses allows re-transformation without re-calling the API | **Yes, in concept.** An optional raw-response cache per sync run lets us re-normalize after a mapper bugfix without re-hitting rate limits. It must respect privacy settings (e.g. drop commit messages if disabled) **[Inferred]** |
| **Tool** (e.g. `_tool_github_commits`) | Provider-shaped relational tables | Mirrors each tool's own data structure | **Partly.** For us this is the adapter's internal DTO layer, not necessarily persisted **[Inferred]** |
| **Domain** (`commits`, `repos`, `pull_requests`, …) | Provider-agnostic tables | Lets metrics such as PR cycle time be written once for GitHub PRs and GitLab MRs | **Yes.** This is brief §4/§6 |

Provenance: every tool/domain row embeds `RawDataOrigin { _raw_data_params, _raw_data_table, _raw_data_id, _raw_data_remark }` via `common.NoPKModel` ([base.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/common/base.go)) **[Verified]**. This is a cheap way to satisfy brief §6 "preserve provenance" and to flush outdated rows per scope.

#### 2.4.2 Domain IDs

- `DomainEntity.Id` is a `varchar(255)` string with the documented format `<Plugin>:<Entity>:<PK0>:<PK1>` ([domainlayer.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/domainlayer.go)) **[Verified]**.
- `didgen.NewDomainIdGenerator(&models.GithubRepo{})` builds the prefix from the **plugin name + tool struct name**, then appends PK values with type checking ([domain_id_generator.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/didgen/domain_id_generator.go)) **[Verified]**.
  - Example: GitHub converters call `prIdGen.Generate(connectionId, pr.GithubId)` ([pr_convertor.go L87](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/github/tasks/pr_convertor.go#L87)) **[Verified]**.
  - The **connection id is part of the key**, so two GitHub accounts or instances cannot collide. This matches brief §6 "Provider IDs are not globally unique" **[Inferred]**.
  - The docs page shows examples like `github:GithubRepos:1:384111310`, but the generator uses the struct name (`GithubRepo`). Treat the doc examples as illustrative **[Verified discrepancy]**. Re-checked in fact-check: the doc page itself mixes `github:GithubRepo:384111310` and `github:GithubRepos:1:384111310` **[Verified]**.

#### 2.4.3 Code-domain entities vs our brief

| DevLake table (file) | Key fields **[Verified]** | Brief §6 equivalent | Notes / divergence |
|---|---|---|---|
| `commits` ([commit.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/commit.go)) | **PK = `Sha` only**; Additions, Deletions, Message, Author{Name,Email,Id}, AuthoredDate, Committer{Name,Email,Id}, CommittedDate | `Commit` | **Commits are global by SHA, not per provider.** That gives dedup-by-SHA for free, but the per-provider source record is lost; the last writer wins **[Inferred]**. Brief §8 wants *both*: preserve every source record **and** a canonical SHA identity. Recommendation: `commit_observations(provider, connection, repo, sha, …)` + `canonical_commits(sha)` **[Inferred]** |
| `repo_commits` ([repo_commit.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/repo_commit.go)) | PK (`RepoId`, `CommitSha`) | Commit→Repository link | **Borrow.** A commit in multiple repos/mirrors is one row per repo link and counted once by SHA |
| `commit_parents` ([commit_parent.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/commit_parent.go)) | PK (`CommitSha`, `ParentCommitSha`) | `ParentCommitIds`, `IsMergeCommit` | No `is_merge` flag. Merge detection is derived (count of parents > 1) **[Inferred]**. We should store a derived flag plus parents |
| `commit_files` / `commit_line_change` / `repo_snapshot` | File paths, per-line changes, blame-like snapshot | (none; v1 excludes) | **Do not borrow for v1.** These are source-level data and conflict with brief §9.3 |
| `repos` ([repo.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/repo.go)) | Name, Url, Description, OwnerId, Language, ForkedFrom, Created/UpdatedDate, Deleted | `Repository` | **No visibility, default branch or archived fields** in the domain table. We need them (brief §6) |
| `repo_languages` | (`RepoId`, `Language`, `Bytes`) | Languages | Bytes-based; per brief §7.4 languages are not comparable across providers. Keep `source`/`method` columns **[Inferred]** |
| `refs` ([ref.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/ref.go)) | RepoId, Name, CommitSha, IsDefault, RefType | Branches | Useful for the "all branches vs default branch" scope (brief §8) |
| `pull_requests` ([pull_request.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request.go)) | Base/HeadRepoId, **`Status` normalized to OPEN/CLOSED/MERGED + `OriginalStatus`**, Author, MergedBy, Created/Merged/ClosedDate, Additions, Deletions, IsDraft, Base/Head refs & SHAs | `PullRequest` | **Borrow `Status` + `OriginalStatus`**: a normalized enum plus a verbatim provider value. No `CommitCount`/`ChangedFiles` column; derive or add |
| `pull_request_commits` ([file](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_commit.go)) | PK (`CommitSha`, `PullRequestId`) + author denormalized | PR commits | Borrow |
| `pull_request_reviewers` ([file](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_reviewers.go)) | (`PullRequestId`, `ReviewerId`), Name, UserName | Reviewer assignment | Assignment, **not review submission** |
| `pull_request_comments` ([file](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_comment.go)) | Body, AccountId, CreatedDate, CommitSha, **`Type` ∈ {NORMAL, DIFF, REVIEW}**, ReviewId, Status | `Review` (partially) | **No standalone Review entity.** Reviews are comments with `Type=REVIEW`. The brief wants a first-class `Review(State, SubmittedAt)`, so diverge here **[Inferred]** |

#### 2.4.4 Identity model (crossdomain)

| Table **[Verified]** | Meaning | Brief mapping |
|---|---|---|
| `accounts` ([account.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/account.go)): Email, FullName, UserName, AvatarUrl, Organization, **IsBot** | One identity **per tool/connection** | `ContributorIdentity` |
| `users` ([user.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/user.go)): Email, Name | A real person | "Developer identity" |
| `user_accounts` ([user_account.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/user_account.go)): **PK = `AccountId`**, `UserId` | Each account belongs to at most one user | Manual identity mapping |

- **How links are made:** DevLake auto-maps accounts to users with "a simple heuristic algorithm based on emails and names" (`connectUserAccountsExact` subtask). It then allows manual correction via `user_account_mapping.csv` download and re-upload ([Team Configuration](https://devlake.apache.org/docs/Configuration/TeamConfiguration)) **[Verified via doc summary]**.
- **Do not borrow the auto-heuristic.** Brief §6 says "never auto-assume cross-provider usernames are the same person".
- **Borrow the three-table shape and the `IsBot` flag.** For our single-user product, mapping should be **explicit user confirmation**. At most, suggest candidate emails the user can accept **[Inferred]**.
- Commit author linkage is weak. In the domain `commits` table, `AuthorId` is a string. The Bitbucket converter fills it with the **author email** ([commit_convertor.go L74](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/tasks/commit_convertor.go#L74)) **[Verified]**. So "commit to account" joins differ per provider. We need a normalized `ContributorIdentity` reference plus raw email/name **[Inferred]**.

#### 2.4.5 Plugin / provider contract

| DevLake concept **[Verified]** | Source | Our analogue **[Inferred]** |
|---|---|---|
| `PluginMeta` (Name, Description, RootPkgPath) + optional `PluginIcon`, `PluginDashboard`, `PluginSource` (Connection, Scope, ScopeConfig) | [plugin_meta.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_meta.go) | `ProviderDescriptor` (id, name, icon, version, capabilities) |
| `PluginTask.SubTaskMetas()` + `PrepareTaskData()` | [plugin_task.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_task.go) | Sync job = ordered steps |
| `SubTaskMeta { Name, EntryPoint, Required, EnabledByDefault, DomainTypes[], Dependencies[], DependencyTables[], ProductTables[], ForceRunOnResume }` | same | **Capability-tagged sync steps.** Declare what each step produces so the UI knows which stats exist. `ForceRunOnResume` is a good idea for checkpoint/resume |
| `DOMAIN_TYPES` = CODE, TICKET, CODEREVIEW, CROSS, CICD, CODEQUALITY | same | Coarse capability groups. Ours need to be finer (brief §4.2) |
| `ApiConnection` (`GetEndpoint`, `GetProxy`, **`GetRateLimitPerHour`**), `ApiAuthenticator`, `MultiAuthenticator` (`GetAuthMethod`), Basic/AccessToken/AppKey authenticators, `ConnectionValidator` | [plugin_datasource.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_datasource.go) | `ProviderConnection` with configurable base URL (GitLab self-managed), pluggable auth strategy, `validateConnection()` |
| Scope + ScopeConfig (connection → repos selected → per-scope transformation config) | `common.Scope`, `common.ScopeConfig` in [base.go](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/common/base.go) | User selects repos per connection; per-repo options (branch scope, include messages) |
| Helper library: `api_collector(_stateful)`, `graphql_collector`, `api_extractor(_stateful)`, `data_convertor(_stateful)`, `collector_state_manager`, `subtask_state_manager`, `api_ratelimit_calc`, `batch_save` | [pluginhelper/api](https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/helpers/pluginhelper/api) (**file names only were read**) | The names suggest stateful incremental collection, per-subtask checkpointing and computed rate limits **[Unverified: behaviour not read]** |
| Plugin loading: compiled-in (`DEVLAKE_PLUGINS`), sideloaded `.so` (`PLUGIN_DIR`), Python remote plugins (`REMOTE_PLUGIN_DIR`) | [Architecture doc](https://devlake.apache.org/docs/Overview/Architecture) | For TS: workspace packages registered in a registry; no runtime `.so`-style loading needed in v1 |

#### 2.4.6 What to borrow from DevLake

**Borrow conceptually:**
1. Raw, then normalize, then domain separation with a provenance column on every row.
2. String domain IDs `provider:entity:connectionId:externalId`.
3. Join tables (`repo_commits`, `pull_request_commits`, `commit_parents`) so one SHA is counted once.
4. `Status` + `OriginalStatus` on PRs.
5. `accounts`/`users`/`user_accounts` with `IsBot`.
6. Sync steps declaring inputs and outputs.
7. Per-connection rate-limit config.
8. Configurable endpoint per connection.

**Do not borrow:**
1. Email/name auto-mapping.
2. A global `commits` row that loses per-provider provenance.
3. Zero-defaulted numeric columns when a provider does not supply the value. In the Bitbucket plugin, `Additions`/`Deletions` are referenced only by the tool model, the converter and an archived migration, so the **API path never populates them** (they default to 0 in `_tool_bitbucket_commits`) **[Verified: GitHub code search on the default branch]**. DevLake gets line stats by **cloning the repo** with `gitextractor`, which the Bitbucket blueprint schedules whenever the CODE domain is selected ([blueprint_v200.go L134](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/api/blueprint_v200.go#L134)) **[Verified]**. gitextractor runs `git log --numstat` and sums per-file additions; `SKIP_COMMIT_STAT` defaults to false and `SKIP_COMMIT_FILES` to true ([impl.go L118](https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/gitextractor/impl/impl.go#L118)) **[Verified]**. That clone-based route conflicts with brief §9.3 (corrected in fact-check).
4. File/line-level tables in v1.
5. The Grafana + MySQL operational weight.
6. Reviews modelled as comments.

**License:** Apache-2.0 is compatible with an MIT or Apache-2.0 target. Copying would need NOTICE/attribution, but **no code copying is planned**; the reuse is conceptual **[Inferred]**.

---

### 2.5 What to borrow conceptually (summary)

| Idea | From | Fit with brief | License risk |
|---|---|---|---|
| Provider plugin, then raw/tool/domain layers, plus provenance | DevLake | §4, §6, §16 | None (concept) |
| Small provider ABC + bookmark incremental sync | Middleware `CodeProviderETLHandler` | §4.1, §10 | None (concept) |
| Per-instance **GitHub App**, read-only (Contents, Metadata, PRs), webhook off | git-rewind (wrapyourgit requests no repository permissions; corrected in fact-check) | §5.1 | None |
| Token encrypted at rest (AES-256-GCM), server-only | wrapyourgit; Deckgauge's credential-encryption migration | §9.4 | None (concept) |
| Story = data, then layout, then one painter for screen and PNG; skip empty slides | git2026 | §11, §12 | MIT, but concept only |
| **Satori + resvg** share/OG cards | git2026, middlewarehq/unwrapped | §11 | Satori MPL-2.0 as an unmodified dependency **[Inferred OK]** |
| Video story (MP4) | github-unwrapped / Remotion | §11 (sharing) | **Remotion license**: optional, opt-in module only; never in the default build |
| Stateless signed share links (compressed stats + HMAC) | bitbucket-wrapped | §11 "no centralized hosted profile" | Concept only (repo unlicensed) |
| Private repos as anonymous counts; hide names by default; "About this data" when a scope is missing | wrapyourgit, git2026, bitbucket-wrapped | §9.3, §11, §18 item 11 | None |
| Local-time recovery for commit hour stats | git2026 | §8 timezone | None |
| Theming + field `hide=`/`show=` selection for cards | github-readme-stats | §11 field selection | MIT |
| Hour/weekday "productive time" card; streak calc | profile-summary-cards, streak-stats | §7.1 | MIT |
| SQL as the analytics query surface over normalized tables | mergestat-lite, DevLake Grafana | §7 reproducible analytics | MIT/Apache |
| Optional local-clone mode (`git log`, no tokens) | bitbucket-wrapped, onefetch, gitextractor | Possible future "offline provider" for bare git/Gitea | Concept only |
| Isometric / 3D / snake calendar "fun" exports | isometric-contributions, gh-skyline, snk | §12 delight | MIT (snk: no license, concept only) |

---

### 2.6 License compatibility for an MIT / Apache-2.0 target

| Class | Projects | Guidance |
|---|---|---|
| **Permissive (MIT / Apache-2.0): code reuse allowed with notice** | git-wrapped-api, middlewarehq/unwrapped, Middleware, DevLake, fourkeys, github-readme-stats, profile-summary-cards, streak-stats, lowlighter/metrics, github-trends, isometric-contributions, gh-skyline, github-contributions-api, react-github-calendar, grafana/github-datasource, onefetch, git-quick-stats, git_stats, hercules, mergestat(-lite), ishandeveloper/github-wrapped, neat-run/wrapped, git-rewind, git2026, wrapyourgit, import-gitlab-commits, pellouin/contributions, commit-sync, gitfusion, gontributions, gitStream **[Verified]** | Allowed. Keep copyright + license text. For Apache-2.0, also keep NOTICE and state changes. Prefer concept reuse over copying |
| **GPL family: do not copy** | **gitinspector (GPL-3.0), Gource (GPL-3.0), gitstats (GPLv2/v3)** **[Verified]** | Do not copy or link. Ideas and metric definitions only |
| **AGPL** | None found in this survey **[Verified: none of the 45 rows]** | — |
| **No license file: do not copy** | **snk, gitlab-wrapped-api, bitbucket-wrapped, Commitoria, git-contribution-calendar-angular** **[Verified: 404 on `/license`]** | All rights reserved by default; concept reference only **[Inferred]** |
| **README-only license claim** | **github-unwrapped**: README says MIT, but there is no LICENSE file. Its audio is separately licensed (SmartSound) **[Verified]** | Treat as do-not-copy until a LICENSE file exists. Never reuse its audio |
| **Modified permissive** | **Gitstory**: MIT plus a binding "ATTRIBUTION REQUIREMENT" (README credit, link, etc.) **[Verified]** | Not plain MIT; do not copy |
| **Source-available (not OSI)** | **Deckgauge**: FSL-1.1-ALv2 **[Verified]** | Do not copy (non-compete restriction until conversion) **[Inferred]** |
| **Weak copyleft dependency** | **Satori**: MPL-2.0 **[Verified]** | OK as an unmodified npm dependency. Any patches to Satori files must stay MPL **[Inferred]**. Have the license checker allow MPL-2.0 for dependencies only |
| **Custom commercial dependency** | **Remotion**: Remotion License, with a company license needed for for-profits with more than 3 employees; a 5.0 license change is proposed in open PR #3750 (contractors count toward the limit; binding T&C; no rendering services running end-user Remotion code) **[Verified: PR diff]** (corrected in fact-check) | Incompatible with "anyone can self-host for free" as a hard dependency. Optional plugin at most, with a clear warning |

---

## 3. GitHub API capability analysis

Detailed research: [research/03-github-api-capabilities.md](research/03-github-api-capabilities.md).

**Synthesis.**

| Finding | Tag and source |
|---|---|
| Current REST version is `2026-03-10`; requests without `X-GitHub-Api-Version` default to `2022-11-28`. `2026-03-10` removes `merge_commit_sha` from pull request responses and the `rate` object from `/rate_limit`. | **[Verified]** [API versions](https://docs.github.com/en/rest/about-the-rest-api/api-versions), [breaking changes](https://docs.github.com/en/rest/about-the-rest-api/breaking-changes) |
| Only a GitHub App with user access tokens gives read-only private-repo access across several orgs with one credential; a fine-grained PAT is limited to one user or organization; OAuth App and classic PAT scopes have no read-only private option (`repo` is read and write). | **[Verified]** [app on behalf of a user](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user), [PAT docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps); **[Inferred]** for "no read-only private scope" (§3.1, §3.4b) |
| Budgets: 5,000 REST requests/h and 5,000 GraphQL points/h per user, as separate primary budgets, plus secondary limits. | **[Verified]** [REST limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [GraphQL limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) (§3.13) |
| The Events API returns at most 300 events from the past 30 days, so it is not a history source. | **[Verified]** [events](https://docs.github.com/en/rest/activity/events) |
| The contribution calendar (`contributionsCollection`) counts only default or gh-pages branch commits, linked emails and non-fork repos; it is a different metric from repository commit history. | **[Verified]** [contributions reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) (§3.11) |
| Commit history with line stats is available per ref through GraphQL `history`; whether `since` filters on author or committer date is not documented. | **[Verified]** [schema](https://docs.github.com/public/fpt/schema.docs.graphql), [commits REST](https://docs.github.com/en/rest/commits/commits); open question OQ-GH3 (§17.4) |

> **Superseded in part.** The "Recommended GitHub collection strategy" below (App as primary auth, default branch
> only as the commit scope) was revised by the architecture: a fine-grained PAT is the quick start and the App is
> used for several orgs (§6.2, ADR-006), and all collected branches are counted by default (ADR-004, C7 in §17.3).

The research file's §1-§16, strategy and capability table follow, renumbered as §3.1-§3.16.

### Scope and method (from file 03)

- Phase: 0 (research only, no implementation)
- Researched on: 2026-12-05
- Scope: github.com REST (`X-GitHub-Api-Version: 2026-03-10`) and GraphQL v4, plus a short note on GHES and ghe.com as a future base-URL concern.
- Primary sources:
  - docs.github.com pages, read through the docs markdown API.
  - The official OpenAPI description ([github/rest-api-description](https://github.com/github/rest-api-description)).
  - The public GraphQL schema ([schema.docs.graphql](https://docs.github.com/public/fpt/schema.docs.graphql)).
  - GraphQL facts below are cited to the schema file, because the HTML reference pages returned only index stubs during research.

> **Correction to the task premise:** the Events API is **not** a 90-day source. It returns at most 300 events, and only from the past **30 days** ([rest-events](https://docs.github.com/en/rest/activity/events)). **[Verified]**

> **REST versioning:** the current REST version is `2026-03-10`. Requests without `X-GitHub-Api-Version` default to `2022-11-28`. An older version stays supported for at least 24 months after a newer one ships ([api-versions](https://docs.github.com/en/rest/about-the-rest-api/api-versions)). **[Verified]**
>
> Breaking changes in `2026-03-10` that matter to us ([breaking](https://docs.github.com/en/rest/about-the-rest-api/breaking-changes)) **[Verified]**:
> - `merge_commit_sha` is removed from pull request responses.
> - The `rate` object is removed from `/rate_limit`; use `resources.core` instead.
> - The singular `assignee` field is removed.
> - Also removed or deprecated (added in fact-check): the `has_downloads` property on Repository responses, and support for the `beta` media type ([breaking](https://docs.github.com/en/rest/about-the-rest-api/breaking-changes)). Neither is needed by Wrapped, but a client must not send `application/vnd.github.beta+json`.
>
> The client should pin the version header explicitly.

### 3.1 Authentication options compared

| Aspect | GitHub App, user access token (user-to-server) | OAuth App | Fine-grained PAT | Classic PAT |
|---|---|---|---|---|
| Who registers | Self-hoster registers their own app; no maintainer credentials | Self-hoster registers their own app | End user creates it in settings | End user creates it in settings |
| Permission model | Fine-grained permissions. Effective access is the **intersection** of the app's permissions, the user's access, and the accounts where the app is installed ([app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user)). **[Verified]** | Coarse scopes ([oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)). **[Verified]** | Same fine-grained permissions as GitHub Apps, per repo selection ([fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)). **[Verified]** | Coarse scopes ([oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)). **[Verified]** |
| Read-only private repos possible? | Yes (Contents: read and others) | **No.** `repo` is full read and write **[Verified]**; no read-only private scope is listed **[Inferred]** (§4b) | Yes | **No** (same scopes as OAuth) **[Inferred]** |
| Multi-org in one credential | Yes, if the app is installed in each org ([app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user)). **[Verified]** | Yes, subject to each org's OAuth app access restrictions ([oauth-restrictions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions)). **[Verified]** | **No.** "Each token is limited to access resources owned by a single user or organization" ([pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). **[Verified]** | Yes |
| Token lifetime | Access token 8 h (`expires_in` = 28800). Refresh token (`ghr_…`) 6 months (15897600 s) ([app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)). **[Verified]** | Non-expiring unless expiring tokens are enabled or `offline_access` is requested ([oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)). **[Verified]** | 1–366 days or `none`; default 30 days ([pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). **[Verified]** | Optional expiry |
| Org gate | The app must be **installed** on the org: by an owner, or by request from a member ([app-install-3p](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party), [app-request-org](https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner)). **[Verified]** | OAuth app access restrictions are **on by default for new orgs**; an unapproved app cannot reach private org resources ([oauth-restrictions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions)). **[Verified]** | "Require administrator approval" is the **default** org policy. Owners' tokens are exempt ([pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization)). **[Verified]** | No approval flow. An org can block classic PATs by policy ([pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization)). **[Verified]** |
| SAML SSO | The user may need an active SSO session for the org before authorizing or installing ([saml-apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps)). **[Verified]** | The user must authorize while holding an SSO session ([saml-apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps)). **[Inferred]** | No separate step: "Fine-grained personal access tokens are authorized during token creation, before access to the organization is granted" ([pat-sso](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on)). Org approval policy still applies (§3). **[Verified]** (corrected in fact-check) | Must be explicitly authorized with "Configure SSO" after creation ([pat-sso](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on)). **[Verified]** |
| Outside-collaborator repos | Requires installation on the owning org | Works with `repo` | **Not supported.** "Outside collaborators can only use personal access tokens (classic)…" ([pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). **[Verified]** | Works |
| Auto-revocation | Expiry and refresh rotation | Revoked automatically after 1 year unused ([token-revoke](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation)). **[Verified]** | Revoked automatically after 1 year unused ([token-revoke](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation)). **[Verified]** | Same |
| Count limits | n/a | 10 tokens per user/app/scope combination, and 10 created per hour ([oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)). **[Verified]** | 50 fine-grained tokens per user ([pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)). **[Verified]** | n/a |
| REST / GraphQL budget | 5,000 req/h REST and 5,000 points/h GraphQL, shared per user ([rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)). **[Verified]** | Same | Same | Same |

#### Platform-wide dates

- **2027-01-05:** newly registered GitHub Apps and OAuth apps on github.com will **only** support expiring user tokens ([app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). **[Verified]**
- **2027-02-01:** github.com will reject authorization requests whose redirect URL contains a fragment ([oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)). **[Verified]**

#### Self-hosting implications

1. A **private** GitHub App "can only be installed on the account that owns the app" ([app-public-private](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private)). **[Verified]**
2. A self-hoster who wants org repos must do one of two things: register the app **under that org**, or make the app **public** so that org owners can install it. **[Inferred]**
3. The intersection model means the app itself never sees more than the user can. Even so, org owners decide whether it is installed at all. **[Verified]** ([app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user))

---

### 3.2 OAuth flow support (web, PKCE, device)

| Feature | GitHub App | OAuth App | Source |
|---|---|---|---|
| Web flow (`/login/oauth/authorize` → `/login/oauth/access_token`) | Yes | Yes | [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) **[Verified]** |
| PKCE | `code_challenge` with `code_challenge_method` = `S256`; "the `plain` code challenge method is not supported" | PKCE parameters are documented on the authorize page | [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) **[Verified]** |
| Client secret with PKCE | **Still required** in the web flow: in the code-for-token exchange `client_secret` is simply "**Required.**" ([app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). The quote "Required unless the user access token was generated using the device flow" belongs to the **refresh** request ([app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)); so a device-flow token can be refreshed without a secret, a web-flow token cannot. PKCE is extra protection, not a public-client mode. (corrected in fact-check) | Same model | [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) **[Verified]** |
| Device flow | Supported. Must be enabled in app settings. Codes expire in 900 s by default. Respect `interval`; a `slow_down` error adds 5 s to it. | Supported | [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) **[Verified]** |
| Loopback redirect (native or CLI) | `http://127.0.0.1:<port>/path` with a port chosen at runtime. The docs recommend `127.0.0.1` or `::1` over `localhost`. | Same | [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) **[Verified]** |
| Refresh | `grant_type=refresh_token`. Every refresh returns a new pair; the old refresh token stops working. | Only when expiring tokens are enabled | [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) **[Verified]** |
| OAuth scopes in the request | A GitHub App uses its registered permissions, not scopes. The one exception: `scope=offline_access` is accepted and forces an expiring token plus refresh token even if expiration is otherwise opted out. (corrected in fact-check) | `scope=` list (§4) | [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens), [oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) **[Verified]** |

**Design consequences** **[Inferred]**

- The self-hosted server keeps the `client_secret` server-side. The web flow fits a server deployment.
- The device flow fits a CLI or desktop collector, because it needs no `client_secret`.
- Refresh tokens are single-use. Concurrent refreshes from two workers will lose one token pair, so refresh must be serialized per user.

---

### 3.3 Personal access tokens (fallback / power-user path)

| Item | Fine-grained PAT | Classic PAT | Source |
|---|---|---|---|
| Status | Generally available since 2025-03-18 | Legacy, still supported | [fgpat-ga](https://github.blog/changelog/2025-03-18-fine-grained-pats-are-now-generally-available/) **[Verified]** |
| Resource owner | One user **or** one org per token | All accessible orgs | [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) **[Verified]** |
| Expiry | 1–366 days or none. Org default maximum lifetime policy is 366 days. | Optional. Orgs can set a maximum. | [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) **[Verified]** |
| Org approval | Default policy "Require administrator approval". Until approved, only public resources are reachable. | No approval step | [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) **[Verified]** |
| Permission discovery | The `X-Accepted-GitHub-Permissions` response header names the permission an endpoint needs | n/a | [fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) **[Verified]** |
| `/user/orgs` | Returns 200 with an **empty list** for fine-grained PATs, so it is useless for org discovery | Needs `read:org` or `user` | [rest-orgs](https://docs.github.com/en/rest/orgs/orgs) **[Verified]** |

**Product stance** **[Inferred]**

- Accept a fine-grained PAT as the "no app registration" path for single-owner users.
- Accept a classic PAT only with an explicit warning that `repo` grants write access (§4).
- PATs share the same 5,000/h user budget (§13).

---

### 3.4 Minimal read-only permissions / scopes per auth type

#### 3.4a GitHub App and fine-grained PAT (same permission catalogue)

| Data need | Permission (read) | Endpoints covered (from [fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens); the GitHub App equivalents are in [perm-apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)) | Tag |
|---|---|---|---|
| Repo list, repo metadata, languages, `/stats/*`, contributors, repo events | **Metadata** (repository) | `GET /user/repos`, `GET /repos/{o}/{r}`, `/languages`, `/stats/code_frequency`, `/stats/commit_activity`, `/stats/contributors`, `/stats/participation`, `/stats/punch_card`, `/contributors`, `/repos/{o}/{r}/events` | **[Verified]** |
| Commit list, single commit (stats and files), compare, branches | **Contents** (repository) | `GET /repos/{o}/{r}/commits`, `/commits/{ref}`, `/compare/{basehead}`, `/branches`, `/git/commits/{sha}` | **[Verified]** |
| PRs, PR commits and files, reviews, review comments, commit→PR | **Pull requests** (repository) | `GET /pulls`, `/pulls/{n}` (marked in the table as having additional permission rules: per the page intro this means either several permissions are required or any one of a set suffices; it also appears under Contents) (corrected in fact-check), `/pulls/{n}/commits`, `/pulls/{n}/files`, `/pulls/{n}/reviews`, `/pulls/{n}/comments`, `/pulls/comments`, `/commits/{sha}/pulls` | **[Verified]** |
| Verified emails, for author matching | **Email addresses** (user) | `GET /user/emails` | **[Verified]** |
| Private events of the authenticated user | **Events** (user) | `GET /users/{username}/events`: "use the fine-grained token with … 'Events' user permissions (read) to view private events" ([rest-events](https://docs.github.com/en/rest/activity/events)) | **[Verified]** on the events page, but **sources conflict**: neither [fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) nor [perm-apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps) lists a *user* "Events" permission (only an *organization* "Events" one). Non-critical, since the Events API is not used for history. |

**Privacy caveat** **[Inferred]**

- No "commits only" permission appears in the enumerated catalogue ([fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)).
- **Contents: read** is the permission behind `/commits`, and it also unlocks the repository contents endpoints. A token able to list commits can technically read source code.
- The product must therefore guarantee in code, and state in the privacy docs, that it never calls contents or blob endpoints. This matches the BRIEF's rule against collecting source code.

Two more notes:

- **Metadata is mandatory?** Some sources say Metadata: read is always granted to apps. No such sentence was found in the docs read. **[Unverified/Assumption]**
- `GET /user/installations` and `GET /user/installations/{id}/repositories` are listed as available to user access tokens ([app-uat-endpoints](https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-user-access-tokens), [rest-installations](https://docs.github.com/en/rest/apps/installations)). **[Verified]**
- The GitHub App permissions page lists `GET /user/installations/{installation_id}/repositories` under **Metadata: read**, for user access tokens ([perm-apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)). **[Verified]**
- `GET /user/installations` is not a row on that page, so its required permission was not found in the docs.

#### 3.4b OAuth App and classic PAT scopes ([oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps))

| Need | Minimal scope | Note | Tag |
|---|---|---|---|
| Public repos and public data only | *(no scope)* | "Grants read-only access to public information" | **[Verified]** |
| Private repos (any data) | `repo` | "Grants **full access** to public and private repositories including read and write access to code…" It also covers org projects, invitations, team membership and webhooks. | **[Verified]** |
| Public repos, write | `public_repo` | Still read and write | **[Verified]** |
| Org membership list | `read:org` | Needed for `/user/orgs` | **[Verified]** |
| Profile and emails | `read:user`, `user:email` | — | **[Verified]** |

**There is no read-only private-repository scope.** None appears in the enumerated scope list at [oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps). Any OAuth App or classic PAT that reads private commits therefore holds **write** access to code. **[Inferred]**, because the conclusion comes from the list itself; the `repo` description explicitly says "read and write". This is the strongest argument for the GitHub App (or fine-grained PAT) path.

---

### 3.5 Repository discovery

| Method | Endpoint | Key behaviour | Tag |
|---|---|---|---|
| All repos the user can access | `GET /user/repos` | `visibility` = all/public/private. `affiliation` = owner, collaborator, organization_member (default is all three). `type` cannot be combined with `visibility` or `affiliation` (422). `sort` = created/updated/pushed/full_name. `since`/`before`. `per_page` ≤ 100. | [rest-repos](https://docs.github.com/en/rest/repos/repos), [openapi](https://github.com/github/rest-api-description) **[Verified]** |
| GitHub App user token | `GET /user/installations` → `GET /user/installations/{installation_id}/repositories` | Returns only repos the user can access **in installations of this app** | [rest-installations](https://docs.github.com/en/rest/apps/installations), [app-uat-endpoints](https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-user-access-tokens) **[Verified]** |
| GraphQL | `viewer.repositories(affiliations, ownerAffiliations = [OWNER, COLLABORATOR], privacy, visibility, isFork, isArchived, orderBy, first ≤ 100)` | `ownerAffiliations` **defaults to [OWNER, COLLABORATOR]**, so pass `ORGANIZATION_MEMBER` explicitly for org repos. `privacy` and `visibility` cannot be combined in one call ([gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql)) (added in fact-check). Can nest `languages` and `defaultBranchRef`. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Repos contributed to | `viewer.repositoriesContributedTo(...)` and `contributionsCollection.commitContributionsByRepository(maxRepositories: Int = 25)` | `repositoriesContributedTo` is documented as repos the user "**recently** contributed to", so it is not a complete historical list (added in fact-check). The `maxRepositories` upper bound was **not found in docs** | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** / bound **[Unverified/Assumption]** |
| Org list | `GET /user/orgs` | Fine-grained PAT returns an empty list (§3) | [rest-orgs](https://docs.github.com/en/rest/orgs/orgs) **[Verified]** |

**Gap** **[Inferred]**

- Repos the user contributed to *without* current access are invisible to every repo-listing call: for example, a leaving employee's org repos, or deleted forks.
- Only `contributionsCollection` still counts them, and its private-count visibility depends on profile settings (§11).

---

### 3.6 Private repository access

| Auth type | Private user repos | Private org repos | Blocking conditions | Tag |
|---|---|---|---|---|
| GitHub App user token | If the app is installed on the user account with those repos selected | If the app is installed on the org and the user has access | Org owner must install; SSO session; a private app cannot be installed outside its owner | [app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user), [app-public-private](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private), [saml-apps](https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps) **[Verified]** |
| OAuth App | `repo` scope (read and write) | `repo` scope, plus org approval when OAuth access restrictions are on (default for new orgs) | Org restriction policy; SSO | [oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps), [oauth-restrictions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions) **[Verified]** |
| Fine-grained PAT | Contents/Metadata/PR read on the selected repos | Only if the token's resource owner **is** that org, and it is approved | One owner per token; approval; org may ban PATs; no outside-collaborator repos | [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) **[Verified]** |
| Classic PAT | `repo` | `repo` plus SSO authorization | Org may ban classic PATs | [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization), [pat-sso](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on) **[Verified]** |

Revocation: when a user revokes a GitHub App authorization, the app receives the `github_app_authorization` webhook ([app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)). **[Verified]** The collector must treat a 401 as "re-authorization needed" and must not retry it. **[Inferred]**

---

### 3.7 Commit history

#### 3.7a REST

| Endpoint | What it gives | Limits / caveats | Tag |
|---|---|---|---|
| `GET /repos/{o}/{r}/commits` | List of commits. Params: `sha` (branch or SHA; default branch if omitted), `path`, `author` (GitHub login **or email**), `committer`, `since`, `until`, `per_page` ≤ 100, `page` | `since` is described only as "Only show results that were last updated after the given time". Timestamps must fall between 1970-01-01 and 2099-12-31 (REST). The GraphQL `history(since, until)` doc gives a different bound, 1970-01-01 to **2099-12-13**, outside which "unexpected results may be returned" ([gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql)) (added in fact-check). List items carry **no** `stats`/`files`. | [rest-commits](https://docs.github.com/en/rest/commits/commits), [openapi](https://github.com/github/rest-api-description) **[Verified]** |
| `GET /repos/{o}/{r}/commits/{ref}` | One commit with `stats{additions, deletions, total}` and `files[]` | Over 300 files → paginated, up to 3000 files in total. **One request per commit** is needed to get line stats. | [rest-commits](https://docs.github.com/en/rest/commits/commits) **[Verified]** |
| `GET /repos/{o}/{r}/compare/{basehead}` | Commits between two refs | Without paging, returns up to 250 commits | [rest-commits](https://docs.github.com/en/rest/commits/commits) **[Verified]** |
| Signature verification | The `commit.verification` object has `verified`, `reason`, `signature`, `payload`, `verified_at` | `reason` values: expired_key, not_signing_key, gpgverify_error, gpgverify_unavailable, unsigned, unknown_signature_type, no_user, unverified_email, bad_email, unknown_key, malformed_signature, invalid, valid | [rest-commits](https://docs.github.com/en/rest/commits/commits) **[Verified]** |
| Merge detection | `parents[]` length > 1 | Computed by the client | [rest-commits](https://docs.github.com/en/rest/commits/commits) **[Verified]** / derivation **[Inferred]** |

**Date semantics** **[Inferred]**

- Whether `since`/`until` filter by committer date or author date is **not stated** in the docs. Git semantics suggest committer date.
- Treat this as an open question. To be safe, filter client-side on `commit.author.date`, which is what the profile graph uses ([contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)).

#### 3.7b GraphQL (preferred)

`Repository.defaultBranchRef.target ... on Commit { history(author: CommitAuthor, since, until, path, first ≤ 100, after) }` ([gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql)) **[Verified]**

- `CommitAuthor { id, emails }`. The `id` filter returns "only commits authored by this user"; `id` takes precedence over `emails`. **[Verified]**
- Per-commit fields **[Verified]**:
  - `oid`, `authoredDate`, `committedDate`
  - `additions`, `deletions`, `changedFilesIfAvailable`. Use this one, not `changedFiles`: `changedFiles` "will cause your request to return an error if GitHub is unable to calculate the number of changed files".
  - `authors` (co-authors), `parents`, `committedViaWeb`, `associatedPullRequests`
  - `signature { isValid, state, signer, wasSignedByGitHub, verifiedAt }`
- **Line stats arrive inside the list page.** This removes the REST N+1 problem. **[Verified]** (fields exist) / the performance impact is **[Inferred]**
- `history` walks the history of **one ref**. Covering all branches needs three steps: enumerate `refs(refPrefix: "refs/heads/")`, walk each branch, then dedupe by `oid`. **[Inferred]**

---

### 3.8 Pull requests

| Method | Details | Tag |
|---|---|---|
| `GET /repos/{o}/{r}/pulls` | Params: `state` (open/closed/all), `head`, `base`, `sort` (created/updated/popularity/long-running), `direction`, `per_page` ≤ 100. **No author or date filter** appears in the parameter list. List items (pull-request-simple) **lack** `additions`, `deletions`, `changed_files`, `commits`. | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls), [openapi](https://github.com/github/rest-api-description) **[Verified]** / "no filter" **[Inferred]** from the enumerated list |
| `GET /repos/{o}/{r}/pulls/{n}` | Full object: `additions`, `deletions`, `changed_files`, `commits`, `merged_at`, `draft`, `stack`. API 2026-03-10 removed `merge_commit_sha`. | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls), [breaking](https://docs.github.com/en/rest/about-the-rest-api/breaking-changes) **[Verified]** |
| `GET /pulls/{n}/commits` | At most 250 commits. For more, use the list-commits endpoint. | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls) **[Verified]** |
| `GET /pulls/{n}/files` | At most 3000 files | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls) **[Verified]** |
| `GET /repos/{o}/{r}/commits/{sha}/pulls` | Maps a commit to its PRs | [rest-commits](https://docs.github.com/en/rest/commits/commits), [fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) **[Verified]** |
| GraphQL, user-centric | `User.pullRequests(states, orderBy: IssueOrder{field: CREATED_AT\|UPDATED_AT\|COMMENTS}, baseRefName, headRefName, labels, first ≤ 100)`. The schema describes it only as "A list of pull requests associated with this user". It is assumed to mean PRs the user authored across repos, so filter client-side on `author.login`. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** (signature and description) / "authored" semantics **[Inferred]** |
| GraphQL, PR fields | `additions`, `deletions`, `changedFiles`, `commits`, `createdAt`, `mergedAt`, `closedAt`, `merged`, `isDraft`, `state` (OPEN/CLOSED/MERGED), `reviewDecision`, `latestReviews`, `mergedBy`, `stack` | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| GraphQL, contributions | `contributionsCollection.pullRequestContributions` (paginated, bounded by `from`/`to`) | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Search | `GET /search/issues?q=is:pr author:USER created:YYYY-MM-DD..YYYY-MM-DD` | Capped at 1,000 results per query (§12). [rest-search](https://docs.github.com/en/rest/search/search) **[Verified]** |

**Why use the user-centric path** **[Inferred]**

- On busy org repos, scanning `/pulls?state=all` per repo is unbounded work, because there is no author filter.
- `User.pullRequests` sorted by `CREATED_AT DESC` can stop paging at the first PR older than the year start.
- With a GitHub App token, it can still only see repos where the app is installed (§1).

---

### 3.9 Reviews and review comments

| Method | Details | Tag |
|---|---|---|
| `GET /pulls/{n}/reviews` | Chronological. Fields include `state`, `submitted_at`, `user`, `commit_id` | [rest-reviews](https://docs.github.com/en/rest/pulls/reviews) **[Verified]** |
| `GET /pulls/{n}/comments`, `GET /repos/{o}/{r}/pulls/comments` | Line-level review comments, per PR or per repo | [rest-pr-comments](https://docs.github.com/en/rest/pulls/comments) **[Verified]** |
| GraphQL `PullRequest.reviews(author: String, states: [PullRequestReviewState])` | States: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| GraphQL `contributionsCollection.pullRequestReviewContributions` | "Returns the most recently submitted review for each PR reviewed by the user", so it is **not** every review event | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| `totalPullRequestReviewContributions` | Count for the window | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |

**Coverage gap** **[Inferred]**

- To get *every* review a user gave (for example, three rounds on one PR), list `PullRequest.reviews(author: login)` on each PR found through `pullRequestReviewContributions`.
- The contributions list alone gives one review per PR.

---

### 3.10 Languages

| Method | Details | Tag |
|---|---|---|
| `GET /repos/{o}/{r}/languages` | Bytes per language | [rest-repos](https://docs.github.com/en/rest/repos/repos) **[Verified]** |
| GraphQL `Repository.languages(first, orderBy)` | `LanguageConnection { totalSize, edges { size, node { name, color } } }`. Can be nested in the repo listing, so no extra calls. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Computation | Computed by Linguist, refreshed after a push to the default branch | [languages](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages) **[Verified]** |

**Unavailable natively: languages *per commit or per user*** **[Inferred]**

- The API gives repo-level bytes only.
- A "languages you wrote this year" stat must be calculated. One option weights repo bytes by the user's commit or line share. The other classifies file extensions from per-commit `files[]`, which costs one REST call per commit.
- File paths are not source code, but they are still sensitive metadata. Product decision.

---

### 3.11 Contribution calendar and the Events API

#### 3.11a `User.contributionsCollection(from, to, organizationID)` ([gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql))

| Field / rule | Detail | Tag |
|---|---|---|
| Window | `from` defaults to a year ago. `to` defaults to "the current time or one year from the provided from argument". | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Maximum span of 1 year | Widely reported; requests longer than 1 year error | Community sources only ([community-1y](https://github.community/t/how-can-i-get-all-public-repos-i-have-contributed-to/13932)). **[Unverified/Assumption]** |
| `contributionCalendar` | `totalContributions`; `weeks { contributionDays { date, contributionCount, contributionLevel, weekday } }` | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| `contributionYears` | All years with contributions, used to drive per-year queries | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Totals | `totalCommitContributions`, `totalPullRequestContributions`, `totalPullRequestReviewContributions`, `totalRepositoriesWithContributedCommits`, … | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| `restrictedContributionsCount` | "contributions … that the viewer cannot access. Only non-zero when the user has chosen to share their private contribution counts" | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| `commitContributionsByRepository(maxRepositories: Int = 25)` | Per-repo, per-day `commitCount`. Upper bound for `maxRepositories`: **not found in docs**. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** / bound **[Unverified/Assumption]** |

**What counts toward the graph** ([contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference), [contrib-missing](https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions)) **[Verified]**

- The commit's email must be linked to the account, or be the GitHub `noreply` address.
- The commit must be in a standalone repo (not a fork), on the **default** or `gh-pages` branch.
- The user must be a collaborator or org member, have forked the repo, or have opened an issue or PR there.
- Display may lag by **up to 24 h**.
- Removing an email removes its historical contributions. Generic emails (for example `jane@computer.local`) can never be linked.
- The profile places commits by **author date** in the commit's own time zone. Repository views use the commit date.
- GHES contributions shared to github.com cover only the past 90 days.
- GitHub "limits the number of these items [issues, PRs, discussions] when displaying the contribution graph", so the calendar may undercount heavy users ([contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). **[Verified]** (added in fact-check)
- On a rebase, both the original author and the person who rebased receive contribution credit ([contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). **[Verified]** (added in fact-check)

**Implication** **[Inferred]**

- The calendar differs from repo commit history. The calendar excludes non-default branches, forks and unlinked emails.
- Repo history includes them and excludes repos the user has lost access to.
- The BRIEF's requirement to keep the two separate is confirmed. Show both, labelled.

#### 3.11b Events API

| Item | Detail | Tag |
|---|---|---|
| `GET /users/{username}/events` | Private events are visible when authenticated as that user. A fine-grained token needs the "Events" user permission. | [rest-events](https://docs.github.com/en/rest/activity/events) **[Verified]** |
| Window | **Up to 300 events, past 30 days only** | [rest-events](https://docs.github.com/en/rest/activity/events) **[Verified]** |
| Latency | "anywhere from 30s to 6h" | [rest-events](https://docs.github.com/en/rest/activity/events) **[Verified]** |
| Polling | ETag → a 304 does not count against the limit. `X-Poll-Interval` (for example 60) | [rest-events](https://docs.github.com/en/rest/activity/events) **[Verified]** |

**Verdict** **[Inferred]**

- The Events API is useless for a year in review.
- It is usable only as an incremental "what changed since the last sync" hint.

---

### 3.12 Pagination

| API | Mechanism | Limits | Tag |
|---|---|---|---|
| REST | `link` header with `rel="next\|prev\|first\|last"`. Depending on the endpoint, pages use `page`, `before`/`after` or `since`. | `per_page` max 100, default 30 for **most** endpoints (some differ); a larger value is silently clamped to the maximum (corrected in fact-check) | [rest-pagination](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api) **[Verified]** |
| GraphQL | Cursor connections. `first` or `last` is **required** on every connection, from 1 to 100. Use `pageInfo { endCursor, hasNextPage }`. | At most 500,000 nodes per call | [gql-pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api), [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) **[Verified]** |
| Search (REST) | Normal REST pagination | **1,000 results maximum** per search. The search covers up to 4,000 matching repos. Queries over 256 characters, or with more than five `AND`/`OR`/`NOT` operators, are rejected. `incomplete_results` on timeout. **Separate search rate limit:** 30 req/min authenticated (code search 10/min), 10 req/min unauthenticated (added in fact-check). | [rest-search](https://docs.github.com/en/rest/search/search) **[Verified]** |
| Commit search specifics | Default branch only. Qualifiers include `author:`, `author-email:`, `committer-email:`, `author-date:`, `committer-date:`, `user:`, `org:`, `is:public`, `is:private`, `merge:` | [search-commits](https://docs.github.com/en/search-github/searching-on-github/searching-commits) **[Verified]** |

---

### 3.13 Rate limits (github.com)

#### Primary limits

| Budget | Limit | Tag |
|---|---|---|
| REST, unauthenticated | 60 req/h | [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) **[Verified]** |
| REST, user (PAT, OAuth token, GitHub App user token: **shared**) | 5,000 req/h. A GitHub App owned by a GitHub Enterprise Cloud org gets 15,000 req/h. | [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) **[Verified]** |
| REST, installation token | 5,000/h, plus 50/h per repo above 20 and per user above 20, capped at 12,500. 15,000 on Enterprise Cloud. | [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) **[Verified]** |
| GraphQL, user | 5,000 **points**/h per user. 10,000 for apps owned by Enterprise Cloud orgs. | [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) **[Verified]** |
| REST vs GraphQL | **Separate** primary budgets: "The REST API also has a separate primary rate limit" | [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) **[Verified]** |
| GraphQL point cost | Add up the connection requests, assuming each `first`/`last` is fully used. Divide by 100 and round. The minimum is 1. Inspect with `rateLimit { cost, remaining, resetAt, nodeCount }`. | [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) **[Verified]** |
| Headers | `x-ratelimit-limit`, `-remaining`, `-used`, `-reset`, `-resource`. `GET /rate_limit` does not count against the primary limit. | [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [rest-ratelimit-ep](https://docs.github.com/en/rest/rate-limit/rate-limit) **[Verified]** |

#### Secondary limits ([rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)) **[Verified]**

Only the concurrency limit is documented as shared between REST and GraphQL. The others are stated per API.

| Limit | Value |
|---|---|
| Concurrent requests | ≤ 100, **shared** REST and GraphQL |
| Points per minute per endpoint | REST 900. GraphQL 2,000. A GET or a GraphQL query costs 1 point; a mutation or REST write costs 5. Some REST endpoints have undisclosed costs. |
| CPU time | ≤ 90 s of CPU per 60 s of real time, of which ≤ 60 s may be GraphQL |
| OAuth token requests | ≤ 2,000 per hour |
| Response | **REST:** 403 or 429. **GraphQL:** a primary-limit hit returns **200** with an error and `x-ratelimit-remaining: 0`; a secondary-limit hit returns **200 or 403** ([gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)). Clients must therefore inspect the GraphQL `errors` array, not only the status. Honour `retry-after`; otherwise wait ≥ 60 s, then back off exponentially. (corrected in fact-check) |
| GraphQL timeout | 10 s; the response status is **502 or 504** ([gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)). A timeout **deducts additional points** for the next hour. Resource-heavy queries return partial data plus an error. |

---

### 3.14 Restrictions and gotchas

| Restriction | Effect on Wrapped | Source / tag |
|---|---|---|
| `/stats/*` endpoints return **202** while computing (a background job fires; retry later) | Non-deterministic latency, so poll with backoff | [rest-stats](https://docs.github.com/en/rest/metrics/statistics) **[Verified]** |
| `/stats/*` exclude **merge commits**. Contributor stats also exclude **empty** commits. | Numbers differ from a raw history count | [rest-stats](https://docs.github.com/en/rest/metrics/statistics) **[Verified]** |
| `/stats/contributors` returns **0 additions and deletions** for repos with ≥ 10,000 commits. `/stats/code_frequency` returns **422** for them. | Large monorepos need per-commit data | [rest-stats](https://docs.github.com/en/rest/metrics/statistics) **[Verified]** |
| Commit search covers the default branch only and caps at 1,000 results | Not a primary source | [search-commits](https://docs.github.com/en/search-github/searching-on-github/searching-commits), [rest-search](https://docs.github.com/en/rest/search/search) **[Verified]** |
| PR commit list ≤ 250. PR files ≤ 3000. Commit files ≤ 3000. | Truncation on huge PRs or commits | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls), [rest-commits](https://docs.github.com/en/rest/commits/commits) **[Verified]** |
| `changedFiles` (GraphQL) may error. Use `changedFilesIfAvailable`. | Null handling | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| Fine-grained PAT: single owner, no outside-collaborator repos, org approval | Multi-org users need several tokens, or the App | [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) **[Verified]** |
| OAuth / classic: no read-only private scope | Over-privileged | [oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps): `repo` read and write **[Verified]**; absence of a read-only scope **[Inferred]** |
| A private GitHub App "can only be installed on the account that owns the app. Only members of the organization that owns it can authorize it" | Org data needs a public app or an org-owned registration. Effect: a self-hoster's private app cannot be installed on, or authorized by members of, any other org **[Inferred]** (added in fact-check) | [app-public-private](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) **[Verified]** |
| Refresh tokens are single-use and rotate | Serialize refresh per user | [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) **[Verified]** |
| Languages are repo-level only. Linguist "only works for repositories with fewer than 100,000 files" | Per-user language mix must be calculated; huge monorepos may have no language data (added in fact-check) | [languages](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages) **[Verified]** / **[Inferred]** |
| Search API has its own rate limit: 30 req/min authenticated (code search 10/min), 10/min unauthenticated | Any search-based discovery (e.g. `/search/issues` for PRs) must be throttled separately (added in fact-check) | [rest-search](https://docs.github.com/en/rest/search/search) **[Verified]** |
| `x-ratelimit-*` headers "are the authoritative source" and may differ from `GET /rate_limit`; values can vary by region between responses | Pace on headers, never on an exact remaining count (added in fact-check) | [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) **[Verified]** |
| [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) lists as a fine-grained PAT limitation: "contribute to repositories where the user is an outside or repository collaborator" | Likely that repos owned by other users where the user is only a collaborator cannot be read with a FG PAT either; spike needed (added in fact-check) | [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) **[Verified]** / effect **[Inferred]** |
| Contributions graph rules (default branch, linked email, no forks, 24 h lag) | The calendar is not the commit log | [contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) **[Verified]** |

---

### 3.15 Historical data availability

| Data | How far back | Tag |
|---|---|---|
| Git commit history (REST list / GraphQL `history`) | Full history of any accessible ref. Git timestamps must fall within 1970–2099. | [rest-commits](https://docs.github.com/en/rest/commits/commits), [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| PRs and reviews | All PRs ever (`state=all`). No documented retention limit. | [rest-pulls](https://docs.github.com/en/rest/pulls/pulls) **[Verified]** (no limit is stated; the retention claim is **[Inferred]**) |
| Contribution calendar | Any year in `contributionYears`. One query per year; the 1-year span cap is **[Unverified/Assumption]**. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** |
| `/stats/commit_activity` | Last year only. `/stats/participation`: last 52 weeks. | [rest-stats](https://docs.github.com/en/rest/metrics/statistics) **[Verified]** |
| Events API | 30 days / 300 events | [rest-events](https://docs.github.com/en/rest/activity/events) **[Verified]** |
| Lost access (left org, repo deleted or made private) | Repo-level data becomes unreachable. Only calendar counts may remain, and they appear as restricted counts only if the user shares private counts. | [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) **[Verified]** / overall **[Inferred]** |
| Rewritten history, removed emails | Profile counts become stale, or are removed | [contrib-missing](https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions) **[Verified]** |

**Product implication** **[Inferred]**

- Wrapped can be generated for any past year where access still exists.
- Persisting a snapshot at generation time is the only way to survive later loss of access.

---

### 3.16 Self-hosted GitHub Enterprise Server (GHES) and ghe.com (future base-URL concern)

| Item | GHES | ghe.com (GitHub Enterprise Cloud with data residency) | Tag |
|---|---|---|---|
| REST base URL | `http(s)://HOSTNAME/api/v3` | `https://api.SUBDOMAIN.ghe.com` | [ghes-start](https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api), [ghecom-about](https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/about-github-enterprise-cloud-with-data-residency) **[Verified]** |
| GraphQL endpoint | `http(s)://HOSTNAME/api/graphql` | `https://api.SUBDOMAIN.ghe.com/graphql` | [ghes-graphql](https://docs.github.com/en/enterprise-server@latest/graphql/guides/forming-calls-with-graphql) **[Verified]** / ghe.com path **[Inferred]** from the REST host |
| OAuth host | `https://HOSTNAME/login/oauth/...` | `https://SUBDOMAIN.ghe.com/login/oauth/...` | **[Inferred]** |
| Rate limits | **Disabled by default**; the admin may configure them | Same model as github.com **[Inferred]** | [ghes-rl](https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api) **[Verified]** |
| Versions | Latest GA is **3.22**, released 2026-09-08, closing down 2027-09-08. **3.23 is only a release candidate**: candidate 2026-11-19, no release date listed yet. 3.19 closes down 2026-12-09. Schema and features drift per version. | n/a | [ghes-releases](https://docs.github.com/en/enterprise-server@latest/admin/all-releases) **[Verified]** |
| Auth | GitHub Apps and OAuth apps are registered per instance. "`offline_access` scope [may] have no effect" on GHES. | Enterprise Managed Users only, so no public repositories. "You must authenticate all API requests to GHE.com". GitHub Marketplace is unavailable. | [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [ghecom-about](https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/about-github-enterprise-cloud-with-data-residency), [ghecom-features](https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/feature-overview-for-github-enterprise-cloud-with-data-residency) **[Verified]** |

**Design requirement** **[Inferred]**

- The GitHub provider must take `apiBaseUrl`, `graphqlUrl` and `webBaseUrl` as configuration.
- No hard-coded `api.github.com`.
- Feature detection must not assume that the GraphQL schema fields of github.com exist on older GHES versions.

---

### Recommended GitHub collection strategy

#### Auth recommendation (conditional)

1. **Primary: a GitHub App, using user access tokens.**
   - The self-hoster registers it: public, or owned by their org.
   - Permissions: Metadata, Contents, Pull requests and Email addresses, all read-only.
   - Web flow with PKCE for the server. Device flow for a CLI collector.
   - Why: it is the only option that gives read-only private-repo access across several orgs with one credential (§1, §4). **[Inferred]**
   - **Condition:** this recommendation holds only if a spike confirms that `contributionsCollection`, including private and restricted counts, returns the same data under a GitHub App user token as under a classic PAT (Open question 1).
   - **Fallback** if the spike fails: use the App for repo, commit and PR data, and accept a reduced calendar. Alternatively, offer an OAuth App with `read:user` only for the calendar, which needs no `repo` scope. Whether `read:user` is enough for private calendar counts is part of Open question 1.
2. **Secondary: a fine-grained PAT**, for single-owner users who do not want to register an app.
3. **Last resort: a classic PAT or an OAuth App with `repo`.** Show a clear "this token can write to your repos" warning (§4b).

#### Per-data-type API choice

| Data type | Primary API | Fallback | Why | Tag |
|---|---|---|---|---|
| Repo discovery + languages | GraphQL `viewer.repositories` with nested `languages`, `defaultBranchRef`, `pushedAt`, `isFork`; plus `/user/installations/*/repositories` for App scoping | REST `/user/repos` + `/languages` | One call for 100 repos, languages included | **[Inferred]** |
| Commit history + line stats + signatures | GraphQL `history(author:{id}, since, until, first: ≤100)` on the default branch | REST `/commits?author=&since=&until=`, then `/commits/{ref}` per commit | REST needs one extra call per commit for stats (§7a) | **[Inferred]** |
| Contribution calendar and totals | GraphQL `contributionsCollection(from, to)`, one query per calendar year | — (no REST equivalent was found) | Only source with profile parity (§11a) | **[Verified]** source / **[Inferred]** choice |
| PRs authored | GraphQL `viewer.pullRequests(orderBy:{field: CREATED_AT, direction: DESC})`, stopping at the year boundary | `contributionsCollection.pullRequestContributions`; REST `/search/issues` (≤ 1,000) | Avoids unbounded per-repo `/pulls` scans (§8) | **[Inferred]** |
| Reviews given | `contributionsCollection.pullRequestReviewContributions`, then optional `PullRequest.reviews(author:)` per PR | REST `/pulls/{n}/reviews` | The contributions list gives only the latest review per PR (§9) | **[Inferred]** |
| Reviews received | Nested `reviews(first: N)` on authored PRs | REST `/pulls/{n}/reviews` | Same query as PRs authored | **[Inferred]** |
| Incremental sync | Re-run with `since` = last sync. ETag / 304 on REST list endpoints. | Events API as a "something changed" hint only | Events API covers only 30 days (§11b) | **[Inferred]** |
| Avoid | `/stats/*` (202 retries, merge commits excluded, 10k cap), Events API for history, commit search as a primary source | — | §14 | **[Verified]** caveats |

**Branch coverage**

- Default: default branch only, which matches the profile graph.
- Optional "all branches" mode: `refs(refPrefix:"refs/heads/")` per repo, `history` per branch, dedupe by `oid`.
- This multiplies the history cost by the number of active branches. **[Inferred]**

#### Cost estimate: a user with 200 repos and 5,000 commits a year (all **[Inferred]**; arithmetic shown)

**Assumptions**

- 200 accessible repos, of which all 200 are scanned. This is the worst case; pruning by `pushedAt < year start` would reduce it.
- 5,000 authored commits on default branches.
- About 300 PRs authored and about 500 PRs reviewed. These numbers are illustrative.
- Default branch only.
- GraphQL point formula from [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api): the sum of connection requests ÷ 100, rounded, with a minimum of 1.
- The REST and GraphQL primary budgets are **separate**: 5,000 req/h and 5,000 points/h ([gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)).

**GraphQL plan (points against the 5,000 points/h GraphQL budget)**

| Step | Calls | Points per call (formula) | Total points |
|---|---|---|---|
| Repo list with nested `languages(first:10)` | 200 / 100 = 2 | (1 + 100) / 100 ≈ 1 | ~2 |
| Calendar + totals, 1 year | 1 | 1 (min) | ~1–2 |
| Commit history, unbatched, no nested connections | First pages: 200 (1 per repo). Extra pages: ≤ 5,000 / 100 = 50. Total ≤ 250 | 1 (min) | ≤ ~250 |
| …same, with `authors(first:5)` nested for co-authors | ≤ 250 | (1 + 100) / 100 ≈ 1 | ≤ ~250 (the formula rounds 1.01 to 1) |
| …batched 5 repos per query via aliases | ~40 first-page calls + ≤ 50 continuation pages | ≈ 1–5 | ~90–250 |
| PRs authored with nested `reviews(first:20)` | 300 / 100 = 3–4 | ≈ 1 | ~4 |
| Review contributions | 500 / 100 = 5 | ≈ 1 | ~5 |
| Optional: all reviews per reviewed PR | ≤ 500 (or ~50 if 10 are aliased per call) | 1 | ≤ ~500 |
| **Total** | **~300–800 calls** | | **≈ 300–800 points (6–16 % of 5,000/h)** |

**REST-only plan (requests against the 5,000 req/h REST budget)**

| Step | Requests |
|---|---|
| `/user/repos` | 2 |
| `/languages` per repo | 200 |
| `/commits?author&since&until` per repo, plus extra pages | ≤ 250 |
| `/commits/{ref}` per commit, for line stats | **5,000** |
| PRs: `/search/issues`, then `/pulls/{n}` per PR | ~3 + 300 |
| Reviews: `/pulls/{n}/reviews` per reviewed PR | ~500 |
| **Total** | **≈ 6,250 requests: more than 1 h of the 5,000 req/h user budget** |

**Binding constraints in practice** (not the hourly budget, for the GraphQL plan):

1. **The 10 s GraphQL timeout.** `history(first:100)` with `additions`, `deletions` and `changedFilesIfAvailable` on large repos, multiplied by aliasing, risks timeouts. Timeouts also deduct extra points ([gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)). Start with `first: 50` and 1–5 repos per query, and shrink adaptively on timeout or partial-result errors.
2. **The secondary CPU limit:** ≤ 60 s of GraphQL CPU per 60 s of real time ([rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). Serialize heavy history queries; keep concurrency at 2–4, well below the cap of 100.
3. **The 2,000 points/min GraphQL secondary limit.** At 1 point per query this is not binding for ~800 queries spread over a few minutes ([gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)).
4. **Shared user budget.** A user's other tools (CI scripts, `gh` CLI) draw from the same 5,000/h ([rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). Read `rateLimit` and `x-ratelimit-*`, and pause below a threshold.

---

### Capability table (github.com)

Legend:
- **Native:** a direct field or endpoint.
- **Calculated:** derived client-side from native data.
- **Unavailable:** no documented way.

| Capability | Status | Endpoint(s) / derivation | Tag |
|---|---|---|---|
| List all accessible repos (owner, collaborator, org) | Native | `GET /user/repos`; GraphQL `viewer.repositories`; App: `GET /user/installations/{id}/repositories` | **[Verified]** |
| Repo language breakdown (bytes) | Native | `GET /repos/{o}/{r}/languages`; `Repository.languages` | **[Verified]** |
| User's personal language mix | Calculated | Repo bytes weighted by the user's commit or line share, or file extensions from `GET /commits/{ref}` `files[]` | **[Inferred]** |
| User's commits in a date range, per repo | Native | `GET /repos/{o}/{r}/commits?author=&since=&until=`; `history(author:, since:, until:)` | **[Verified]** |
| Lines added / deleted per commit | Native | `Commit.additions/deletions` (GraphQL); `GET /commits/{ref}` `stats` | **[Verified]** |
| Yearly lines added / deleted | Calculated | Sum of the above | **[Inferred]** |
| Files changed per commit | Native | `changedFilesIfAvailable`; REST `files[]` | **[Verified]** |
| Commit time-of-day / weekday heatmap | Calculated | `authoredDate` / `commit.author.date` | **[Inferred]** |
| Merge commits | Calculated | `parents` count > 1 | **[Inferred]** |
| Co-authored commits | Calculated | `Commit.authors` (includes co-authors) | **[Inferred]** |
| Signed / verified commit ratio | Calculated | `Commit.signature.isValid/state`; REST `verification.verified/reason` | **[Verified]** fields |
| Commits on all branches | Calculated | `refs(refPrefix:"refs/heads/")` + `history` per branch + dedupe by `oid` | **[Inferred]** |
| Contribution calendar (daily counts, levels) | Native | `contributionsCollection.contributionCalendar` | **[Verified]** |
| Total contributions / commit contributions / PR contributions / review contributions per year | Native | `contributionCalendar.totalContributions`, `totalCommitContributions`, `totalPullRequestContributions`, `totalPullRequestReviewContributions` | **[Verified]** |
| Private contribution count (when the viewer cannot see the repo) | Native (conditional) | `restrictedContributionsCount`: non-zero only if the user shares private counts | **[Verified]** |
| Contribution years | Native | `contributionsCollection.contributionYears` | **[Verified]** |
| Longest / current streak | Calculated | From `contributionDays` | **[Inferred]** |
| Top repos by commits | Native (bounded) / Calculated | `commitContributionsByRepository(maxRepositories: 25 default)`; or a count from history | **[Verified]** / bound **[Unverified/Assumption]** |
| PRs authored (list) | Native | `User.pullRequests`; `contributionsCollection.pullRequestContributions`; `/search/issues?q=is:pr author:` | **[Verified]** |
| PR size (additions, deletions, files, commits) | Native | `PullRequest.additions/deletions/changedFiles/commits`; REST `GET /pulls/{n}` | **[Verified]** |
| PRs merged / closed / draft | Native | `merged`, `mergedAt`, `closedAt`, `state`, `isDraft` | **[Verified]** |
| Time to merge | Calculated | `mergedAt − createdAt` | **[Inferred]** |
| Reviews given (latest per PR) | Native | `pullRequestReviewContributions` | **[Verified]** |
| Reviews given (every review, by state) | Calculated | `PullRequest.reviews(author:, states:)` per PR; REST `/pulls/{n}/reviews` | **[Verified]** fields |
| Reviews received on own PRs, top reviewers | Calculated | `reviews` on authored PRs | **[Inferred]** |
| Review comments written | Calculated | `GET /pulls/{n}/comments` filtered by user; GraphQL review comments | **[Verified]** endpoint |
| Review turnaround | Calculated | Review `submittedAt` − PR `createdAt` | **[Inferred]** |
| Repo-level weekly stats (code frequency, participation, punch card) | Native (with caveats) | `/stats/*`: 202 retry, no merge commits, 10k-commit cap | **[Verified]** |
| Recent activity feed | Native (30 days / 300 events) | `GET /users/{username}/events` | **[Verified]** |
| Activity older than 30 days via events | Unavailable | — | **[Verified]** |
| Commit details in repos the user can no longer access | Unavailable | Only aggregate calendar counts may remain | **[Inferred]** |
| Force-pushed-away or deleted commits | Unavailable | Not reachable through history | **[Inferred]** |
| Per-user language by lines, without per-commit file data | Unavailable natively | Requires per-commit `files[]` (§10) | **[Inferred]** |
| Read-only private access via OAuth scope | Unavailable | `repo` is read and write; no read-only alternative is listed | **[Inferred]** |

---

## 4. Bitbucket API capability analysis

Detailed research: [research/04-bitbucket-api.md](research/04-bitbucket-api.md).

**Synthesis.**

| Finding | Tag and source |
|---|---|
| Usable auth: OAuth 2.0 (authorization code) and API tokens with granular scopes. App passwords: creation stopped 2025-09-09, removal scheduled for 2026-07-28. OAuth 1.0a and the implicit grant were removed on 2026-03-14. | **[Verified]** [REST intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222), [CHANGE-2887](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2887) |
| Since 2026-05-04, token requests must go to `https://api.bitbucket.org` with the token only in `Authorization: Bearer`. | **[Verified]** [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Cross-workspace endpoints (`GET /2.0/repositories`, `/2.0/workspaces`, …) were sunset on 2026-04-14; discovery is `GET /user/workspaces`, then `GET /repositories/{ws}` per workspace. | **[Verified]** [CHANGE-2770](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770), [CHANGE-3081](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3081) (§4.5) |
| `/commits` has no date filters, ignores BBQL `q`, pages at most 100; whether commit `date` is the author or committer date is **not found in docs** (OQ-BB1). PR lists page at most 50 and have no `merged_on`. | **[Verified]** [OpenAPI spec](https://api.bitbucket.org/swagger.json), live probes P1-P3 (§4.7, §4.8, §4.12) |
| Rate limit: 1,000 requests per rolling hour for `/2.0/repositories/*`, counted per user. | **[Verified]** [API request limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) (§4.13) |
| No language byte breakdown, no contribution calendar, no user event feed; line stats need one diffstat request per commit. | **[Verified]** [OpenAPI spec](https://api.bitbucket.org/swagger.json) (§4.10, §4.11) |

The research file's §1-§16 and strategy follow, renumbered as §4.1-§4.16.

### Scope and method (from file 04)

> Research date: 2026-12-05. Scope: Bitbucket Cloud REST API 2.0 (`https://api.bitbucket.org/2.0`). Bitbucket Data Center is only noted in section 16.
>

>
> **Primary sources read**
> - The REST intro: <https://developer.atlassian.com/cloud/bitbucket/rest/intro/>.
> - The official OpenAPI spec: <https://api.bitbucket.org/swagger.json>, also at <https://dac-static.atlassian.com/cloud/bitbucket/swagger.v3.json>.
> - The Bitbucket changelog: <https://developer.atlassian.com/cloud/bitbucket/changelog/>. All entries (the author counted 160; the fact-check fetch returned `totalCount` 158 for the default type filter (corrected in fact-check)) were read as raw JSON from the changelog service the page uses. Changelog citations below use the form `…/changelog/#CHANGE-nnnn`.
> - The Atlassian support pages linked inline.
>
> Live probes (anonymous, reproducible, 2026-12-05):
> - [P1 commits q ignored](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?q=date%3C2000-01-01&pagelen=10)
> - [P2 commits pagelen=200 rejected](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=200)
> - [P3 PR pagelen=51 rejected](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?pagelen=51)
> - [P4 merged PR list with participants](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)
> - [P5 PR 5157 activity](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)
> - [P6 merge commit of PR 5157](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commit/470864645f82)
> - [P7 single-commit diffstat](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100)
> - [P8 PR 5695](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5695)
>
> In the tables, "observed live (Pn)" refers to these.
>
> "Not present in the OpenAPI spec" means the path, parameter or field does not exist in the spec as downloaded on 2026-12-05.

### 4.1 Authentication options (overview)

| Method | Identity | Status (as of 2026-12-05) | Suitable for Wrapped? | Source |
|---|---|---|---|---|
| **OAuth 2.0** (OAuth consumer, authorization-code grant) | The end user | Supported. The intro recommends OAuth for integrations and apps | **Yes**: the primary option for multi-user or hosted instances | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| **API token** (Atlassian account, granular scopes) | The end user | Supported. Basic auth (email + token); Bearer also accepted since 2026-08-18. A token can be further scoped to a single workspace, and "can't be used to manage workspace actions"; org admins cannot block Bitbucket API-token creation for managed users (corrected in fact-check) | **Yes**: the simplest option for a single-user self-host | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3387](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387), [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/) |
| **App password** | The end user | Deprecated. Creation stopped 2025-09-09, and full deprecation was scheduled for 2026-07-28 | **No** | [Verified] [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222), [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation) |
| **Repository / project / workspace access token** | A synthetic bot "user" tied to the resource | Supported. Project and workspace tokens need the Premium plan | **No** for per-user stats: the token has no person identity. Possible as an org-level add-on | [Verified] [access tokens](https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/), [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| OAuth 1.0a / implicit grant | n/a | **Removed**: deprecated 2026-02-27, brownouts from 2026-02-28, removed 2026-03-14 | No | [Verified] [CHANGE-2887](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2887), [CHANGE-3079](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3079) |
| Forge app (`asUser` / `asApp`) | App or user | Supported, but runs on Atlassian's Forge platform rather than self-hosted | No: this conflicts with self-hosting | [Inferred] from the brief, plus the [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) scope section |
| Anonymous | none | Public repositories only, 60 requests/h per IP | Only for public-only demos | [Verified] [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) |

Since 2026-05-04, every request authenticated with an OAuth token must (CHANGE-3052 words the host rule more broadly: "All token based authenticated requests must be directed to https://api.bitbucket.org", so send API-token requests there too) (corrected in fact-check):

- go to `https://api.bitbucket.org`;
- carry the token **only** in `Authorization: Bearer …`.

Tokens in the query string or POST body are rejected. [Verified] [intro "Making requests"](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052)

---

### 4.2 OAuth 2.0

| Aspect | Detail | Tag / source |
|---|---|---|
| Authorize URL | `https://bitbucket.org/site/oauth2/authorize?client_id={key}&response_type=code` | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Token URL | `https://bitbucket.org/site/oauth2/access_token` (POST, client id/secret via Basic auth). Token minting stays on bitbucket.org | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Grants | `authorization_code`, `client_credentials`, and the Bitbucket JWT grant (`urn:bitbucket:oauth2:jwt`). Implicit grant and resource-owner password are no longer supported | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| PKCE | Not mentioned in the intro or the OAuth support page | **not found in docs**; open question |
| Access-token lifetime | Intro: "Our access tokens expire in **one hour**". The support page still says "**two hours**" and still documents the implicit grant, so it is stale. Use `expires_in` from the token response | [Verified] conflict: [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) vs [support](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) |
| Refresh tokens | Returned by the `authorization_code` and `refresh_token` grants. **They rotate**: each use returns a new refresh token, and the old one stops working shortly after. A refresh token unused for **3 months** expires, and the user must re-authorize | [Verified] [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052), [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| `client_credentials` | Since 2026-05-04 it issues no refresh token and authenticates as an `app_user`. A consumer in a personal workspace can only reach that workspace's data. Not useful for per-user data | [Verified] [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Token response | The key is `scope`, not the older `scopes` | [Verified] [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Scopes | Set **on the consumer** (checkboxes), not per authorization request. The support page says the `scope` request parameter is not supported | [Verified] [support](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) |
| Consumer creation | *Workspace settings → Apps and features → OAuth consumers → Add consumer*. Fields: name, description, **callback URL** (required for OAuth 2.0), URL, permissions. Needs workspace admin rights | [Verified] [support: integrate another application](https://support.atlassian.com/bitbucket-cloud/docs/integrate-another-application-through-oauth/) |
| Private consumer flag | Community sources say it is only needed for `client_credentials` | [Unverified/Assumption] |
| Self-hosting implication | Each self-hosted instance has its own callback URL and must keep the secret confidential, so **each self-hoster should register their own consumer**. A shared "public" consumer is not viable | [Inferred] from the callback-URL and secret model above |
| Cross-workspace use | Whether users from other workspaces can authorize a consumer owned by one workspace, and whether workspace admins can block OAuth apps | **not found in docs**; open question |
| Git clients | Git Credential Manager versions before 3.0.0 are blocked from 2026-11-30. Not relevant to an API-only collector | [Verified] [CHANGE-3488](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3488) |

---

### 4.3 API tokens and app passwords

#### API tokens (personal, Atlassian account)
| Aspect | Detail | Tag / source |
|---|---|---|
| Auth | HTTP Basic with the **Atlassian account email** as the username and the token as the password. `Authorization: Bearer <token>` is also supported since 2026-08-18 | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3387](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387) |
| Expiry | An expiry date is required at creation, with a maximum of 1 year | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) (the [support: using API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) page does not state the 1-year maximum; citation narrowed to the intro (corrected in fact-check)) |
| Scopes | **Granular** scopes (`read:repository:bitbucket`, …), chosen at creation. They can't be viewed or changed afterwards | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Git over HTTPS | Username `x-bitbucket-api-token-auth` (or the Bitbucket username) plus the token | [Verified] [support: using API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) |
| Workspace scoping | API tokens "can be further scoped to a particular Bitbucket Cloud workspace" and "can't be used to manage workspace actions". A token scoped to one workspace will not reach the user's other workspaces, so multi-workspace discovery (section 5) silently shrinks. The UI must tell users to create an unscoped (all-workspace) token, or one token per workspace (added in fact-check) | [Verified] [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/); [Inferred] for the discovery impact |
| Org-admin control | "org admins have the ability to limit the creation of new API tokens for their managed users. However, this restriction does not extend to Bitbucket." Whether admins can revoke or shorten expiry of Bitbucket tokens is **not found in the Bitbucket docs** (added in fact-check) | [Verified] [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/); expiry/revocation controls [Unverified/Assumption] |
| UX implication | The user must paste an email and token, and rotate the token at least yearly. Suited to a single-user self-host | [Inferred] |

#### App passwords
| Date | Event | Source |
|---|---|---|
| 2025-06-09 | Deprecation announced. The blog's original "full deprecation" date was 2026-06-09; the changelog later turned that date into the start of brownouts and moved full deprecation to 2026-07-28 (added in fact-check) | [Verified] [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation), [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |
| 2025-09-09 | Creation of new app passwords disabled | [Verified] [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation) |
| 2026-06-09 | Brownouts start: the API returns 401 and Git returns 410 during brownouts | [Verified] [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |
| 2026-07-28 | "Fully deprecated" | [Verified] [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |

**[Inferred]** App passwords no longer work as of 2026-12-05. No separate "removed" changelog entry was found, so this conclusion rests on the scheduled date. **Do not implement app passwords.**

---

### 4.4 Minimal read-only scopes

Which family of scope names applies depends on the auth type:

- OAuth consumers and access tokens use **classic** scopes.
- API tokens and Forge apps use **granular** scopes. The intro says these "are different from Bitbucket OAuth 2.0 scopes".

[Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/)

The spec's `x-atlassian-oauth2-scopes` annotations list granular names per operation. That does not prove OAuth consumers accept granular names. [Inferred]

| Need | OAuth consumer (classic) | API token (granular) | Source |
|---|---|---|---|
| Current user (`/user`) | `account` | `read:user:bitbucket` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| User emails (`/user/emails`), used to match `author.raw` | `email` | `read:user:bitbucket` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Workspace list and permission (`/user/workspaces`, `/user/workspaces/{ws}/permission`) | `account` | `read:workspace:bitbucket` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Repos, commits, diffstat | `repository` | `read:repository:bitbucket` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Pull requests, activity, comments | `pullrequest` (implies `repository`) | `read:pullrequest:bitbucket`. Does **not** imply `read:repository` | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |

**Recommended minimal sets**

- **OAuth consumer:** `account`, `email`, `pullrequest`. `pullrequest` implies `repository`, but ticking `repository` explicitly is harmless. [Verified] for the implications in the [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); [Inferred] that this set is sufficient.
- **API token:** `read:user:bitbucket`, `read:workspace:bitbucket`, `read:repository:bitbucket`, `read:pullrequest:bitbucket`. Granular scopes imply nothing, so all four are needed. [Inferred] from the per-endpoint security entries in the [spec](https://api.bitbucket.org/swagger.json).

**There is no strictly read-only PR scope.** This conflicts with the brief's "read-only" principle.

- Classic `pullrequest` grants "see and list pull requests, **create and resolve tasks, comment on pull requests**".
- Classic `repository` also grants source-code read, clone, archive download, and issue-tracker/wiki participation.
- Granular `read:pullrequest:bitbucket` "Allows viewing of pull requests, **plus the ability to comment**".

[Verified] [intro scope list](https://developer.atlassian.com/cloud/bitbucket/rest/intro/)

The app must enforce read-only behaviour in code, and the UI should disclose that the token technically allows commenting. [Inferred]

---

### 4.5 Repository discovery across workspaces

**The cross-workspace endpoints have been removed.**

- Removed: `GET /2.0/repositories`, `/2.0/workspaces`, `/2.0/user/permissions/workspaces`, `/2.0/user/permissions/repositories` and `/2.0/snippets`.
- Timeline: announced in [CHANGE-2770](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770); brownouts returning 410 from 2026-03-23; final sunset 2026-04-14 ([CHANGE-3081](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3081)).
- These paths are not present in the OpenAPI spec, **except** that `/snippets` still exists in the spec as `POST /snippets` (create a snippet); only its GET (list) form is gone. [Verified] [spec](https://api.bitbucket.org/swagger.json) (corrected in fact-check)

The [rate-limit page](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) still says "/2.0/repositories/*", but that wildcard covers per-workspace paths. [Inferred]

| Step | Endpoint | Notes | Tag / source |
|---|---|---|---|
| 1 | `GET /2.0/user` | Gives `account_id` and `uuid` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| 2 | `GET /2.0/user/workspaces` | Replacement endpoint (2026-01-16). Paginated. Supports filtering on `administrator` and `slug`; `sort` "only slug is supported" | [Verified] [CHANGE-3022](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022), [spec](https://api.bitbucket.org/swagger.json) |
| 2b | `GET /2.0/user/workspaces/{workspace}/permission` | The caller's permission: `owner`, `create-project`, `collaborator` (deprecated) or `member` | [Verified] [CHANGE-3022](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022) |
| 3a | `GET /2.0/repositories/{workspace}` (no `role`) | "all repositories owned by the specified workspace" that the caller can see. Supports `q` and `sort`. The optional `role` narrows this: `member` = "explicit read access", `contributor` = explicit write, `admin` = explicit admin, `owner` = owned by the current user. **Recommendation: omit `role`**, because `role=member` may drop repos readable through implicit (project- or workspace-level) access | [Verified] [spec](https://api.bitbucket.org/swagger.json) for the wording; [Inferred] for the recommendation; whether implicit access is excluded is an open question |
| 3b (alt.) | `GET /2.0/user/workspaces/{workspace}/permissions/repositories` | Repos the caller has explicit access to, with the effective permission (`admin`, `write`, `read`). Public repos without a grant are excluded. The spec also says it "does not distinguish between explicit and implicit privileges". Supports `q` and `sort`. Classic scopes required: `account` **and** `repository`; granular: `read:repository:bitbucket` (added in fact-check) | [Verified] [spec](https://api.bitbucket.org/swagger.json), [CHANGE-3022](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022) |

Repositories the user contributed to in **workspaces they are not a member of** cannot be discovered. A typical case is a public open-source repo in a foreign workspace. There is no "user contributions" search. [Inferred] from the absence of any such endpoint in the [spec](https://api.bitbucket.org/swagger.json). An optional user-supplied list of extra `workspace/repo` slugs could cover this. [Inferred]

**Repository fields available** (`repository` schema): `uuid`, `full_name`, `name`, `description`, `is_private`, `created_on`, `updated_on`, `size`, `language`, `mainbranch`, `project`, `owner`, `parent` (present when the repo is a fork), `fork_policy`, `has_issues`, `has_wiki`, `enforced_signed_commits`, `links`. [Verified] [spec](https://api.bitbucket.org/swagger.json)

There is **no `archived` flag** in the schema. Not present in the OpenAPI spec; open question.

---

### 4.6 Private repositories

| Aspect | Detail | Tag / source |
|---|---|---|
| Visibility flag | `repository.is_private` (boolean) | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Access | Any of the scopes in section 4 reach private repos the user can read. The classic `repository` scope makes no public/private distinction | [Verified] [intro scope descriptions](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Privacy mode for Wrapped | The app can aggregate private-repo stats and drop repo names by filtering on `is_private` before rendering | [Inferred] |
| Workspace privacy | The `workspace` schema has `is_private` and `is_personal` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |

---

### 4.7 Commit history

| Aspect | Detail | Tag / source |
|---|---|---|
| Endpoint | `GET /2.0/repositories/{ws}/{repo}/commits` (all refs, like `git log --all`) or `/commits/{revision}`. A `POST` variant takes the same parameters as a form body, for long include/exclude lists | [Verified] [spec](https://api.bitbucket.org/swagger.json), [api-group-commits](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/) |
| Filters | `include` and `exclude` (repeatable refs or commits) and `path`. **No `since`/`until`/date parameters.** Not present in the OpenAPI spec | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| BBQL `q` | **Silently ignored** on `/commits`: `q=date<2000-01-01` still returned the newest commits, and `q=nonsense_field=1` raised no error | [Verified] observed live ([P1](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?q=date%3C2000-01-01&pagelen=10)) |
| Ordering | The spec says both "returned in reverse chronological order, similar to the output of `git log`" and "topological order (newest commit first)". That ordering is **not strictly by date** is a conclusion from "topological" and `git log` semantics, not a documented guarantee | [Verified] [spec](https://api.bitbucket.org/swagger.json) for the wording; [Inferred] for "not strictly by date" (corrected in fact-check) |
| Pagination | Iterator-based: `next` holds an opaque `ctx` hash, and `size`/`page` are not returned. Default `pagelen` is **30**, `pagelen=100` is accepted, `pagelen=200` returns "Invalid pagelen" | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); defaults observed live ([P2](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=200)) |
| Commit fields | `hash`, `date`, `author{raw, user}`, `message`, `summary`, `parents[]`, `repository`, `links`. A single commit (`/commit/{sha}`) also has `participants`. The spec defines `committer`, but **it was absent** from live responses | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P2](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=100), [P6](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commit/470864645f82)) |
| `date` semantics | The spec does not say whether `date` is the author date or the committer date | **not found in docs**; open question |
| Author mapping | `author.raw` is `"Name <email>"`. `author.user` is present only when the email or alias maps to a Bitbucket account ("may be the only value available if the author does not match a user"). Repo admins can map aliases | [Verified] [spec](https://api.bitbucket.org/swagger.json), [support: username aliases](https://support.atlassian.com/bitbucket-cloud/docs/map-existing-commits-to-username-aliases/) |
| User identity | Use `author.user.account_id` or `uuid`, or match `author.raw`'s email against `GET /2.0/user/emails` | [Inferred] |
| Merge commits | `parents.length > 1` | [Inferred] |
| Additions/deletions | **Not on the commit object.** They need diffstat (section 15 and the strategy section) | [Verified] by absence from the commit schema in the [spec](https://api.bitbucket.org/swagger.json) |

---

### 4.8 Pull requests

| Aspect | Detail | Tag / source |
|---|---|---|
| List per repo | `GET /2.0/repositories/{ws}/{repo}/pullrequests`. The default is **OPEN only**. `state` is repeatable: `OPEN`, `MERGED`, `DECLINED`, `SUPERSEDED`. Supports BBQL `q` (for example `author.uuid="{…}" AND updated_on >= 2026-01-01T00:00:00Z`) and `sort=-updated_on` | [Verified] [spec](https://api.bitbucket.org/swagger.json), [filtering docs](https://developer.atlassian.com/cloud/bitbucket/rest/intro/#filtering) |
| List per user in a workspace | `GET /2.0/workspaces/{ws}/pullrequests/{selected_user}`. `selected_user` is a username, `{uuid}` or account ID. Repeatable `state`. This replaced the removed cross-workspace `/pullrequests/{user}` (removed 2025-02-20) | [Verified] [CHANGE-1913](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1913), [CHANGE-2368](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2368), [spec](https://api.bitbucket.org/swagger.json) |
| Page size | Per-repo list: default 10, **max 50**; `pagelen=51` and `pagelen=100` return "Invalid pagelen". Not tested on `/workspaces/{ws}/pullrequests/{user}` | [Verified] observed live ([P3](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?pagelen=51)) for the per-repo list; [Unverified/Assumption] for the workspace endpoint |
| PR fields | (Note: `description` appears in live payloads but not in the spec's `pullrequest` schema, which has `summary` and `rendered` instead (corrected in fact-check).) `id` (per-repo), `title`, `description`, `state`, `author`, `source` and `destination` (`branch`, `commit`, `repository`), `merge_commit{hash}`, `closed_by`, `reason`, `comment_count`, `task_count`, `created_on`, `updated_on`, `draft`, `queued`, `close_source_branch`, `reviewers`, `participants` | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P8](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5695)) |
| `participants` in lists | Collections omit `participants` and `reviewers` by default. `fields=%2Bvalues.participants` **does** add them to list responses | [Verified] [intro "partial responses"](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); observed live ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)) |
| Merge / close timestamp | **No `merged_on` or `closed_on` field.** Not present in the OpenAPI spec `pullrequest` schema, and not in the default live payload of 50 **MERGED** PRs (P4 re-checked in fact-check; P8 is an OPEN PR so it alone proved little). `fields=*` was not tried | [Verified] [spec](https://api.bitbucket.org/swagger.json), [P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants) |
| `updated_on` reliability | **Not a safe proxy for the merge date.** Live example: PR #5157 in `atlassian/atlaskit-mk-2` was merged 2019-03-21, but its `updated_on` is 2026-03-11 | [Verified] observed live ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants), [P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)) |
| Drafts | `draft` boolean (added 2025-03-31). Drafts have `state=OPEN` | [Verified] [CHANGE-2441](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2441) |
| Sub-resources | `/pullrequests/{id}/commits`, `/diffstat` (redirects to the repo diffstat), `/comments` (q/sort), `/activity`, `/tasks`, and repo-wide `/pullrequests/activity`. Also `/commit/{sha}/pullrequests` (commit → PRs), but the spec says the "Pull Request Commit Links app must be installed first before using this API" (installed when someone clicks "Go to pull request" in the web UI), so it cannot be relied on (corrected in fact-check). New since 2026-11-26: `/pullrequests/{id}/mergeability/checks` (not needed for Wrapped) | [Verified] [spec](https://api.bitbucket.org/swagger.json), [CHANGE-3622](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3622) |
| ID widths | PR comment and task IDs became int64 on 2025-08-18 | [Verified] [CHANGE-2705](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2705) |

---

### 4.9 Reviews

Bitbucket has no "review" object. Review signals come from participants and the activity log.

| Signal | Endpoint / field | Detail | Tag / source |
|---|---|---|---|
| Reviewer list and current verdict | PR `participants[]`: `user`, `role` (`PARTICIPANT` or `REVIEWER`), `approved` (bool), `state` (`approved`, `changes_requested` or null), `participated_on` | For approvers, `participated_on` is the approval time. Otherwise it is the time of the last comment, or null | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Approval events with time | `GET …/pullrequests/{id}/activity`. Entries hold `approval{date, user}`, `comment{…}`, `update{state, date, author, …}`, or a request-changes entry (key name not documented) | Gives the review history, not just the final state. The spec text says the endpoint "returns reviewer comments, updates, approvals and request changes", but documents no example or key name for request-changes entries. The `changes_requested{date,user}` shape is an assumption | [Verified] [spec](https://api.bitbucket.org/swagger.json) for comments/updates/approvals; `approval.date` observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)); [Unverified/Assumption] for the request-changes key |
| Comments written by the user | `GET …/pullrequests/{id}/comments` (global, inline and replies; oldest first; `q`/`sort`) | Possible filter: `q=user.uuid="{…}"` | [Verified] [spec](https://api.bitbucket.org/swagger.json); [Unverified/Assumption] that this BBQL field works |
| Cross-PR review discovery | No endpoint lists "PRs I reviewed" across a workspace. Workaround: iterate repo PRs with `fields=%2Bvalues.participants` and filter locally. Whether BBQL accepts `reviewers.uuid=` is unverified | [Inferred]; [Unverified/Assumption] for the BBQL field |

The activity log has a **repo-wide** form: `GET /2.0/repositories/{ws}/{repo}/pullrequests/activity`. It can replace per-PR calls. [Verified] [spec](https://api.bitbucket.org/swagger.json)

---

### 4.10 Language

| Aspect | Detail | Tag / source |
|---|---|---|
| Field | A single `repository.language` string, with no description in the spec | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Source of the value | Community sources say it is chosen by the owner in *Repository settings → Repository details → Advanced* and is **not auto-detected**. Often empty | [Unverified/Assumption] |
| Byte breakdown (GitHub `/languages` style) | **None.** Not present in the OpenAPI spec | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Wrapped implication | Use `repository.language` as a weak hint. Alternatively, derive language from the file extensions in diffstat `new.path`, which costs one request per commit and needs no file content | [Inferred] |

---

### 4.11 Contribution and activity data

| Need | Bitbucket support | Tag / source |
|---|---|---|
| Contribution calendar or heatmap | **No endpoint.** Not present in the OpenAPI spec. Compute it from commit `date` values | [Verified] (absence); [Inferred] (calculation) |
| User activity or event feed | **No user-level event feed.** Only per-PR and per-repo PR activity exist | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Issues | The issue-tracker APIs were **removed** on 2026-08-20 | [Verified] [CHANGE-3401](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3401) |
| Code search | The **legacy** code search API (`/repositories/{ws}/{repo}/search/code`, `/workspaces/{ws}/search/code`) became permanently unavailable on 2026-11-15. A replacement workspace code search API exists (`POST /workspaces/{workspace}/codesearch`). Not needed for Wrapped (corrected in fact-check) | [Verified] [CHANGE-3167](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3167), [CHANGE-3539](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3539), [spec](https://api.bitbucket.org/swagger.json) |
| Workspace members | `GET /2.0/workspaces/{ws}/members`. Admins and workspace tokens can filter by email | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Pipelines (optional extra) | `/repositories/{ws}/{repo}/pipelines` exists. It needs the `pipeline` / `read:pipeline:bitbucket` scope and is out of scope for the MVP | [Verified] [spec](https://api.bitbucket.org/swagger.json); [Inferred] for scope fit |

---

### 4.12 Pagination

| Aspect | Detail | Tag / source |
|---|---|---|
| Envelope | `{size?, page?, pagelen, next?, previous?, values[]}`. Only `values` and `next` are guaranteed | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| `pagelen` | "Globally, the minimum length is 10 and the maximum is 100. Some APIs may specify a different default" | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Observed limits | `/commits`: default 30, max 100. `/pullrequests`: default 10, **max 50**. `/diffstat`: 100 accepted; `pagelen=500`, `1000` and `5000` were also echoed back without error on a 5-file commit (fact-check probe; whether more than 100 rows are actually returned per page is untested). PR `/activity`: 50 accepted (51/100 untested: the fact-check probes hit the anonymous 429) | [Verified] observed live ([P2](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=200), [P3](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?pagelen=51), [P7](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100), [P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)) |
| Rule | Follow `next`; don't build page URLs. Iterator endpoints such as commits use an opaque `ctx` token | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); `ctx` observed live |
| Partial responses | `fields=-values.links,%2Bvalues.participants`, with wildcards allowed. `+` must be URL-encoded as `%2B` | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Filtering / sorting | BBQL `q` and `sort` on many collections (PRs, repos, comments, workspaces). **Not honored on `/commits`** | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); commits observed live |

---

### 4.13 Rate limits

Source: [support: API request limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/). [Verified]

| Category | Limit (rolling 1 h) |
|---|---|
| Anonymous | 60 requests/h per IP |
| Authenticated | Counted **per user ID**. [Inferred]: all tokens of one user therefore share the budget |
| `/2.0/repositories/*` (commits, diffstat, PRs, activity). Endpoints outside this prefix (`/user/*`, `/workspaces/{ws}/pullrequests/{user}`) have no documented limit (added in fact-check) | **1,000/h**. Scales up to 10,000/h only for workspace/project/repo **access tokens** and Forge `asApp`, on Standard/Premium plans with ≥100 paid seats: `1,000 + (seats − 100) × 10`, capped at 10,000 |
| Git over HTTPS/SSH | 60,000/h |
| Raw files | 5,000/h |
| Archive downloads | 1,500/h |
| Webhooks | 1,000/h |
| App properties | 2,000/h |
| Invitations | 100/min |

- Scaled rate limits became generally available on 2024-09-26. [Verified] [CHANGE-1970](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1970)
- Headers: `X-RateLimit-Limit`, `X-RateLimit-Resource`, `X-RateLimit-NearLimit` (less than 20% remaining). Per the docs they are returned only on scaled endpoints **and only "for requests made by access tokens and Forge `asApp` requests"**. An OAuth or API-token client (this app's normal case) should therefore **not expect any rate-limit headers** and must count its own requests (corrected in fact-check). [Verified] [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/), [CHANGE-1970](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1970) No rate-limit headers were seen on anonymous responses. [Verified] observed live ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants))
- Limits "are subject to change (possibly dynamically)". [Verified] [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/)
- **Observed in fact-check (anonymous only):** after the anonymous budget was exhausted, `api.bitbucket.org` returned **HTTP 429**, `content-type: text/plain`, body `Rate limit for this resource has been exceeded`, header `x-credential-type: unauthenticated_identity`, and **no `Retry-After`** and no `X-RateLimit-*` headers (2026-12-05). [Verified] observed live, anonymous. The authenticated case is still unconfirmed. (corrected in fact-check)
- **Not found in docs:**
  - the HTTP status when a limit is exceeded (429 observed for anonymous calls, see above);
  - whether `Retry-After` is sent (not sent on the anonymous 429);
  - separate limits for `/user/*` and `/workspaces/*`.
  Back off exponentially on 429 and 503 (and on NearLimit if ever present); because no `Retry-After` is sent, use a client-side budget tracker. [Inferred]
- **Implication:** with OAuth or an API token, a user has **about 1,000 repository-data requests/h**. This is the main constraint for diffstat. [Inferred]

---

### 4.14 Restrictions and gotchas

| Restriction | Detail | Tag / source |
|---|---|---|
| Removed cross-workspace APIs | See section 5. You must iterate per workspace | [Verified] [CHANGE-2770](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770) |
| GDPR identifiers | `username` was removed from user objects and URLs on 2019-04-29. Use `account_id` (primary) or `uuid`. `nickname` is not unique, and `display_name` may be empty. BBQL on usernames is deprecated | [Verified] [GDPR changes](https://developer.atlassian.com/cloud/bitbucket/bitbucket-api-changes-gdpr/), [CHANGE-442](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-442) |
| `app_user` accounts | Bots and `client_credentials` callers appear as the `app_user` type. Exclude them from human stats | [Verified] [CHANGE-699](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-699), [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Unlinked commit authors | Commits whose email isn't mapped have only `author.raw` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Token transport | Bearer header only, and only on `api.bitbucket.org` | [Verified] [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) |
| Diffstat semantics changed | Topic diff became the default on 2025-11-17, and the `merge` parameter was removed on 2026-09-04. The spec still describes `merge` | [Verified] [CHANGE-2868](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2868), [CHANGE-3407](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3407), conflict with the [spec](https://api.bitbucket.org/swagger.json) |
| No read-only PR scope | See section 4 | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Access tokens | Max 25 per resource. Project and workspace tokens need Premium. They have no person identity | [Verified] [access tokens](https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/) |
| SSH host change | Git over SSH must use `ssh.bitbucket.org` instead of `bitbucket.org` (deprecated 2026-05-12, brownouts announced 2026-10-28). Only matters for the opt-in clone path (added in fact-check) | [Verified] [CHANGE-3162](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3162), [CHANGE-3530](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3530) |
| Stale spec auth text | The spec's `basic` security definition still says "Basic Auth is available only with username and app password as credentials", which contradicts the intro (email + API token). Trust the intro (added in fact-check) | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Fast API churn | About 160 changelog entries (158 in the fact-check fetch; corrected in fact-check), several breaking changes in 2025–2026. Pin behaviour to tests and watch the changelog | [Verified] [changelog](https://developer.atlassian.com/cloud/bitbucket/changelog/); [Inferred] for the advice |

---

### 4.15 Historical data

| Aspect | Detail | Tag / source |
|---|---|---|
| Commits | The full Git history stays reachable via `/commits` as long as the refs exist. There is no time-window limit in the docs | [Inferred]; retention limits **not found in docs** |
| PRs | Old PRs are still served. A 2019 PR was retrieved live, including its 2019 activity entries | [Verified] observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)) |
| Date filtering | PRs: BBQL on `created_on` and `updated_on`. Commits: **no server-side date filter**, so walk pages until well past the range | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P1](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?q=date%3C2000-01-01&pagelen=10)) |
| Deleted branches or repos | Commits only reachable from deleted branches are presumably gone from `/commits`. Deleted repos are gone | [Unverified/Assumption] |
| Per-commit line stats | `GET /2.0/repositories/{ws}/{repo}/diffstat/{sha}` returns per-file `status` (`added`, `removed`, `modified`, `renamed`), `lines_added`, `lines_removed`, `old`, `new`. A single-commit spec diffs against the **first parent** | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P7](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100)) |

---

### 4.16 Self-hosted: Bitbucket Data Center (note only)

- Bitbucket Data Center has a **different REST API**: `/rest/api/1.0/...`, with personal access tokens and different pagination using `start`, `limit` and `isLastPage`. It is documented separately at <https://developer.atlassian.com/server/bitbucket/rest/>. [Verified] the docs URL exists; [Unverified/Assumption] for the API-shape details, which were not reviewed in this research.
- Supporting it would need a separate provider adapter (`bitbucket-datacenter`). It is out of scope here. [Inferred]

---

### Recommended Bitbucket collection strategy

#### Auth
1. **Hosted or multi-user instance:** OAuth 2.0 authorization-code flow with a consumer **registered by the self-hoster**. Configure:
   - scopes `account`, `email`, `pullrequest`;
   - refresh-token rotation, persisting the new refresh token **every time**;
   - token refresh before the `expires_in` deadline;
   - Bearer header to `api.bitbucket.org`.

   [Verified] mechanics in sections 2 and 4.
2. **Single-user self-host:** an API token with the four `read:*:bitbucket` scopes, sent as email + token (Basic) or as Bearer. Remind the user before the token's expiry (at most 1 year). [Verified] in section 3.
3. Never support app passwords or OAuth 1. Disclose that the scopes technically allow PR comments. [Verified] in sections 3 and 4.

#### Discovery
`GET /user` → `GET /user/workspaces` (all pages) → for each workspace, `GET /repositories/{ws}?fields=…&pagelen=100` (no `role`; see section 5).

Store `uuid`, `full_name`, `is_private`, `language`, `parent` and `mainbranch`. Let the user exclude workspaces or repos. If an API token was scoped to one workspace, `/user/workspaces` results outside that workspace will fail; surface this as a per-workspace partial failure, not as zero activity (added in fact-check, [Inferred]). [Verified] endpoints in section 5.

#### Commits (per repo, per year)
- Call `GET /repositories/{ws}/{repo}/commits?pagelen=100` with no refs (all branches), or `include={mainbranch}` for "shipped" work.
- **Stopping rule:** ordering is topological and there is no date filter, so do **not** stop at the first commit older than the range start. Stop only after a whole page, or N consecutive commits, all fall below `range_start − margin` (for example 30 days). [Inferred]
- Dedupe commits by `hash` across repos and forks.
- Attribute a commit to the user when `author.user.account_id == me.account_id`, or when `author.raw`'s email is in `/user/emails`. Exclude `app_user` authors and merge commits (`parents.length > 1`) from line stats. [Inferred]
- Incremental re-sync could use `exclude={last_seen_head_sha}`. Whether `exclude` accepts raw SHAs as well as ref names is unverified. Open question.

#### Per-commit additions and deletions (diffstat): cost
- **Only option:** `GET /repositories/{ws}/{repo}/diffstat/{sha}?pagelen=100`, then sum `lines_added` and `lines_removed` over all pages.
  - Binary files may report 0.
  - Merge commits diff against the first parent, which inflates their counts, so skip them.

  [Verified] endpoint and fields; [Inferred] for the merge-commit inflation.
- **Cost:** at least one request per commit, plus one per extra 100 changed files. All of it counts against the **same 1,000/h per-user** `/2.0/repositories/*` bucket used for commits and PRs. Examples:
  - 1,500 own commits a year means at least 1,500 diffstat calls, about 1.5 h of budget on its own.
  - 10,000 commits means more than 10 h.

  [Inferred] from the [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/).
- **Recommendation:** make line stats an **opt-in capability**, `lineStats: calculated, expensive`.
  - Fetch only the user's own non-merge commits in range.
  - Run as a resumable background job with checkpointing; diffstat for a SHA never changes, so cache it forever.
  - Throttle to stay under about 80% of the budget with a client-side request counter (OAuth/API-token requests get no `X-RateLimit-*` headers, see section 13), and back off on 429 (corrected in fact-check).

  [Inferred]
- **Cheaper approximation:** use `/pullrequests/{id}/diffstat` per merged PR (one request per PR rather than per commit), labelled "lines changed via PRs". [Verified] endpoint; [Inferred] for the trade-off.
- **Alternative:** clone over Git (60,000/h bucket) and run `git log --numstat`. This downloads source code, which conflicts with the brief's no-source-code default. Allow it only as an explicit opt-in. [Verified] Git limit; [Inferred] for policy fit.

#### Pull requests
1. **Authored PRs:** `GET /workspaces/{ws}/pullrequests/{account_id}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`, or per repo `GET …/pullrequests?state=…&q=author.uuid="{uuid}" AND created_on>=…&pagelen=50`. Note the **max pagelen of 50**. [Verified]
2. **Reviewed PRs:** per repo, `GET …/pullrequests?state=…&q=updated_on>={range_start}&fields=%2Bvalues.participants&pagelen=50`. Filter locally on `participants[].user.account_id == me` with `role=REVIEWER` or `approved`/`state`. [Verified] the `fields` expansion was observed live ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)); [Inferred] for the filter strategy.
   - The `updated_on` query is only a **superset pre-filter**: `updated_on` can change years after a PR closes ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)). Decide whether a review falls in range from `participants[].participated_on` or from activity `approval` dates, not from the PR matching the query. [Inferred]
3. **Review events with timestamps:** `GET …/pullrequests/{id}/activity`, or the repo-wide `GET …/pullrequests/activity`, collecting `approval.date` for the user. [Verified] [spec](https://api.bitbucket.org/swagger.json), [P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50). Request-changes entries are documented but their key name is not; parse them defensively. [Unverified/Assumption]

#### PR merge date derivation (in order of preference)
1. **Activity `update` with `state == "MERGED"`**: its `update.date`. The spec states "Updates include a state property of OPEN, MERGED, or DECLINED" (added in fact-check). Live, PR 5157 shows MERGED at 2019-03-21T22:28:28Z. [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50))
2. **The `merge_commit.hash` commit's `date`**, via `GET /commit/{hash}`. Live: 2019-03-21T22:28:23Z, five seconds before the activity entry. This may not hold for fast-forward or squash strategies. [Verified] observed ([P6](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commit/470864645f82)); [Unverified/Assumption] for other strategies
3. **`updated_on`**: last resort only. Live evidence shows it can change years after the merge. [Verified] observed ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants))

The same `update`-with-state approach yields the **declined date**. [Inferred] from the spec's OPEN/MERGED/DECLINED update states.

#### Capability table

Citations for each row are in the section given in the "See" column; live probes are P1–P8 in the header.

| Wrapped metric | Status | Endpoint(s) | Tag | See |
|---|---|---|---|---|
| User identity (`account_id`, `display_name`, avatar) | **Native** | `GET /2.0/user`, `GET /2.0/user/emails` | [Verified] | §4, §5 |
| Workspaces list | **Native** | `GET /2.0/user/workspaces` | [Verified] | §5 |
| Repositories (incl. private, fork via `parent`) | **Native** | `GET /2.0/repositories/{ws}` (no `role`; `role=member` means explicit read access only and may drop repos, see §5) (corrected in fact-check) | [Verified] | §5 |
| Archived repos | **Unavailable** | not present in the OpenAPI spec | [Verified] | §5 |
| Commits in date range | **Calculated** (no date filter; client-side filtering) | `GET /2.0/repositories/{ws}/{repo}/commits` | [Verified] | §7 |
| Commit count per day/week/month, streaks, busiest hour/weekday | **Calculated** | the same commit list (`date`) | [Inferred] | §7 |
| Contribution calendar | **Unavailable natively**, calculated from commits | none | [Verified] (absence) | §11 |
| Lines added/deleted per commit | **Calculated, expensive** (one request per commit; only for repos the token can reach, and only with `read:repository`) | `GET /2.0/repositories/{ws}/{repo}/diffstat/{sha}` | [Verified] | §15, strategy |
| Lines changed per PR | **Calculated** (one request per PR) | `GET …/pullrequests/{id}/diffstat` | [Verified] | §8 |
| Files changed and top extensions | **Calculated** (from diffstat paths, no content) | diffstat `new.path` / `old.path` | [Inferred] | §15 |
| Repo primary language | **Native but weak** (manually set, often empty) | `repository.language` | [Verified] field; [Unverified/Assumption] manual | §10 |
| Language byte breakdown | **Unavailable** | none | [Verified] (absence) | §10 |
| PRs opened / merged / declined | **Native** (state) plus **calculated** counts | `GET /2.0/workspaces/{ws}/pullrequests/{user}`, `GET …/pullrequests?state=…` | [Verified] | §8 |
| PR merge date | **Calculated** | `GET …/pullrequests/{id}/activity` (`update.state=MERGED`), fallback `merge_commit` → `/commit/{hash}` | [Verified] observed | §8, strategy |
| PR time-to-merge | **Calculated** | `created_on` plus the derived merge date | [Inferred] | §8 |
| Draft PRs | **Native** | `pullrequest.draft` | [Verified] | §8 |
| Reviews given (approve / changes requested) | **Calculated** | `participants` (via `fields=%2Bvalues.participants`), `…/activity` | [Verified] | §9 |
| Review comments written | **Calculated** | `GET …/pullrequests/{id}/comments` | [Verified] endpoint | §9 |
| Top collaborators | **Calculated** | PR `author`, `participants`, commit authors | [Inferred] | §7–§9 |
| Issues | **Unavailable** (API removed 2026-08-20) | none | [Verified] | §11 |
| User event / activity feed | **Unavailable** | none | [Verified] (absence) | §11 |
| Stars / followers | **Unavailable** (no such concept in the API) | none | [Verified] (absence in the [spec](https://api.bitbucket.org/swagger.json)) | spec |
| Pipelines / CI stats | **Native, out of MVP scope** | `GET /2.0/repositories/{ws}/{repo}/pipelines` | [Verified] endpoint | §11 |
| Data Center | **Separate adapter** | `/rest/api/1.0/…` | [Unverified/Assumption] | §16 |

#### Request budget sketch for one user and one year (1,000/h bucket)
- 5 workspaces, 40 repos, about 2,000 commits seen (100 per page), 150 authored PRs, and 300 PRs touched in range.
- Discovery: about 10 requests.
- Commits: about 20–60 requests.
- PR lists: about 20–40 requests.
- Per-PR activity for 300 PRs: about 300 requests, or less using repo-wide activity.
- Diffstat for 1,200 own commits: about 1,200 requests.
- **Total without diffstat:** about 400 requests, under 1 h. **With diffstat:** about 1,600 requests, about 2 h.

Note: [Inferred]: illustrative numbers, not measured.

---

## 5. GitLab API capability analysis (future)

Detailed research: [research/05-gitlab-api-analysis.md](research/05-gitlab-api-analysis.md). GitLab is a P7 target
(§16); this section exists to prove that the provider abstraction holds.

**Synthesis.**

| Finding | Tag and source |
|---|---|
| Languages are returned as percentages, not bytes. | **[Verified]** [projects API](https://docs.gitlab.com/api/projects/) |
| REST merge requests carry no additions/deletions, and `changes_count` is a string capped at `"1000+"`. | **[Verified]** [merge requests API](https://docs.gitlab.com/api/merge_requests/) |
| The commits list returns no `x-total`/`x-total-pages`; pagination must follow `Link` / `x-next-page`. | **[Verified]** [commits API](https://docs.gitlab.com/api/commits/) |
| Approvals with `approved_by[].approved_at` are available on Free; per-reviewer "changes requested" needs GraphQL. | **[Verified]** [approvals API](https://docs.gitlab.com/api/merge_request_approvals/), [GraphQL enums](https://docs.gitlab.com/api/graphql/reference/enums/) |
| User events are deleted after 3 years; the contribution calendar covers 12 months. | **[Verified]** [contributions calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| GitLab.com Free: 5,000 requests/h sustained and 100/min burst per user. | **[Verified]** [GitLab.com rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| Minimal read-only scope set: `read_api` plus `read_user` (for `/events`); OAuth access tokens expire after 2 h by default and refresh rotates the refresh token. | **[Verified]** [token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [events API](https://docs.gitlab.com/api/events/), [OAuth2 API](https://docs.gitlab.com/api/oauth2/) |

The research file's §0-§18 and Appendix A follow, renumbered as §5.0-§5.18 and §5.A.

### Scope and method (from file 05)

- Status: research only. This file contains no implementation code.
- Date: 2026-12-05
- Scope: GitLab.com and GitLab Self-Managed (CE/EE), REST v4 and GraphQL. A short appendix covers Gitea, Forgejo and Azure DevOps.

- Fact-check: 2026-12-05. Claims were re-checked against the GitLab doc sources on the `master` branch (rendered at docs.gitlab.com). Corrections carry "(corrected in fact-check)". The fact-check log is in [research/05-gitlab-api-analysis.md](research/05-gitlab-api-analysis.md#fact-check-log).

Primary sources (all fetched 2026-12-05):

- REST: https://docs.gitlab.com/api/
- GraphQL: https://docs.gitlab.com/api/graphql/
- OAuth: https://docs.gitlab.com/api/oauth2/
- Rate limits: https://docs.gitlab.com/user/gitlab_com/rate_limits/

### 5.0 TL;DR for the provider contract

| # | Finding | Impact on contract | Tag |
|---|---|---|---|
| 1 | `GET /projects/:id/languages` returns **percentages**, not bytes | `LanguageStat` must allow `share%` without `bytes`; aggregation across repos must be weighted by something other than bytes (e.g. repo size or commit count) or be explicitly "approximate" | [Verified] [docs](https://docs.gitlab.com/api/projects/) |
| 2 | REST MR objects have **no additions/deletions**; `changes_count` is a string capped at `"1000+"` | Line stats for MRs require GraphQL `diffStatsSummary` or summing per-commit stats | [Verified] [docs](https://docs.gitlab.com/api/merge_requests/) |
| 3 | Commits list does **not** return `x-total`/`x-total-pages` | Pagination must follow `Link rel="next"` / `x-next-page`, never total counts | [Verified] [docs](https://docs.gitlab.com/api/commits/) |
| 4 | Approvals are on **Free** (`approved_by[].approved_at`). CE returns a reduced top-level attribute set (`approved`, `approved_by`, `user_can_approve`, `user_has_approved`), but the doc's CE example response still includes `approved_by[].approved_at` (corrected in fact-check) | Review model must tolerate missing fields per edition. On CE, `approved` means "at least one approval", not "rules satisfied" | [Verified] [docs](https://docs.gitlab.com/api/merge_request_approvals/) |
| 5 | Per-reviewer state on REST is coarse: the reviewers endpoint example shows only `unreviewed` and `reviewed`, and the full REST value set is not documented. The GraphQL enum has `APPROVED`, `REQUESTED_CHANGES`, `REVIEWED`, ... REST does expose an **MR-level** signal: `detailed_merge_status` = `requested_changes` ("has reviewers who have requested changes") (corrected in fact-check) | **Per-reviewer** "changes requested" needs GraphQL. REST only says that some reviewer requested changes on the MR | [Verified] [enums](https://docs.gitlab.com/api/graphql/reference/enums/), [merge_requests](https://docs.gitlab.com/api/merge_requests/) / [Unverified/Assumption] full REST reviewer-state set |
| 6 | User activity events are deleted after **3 years**. The contribution calendar covers 12 months | Wrapped for older years must use repo history (commits/MRs), not events | [Verified] [docs](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| 7 | GitLab.com Free plan: **5,000 req/h sustained, 100 req/min burst** per user (API) | Full-year sync must be incremental, cached and budgeted per user | [Verified] [docs](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| 8 | Minimal read-only scope: `read_api`. `/events` needs `read_user` or `api` | Request `read_api read_user` | [Verified] [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [events](https://docs.gitlab.com/api/events/) |
| 9 | OAuth access tokens expire in 2 h by default (admin-configurable on Self-Managed/Dedicated since 19.1). Refresh **rotates** the refresh token | Token store must update both tokens atomically | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/), [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (corrected in fact-check) (lifetime citation) |
| 10 | Self-managed needs a configurable base URL, version detection (`/api/v4/version`, `/metadata`), and custom CA trust | Provider config gets `baseUrl`, `caBundle`, `edition` | [Verified] [metadata](https://docs.gitlab.com/api/metadata/) / [Inferred] for CA |

---

### 5.1 Authentication options

| Method | Who creates it | Where it works | Expiry | Use for ODW | Source |
|---|---|---|---|---|---|
| OAuth 2.0 (authorization code + PKCE) | App registered by user, group or instance admin | GitLab.com and Self-Managed | Access token 7,200 s. Refresh token rotates | **Primary** (hosted mode) | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) |
| OAuth 2.0 (authorization code + client secret) | same | same | same | Server-side variant | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) |
| OAuth 2.0 device authorization grant | same | Overview says "17.1 and later", but the history says it was introduced in 17.2 behind flag `oauth2_device_grant_flow` and became GA in 17.9. [Inferred] treat 17.9+ as safe. Since 19.7, apps with fine-grained permissions issue fine-grained-limited device tokens (corrected in fact-check) | same | CLI / self-host without public redirect | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/), [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| Personal access token (legacy) | User | All, **unless disabled**: GitLab.com group Owners can disable PATs for enterprise users, Self-Managed admins can disable access tokens, and fine-grained enforcement can block legacy PATs (see §3) | Default/max 365 days (400 days behind feature flag since 17.6). Expires at midnight UTC | **Primary** for self-host / CLI | [Verified] [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/), [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Fine-grained personal access token | User | All tiers and offerings; GA in 19.2 (beta in 18.10) | Same as PAT | Optional least-privilege PAT | [Verified] [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Project access token | Maintainer/Owner. Creates a bot user | Self-Managed: all tiers. GitLab.com: Premium/Ultimate only | Expiry date set at creation (expires at midnight UTC) | Not useful: a bot user's identity is not the developer's identity | [Verified] [PrAT](https://docs.gitlab.com/user/project/settings/project_access_tokens/), [auth](https://docs.gitlab.com/api/rest/authentication/) |
| Group access token | Owner | GitLab.com: Premium/Ultimate. Self-Managed: any license | Not reviewed | Not useful (bot identity) | [Verified] [GrAT](https://docs.gitlab.com/user/group/settings/group_access_tokens/) |
| Session cookie / CI job token | - | - | - | Not applicable | [Verified] [auth](https://docs.gitlab.com/api/rest/authentication/) |

How to send credentials:

- Use the `Authorization: Bearer <token>` header (OAuth or PAT) or `PRIVATE-TOKEN: <pat>`.
- Sending the OAuth token in both the header and the `access_token` parameter returns 400.
- An invalid token returns 401.
- A missing scope returns 403 `insufficient_scope`, and the `WWW-Authenticate` header lists acceptable scopes.

[Verified] [rest/authentication](https://docs.gitlab.com/api/rest/authentication/)

### 5.2 OAuth details

| Item | Value | Tag |
|---|---|---|
| Endpoints | `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`, `/oauth/userinfo`, `/oauth/token/info`, plus `/oauth/authorize_device` and `/oauth/device` for the device grant (relative to instance base URL) | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) |
| Supported grants | Authorization code (PKCE recommended for client and server apps), authorization code with client secret, device grant (GA 17.9; see §1), refresh token. Implicit and ROPC are not offered: the doc lists only these flows and notes that the OAuth 2.1 draft omits implicit and ROPC, but it does not state that GitLab rejects them (corrected in fact-check) | [Verified] flows [oauth2](https://docs.gitlab.com/api/oauth2/) / [Inferred] "not offered" |
| Access token lifetime | `expires_in: 7200` in the examples. Default "two hours (7200 seconds)". Self-Managed/Dedicated admins can change it (19.1) | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) (examples), [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (default, 19.1) (corrected in fact-check) |
| Refresh behaviour | Refreshing invalidates **both** the old access token and the old refresh token. The refresh token keeps working after the access token expires | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) |
| `redirect_uri` | On refresh, it must match the `redirect_uri` of the original authorization request. HTTP URIs are allowed for development; use HTTPS in production. An exact-match rule against the registered URI was **not found in docs** (corrected in fact-check) | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) / [Unverified/Assumption] exact-match rule |
| App ownership | User-owned, group-owned or instance-wide. The secret is shown only at creation and stored hashed | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| Fine-grained OAuth apps | Only group-owned or instance-wide apps can declare fine-grained permissions. Their tokens get only the `granular` scope, and requested scopes are ignored. Apps without them are "legacy". **Introduced in 19.6 behind flag `granular_oauth_tokens`, disabled by default; "available for testing, but not ready for production use"** (added in fact-check) | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| Expired-token abuse limits (GitLab.com) | Requests with an expired OAuth token are limited to 60/h per token and 1,200/h per IP. The "401, then 429" sequence was not found in docs and was removed (corrected in fact-check) | [Verified] [rate_limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/) (corrected in fact-check) (citation was oauth2) |
| SAML SSO groups | `root_namespace_id` parameter on authorize | [Verified] [oauth2](https://docs.gitlab.com/api/oauth2/) |
| Self-managed | Each instance needs its **own** OAuth app registration (instance-specific client ID). A GitLab.com app does not work on other instances | [Inferred]: apps live on the instance that issues them, per [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |

Implications:

- [Inferred] A hosted ODW on GitLab.com registers one user-owned (or group-owned) app with `read_api read_user`.
- [Inferred] Self-host users register their own app on their instance, or use a PAT. The provider config must accept `clientId`/`clientSecret` per instance.
- [Inferred] Because of refresh-token rotation, a concurrent refresh by two workers can invalidate one of them. Guard the refresh with a per-account lock.

### 5.3 Personal access tokens

| Item | Value | Tag |
|---|---|---|
| Expiry | Required by default. Default and maximum are 365 days. Admins can disable the requirement on Self-Managed. Expiry emails go out at 60, 30 and 7 days | [Verified] [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| Disabling PATs (added in fact-check) | GitLab.com: group Owners (Premium/Ultimate) can "Disable personal access tokens for enterprise users" (GA 17.3), which disables existing PATs. Self-Managed: admins (Premium/Ultimate) can disable access tokens (17.3) | [Verified] [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| Fine-grained enforcement (added in fact-check) | Top-level group Owners can block **legacy** PATs from the group's resources after a set date. Self-Managed admins can enforce fine-grained tokens instance-wide, which blocks creating or rotating legacy PATs (existing ones work until they expire). Not applied to service accounts or group/project tokens. Flags in 18.11; GA on Self-Managed in 19.2; group enforcement on Self-Managed/Dedicated in 19.6. Effect on OAuth tokens is **not stated** (Q17) | [Verified] [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Reach | A PAT reaches everything the user can access, filtered by its scopes | [Verified] [access_token_scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| Fine-grained PAT boundaries | Group and project, User, Global. Each request needs **both** the token permission and the owner's role permission | [Verified] [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Fine-grained permissions ODW needs | `Project: Read` (covers `GET /projects` and `/projects/:id/languages`), `Commit: Read` (`/repository/commits`), `Merge Request: Read` (MR list/single, approvals, approval_state, commits, reviewers, discussions), `Event: Read` (`/events`, `/users/:id/events`, `/projects/:id/events`), `User: Read` (`GET /user`), `Email: Read` (`GET /user/emails`), `Group: Read` (`GET /groups`). MR **notes** are listed under `Work Item: Read` | [Verified] [fine-grained REST](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/) |

### 5.4 Minimal read-only scopes (legacy scopes)

| Scope | Grants | Needed by ODW? | Tag |
|---|---|---|---|
| `read_api` | Read access to the API, including all groups and projects. "Most endpoints accept the `read_api` scope only for `GET` and `HEAD` requests", which is not a guarantee for every GET/HEAD endpoint (corrected in fact-check). "Sufficient for queries" in GraphQL | **Yes** | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (wording), [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [rest/authentication](https://docs.gitlab.com/api/rest/authentication/), [GraphQL](https://docs.gitlab.com/api/graphql/) |
| `read_user` | `GET /user` plus read-only `/users` endpoints. Personal tokens only. Docs list it as required (or `api`) for `/events` and `/users/:id/events` | **Yes** (events) | [Verified] [events](https://docs.gitlab.com/api/events/) |
| `read_repository` | Read (pull) access through Git-over-HTTP or the Repository Files API. That it does **not** cover the REST commits API is an inference; the doc does not say so explicitly (corrected in fact-check) | No | [Verified] [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) / [Inferred] commits API exclusion |
| `api` | Full read/write | **No** (avoid) | [Verified] [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| `openid profile email` | OIDC identity | Optional (login only) | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |

- [Inferred] `read_api` is a superset of read for the endpoints we need. The docs explicitly name `read_user` for events. Whether `read_api` alone satisfies `/events` is not stated, so request both scopes. (Open question Q2.)

### 5.5 Repository (project) discovery

`GET /api/v4/projects` lists projects visible to the token owner. [Verified] [projects](https://docs.gitlab.com/api/projects/)

Rows tagged [Verified] in this table cite the projects doc linked above.

| Parameter | Use | Tag |
|---|---|---|
| `membership=true` | "Limit by projects that the current user is a member of." (Whether inherited group membership counts is not stated) | [Verified] |
| `min_access_level` | 10 Guest, 15 Planner, 20 Reporter, 25 Security Manager, 30 Developer, 40 Maintainer, 50 Owner | [Verified] |
| `owned`, `starred`, `visibility`, `archived`, `active` | Filters | [Verified] |
| `last_activity_after` / `last_activity_before` | Prune projects inactive in the Wrapped year | [Verified] |
| `simple=true` | Smaller payload | [Verified] |
| `statistics=true` | Repo size and commit count (Reporter+) | [Verified] |
| `with_programming_language` | Filter by language | [Verified] |
| `pagination=keyset&order_by=id&sort=asc` | Keyset pagination. Required past 50,000 projects for offset | [Verified] [rest pagination](https://docs.gitlab.com/api/rest/) |
| `id_after` / `id_before` | Manual cursoring | [Verified] |

Other discovery endpoints:

| Endpoint | Note | Tag |
|---|---|---|
| `GET /users/:user_id/contributed_projects` | Projects the user contributed to **in the past year** only. GitLab.com limit 100/min | [Verified] [projects](https://docs.gitlab.com/api/projects/), [rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| `GET /groups` (+ `/groups/:id/projects`) | Group membership traversal. GitLab.com limits: `/groups` 50/min, `/groups/:id/projects` 600/min | [Verified] [rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| `GET /events?action=pushed` | Discovers projects the user pushed to, including ones they are no longer a member of (subject to 3-year retention) | [Inferred] from [events](https://docs.gitlab.com/api/events/) |

[Inferred] Recommended strategy:

1. `GET /projects?membership=true&last_activity_after=<year-start>&simple=true`, using keyset pagination.
2. Union step 1 with project IDs taken from the user's **push** events for the year (`/events?action=pushed`). MR events may be absent (Q1), so do not rely on them. Also add the project IDs of MRs returned by `GET /merge_requests?scope=created_by_me` (each MR carries `project_id`).

This catches contributions to projects outside the user's memberships, such as public projects contributed to through forks.

### 5.6 Private projects

- [Verified] Private projects appear in `/projects` when the token owner can access them. `read_api` grants "read access to the API, including all groups and projects".
  - Sources: [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (quoted wording) (corrected in fact-check), [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [projects](https://docs.gitlab.com/api/projects/)
- [Verified] Fine-grained tokens can be scoped to a group or project boundary, so users can exclude private areas.
  - Source: [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/)
- [Verified] Private contributions show in the contribution calendar only if the user enables "Include private contributions on my profile".
  - Source: [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/)
- [Inferred] ODW must persist a per-project `visibility` value so the share card can redact private project names. This is a product decision; see BRIEF privacy requirements.

### 5.7 Commits

Endpoint: `GET /projects/:id/repository/commits`. [Verified] [commits](https://docs.gitlab.com/api/commits/)

Rows tagged [Verified] in this table cite the commits doc linked above.

| Parameter | Behaviour | Tag |
|---|---|---|
| `ref_name` | Branch, tag or range. Defaults to the default branch | [Verified] |
| `all=true` | Every commit in the repository. `ref_name` is ignored | [Verified] |
| `since` / `until` | ISO 8601 `YYYY-MM-DDTHH:MM:SSZ` | [Verified] |
| `author` | "Search commits by commit author." The docs do not say whether it matches name, email or both, or whether matching is exact or partial | [Verified] (existence) / [Unverified] (matching semantics), Q3 |
| `with_stats=true` | Adds `stats {additions, deletions, total}` per commit | [Verified] |
| `first_parent`, `order` (`default` or `topo`), `path`, `follow` (18.10), `trailers` | Misc | [Verified] |

Response fields:

- `id`, `short_id`, `title`, `message`, `parent_ids`, `web_url`, `trailers`
- `author_name`, `author_email`, `authored_date`
- `committer_name`, `committer_email`, `committed_date`
- `created_at`, which always equals `committed_date`

[Verified] `authored_date` and `committed_date` may differ.

Other commit endpoints:

| Endpoint | Gives | Tag |
|---|---|---|
| `GET .../commits/:sha` | Single commit. `stats` defaults to true | [Verified] |
| `GET .../commits/:sha/merge_requests` | MRs that contain the commit | [Verified] |
| `GET .../commits/:sha/refs` | Branches and tags containing the commit | [Verified] |
| `GET .../commits/:sha/signature` | `signature_type` (PGP/SSH/X509) and `verification_status`. 404 if unsigned | [Verified] |
| `GET .../repository/contributors` | Per author: `name`, `email`, `commits`, `additions`, `deletions`. The doc says the **commit count** excludes merge commits; it does not say whether `additions`/`deletions` do (corrected in fact-check). No date filter. `ref` param since 17.4 | [Verified] [repositories](https://docs.gitlab.com/api/repositories/) |
| GraphQL `Repository.commits` | Arguments: `ref!`, `author` ("Name or email of the author"), `committedAfter`, `committedBefore`, `firstParent`, `order`, `path`, `query`. **Experiment since 18.4** | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| GraphQL `Commit.diffStatsSummary` | Can only be resolved for 10 commits per request | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |

Important caveats:

- [Verified] The commits list does **not** return `x-total` / `x-total-pages`.
  - Source: [commits](https://docs.gitlab.com/api/commits/)
- [Verified] A commits-API rate limit was introduced in GitLab 19.6 behind feature flag `rate_limit_project_repository_commits_api`, disabled by default.
  - Default limit: 5,000 per minute per user. A request with `with_stats` costs one unit per commit returned. A request with `all` costs 3 additional units. Admin setting: `project_repository_commits_api_limit` (0 disables). Over the limit: 429.
  - Source: [commits](https://docs.gitlab.com/api/commits/)
  - [Unverified] Whether this flag is enabled on GitLab.com (Q4).
- [Unverified] Whether `since`/`until` filter on committer date or author date is not documented (Q5).
  - [Inferred] It likely maps to `git log --since/--until`, which filters on committer date. ODW should re-filter client-side on `authored_date` and widen the server window by a margin.
- [Inferred] Attributing commits to the user:
  - Collect identities from `GET /user` (`commit_email`, `public_email`) and `GET /user/emails` (fine-grained permission `Email: Read`; legacy scope not stated, Q9). Source: [users](https://docs.gitlab.com/api/users/), [user_email_addresses](https://docs.gitlab.com/api/user_email_addresses/), [fine-grained REST](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/)
  - Match commits on `author_email` client-side.
  - The REST commit object has no GitLab user ID, so attribution is by email only.
- [Inferred] Squash and rebase merges mean the default-branch history may not contain the user's original commits. Use `all=true` to include unmerged branches, and de-duplicate by SHA.

### 5.8 Merge requests

Endpoints:

- `GET /merge_requests` (instance-wide, scoped to the user)
- `GET /groups/:id/merge_requests`
- `GET /projects/:id/merge_requests` (supports `iids[]`)

[Verified] [merge_requests](https://docs.gitlab.com/api/merge_requests/)

Rows tagged [Verified] in this table cite the merge requests doc linked above.

| Parameter | Behaviour | Tag |
|---|---|---|
| `scope` | `created_by_me` (**default** for `/merge_requests`), `assigned_to_me`, `reviews_for_me`, `all` | [Verified] |
| `state` | `opened`, `closed`, `locked`, `merged`. Defaults to all | [Verified] |
| `author_id` / `author_username` | Combine with `scope=all` or `assigned_to_me` | [Verified] |
| `reviewer_id` / `reviewer_username` | MRs where the user is a reviewer | [Verified] |
| `approved_by_ids[]` / `approved_by_usernames[]` | Filter by approver. (`approver_ids[]` is Premium+) | [Verified] |
| `created_after/before`, `updated_after/before`, `merged_after/before` | Time windows | [Verified] |
| `merge_user_id` (17.0) | Who merged | [Verified] |
| `order_by` | `created_at`, `updated_at`, `merged_at` (17.2), ... | [Verified] |
| `draft` (19.0) | Boolean filter. `wip` is deprecated in 19.0 | [Verified] |
| `view=simple`, `non_archived` | Payload and filter | [Verified] |

Response fields of interest:

- `iid`, `state`, `draft`
- `author`, `assignees`, `reviewers`, `merge_user` (`merged_by` is deprecated)
- `created_at`, `merged_at`, `closed_at`
- `user_notes_count`, `imported`, `imported_from`

[Verified] Size and line counts:

- On REST, `changes_count` is a **string**, capped at `"1000+"` and populated asynchronously. It appears on the single-MR response. The doc does not state its unit (files or lines); do not assume either (corrected in fact-check).
- REST MR objects have no additions or deletions.
- GraphQL `MergeRequest.diffStatsSummary {additions, deletions, changes, fileCount}` provides them, along with `commitCount`, `approvedBy`, `reviewers`, `mergeUser`, `mergedAt`.

Sources: [merge_requests](https://docs.gitlab.com/api/merge_requests/), [GraphQL objects](https://docs.gitlab.com/api/graphql/reference/objects/)

Deprecations that matter:

- `/merge_requests/:iid/changes` was deprecated in 15.7 and is scheduled for removal in API v5. Use `/diffs`.
- `approvals_before_merge` is deprecated (16.0). `merged_by` is deprecated (14.7) in favour of `merge_user`.
- `merge_status` is deprecated (15.6) in favour of `detailed_merge_status`, whose values include `requested_changes` and `not_approved` (added in fact-check).
- `/diffs` counts toward an MR-diff read rate limit (19.7, feature flag `merge_requests_read_diffs_rate_limit_enforce`, disabled by default).

[Verified] [merge_requests](https://docs.gitlab.com/api/merge_requests/)

[Inferred] Recommended query for "MRs I authored in year Y":
`GET /merge_requests?scope=created_by_me&created_after=Y-01-01&created_before=Y+1-01-01` (state defaults to all)
Add a second query with `merged_after/before` for MRs merged in Y that were created earlier.

### 5.9 Reviews: approvals, reviewers, discussions

| Data | Endpoint | Tier and edition | Tag |
|---|---|---|---|
| Approvals | `GET /projects/:id/merge_requests/:iid/approvals` gives `approved_by[] {user, approved_at}` | **Free**. On **CE**, only `approved`, `approved_by`, `user_can_approve`, `user_has_approved` are returned at top level, and `approved` is true only if at least one approval exists. The CE example response includes `approved_by[].approved_at` (corrected in fact-check). **EE** (including GitLab.com, and EE without a license) returns all attributes | [Verified] [mr_approvals](https://docs.gitlab.com/api/merge_request_approvals/) |
| Approval rules and state | `.../approval_state`, `.../approval_rules`, project/group approval rules | **Premium/Ultimate** | [Verified] [mr_approvals](https://docs.gitlab.com/api/merge_request_approvals/) |
| "MRs I approved" | `GET /merge_requests?scope=all&approved_by_usernames[]=<me>` | Free | [Verified] [merge_requests](https://docs.gitlab.com/api/merge_requests/) |
| Reviewers | `GET .../merge_requests/:iid/reviewers` gives `user`, `state` (example values `unreviewed`, `reviewed`; the full value set is not documented), `created_at`. MR-level `detailed_merge_status=requested_changes` signals that some reviewer requested changes (added in fact-check) | Free | [Verified] [merge_requests](https://docs.gitlab.com/api/merge_requests/) / [Unverified/Assumption] full REST state set (Q16) |
| Reviewer state (rich) | GraphQL `MergeRequestReviewState`: `APPROVED`, `REQUESTED_CHANGES`, `REVIEWED`, `REVIEW_STARTED`, `UNAPPROVED`, `UNREVIEWED` | Free | [Verified] [enums](https://docs.gitlab.com/api/graphql/reference/enums/) |
| Discussions | `GET .../merge_requests/:iid/discussions`. Note `type` is `DiscussionNote`, `DiffNote` (has `position`) or `null`. Default 20 per page | Free | [Verified] [discussions](https://docs.gitlab.com/api/discussions/) |
| Notes | `GET .../merge_requests/:iid/notes` with `activity_filter=all_notes or only_comments or only_activity`, `sort`, `order_by` | Free | [Verified] [notes](https://docs.gitlab.com/api/notes/) |
| Approval events | Contribution calendar counts "approved" MR events | Free | [Verified] [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |

Caveats:

- [Verified] `DiscussionNote` items are not returned by the Notes API and are not in the Events API. Use the Discussions API to count review comments.
  - Source: [discussions](https://docs.gitlab.com/api/discussions/)
- [Inferred] There is no endpoint for "all review comments by user X across all projects". The Discussions API is the **primary** source: fetch discussions only for MRs the user reviewed, authored or approved, and count notes authored by the user. `/events?action=commented&target_type=note` is a cheap **fallback that undercounts**, because `DiscussionNote` items are not in the Events API (see above) and events expire after 3 years.
- [Verified] On CE, nested `approved_by[].approved_at` appears in the doc's "Example response from GitLab Community Edition", so approval timestamps should be available on CE too (corrected in fact-check). Probe once against a CE instance to confirm (Q6).

### 5.10 Languages

| Endpoint | Shape | Tag |
|---|---|---|
| `GET /projects/:id/languages` | `{"Ruby": 66.69, "JavaScript": 22.98, ...}`, **percentages** | [Verified] [projects](https://docs.gitlab.com/api/projects/) |
| GraphQL `Project.languages` | `[RepositoryLanguage {name, share, color}]`. `share` is a percentage Float. `color` is useful for UI | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| `GET /projects?statistics=true` | `statistics.repository_size` (bytes). Reporter+ only | [Verified] [projects](https://docs.gitlab.com/api/projects/) |

- [Verified] GitLab exposes **no byte counts per language**.
- [Inferred] Cross-repo language totals can be approximated:
  - Approximate bytes per language as `share/100 x repository_size`. This is rough, since `repository_size` includes git history.
  - Better: weight by the user's own activity, such as commit count or additions per repo, or by file extensions in the user's commit diffs (expensive).
  - The contract should carry `{name, percent?, bytes?, color?}` plus a `source: "provider-share" | "provider-bytes" | "computed"` flag.
- [Unverified] Whether the language percentages are computed for the default branch only, and how often they refresh (Q7).

### 5.11 Contribution and activity events

| Endpoint | Key facts | Tag |
|---|---|---|
| `GET /events` (the authenticated user's events) | Filters: `action`, `target_type` (`design`, `issue`, `merge_request`, `milestone`, `note`, `project`, `snippet`, `user`, `wiki`), `before`/`after` (dates), `sort`, `page`, `per_page`. Requires `read_user` or `api` | [Verified] [events](https://docs.gitlab.com/api/events/) |
| `GET /users/:id/events` | Same, for any user (visibility rules apply). (`GET /events` also accepts `scope=all` to "include all events across a user's projects"; added in fact-check) | [Verified] [events](https://docs.gitlab.com/api/events/) |
| `GET /projects/:project_id/events` | Per-project | [Verified] [events](https://docs.gitlab.com/api/events/) |
| Push events | `push_data` object (example shows `commit_count`, `action`, `ref_type`, `commit_from`, `commit_to`, `ref`, `commit_title`). Bulk pushes above the push-event activities limit report `commit_count: 0` and null commit fields | [Verified] [events](https://docs.gitlab.com/api/events/) |
| Retention | "GitLab removes user activity events older than 3 years" | [Verified] [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| Contribution calendar (UI) | Past 12 months. Counts pushed, MR opened/merged/approved/closed, commented, and more | [Verified] [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| GraphQL `User.contributionCalendar` | `UserContributionCalendar {days[{date,count}], timezone, totalCount, utcOffset}`. Past year. Null if the profile is not readable. **Experiment since 19.5** | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| `/users/:username/calendar.json` | Web route used by the profile page. **Not documented as an API** | [Unverified] (Q8) |
| GraphQL `Group.contributions` | Contribution analytics, `from`/`to` range of at most 93 days | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| `GET /user/activities` | Self-Managed and Dedicated only. Returns last-activity dates of users with public profiles (default last 6 months, `from` parameter); admins also see private profiles. Not useful for per-user Wrapped stats (corrected in fact-check) | [Verified] [users](https://docs.gitlab.com/api/users/) |

Contradiction to resolve (Q1):

- The Events doc states that these endpoints do "not return events associated with epics or merge requests".
- It also lists `target_type=merge_request` as a valid filter.
- Treat MR events as possibly absent. Derive MR stats from the MR API instead.

### 5.12 Pagination

| Type | Details | Tag |
|---|---|---|
| Offset | `page`, `per_page` (default 20, **max 100**). Headers: `Link`, `x-next-page`, `x-page`, `x-per-page`, `x-prev-page`, `x-total`, `x-total-pages` | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Large result sets | Above 10,000 records, `x-total`, `x-total-pages` and `rel="last"` are omitted | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Commits | Never returns `x-total`/`x-total-pages` | [Verified] [commits](https://docs.gitlab.com/api/commits/) |
| Keyset | `pagination=keyset&order_by=...&sort=...`. Next page via `Link rel="next"` (and `X-NEXT-CURSOR` where applicable). Supported only for selected resources: Projects (`order_by=id`), Users, Groups (unauthenticated only), Issues, and a few others. **Commits and MRs are not listed** | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Offset ceiling | Projects: up to 50,000 via offset, then keyset is required. Users: offset deprecated, keyset enforced above 50,000. Self-Managed `offset_pagination_limit` (no explicit default in the doc; its sample limits dump shows 50,000, and 10,000 appears only in a console example, [Unverified/Assumption] default) applies only to endpoints that also support keyset (corrected in fact-check) | [Verified] [projects](https://docs.gitlab.com/api/projects/), [instance_limits](https://docs.gitlab.com/administration/instance_limits/) |
| GraphQL | Cursor connections (`first`/`after`), max page size 100 | [Verified] [graphql](https://docs.gitlab.com/api/graphql/) |

- [Inferred] The provider iterator should follow `Link rel="next"` (or `x-next-page`) generically. It should not compute pages from totals. For commits and MRs, time-window slicing (`since`/`until`, `created_after`/`created_before`) keeps result sets well under the 10,000-record threshold.

### 5.13 Rate limits

#### 5.13.1 GitLab.com

Source: https://docs.gitlab.com/user/gitlab_com/rate_limits/ (all [Verified])

Per-plan limits:

- Status: the Free per-plan limits and the unauthenticated limits are **in effect**. Premium/Ultimate per-plan limits are **planned for January 2027**.

| Plan | Sustained (per user) | Burst (per user, API) |
|---|---|---|
| Free | 5,000 / hour | 100 / minute (web: 300 / minute) |
| Premium | 15,000 / hour | 1,250 / minute |
| Ultimate | 25,000 / hour | 2,000 / minute |
| Unauthenticated | 60 / hour per IP | - |

| Endpoint-specific limit (current table) | Limit |
|---|---|
| Authenticated API traffic | 2,000 / min per user |
| All traffic from an IP | 2,000 / min |
| `GET /projects` (list) | 2,000 / 10 min |
| `GET /projects/:id` | 400 / min |
| `GET /groups` (list) | 50 / min |
| `GET /groups/:id/projects` | 600 / min |
| `GET /users/:id` | 300 / 10 min |
| `GET /users/:user_id/projects` | 300 / min |
| `GET /users/:user_id/contributed_projects` | 100 / min |
| Search API | 100 / min |

Additional rules (added in fact-check) [Verified] [rate_limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/):

- The sustained limit takes precedence over the burst limit.
- Per-plan limits count API, web and authenticated Git-over-HTTPS traffic together.
- Top-level group limits (Free: 5,000/h, 400/min burst) are documented but **not yet in effect**.
- GitLab runs "brownout" windows before enforcing new limits, so 429s may appear before the official start date.
- Unauthenticated traffic per IP is listed twice: 60/hour in the per-plan table (in effect) and 500/minute in the current endpoint table. The 60/hour limit is the stricter and governs; some unauthenticated requests (for example OAuth token and device-authorization requests) do not count toward it.

How the two tables interact [Verified]: the doc states that the endpoint limits "are in effect on GitLab.com today", for example authenticated API traffic at 2,000 requests per minute per user. "On Free and Premium, the burst limit for your plan is lower, so you reach that first." So for a Free user the **100/min API burst governs**, and the 2,000/min limit is the ceiling for Ultimate.

Headers and behaviour:

- Responses carry `RateLimit-Limit` and `RateLimit-Remaining`, except the Projects, Groups and Users APIs.
- A throttled request returns 429 with `Retry-After` and `RateLimit-ResetTime`.
- A 429 can arrive even when the headers showed remaining quota.

[Inferred] Budget implications for a Free-plan user with a full-year sync, assuming 30 active projects:

| Step | Requests |
|---|---|
| Project discovery | about 5 |
| Commits per project (12 monthly windows x 1-3 pages, `with_stats`) | about 36 x 30 = 1,080 |
| MR lists (2 queries x a few pages) | about 10 |
| Per-MR approvals and discussions (200 MRs x 2) | about 400 |
| Events (whole year at 100 per page) | about 20-50 |
| **Total** | **about 1,500 requests** |

- This fits under 5,000/h but **not** under 100/min. Expect 15+ minutes of wall time unless batched through GraphQL.
- The scheduler must throttle to the burst limit, honour `Retry-After`, and resume.

#### 5.13.2 Self-Managed

Source: https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/

- [Verified] The five user and IP rate limits listed on that page (unauthenticated API and web per IP, authenticated API and web per user, authenticated dependency proxy) are **disabled by default**. This does not mean "no limits" (corrected in fact-check):
  - **Projects and Groups API limits are on by default** (GA in 18.1, Self-Managed and Dedicated). Defaults: `GET /projects` 2,000 per 10 min authenticated (400 unauthenticated), `GET /projects/:id` 400/min, `GET /users/:user_id/projects` 300/min, `GET /users/:user_id/contributed_projects` 100/min, `GET /groups` 200/min, `GET /groups/:id` 400/min, `GET /groups/:id/projects` 600/min. Per user, or per IP when unauthenticated. **Exception:** instances upgraded to 18.0 or later have these limits set to `0` (disabled). Sources: [Projects API rate limits](https://docs.gitlab.com/rate_limits/api/projects/), [Groups API rate limits](https://docs.gitlab.com/rate_limits/api/groups/)
  - Other endpoint-specific limits (list repository commits, compare refs, MR diff read) are flag-gated and **off by default**. Source: [rate_limits](https://docs.gitlab.com/rate_limits/), [commits](https://docs.gitlab.com/api/commits/), [merge_requests](https://docs.gitlab.com/api/merge_requests/)
  - A Users API rate-limit page also exists (followers, status, SSH and GPG keys); its defaults were not reviewed. Source: [API rate limits](https://docs.gitlab.com/rate_limits/api/)
- [Verified] When enabled, the defaults are: authenticated API 7,200 requests per 3,600 s per user, and unauthenticated 3,600 per IP.
- [Verified] Headers: `RateLimit-Limit`, `-Name`, `-Observed`, `-Remaining`, `-Reset`, `-ResetTime`.
- [Inferred] Admins can set any value, so the client must be header-driven and must not hard-code GitLab.com numbers.

#### 5.13.3 GraphQL limits

[Verified] [graphql](https://docs.gitlab.com/api/graphql/)

- Max page size: 100
- Query complexity: 250 authenticated, 200 unauthenticated
- Query size: 10,000 characters
- Request timeout: 30 s
- `Commit.diffStatsSummary`: at most 10 commits per request

### 5.14 Restrictions and stability

| Item | Detail | Tag |
|---|---|---|
| REST versioning | Major version is 4. Experimental/beta fields and fields behind a disabled feature flag can be removed **without notice** | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| GraphQL deprecations | Deprecated items stay for at least six releases. **Experiments are exempt** from the deprecation process. Reverting from EE to CE causes breaking changes | [Verified] [graphql](https://docs.gitlab.com/api/graphql/) |
| Experiments ODW might touch | `Repository.commits` (18.4), `User.contributionCalendar` (19.5) | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| Tier-gated | Approval rules and `approval_state` (Premium+). `approver_ids[]` filter (Premium+). Project and group access tokens on GitLab.com (Premium+) | [Verified] (see §9, §1) |
| Role-gated | `statistics=true` needs Reporter+ | [Verified] [projects](https://docs.gitlab.com/api/projects/) |
| Visibility | GraphQL calendar returns null if the profile is not readable. Private contributions show in the calendar only if the user opts in. Whether `/users/:id/events` hides events for private profiles is not stated in the Events doc | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/), [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) / [Unverified] events |

### 5.15 Historical data availability

| Data | How far back | Tag |
|---|---|---|
| Commits | Full git history, as long as the project and branch exist and the user still has access | [Inferred] (git semantics; no documented cap) |
| Merge requests | Indefinite while the project exists | [Inferred] (no retention documented) |
| Approvals, discussions, notes | Tied to the MR | [Inferred] |
| Events | **3 years**, then deleted | [Verified] [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| Contribution calendar (UI and GraphQL) | Past 12 months | [Verified] [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/), [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| `contributed_projects` | Past year | [Verified] [projects](https://docs.gitlab.com/api/projects/) |
| Deleted or lost-access projects | Not reachable | [Inferred] |

[Inferred] Generating a Wrapped for year Y after Y+1 is fine from commits and MRs. Event-derived stats, such as comment counts and streaks from events, degrade after 3 years. Snapshot them into ODW storage when they are generated.

### 5.16 Self-Managed considerations

| Concern | Detail | Tag |
|---|---|---|
| Base URL | Every endpoint lives under `<base>/api/v4` and `<base>/api/graphql`. OAuth lives under `<base>/oauth/*`. Instances may be under a relative URL root | [Verified] [rest](https://docs.gitlab.com/api/rest/) / [Inferred] relative root |
| Version and edition detection | `GET /api/v4/version` and `GET /api/v4/metadata` return `version` (e.g. `"18.1.1-ee"`) and `enterprise` (boolean) | [Verified] [metadata](https://docs.gitlab.com/api/metadata/) |
| Version-dependent features | `draft` filter (19.0), `order_by=merged_at` (17.2), `merge_user_id` (17.0), contributors `ref` (17.4), device grant (17.2 flag, GA 17.9) (corrected in fact-check), fine-grained PATs (beta 18.10, GA 19.2), GraphQL `Repository.commits` (18.4), `contributionCalendar` (19.5), commits API rate limit (19.6) | [Verified] (respective pages above) |
| CE vs EE | Approvals return a reduced top-level attribute set on CE (nested `approved_at` still shown in the CE example) (corrected in fact-check). Approval rules are EE Premium+. GraphQL schema differs between EE and CE | [Verified] [mr_approvals](https://docs.gitlab.com/api/merge_request_approvals/), [graphql](https://docs.gitlab.com/api/graphql/) |
| Self-signed or private-CA TLS | GitLab docs say nothing about client-side trust. ODW must support a custom CA bundle per provider instance. Never offer a global "disable TLS verification" | [Inferred] (client concern; not found in GitLab API docs) |
| Token lifetime | OAuth access-token lifetime is admin-configurable (19.1). PAT expiry enforcement can be disabled. Admins can also disable access tokens or enforce fine-grained PATs instance-wide | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (corrected in fact-check), [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/), [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Rate limits | User and IP throttles are off by default and admin-tunable. Projects/Groups API limits are on by default on fresh installs (0 after upgrading to 18.0+), see §13.2. Plus `offset_pagination_limit` and flag-gated limits such as the commits rate limit (corrected in fact-check) | [Verified] [user_and_ip_rate_limits](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/), [Projects API rate limits](https://docs.gitlab.com/rate_limits/api/projects/), [instance_limits](https://docs.gitlab.com/administration/instance_limits/) |
| OAuth app | Registered per instance by the user or admin. The redirect URI registered there must point at the ODW deployment | [Verified] registration [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) / [Inferred] redirect matching (corrected in fact-check) |
| Air-gapped or private network | A hosted ODW cannot reach it. Self-hosted ODW is required | [Inferred] |

---

### 5.17 Capability table

Legend:

- **Native**: a documented endpoint or field returns the value directly.
- **Calculated**: derived by ODW from native data.
- **Unavailable**: no documented way.

Rows tagged [Verified] without a link rely on the sources cited in the matching section (§1-§16).

| Wrapped metric | Status | How | Cost | Tag |
|---|---|---|---|---|
| User identity (id, username, avatar, emails) | Native | `GET /user`, `GET /user/emails` | 2 req | [Verified] |
| Repos contributed to | Calculated | `/projects?membership=true&last_activity_after` plus push events plus `project_id` of authored MRs (MR events may be absent, Q1) | Low | [Inferred] |
| Private repos included | Native (by permission) | Token reach | - | [Verified] |
| Commit count per year | Calculated | Commits API per project, `since`/`until` (+ `all=true`), filter by `author_email` | Medium-high | [Verified] API / [Inferred] attribution |
| Commit timestamps (hour/weekday heatmap, streaks) | Calculated | `authored_date` from commits | included | [Verified] |
| Lines added/deleted (commits) | Native per commit | `with_stats=true` | Medium (subject to the 19.6 limit) | [Verified] |
| Lines added/deleted per repo (all time, all authors) | Native | `/repository/contributors` (no date filter; commit count excludes merges) | Low but not year-scoped | [Verified] |
| MRs opened / merged / closed | Native | `/merge_requests?scope=created_by_me&created_after&...` | Low | [Verified] |
| MR time-to-merge | Calculated | `merged_at - created_at` | included | [Verified] fields |
| MR lines changed | Native (GraphQL) / Unavailable (REST; `changes_count` unit undocumented) | GraphQL `diffStatsSummary` | Low with GraphQL | [Verified] |
| Draft MRs | Native | `draft` field and filter (19.0) | - | [Verified] |
| MRs where review was **requested** | Native | `scope=reviews_for_me` / `reviewer_username` (assignment, not proof of review) | Low | [Verified] |
| MRs actually reviewed | Calculated | Reviewer `state` = `reviewed` (REST; full value set undocumented, Q16) or `APPROVED`/`REQUESTED_CHANGES`/`REVIEWED` (GraphQL), plus approvals and authored discussion notes | Medium | [Inferred] |
| MRs approved by user | Native | `approved_by_usernames[]` | Low | [Verified] |
| Approval timestamp | Native (EE/.com; CE per doc example) | `approved_by[].approved_at` | per MR | [Verified] (corrected in fact-check) / Q6 probe |
| "Changes requested" reviews | Native per reviewer (GraphQL). REST gives only the MR-level `detailed_merge_status=requested_changes` | `MergeRequestReviewState.REQUESTED_CHANGES` | Low | [Verified] (corrected in fact-check) |
| Review comments count | Calculated | Events (`commented`) or per-MR discussions | Medium-high | [Inferred] |
| Languages (per repo) | Native as **percentage** | `/projects/:id/languages` | 1 req/repo | [Verified] |
| Language bytes | **Unavailable** | - | - | [Verified] (shape) |
| Languages (user-weighted, cross-repo) | Calculated | share x weight (commits/additions) | - | [Inferred] |
| Contribution calendar (daily counts) | Native (experimental GraphQL, past year) / Calculated from events | `User.contributionCalendar` or `/events` | Low | [Verified] |
| Activity older than 3 years (events) | **Unavailable** | Deleted | - | [Verified] |
| Signed-commit ratio | Native per commit | `/commits/:sha/signature` (1 req per commit) | High | [Verified] |
| Issues opened/closed | Native | Issues API / events (not researched in depth) | Low | [Inferred] |
| Stars/forks received (current totals, not per year) | Native | `star_count` ("Number of stars the project has received"), `forks_count` on project | - | [Verified] [projects](https://docs.gitlab.com/api/projects/) |
| Pipelines/CI stats | Out of scope here | - | - | - |

### 5.18 What the provider contract must accommodate (GitLab-driven)

1. **Language shape**: `LanguageStat {name, percent?: number, bytes?: number, color?: string}` with a `basis` flag. GitLab gives `percent` and `color`. Gitea, Forgejo and GitHub give `bytes`. Aggregation must be basis-aware. [Verified] shapes; [Inferred] design.
2. **Capability flags per provider instance**, resolved at connect time from `/metadata` plus tier probing, for example:
   - `hasMrLineStats` (GraphQL required)
   - `hasReviewStateRich` (GraphQL; REST has only MR-level `requested_changes`)
   - `hasApprovalTimestamps` (expected on CE and EE per docs; keep the flag as a probe result) (corrected in fact-check)
   - `legacyPatAllowed` (fine-grained enforcement or PAT disabling can block legacy PATs; added in fact-check)
   - `hasApprovalRules` (Premium)
   - `hasContributionCalendar` (19.5+, experiment)
   - `supportsDraftFilter` (19.0+)

   The UI hides metrics whose flag is false. [Inferred]
3. **Identity matching by email set**: REST commits carry no user ID. The contract needs `identities: {emails[], usernames[]}` and a `CommitAuthorMatch` strategy. [Inferred]
4. **Dual date fields**: `authoredAt` and `committedAt`, with year bucketing on `authoredAt` and a widened server window. [Verified]/[Inferred]
5. **Pagination abstraction** must be link-driven and must not need totals. It must support offset, keyset and GraphQL cursors. [Verified]
6. **Rate-limit abstraction**: header-driven (`RateLimit-*`, `Retry-After`), with per-endpoint buckets (e.g. `/projects` 2,000/10 min, `contributed_projects` 100/min). Defaults per deployment (GitLab.com Free/Premium/Ultimate vs Self-Managed). Resumable job checkpoints. [Verified]/[Inferred]
7. **Auth abstraction**:
   - OAuth (PKCE plus optional secret, rotating refresh token, configurable expiry) and PAT (fixed expiry date).
   - Per-instance `clientId`, `clientSecret` and `baseUrl`.
   - Store `scopes` and `expiresAt`, and warn before PAT expiry.

   [Verified]/[Inferred]
8. **Edition-tolerant review model**: `Review {reviewer, state?: approved or changes_requested or commented or reviewed, submittedAt?}` with all fields optional except `reviewer`. [Inferred]
9. **Retention-aware snapshotting**: persist computed yearly aggregates, because events vanish after 3 years and the calendar covers 12 months. [Verified]/[Inferred]
10. **TLS config**: `caBundle` per instance. [Inferred]
11. **Stability tier marker** on each data source (`stable` or `experiment`), so experimental GraphQL fields can be feature-flagged. [Verified] (experiments are exempt from deprecation)

---

#### 5.A Gitea, Forgejo and Azure DevOps (05 Appendix A, quick comparison)

| Capability | Gitea (swagger 29.0.0+dev) | Forgejo (swagger 18.0.0-dev) | Azure DevOps Services (REST 7.1) |
|---|---|---|---|
| Auth | OAuth2 authorization code (+PKCE, OIDC) at `/login/oauth/authorize` and `/login/oauth/access_token`. Granular scopes such as `read:repository`, `read:user`, `read:organization`; requesting `openid/email/profile/groups` grants full access by default. Also access tokens (header/query), Basic auth. [Verified] [gitea oauth2](https://docs.gitea.com/development/oauth2-provider), [swagger](https://gitea.com/swagger.v1.json) | Access tokens with scopes `read:repository`, `read:user`, `read:organization`, and others. "A scope is required even for public repositories". Swagger security definitions: `AuthorizationHeaderToken`, `BasicAuth`, Sudo and TOTP headers. Swagger exposes `/user/applications/oauth2` (OAuth app management), which suggests an OAuth2 provider; its flows were not verified. [Verified] [token-scope](https://forgejo.org/docs/latest/user/token-scope/), [swagger](https://code.forgejo.org/swagger.v1.json) / [Inferred] OAuth2 | **Microsoft Entra ID OAuth** (recommended). Azure DevOps OAuth is deprecated: no new registrations since April 2025, full deprecation in 2026. OAuth is Services-only (Server uses PAT/Windows auth). Scope for code read: `vso.code`. PATs supported. [Verified] [ADO oauth](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/oauth?view=azure-devops) |
| Commits | `GET /repos/{owner}/{repo}/commits` with `sha`, `path`, **`since`, `until`**, `stat`, `verification`, `files`, `page`, `limit`, `not`. Single: `/git/commits/{sha}` (`stat`). [Verified] [swagger](https://gitea.com/swagger.v1.json) | `GET /repos/{owner}/{repo}/commits` with `sha`, `path`, `stat`, `verification`, `files`, `page`, `limit`, `not`. **No `since`/`until`** in swagger. [Verified] [swagger](https://code.forgejo.org/swagger.v1.json) / Q13 | `GET .../_apis/git/repositories/{repositoryId}/commits` with `searchCriteria.author` (alias or display name), `.user` (committer), `.fromDate`, `.toDate`, `$top`, `$skip`. `changeCounts` are **file** counts (Add/Edit/Delete), not lines. Scope `vso.code`. [Verified] [ADO commits](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/commits/get-commits?view=azure-devops-rest-7.1) |
| PRs / reviews | `GET /repos/{owner}/{repo}/pulls` (`state`, `sort`, `milestone`, `labels`, `poster`, `base_branch`). `GET .../pulls/{index}/reviews`. [Verified] [swagger](https://gitea.com/swagger.v1.json) | Pulls and `pulls/{index}/reviews` present. [Verified] [swagger](https://code.forgejo.org/swagger.v1.json) | `GET .../_apis/git/repositories/{repositoryId}/pullrequests` with `searchCriteria.creatorId`, `.reviewerId`, `.status` (default `active`), `.minTime`, `.maxTime`, `.queryTimeRangeType` (`created` or `closed`), `$top`/`$skip`. Fields: `creationDate`, `closedDate`, `isDraft`, `reviewers[].vote` (10 approved, 5 approved with suggestions, 0 none, -5 waiting for author, -10 rejected). Scope `vso.code`. [Verified] [ADO PRs](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests?view=azure-devops-rest-7.1) |
| Languages | `GET /repos/{owner}/{repo}/languages`: "languages and number of **bytes**". [Verified] [swagger](https://gitea.com/swagger.v1.json) | Same (bytes). [Verified] [swagger](https://code.forgejo.org/swagger.v1.json) | Project Analysis language metrics API exists by name, but its 7.1 doc page returned 404 during this research. [Unverified] (Q15) |
| Activity / calendar | `GET /users/{username}/heatmap`, `/users/{username}/activities/feeds`. [Verified] [swagger](https://gitea.com/swagger.v1.json) | Same endpoints present. [Verified] [swagger](https://code.forgejo.org/swagger.v1.json) | Not researched in this pass |

[Inferred] Notes for the contract:

- Gitea and Forgejo return language **bytes**, which matches GitHub and conflicts with GitLab's percentages. This confirms the need for the `basis` flag (§18.1).
- Forgejo's missing `since`/`until` requires client-side date cutoff while paging. Gitea supports server-side filtering.
- Azure DevOps commit `changeCounts` are file counts. Line stats require per-commit diff calls, which were not researched. Treat ADO line stats as "calculated/expensive" or unavailable.
- Azure DevOps reviewer `vote` maps cleanly to `approved` / `changes_requested` (-5, -10).

---

## 6. Authentication and permission comparison

Source: [07 §2](research/07-architecture.md#2-item-6-auth-and-permission-comparison) ("2. Item 6: Auth and permission comparison").

### 6.0 System overview

Source: [07 §1](research/07-architecture.md#1-system-overview) ("1. System overview").

#### 6.0.1 Layers (BRIEF §4)

| Layer | Package(s) | Owns | May import |
|---|---|---|---|
| Presentation | `apps/web` | SPA, dashboard, Wrapped stories, share-card DOM, print CSS, design tokens and tile/heatmap components (`apps/web/src/ui`, formerly `@odw/ui`) | `@odw/reports` (view-model types only), `@odw/domain` (types) |
| HTTP/API + composition root | `apps/server` | Hono routes, session auth, DI wiring, job runner, scheduler, provider registration from config (§9.7) | everything except `apps/web` |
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

#### 6.0.2 Architecture diagram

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

### 6.1 Comparison table

| Option | Read-only possible? | Private repos? | Expiry / refresh | Org / workspace approval | Self-hoster setup steps | Verdict |
|---|---|---|---|---|---|---|
| **GitHub App, user access token** | **Yes.** Fine-grained permissions: Metadata, Contents, Pull requests, Email addresses, all read. Effective access is the intersection of app permissions, the user's access and the app's installations. **[Verified]** 03 §1, §4; [app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user), [perm-apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps). Caveat: Contents: read also allows reading code, which the app must not do (BRIEF §9.3). **[Verified]** 03 §4 | Yes, in every account where the app is installed. **[Verified]** 03 §1; [app-on-behalf](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user) | Access token 8 h. Refresh token `ghr_` 6 months, rotating and single-use. **[Verified]** 03 §1; [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [app-refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens). PKCE S256 only; `client_secret` still required for the web-flow code exchange. **[Verified]** 03 §2 + fact-check #4/#5. From 2027-01-05 new apps get expiring tokens only. **[Verified]** 03 §1; [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) | The app must be **installed** on each org, by an owner or on a member's request. **[Verified]** 03 §1; [app-install-3p](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party), [app-request-org](https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner). A **private** app installs only on its owner account. **[Verified]** 03 §1; [app-public-private](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) | 1. Register a GitHub App under the user (or under the org, or make it public). 2. Set the callback URL `https://<host>/auth/github/callback`, turn off webhooks, choose read permissions. 3. Copy the client ID and secret into the env. 4. Install on the needed orgs. 5. Connect in the UI. About 10 minutes. **[Recommendation]** | **GitHub option for users with several orgs** (one credential), conditional on OQ-GH1 |
| **GitHub OAuth App** | **No.** `repo` is full read and write; no read-only private scope exists. **[Verified]** 03 §1, §4; [oauth-scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) | Yes, with `repo` | Non-expiring unless expiring tokens are enabled or `offline_access` is requested. **[Verified]** 03 §1; [oauth-authorize](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps). Auto-revoked after 1 year unused. **[Verified]** [token-revoke](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation). From 2027-01-05, **newly registered OAuth apps** also get expiring user tokens only, so any OAuth fallback must implement refresh. **[Verified]** 03 §1; [app-user-token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) | OAuth app access restrictions are **on by default for new orgs**. **[Verified]** 03 §1; [oauth-restrictions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions) | Register an OAuth App, set the callback, configure env | **Rejected** for private data (write scope). Allowed only as a `read:user` calendar-only fallback if OQ-GH1 fails. |
| **GitHub fine-grained PAT** | Yes (same permission model as Apps). **[Verified]** 03 §1; [fg-perms](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) | Yes, but for **one resource owner per token**, and no outside-collaborator repos. **[Verified]** 03 §1; [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) | 1-366 days or none, default 30. 50 tokens per user. Auto-revoked after 1 year unused. **[Verified]** 03 §1; [pat-manage](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), [token-revoke](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation) | "Require administrator approval" is the default org policy; owners are exempt. **Until approved, only public resources are reachable.** **[Verified]** 03 §1; [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization). ODW surfaces a pending approval as `SyncIssue('pat_pending_approval')` and coverage < 1, never as zero private activity. **[Recommendation]** SSO is authorized at creation. **[Verified]** [pat-sso](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on). `/user/orgs` returns an empty list. **[Verified]** 03 fact-check #17; [rest-orgs](https://docs.github.com/en/rest/orgs/orgs) | Create a token per owner, pick repos and read permissions, paste it into the UI. No app registration. Several owners mean several tokens, stored as several connections that share one provider account (`credential_scope_key`, §8.2). | **GitHub quick-start default** (one or few owners; also the fallback if the App spike fails) |
| **GitHub classic PAT** | **No** (same scopes as OAuth). **[Verified]** 03 §1 | Yes, with `repo` | Optional expiry. Auto-revoked after 1 year unused. **[Verified]** 03 §1 | No approval flow; orgs can block classic PATs. SSO needs "Configure SSO". **[Verified]** 03 §1; [pat-policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization), [pat-sso](https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on) | Create a token, paste it | **Last resort**, with a persistent "this token can write to your repos" warning (BRIEF §5.1 "avoid broad classic PAT") |
| **Bitbucket OAuth 2.0 consumer** (authorization code) | **Partly.** No strictly read-only PR scope: `pullrequest` allows commenting and tasks, and `repository` includes source read. **[Verified]** 04 §4; [bb-intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/). Read-only must be enforced in code. **[Recommendation]** | Yes (scope `repository`/`pullrequest`). **[Verified]** 04 §4 | Access token lifetime: 1 h (intro) vs 2 h (support page). Conflict, so rely on `expires_in`. **[Verified]** 04 §2, Open question 3. Refresh tokens rotate and expire after 3 months unused. **[Verified]** 04 §2; [bb-change-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052). PKCE: **not found** in docs (open question). Bearer header only, `api.bitbucket.org` only, since 2026-05-04. **[Verified]** 04 §1; [bb-change-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) | The consumer is created in a workspace by its admin; users then authorize it. Whether other workspaces can block third-party consumers was **not found** (open question). **[Assumption]** | 1. Create an OAuth consumer in one of the user's workspaces. 2. Set the callback URL and scopes `account`, `email`, `pullrequest` (+`repository`). 3. Put the key and secret in the env. **[Verified]** scope names 04 §4 | **Bitbucket default when internet-exposed or multi-user** |
| **Bitbucket API token** (Atlassian account, granular scopes) | **Partly** (same comment caveat: `read:pullrequest:bitbucket` "plus the ability to comment"). **[Verified]** 04 §4; [bb-intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) | Yes | Expiry is mandatory, max 1 year. Scopes cannot be edited after creation. **[Verified]** 04 §3 and fact-check #2; [bb-intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) (the support page [bb-api-tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/) does not state the 1-year cap). Basic auth (email + token); Bearer also accepted since 2026-08-18. **[Verified]** 04 §1; [bb-change-3387](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387). Requests go to `api.bitbucket.org` only: CHANGE-3052 says "All token based authenticated requests must be directed to https://api.bitbucket.org". **[Verified]** 04 §1; [bb-change-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052) | No approval. A token can be scoped to **one workspace**, which silently shrinks discovery. **[Verified]** 04 §1, §5 | Create a token with `read:user`, `read:workspace`, `read:repository`, `read:pullrequest` (all `:bitbucket`). Paste the token and the Atlassian email. **[Verified]** names 04 §4 | **Bitbucket default for single-user self-hosting** (simplest; no app registration) |
| **GitLab OAuth 2.0** (authorization code + PKCE) | Yes: `read_api` + `read_user`. Avoid `api`. **[Verified]** 05 §4; [gl-scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [gl-events](https://docs.gitlab.com/api/events/) | Yes | Access token 7,200 s by default (admin-configurable since 19.1). Refresh rotates **both** tokens. **[Verified]** 05 §2; [gl-oauth2](https://docs.gitlab.com/api/oauth2/), [gl-oauth-provider](https://docs.gitlab.com/integration/oauth_provider/). Device grant GA in 17.9. **[Verified]** 05 §1 | Per-instance app (user-, group- or instance-owned). **[Verified]** 05 §2; [gl-oauth-provider](https://docs.gitlab.com/integration/oauth_provider/). Fine-grained OAuth is behind a flag and not production-ready. **[Verified]** 05 §2 | Register an app on the instance, scopes `read_api read_user`, redirect URI, put the ID and secret in the env, set `baseUrl` for self-managed | **GitLab default (P7)** |
| **GitLab PAT** (legacy or fine-grained) | Yes: `read_api` + `read_user`; fine-grained `Project/Commit/Merge Request/Event/User/Email/Group: Read`. **[Verified]** 05 §3-§4 | Yes | Default and max 365 days. **[Verified]** 05 §3; [gl-pat](https://docs.gitlab.com/user/profile/personal_access_tokens/) | No approval, but group owners or admins can **disable** PATs or enforce fine-grained tokens. **[Verified]** 05 §3 | Create a PAT, paste it with the instance URL | **GitLab alternative** (self-managed or CLI) |

### 6.2 Defaults and rationale

| Provider | Default | Fallback | Why | Tag |
|---|---|---|---|---|
| GitHub | **Chosen by account shape** in the setup wizard. (a) "Quick start": fine-grained PAT, one per resource owner; no app registration, no env change, no restart. (b) "Several orgs": GitHub App with user access tokens, read-only Metadata, Contents, Pull requests, Email addresses; web flow with PKCE; no device flow in v1. | Classic PAT with a persistent write-scope warning. | Both (a) and (b) have the same read-only permission model (03 §1). (a) is the lighter path for a typical single-owner self-hoster, consistent with Bitbucket's "no app registration" default. (b) is the only read-only option that covers several orgs with one credential (03 §1). **Condition for (b)**: spike OQ-GH1 must confirm that `contributionsCollection`, including restricted counts, works under an App user token. If it fails, the App still serves repos, commits and PRs, and `contributionCalendar` is `unavailable{reason:'auth_type'}` unless the user also adds a PAT. First-run success no longer depends on OQ-GH1. | [Recommendation] (from 03 "Auth recommendation", adjusted in rev2) |
| Bitbucket | API token (single-user, default deployment) | OAuth consumer (needed when the instance serves several users, or the user prefers not to handle tokens) | App passwords are scheduled for removal on 2026-07-28 with no confirmed "removed" entry (04 OQ12; ODW never supports them) and OAuth 1 and implicit grant were removed 2026-03-14 (**[Verified]** 04 §1, §3; [bb-change-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222), [bb-change-2887](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2887)). API tokens need no app registration. | [Recommendation] |
| GitLab | OAuth + PKCE | PAT (`read_api`, `read_user`) | Both are read-only capable; OAuth refresh is handled by the same strategy as GitHub. | [Recommendation] |
| **Several accounts** (BRIEF §5.1) | Supported. Each account is its own `provider_account`; each credential is a `provider_connection` keyed by `(provider, instance_base_url, external_account_id, credential_scope_key)` (§8.2). Typical cases: personal + work GitHub accounts; several fine-grained PATs for one account (one per owner); a workspace-scoped Bitbucket token next to an unscoped one. | — | Identity aliases attach to the **developer**, not to a connection. Each connected account becomes a `provider_account` alias in state `suggested` until the user confirms it in `/identity` (§10.4). Overlapping connections are deduplicated through canonical repo, PR and review keys (§8.2), and rate budgets are shared per provider user (§9.4). | [Recommendation] |

Cross-cutting auth rules **[Recommendation]**:

- **One refresh at a time.**
  - Refresh is single-flight per connection inside the one server process: a `Map<connectionId, Promise>` in
    `RefreshCoordinator`. There is no DB lease, because v1 has exactly one process (ADR-001, ADR-008).
  - Reason: GitHub, Bitbucket and GitLab all rotate refresh tokens (**[Verified]** 03 §1, 04 §2, 05 §2), and a
    concurrent refresh can invalidate one of them (05 §2 [Inferred], adopted as design).
  - Refresh is **lazy**: before each request, refresh if `expires_at < now + 5 min`. There is no separate
    `token.refresh` job; scheduled syncs (§12.2 sync defaults) keep the 3-month (Bitbucket) and 6-month (GitHub) refresh
    windows alive (04 §2, 03 §1).
  - GitHub limits OAuth token requests to ≤ 2,000 per hour (**[Verified]** 03 §13; [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)); the governor keeps a
    per-app `oauth_token` bucket for refreshes (§9.4).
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

## 7. Provider capability matrix

Source: [07 §3](research/07-architecture.md#3-item-7-provider-capability-matrix) ("3. Item 7: Provider capability matrix").

Legend:

- **N** = Native: a direct field or endpoint.
- **C** = Calculated: derived client-side from native data, possibly at extra request cost.
- **U** = Unavailable: no documented way.
- **not researched** = no research file checked the cell (see the tag legend).

GitLab is a P7 target and is shown to prove the abstraction.

| Capability | GitHub (github.com) | Bitbucket Cloud | GitLab (.com / self-managed) |
|---|---|---|---|
| `repositories` | **N**: `GET /user/repos`; GraphQL `viewer.repositories` (`ownerAffiliations` defaults to OWNER, COLLABORATOR); App: `/user/installations/{id}/repositories`. **[Verified]** 03 §5, cap table; [rest-repos](https://docs.github.com/en/rest/repos/repos), [rest-installations](https://docs.github.com/en/rest/apps/installations) | **N**, but per workspace: `/user/workspaces` then `/repositories/{ws}`. Cross-workspace endpoints were removed 2026-04-14. No archived flag. **[Verified]** 04 §5; [bb-change-3022](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022), [bb-change-2770](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770) | **N**: `/projects?membership=true&last_activity_after=`, keyset pagination. `contributed_projects` covers the past year only. **[Verified]** 05 §5; [gl-projects](https://docs.gitlab.com/api/projects/) |
| `privateRepositories` | **N**, scoped by auth: App installations ∩ user access; a fine-grained PAT covers one owner. **[Verified]** 03 §6 | **N**: `is_private`, given the `repository` scope. A workspace-scoped API token shrinks reach. **[Verified]** 04 §5-§6 | **N** with `read_api`. **[Verified]** 05 §6 |
| `commits` | **N**: GraphQL `history(author:{id}, since, until, first ≤ 100)` per ref; REST `/commits?author&since&until`. Whether `since` filters on author or committer date is **not documented**. **[Verified]** 03 §7, OQ4; [rest-commits](https://docs.github.com/en/rest/commits/commits), [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql) | **N**, with caveats: `/commits` walks **all refs**. No date filter; `q` is silently ignored. Order is topological. pagelen max 100. **[Verified]**, live observation, 04 §7 | **N**: `/repository/commits?all=true&since&until`. Date semantics unknown. Author email only, no user ID. **[Verified]** 05 §7; [gl-commits](https://docs.gitlab.com/api/commits/) |
| `commitStats` (additions, deletions, files) | **N**: GraphQL `additions`, `deletions`, `changedFilesIfAvailable`. REST needs one `/commits/{ref}` call per commit. **[Verified]** 03 §7 | **C, expensive**: `/diffstat/{sha}`, one request per commit. Not on the commit object. **[Verified]** 04 §7 and strategy section | **N**: `with_stats=true` on the list. **[Verified]** 05 §7 |
| `commitVerification` | **N**: GraphQL `signature`; REST `verification{verified, reason}`. **[Verified]** 03 §7 | **U**: no signature field in the commit schema. Research did not report one, so this is **[Unverified/Assumption]** pending an explicit spec check (OQ-BB6). | **C, expensive**: `/commits/:sha/signature`, one request per commit, 404 if unsigned. **[Verified]** 05 §7 |
| `mergeCommitDetection` | **C**: `parents` count > 1. **[Verified]** fields 03 cap table | **C**: `parents[]` length > 1. **[Verified]** 04 §7 | **C**: `parent_ids` length > 1. **[Verified]** 05 §7 (field list); [gl-commits](https://docs.gitlab.com/api/commits/) |
| `branches` | **N**: `refs(refPrefix:"refs/heads/")`; REST `/branches`. **[Verified]** 03 §4, cap table | **N**: `GET /2.0/repositories/{workspace}/{repo_slug}/refs/branches`, "Returns a list of all open branches", BBQL `q`/`sort`; each item is a `ref` whose `target` is a commit (tip SHA). **[Verified]** [bb-spec](https://api.bitbucket.org/swagger.json) (rev2, checked 2026-12-05). `mainbranch` on repo and `/commits?include=&exclude=` **[Verified]** 04 strategy, [bb-spec](https://api.bitbucket.org/swagger.json). Page size: confirm in P4 fixtures (OQ-BB5, narrowed) | **N**: `GET /projects/:id/repository/branches`, keyset `page_token` from the `Link` header, sorted by name; each item has `commit.id` (full tip SHA). **[Verified]** [gl-branches](https://docs.gitlab.com/api/branches/) (rev2, checked 2026-12-05). Default page size not stated (OQ-GL, narrowed) |
| `pullRequests` | **N**: `User.pullRequests(states, orderBy: IssueOrder{CREATED_AT\|UPDATED_AT\|COMMENTS})`. Signature **[Verified]** 03 §8; [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql). The schema says only "A list of pull requests associated with this user", so the *authored* meaning is **[Inferred]** (03 §8); ODW filters client-side on `author.id == viewer.id` (§12.4) and checks it in a P2 fixture (OQ-GH8) | **N**: sync source is the **per-repo** `/repositories/{ws}/{repo}/pullrequests`; its default is **OPEN only**, so pass states explicitly; pagelen max 50 (**[Verified]**, live observation, 04 §8). `/workspaces/{ws}/pullrequests/{user}` exists, but its pagelen is **[Unverified/Assumption]** (04 §8) and it is not used for sync | **N**: `/merge_requests?scope=created_by_me&created_after`. **[Verified]** 05 §8; [gl-mrs](https://docs.gitlab.com/api/merge_requests/) |
| `prDraft` | **N**: `isDraft`. **[Verified]** 03 §8 | **N**: `draft`. **[Verified]** 04 §8 | **N**: `draft` (filter since 19.0). **[Verified]** 05 §8 |
| `prMergedAt` | **N**: `mergedAt`. **[Verified]** 03 §8 | **C**: no `merged_on`. Comes from the `/activity` entry with `update.state=MERGED`; fallback is the merge commit date. `updated_on` is unreliable. **[Verified]** 04 §8 | **N**: `merged_at`. **[Verified]** 05 §8 |
| `prStats` (additions, deletions, files, commits) | **N**: `additions`, `deletions`, `changedFiles`, `commits`. **[Verified]** 03 §8 | **C**: PR `/diffstat`, one request per PR; commit count from `/pullrequests/{id}/commits`. **[Verified]** 04 §8, cap table | **C/partial**: no REST line stats; GraphQL `diffStatsSummary`. `changes_count` is a string capped at "1000+". **[Verified]** 05 §8 |
| `reviews` (submitted review events with state) | **N**: `PullRequest.reviews` with states APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING. `pullRequestReviewContributions` returns only the **latest** review per PR. **[Verified]** 03 §9; [rest-reviews](https://docs.github.com/en/rest/pulls/reviews) | **C**: `participants` (role, approved, state, participated_on) via `fields=%2Bvalues.participants`, plus `/activity`. The request-changes activity key is **undocumented**. **[Verified]** 04 §9 | **C/partial**: REST reviewer state includes `unreviewed`/`reviewed`; the full REST set is undocumented (**[Unverified/Assumption]** 05 Q16, fact-check #12). GraphQL `MergeRequestReviewState` has 6 values including APPROVED, REQUESTED_CHANGES, REVIEWED (**[Verified]** 05 §9). MR-level `detailed_merge_status=requested_changes` (**[Verified]** 05 §9). Maps to domain `reviewed` / `approved` / `changes_requested` (§8.1) |
| `approvals` | **N**: reviews with state APPROVED. **[Verified]** 03 §9 | **N/C**: `participants[].approved` plus activity `approval` entries with a date. **[Verified]** 04 §9 | **N**: `approved_by[].approved_at` (Free tier, including CE per the doc example). **[Verified]** 05 §9; [gl-approvals](https://docs.gitlab.com/api/merge_request_approvals/) |
| `reviewComments` | **C**: `/pulls/{n}/comments` filtered by user. **[Verified]** 03 §9; [rest-pr-comments](https://docs.github.com/en/rest/pulls/comments) | **C**: `/pullrequests/{id}/comments`. Whether filtering by `user.uuid` via BBQL works is unverified. **[Verified]** endpoint 04 §9 | **C**: Discussions API; review notes have `type: DiffNote`. **[Verified]** 05 §9; [gl-discussions](https://docs.gitlab.com/api/discussions/) |
| `languages` | **N, bytes**: `/repos/{o}/{r}/languages` (Linguist). Current composition, refreshed after a push to the default branch. **[Verified]** 03 §10; [languages](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages) | **N, label only**: a single, manually set `repository.language`, often empty. Byte breakdown: **U**. **[Verified]** 04 §10 | **N, percentage** (+ colour): `/projects/:id/languages`. **[Verified]** 05 §10. Whether it is current-only or default-branch-only: **[Inferred]**, 05 Q7 open |
| `contributionCalendar` | **N**, separate semantics: `contributionsCollection`. Counts only the default or gh-pages branch, linked emails, non-fork repos. Up to 24 h lag. `restrictedContributionsCount`. **[Verified]** 03 §11; [contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference). The 1-year span and the `maxRepositories` cap of 100: **[Verified], live observation, not in docs** (01 §4.2, 2026-12-05); 03 OQ2/OQ3 remain open; treated as observed, not contractual (C5) | **U**: calculated from commits only (not a native calendar). **[Verified]** 04 §11 | **N**, limited: the calendar covers 12 months. GraphQL `User.contributionCalendar` is an experiment (19.5). **[Verified]** 05 §11 |
| `events` | **N, lossy**: Events API, 300 events / 30 days. **[Verified]** 03 §11; [rest-events](https://docs.github.com/en/rest/activity/events) | **U**: no user event feed. **[Verified]** 04 §11 | **N**: `/events` (needs `read_user`), kept 3 years. The doc's statement that MR events are not returned is a contradiction (05 Q1). **[Verified]** 05 §11; [gl-events](https://docs.gitlab.com/api/events/) |

### 7.1 Matrix-level decisions

- **Line stats.** `commitStats` on Bitbucket is `expensive`: about 1,200 extra requests for 1,200 own commits, against a
  1,000 per hour budget (04 budget sketch, [Inferred] there).
  - Default: **off**.
  - Per-connection toggle, with a cost preview of roughly `ownCommits / 800` hours.
  - Results are cached forever per SHA, because a commit's diff is immutable.

  **[Recommendation]**
- **Calendar.** GitHub's `contributionCalendar` is shown as a separate "GitHub contributions" metric with its own
  caveat text. It is never added to commit totals (01 §0.3; BRIEF §5.1). **[Recommendation]**
- **Events.** Not used in v1 on any provider, neither as a history source nor as an activity-day supplement
  (C3 now says the same). Active days come from the derived `ActivityEvent` stream (§8.1), which is built from
  commits, PRs and reviews only. **[Recommendation]**
- **BRIEF capability names.** BRIEF `fileStatistics` maps to two keys here: `commitStats` (per commit) and
  `prStats` (per PR). Review comments map to `reviewComments`; PR commits map to `prStats.commits` plus the optional
  `listPullRequestCommits` stream. **[Recommendation]**
- **Conflicts** between research files are collected in §17.3.

---

## 8. Recommended normalized domain model

Source: [07 §4](research/07-architecture.md#4-item-8-normalized-domain-model) ("4. Item 8: Normalized domain model").

Design goals:

- Preserve every source record. One canonical identity per SHA. (BRIEF §6, §8.)
- Provider IDs are never assumed to be globally unique.
- Unavailable is not zero.

DevLake's SHA-only `commits` table loses provenance (02 §4.3), so we use observations plus canonical rows.
**[Recommendation]**

### 8.1 Core types (TypeScript, `@odw/domain`)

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
    commitWalk: 'graph_closure' | 'filtered_by_author';  // §12.4
    prListing: 'viewer_authored' | 'per_repo';           // §9.2a
    languageMeasure: LanguageMeasurementKind;
    calendarLabel?: string; calendarCaveat?: string;     // e.g. GitHub "Contribution calendar (GitHub rules)"
    dateCaveat?: string;
  };
}

/** Per-field: Azure DevOps-style providers report file counts but not lines (§9.6 stress test). */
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
// in a first-run review with a "confirm all" button (issue 23; §17.3 C14).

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
  capabilities: ResolvedCapabilities;     // resolved at connect time + refreshed on version change (§9.2)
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
  message: SensitiveText;                 // default not_collected (§11.4)
  messageLength: number;                  // always stored; feeds message stats (issue 7)
  conventionalType?: string;              // 'feat' | 'fix' | ...; parsed at ingest, text then discarded
  stats: DiffStats;
  verification: Availability<{ verified: boolean; reason?: string }>;
  source: SourceRecord;
}

export interface CanonicalCommit {        // one per sha, derived (rebuildable) from observations
  sha: Sha;
  isMerge: boolean;                       // max(parentShas.length) > 1 over all observations (issue 65)
  activityAt: InstantUtc;                 // chosen date, see §10.1
  activityAtKind: DateKind;
  observationCount: number;
  providers: ProviderId[];
  stats: DiffStats;                       // deterministic pick, §10.3 (issue 19)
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
  state: 'open' | 'merged' | 'closed';    // normalized (DevLake Status); mapping table in §10.2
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
  id: string;                             // native id, or derived key (see §8.3)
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
  authorFilterHash?: string;              // only in filtered mode (§12.4); alias change => targeted re-walk from rangeStart − 30 d
  highWatermark?: InstantUtc;             // = walkStartedAt of the last complete walk (issue 64)
  maxObservedDate?: InstantUtc;           // diagnostic only; future dates raise SyncIssue('future_dated_commit')
  lastTipSha?: Sha;                       // branch tip at last complete walk; skip needs a closed tip row (filtered mode: tip equality; §12.4)
  rangeStart: InstantUtc;                 // collected range for this stream
  lastCompletedAt?: InstantUtc;
  lastReconciledAt?: InstantUtc;
  status: 'idle' | 'in_progress' | 'partial' | 'failed';
}
```

### 8.2 Relational schema sketch (SQLite, Drizzle)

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
| `provider_credential` | `(connection_id, field)` | same | `ciphertext` (`v1.<keyId>.<iv>.<ct>.<tag>`), `expires_at`, `refresh_expires_at`; fields per §11.2 inventory |
| `owner` | `id` | `(connection_id, external_owner_id)` | `kind`, `login` |
| `canonical_repository` | `id` | **`(provider, instance_base_url, external_repository_id)`** | `full_name`, `visibility`, `is_fork(_status)`, `is_archived(_status)` (monotonic merge, §10.3) |
| `repository` | `id` | `(connection_id, external_repository_id)` | `canonical_repository_id` FK, `owner_id` FK, `default_branch`, `access_state`, `excluded_by_user` |
| `repository_group` / `repository_group_member` | `id` / `(group_id, canonical_repository_id)` | a repository is in at most one `mirror_set` and one `lineage` group (partial unique indexes) | `kind` |
| `commit_observation` | `id` | **`(connection_id, repository_id, sha)`** | `author_*`, `author_date`, `author_date_raw`, `author_tz_offset_min`, `committer_date`, `provider_date`, `provider_date_kind`, `parent_shas_json`, `message_mode`, `message_text`, `message_len`, `conventional_type`, `co_authors_json`, `lines_status` + `additions`, `deletions`; `files_status` + `changed_files`, `verification_status`, `verified`, `source_json` |
| `repo_seen_sha` | `(repository_id, sha)` | same | Minimal row for every walked SHA, including other authors' commits (`parents_json`, `author_user_id`, `author_email_norm`, `author_date`, `committer_date`). Walk state `closed`, `old_run`, `is_boundary`: set only by a walk's completion transaction; `closed` is also cleared by a range change and, on rows with `committer_date ≥ sweepStart`, when the full re-walk sweep starts; never written by page upserts (rev4, §12.4 step 3). Reachability `reachable` and `on_default_branch` (local traversals after a complete run; `on_default_branch` covers the default branch's own window, §12.4 step 5) and `seen_run_id` (filtered mode only). Frontier-closure stop set (§12.4). Rev3 removed rev2's `commit_branch_seen` table: reachability is computed from `parents_json` (§12.4 step 5; issue 51) |
| `canonical_commit` | **`sha`** | `sha` | Derived cache: `is_merge`, `activity_at`, `activity_at_kind`, `stats_*`, `stats_conflict`. **Rebuildable** from observations |
| `commit_attribution` | `(developer_id, sha)` | same | `attribution_path`; recomputed when aliases change (issues 24, 57) |
| `canonical_pull_request` | `id` | **`(provider, instance_base_url, external_repository_id, number)`** | merged facts: `state`, `merged_at(_status)`, `created_at` |
| `pull_request` | `id` | **`(connection_id, repository_id, number)`** | `canonical_pull_request_id` FK, `state`, `original_state`, `draft_status`, `merged_at_status`, `merged_at`, `merged_at_method`, `title_mode`… |
| `review` | `id` | **`(canonical_pull_request_id, review_key)`** | `id_kind`, `state`, `event_date(_status)`, `multiplicity`, `reviewer_*`, `connection_id` (provenance) |
| `review_comment` | `id` | `(canonical_pull_request_id, comment_key)` | `author_*`, `created_at`, `kind`; no body column |
| `pr_commit` | `(pull_request_id, sha)` | same | Commit to PR link where available |
| `language_stat` | `id` | **`(repository_id, language, kind, as_of_date)`** | `value`; retention: latest + one per month (issue 21) |
| `contribution_day` | `(connection_id, date)` | same | `count`, `fetched_at` |
| `sync_job` | `id` | `(dedupe_key)` partial unique where `state IN ('queued','running')` | `type`, `state`, `attempt`, `run_after`, `payload_json`, `last_error_json`; no lease columns (one process, boot requeue, §12.2) |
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

### 8.3 Deterministic review keys

| Provider | `review_key` | Why |
|---|---|---|
| GitHub | Review node ID (`idKind:'native'`) | Native ID (03 §9) |
| Bitbucket | `sha256(provider ‖ canonicalPrId ‖ reviewer.account_id ‖ kind ‖ eventDate)`, truncated to 32 hex characters (`idKind:'derived'`); `eventDate` = activity `approval.date` (or the changes-requested activity date). Identical keys collapse into one row with `multiplicity` += 1; no ordinal (issue 60). **[Recommendation]** | Participants and activity have no review ID (04 §9). Activity entries are preferred so that repeated approve/unapprove events survive |
| GitLab | `sha256(provider ‖ canonicalPrId ‖ approver.id ‖ 'approved' ‖ approved_at)` for approvals; native note IDs for DiffNote comments | `approved_by[]` has no ID (05 §9) |

Rules (issues 59, 60, 62):

- **Event dates.** Only immutable event dates assign a review to a year. Bitbucket `participated_on` is "the time of
  their approval" for approvers, but for other participants it is "the time they last commented, or null" **[Verified]**
  [bb-spec](https://api.bitbucket.org/swagger.json) (rev2). So a non-approver's `participated_on` is never an event date. An approval that has no activity
  entry goes into an "approved, date unknown" bucket, shown as a count without a year. **[Recommendation]**
- **Reconcile.** Every activity fetch of a PR replaces **all** derived reviews of that canonical PR in one transaction
  (delete-then-insert scoped to `(canonical_pull_request_id, id_kind='derived')`). The key no longer depends on a
  timestamp the provider may correct, except the event date itself. **[Recommendation]**

### 8.4 ER diagram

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

## 9. Proposed provider abstraction

Source: [07 §5](research/07-architecture.md#5-item-9-provider-abstraction) ("5. Item 9: Provider abstraction").

### 9.1 Design options considered

| Option | Description | Verdict |
|---|---|---|
| A. Thin "fetch everything" interface: `getCommits()`, `getPRs()`, each returning arrays | Simple, but unbounded memory. No resume, no capability semantics, and adapters drift into analytics decisions. | Rejected |
| B. **Stream contract:** typed `AsyncIterable<Page<T>>` per resource, with an opaque resumable cursor, a capability manifest with reasons, and an error taxonomy. Shared infrastructure (HTTP, governor, auth refresh) is injected. | Adapters stay small. Sync owns orchestration. Analytics never sees a provider. | **Chosen [Recommendation]** |
| C. Plugin runtime: dynamic `import()` of third-party npm packages at startup | Supply-chain risk in a process that holds tokens. Versioning is hard. | Rejected for v1. Adapters are first-party workspace packages registered at build time. Out-of-tree plugins are possible later behind the same contract. |
| D. Generic "REST mapping DSL" (Airbyte/Singer-style) | Bitbucket's topological order and missing date filter, GitHub's GraphQL `200 + errors`, and GitLab's tier probes all need code. | Rejected |

### 9.2 Contract (TypeScript, `@odw/provider-sdk`)

Rev2 (issues 9, 10, 17, 26, 84, 97): capability types are imported from `@odw/domain` and re-exported; the manifest
carries API versions, branding, an allowed-route list and display strings; `validateConnection`, `revoke`,
`listReviewComments` and `listPullRequestCommits` were added; DTOs are specified in §9.2a. **[Recommendation]**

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
  allowedRoutes: AllowedRoute[];           // §11.7: everything else is refused by HttpClient
  rateBuckets: RateBucketSeed[];           // §9.4
  stability: Record<string, 'stable' | 'experiment'>;  // per data source (05 §18.11)
}

// Query rules (rev3, issue 86): parameter name -> value regex. Names are default-deny: a route without `query`
// accepts no query string. The same check runs on provider-supplied `next` / `Link` pagination URLs.
// Rev4: patterns are full-match (`^(?:pattern)$`). A repeated name is rejected unless its rule sets `repeatable`
// (Bitbucket `state=`, §12.4); every value must then match.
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
  serverDate?: InstantUtc;                 // HTTP Date header, for walkStartedAt (§12.4)
}
```

### 9.2a DTO and query specification

All DTOs are plain JSON, validated with zod at the adapter boundary, and carry `externalId` plus
`providerDateKind` where a date is involved. They are the domain types minus local IDs, provenance and canonical
IDs. **[Recommendation]**

| Type | Fields (all required unless `?`) | Notes |
|---|---|---|
| `RepoRef` | `externalRepositoryId`, `fullName`, `defaultBranch?` | What the adapter needs to address a repo |
| `PullRequestRef` | `repo: RepoRef`, `number`, `externalPullRequestId` | |
| `RepositoryDTO` | `externalRepositoryId`, `owner {externalOwnerId, kind, login}`, `name`, `fullName`, `visibility`, `defaultBranch?`, `isFork: Availability<boolean>`, `isArchived: Availability<boolean>`, `createdAt?`, `pushedAt?`, `webUrl` | `owner` feeds the `Owner` table |
| `BranchDTO` | `name`, `tipSha` | GitHub `refs`, Bitbucket `refs/branches` `target.hash`, GitLab `commit.id` |
| `CommitDTO` | `sha`, `parentShas`, `author: ContributorRef`, `committer?`, `authorDate: Availability`, `authorDateRaw?`, `committerDate: Availability`, `providerDate`, `providerDateKind`, `message: string \| null`, `stats?: DiffStats`, `verification?` | `message` is passed to the ingest step, which parses length, type and trailers and then keeps or drops the text per §11.4 |
| `CommitStatsDTO` | `sha`, `stats: DiffStats` | Bitbucket diffstat is reduced to sums inside the adapter; paths never leave it (issue 18) |
| `PullRequestDTO` | `externalPullRequestId`, `repo: RepoRef`, `number`, `author`, `title: string \| null`, `state`, `originalState`, `isDraft`, `createdAt`, `updatedAt?`, `mergedAt: Availability`, `mergedAtMethod?`, `closedAt: Availability`, `commitCount: Availability`, `stats: DiffStats` | |
| `ReviewDTO` | `externalId?`, `reviewer`, `state`, `eventDate: Availability` | No `externalId` => derived key (§8.3) |
| `ReviewCommentDTO` | `externalId?`, `author`, `createdAt`, `kind` | No body field exists in the DTO |
| `LanguageDTO` | `language`, `kind`, `value` | |
| `ContributionDayDTO` | `date`, `count` | |

```ts
export interface CommitQuery {
  ref: string | { all: true };             // a branch name; {all:true} only where semantics.commitWalk allows it
  exclude?: string[];                      // Bitbucket exclude= (other branch tips); ignored elsewhere
  since?: InstantUtc;                      // server-side lower bound, filtered mode only (rev3, §12.4); never an upper bound (issue 54)
  authorFilter?: { externalUserId?: string; emails?: string[] };   // filtered mode only (§12.4)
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
  - Bitbucket commits arrive in topological order with no date filter (**[Verified]** 04 §7; [bb-spec](https://api.bitbucket.org/swagger.json) rev2).
  - GitLab gives language percentages (**[Verified]** 05 §10).
  - GitLab REST commits give email only (**[Verified]** 05 §7).

  Sync and analytics need these facts, not booleans. **[Recommendation]**
- **BRIEF names.** BRIEF `fileStatistics` = `commitStats` + `prStats` here (issue 9). **[Recommendation]**
- **`AbortSignal` everywhere.** Cancelling a run aborts in-flight requests; adapters check `signal.aborted` between
  pages; the persisted cursor is the resume point. **[Recommendation]**

### 9.3 Error taxonomy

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
| 1 | GitHub REST `403`/`429` with `x-ratelimit-remaining: 0` | `RateLimited{scope:'primary', resetAt: x-ratelimit-reset}` | **[Verified]** [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) (rev2): "If you exceed your primary rate limit, you will receive a 403 or 429 response, and the x-ratelimit-remaining header will be 0" |
| 2 | GitHub REST `403`/`429` with `retry-after` | `RateLimited{scope:'secondary', retryAfterMs}` | **[Verified]** [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) (rev2): secondary limits return 403 or 429; honour `retry-after` |
| 3 | GitHub REST `403`/`429`, body mentions a secondary rate limit, no `retry-after` | `RateLimited{scope:'secondary', retryAfterMs ≥ 60,000}`, then exponential backoff | **[Verified]** [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api): "Otherwise, wait for at least one minute". Body-text matching is **[Assumption]** |
| 4 | GitHub `403` with an SSO header | `Forbidden{cause:'sso_required'}` | **[Assumption]**: header name not given in 03; OQ-GH4 |
| 5 | Any other GitHub `403` | `Forbidden{cause:'unknown'}` | **[Recommendation]** |
| 6 | GitHub GraphQL `200` with `x-ratelimit-remaining: 0` | `RateLimited{scope:'primary', resetAt}` | **[Verified]** 03 §13 line 341 (GraphQL primary limit = 200 + error + remaining 0) |
| 7 | GitHub GraphQL `200` or `403` whose error says a secondary rate limit | `RateLimited{scope:'secondary'}`, same wait rules as rows 2-3 | **[Verified]** 03 §13 (secondary = 200 or 403). Matching on `errors[].type` / message text is an **[Assumption]** heuristic (issue 31: no `RATE_LIMITED` type is documented in 03) |
| 8 | GitHub GraphQL `200` with `data` and `errors` (partial), not matched above | `Page.partial`, records the affected paths | **[Verified]** 03 §13 ("partial data plus an error") |
| 9 | GitHub GraphQL `502`/`504` | `Transient`; halve page size on the retry | **[Verified]** 03 §13; [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api). Halving is a [Recommendation] |
| 10 | Bitbucket `429` (text/plain, no `Retry-After`, no headers) | `RateLimited{scope:'unknown'}`, so the governor uses its own budget clock | **[Verified]**, live observation (anonymous), 04 §13 |
| 11 | GitLab `403` whose `WWW-Authenticate` header carries `error="insufficient_scope"` | `Forbidden{cause:'missing_scope'}`; the header lists the required scopes | **[Verified]** 05 §1 (line 57); [gl-auth](https://docs.gitlab.com/api/rest/authentication/) |
| 12 | GitLab `429` | `RateLimited`: `Retry-After` first; else `RateLimit-Reset` / `RateLimit-ResetTime`; else 60 s. A 429 is authoritative even when headers showed quota left | **[Verified]** 05 §13.1-13.2; [gl-rl-com](https://docs.gitlab.com/user/gitlab_com/rate_limits/): GitLab.com 429 carries `Retry-After` and `RateLimit-ResetTime`; a 429 can arrive while headers show remaining quota |
| 13 | OAuth refresh returns `invalid_grant` | `AuthExpired{refreshable:false}`, so the connection goes to `needs_reauth` | **[Recommendation]** |

### 9.4 Shared infrastructure injected into adapters

```ts
export interface ProviderDeps {
  http: HttpClient;              // undici; enforces manifest.allowedRoutes, host pinning, no redirects (§9.5, §11.7)
  governor: RateGovernor;        // buckets keyed (host, providerUserId, bucket)
  credentials: CredentialHandle; // from the connections module; refresh is single-flight there
  clock: Clock;                  // injectable for tests
  logger: RedactingLogger;       // typed serializers (§11.3)
  baseUrl: string;               // per connection; validated (§9.5)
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
| GitHub | `rest`: 5,000/h, shared by PAT, OAuth and App user tokens of one user. `graphql`: 5,000 points/h. Secondary: concurrency ≤ 100; 900 REST and 2,000 GraphQL points per minute per endpoint; CPU time ≤ 90 s per 60 s (≤ 60 s for GraphQL), so heavy `history` queries are serialized (1 in flight per user). `oauth_token`: ≤ 2,000 token requests/h **per app** (keyed by client ID, not user) | **[Verified]** 03 §13 (lines 324, 339-341, 479); [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [gql-rl](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) |
| Bitbucket | `repositories`: 1,000/h, paced at 80 % (800/h); purely client-counted. Counted per user ID **[Inferred]** 04 §13 line 266 | **[Verified]** 04 §13; [bb-rl](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/). 80 % is a [Recommendation] |
| GitLab.com | `api`: 5,000/h sustained, 100/min burst (Free). Endpoint buckets, all client-counted because the Projects, Groups and Users APIs send no RateLimit headers: `projects_list` 2,000/10 min; `project_get` 400/min; `groups_list` 50/min; `group_projects` 600/min; `user_get` 300/10 min; `user_projects` 300/min; `contributed_projects` 100/min. `commits_api` (GitLab 19.6, flag `rate_limit_project_repository_commits_api`, off by default): 5,000/min per user, `with_stats` costs 1 unit per returned commit, `all` +3; whether it is on for GitLab.com is unknown (05 §13 lines 188-191, Q4; OQ-GL6) | **[Verified]** 05 §13 (lines 343-349, 364, 435); [gl-rl-com](https://docs.gitlab.com/user/gitlab_com/rate_limits/). Per-plan limits count API, web and git traffic together (05 line 355) |
| GitLab self-managed | GitLab.com Free defaults; trust `RateLimit-*` (incl. `-Reset`, `-ResetTime`) and `Retry-After` | **[Verified]** 05 line 391 for headers; seeds **[Assumption]** 05 Q18 |

Governor rules **[Recommendation]**:

- **A 429 is authoritative.** It empties the bucket until the stated reset, whatever the local estimate says.
- **The user's own traffic counts.** Provider budgets include the user's other tools and browser use (GitLab counts
  web and git traffic, 05 line 355), so ODW pace targets stay below the documented ceiling and back off on any 429.
- **Concurrency.** At most 4 in-flight requests per connection (p-limit); 1 for GitHub `history` queries. The value 4
  is an **[Assumption]**, a tunable default.
- **Headers are advisory.** GitHub warns that `x-ratelimit-*` values can vary between responses (**[Verified]** 03
  §16.1). The governor keeps `min(local estimate, header remaining)`.
- **Persistence.** Bucket state is saved to SQLite every N requests. A fresh process assumes the budget is half spent
  until it has evidence otherwise, for buckets read from response headers. Buckets counted by the client (no
  remaining-count header, such as Bitbucket's) start full: half would leave a first sync idle for most of an hour, and
  a 429 from use by another client still blocks the bucket until the provider's wait is over.

### 9.5 Pagination and HTTP guards

| Shape | Helper | Used by |
|---|---|---|
| `Link: rel="next"` | `paginateLink()`. Never computes pages from totals (GitLab commits return no `x-total`). | GitHub REST, GitLab REST **[Verified]** 03 §12, 05 §12 |
| JSON `next` URL | `paginateNextField()` | Bitbucket **[Verified]** 04 §12 (`next` field) |
| GraphQL connection | `paginateConnection(endCursor, hasNextPage)` | GitHub, GitLab GraphQL **[Verified]** |
| Keyset | `paginateLink()` with `page_token` / `pagination=keyset` | GitLab projects and branches **[Verified]** 05 §12; [gl-branches](https://docs.gitlab.com/api/branches/) |
| Client-side cutoff | `withCostCap(iter, cap)` | Bitbucket commits (topological): a cost cap only, not a correctness rule (§12.4) |

**HTTP guards (issue 89), enforced inside `HttpClient` for every request, not only in pagination helpers:**

| Guard | Rule |
|---|---|
| Host pinning | Every URL (first request, `next` URL, `Link` URL) must have the same origin as the connection `baseUrl`; Bitbucket token requests must go to `https://api.bitbucket.org` (**[Verified]** 04 line 44, CHANGE-3052) |
| Redirects | `redirect: 'manual'`. A redirect is followed only if it stays on the same origin and the route is allowed; Bitbucket diffstat redirects (04 line 202) qualify |
| `baseUrl` validation | `https:` only; resolved IPs must not be loopback, link-local (169.254.0.0/16, fe80::/10) or cloud-metadata addresses; private ranges allowed only with an explicit self-hosted opt-in |
| Route allow-list | Method + path must match `manifest.allowedRoutes` for the caller's category (§11.7). Every query parameter must be listed in the route's `query` rules and match its pattern: unlisted names are rejected, patterns match the whole value, a repeated name is rejected unless its rule is `repeatable` (rev4), `required` ones must be present, and the check also runs on provider-supplied pagination URLs. Dangerous values are pinned, for example `files=false` on Gitea commit lists (rev3, issue 86) |
| Avatar proxy | Host allow-list from the manifest; response must be `image/*`; size cap 1 MiB; no redirects; no cookies |

### 9.6 Demonstration: GitLab plugs in with zero analytics changes

The test: list every GitLab-specific need (05 §18) and show which layer absorbs it. If any row needed a change in
`@odw/analytics` or `@odw/domain`, the abstraction would have failed.

| 05 §18 need | Absorbed by | Analytics change? |
|---|---|---|
| 1. Language percentages, not bytes | `LanguageStat.kind='percentage'`; `semantics.languageMeasure`. Analytics already handles mixed kinds (§10.6). | No |
| 2. Capability flags per instance, from `/metadata` and tier probing | `resolveCapabilities()` returns states with reasons and display strings. The UI renders them. | No |
| 3. Identity by email set (REST commits have no user ID) | Attribution uses confirmed `email` aliases, the same path as Bitbucket `author.raw`. | No |
| 4. Dual date fields | `CommitObservation.authorDate` / `committerDate` with `Availability` | No |
| 5. Link-driven pagination, no totals, keyset | `paginateLink()` and opaque `Cursor` | No |
| 6. Header-driven rate limits with per-endpoint buckets | `manifest.rateBuckets` plus headers (§9.4) | No |
| 7. OAuth (PKCE, rotating refresh) and PAT with expiry | `AuthStrategy` plus the connections module's single-flight refresh. `expiresAt` drives an expiry warning. | No |
| 8. Edition-tolerant review model | REST: reviewer state `reviewed` and `approved_by` (05 §9); MR `detailed_merge_status=requested_changes`; DiffNote comments → `ReviewComment`; GraphQL `MergeRequestReviewState` incl. `REQUESTED_CHANGES` (**[Verified]** 05 §9). Domain has `reviewed` (issue 35). `eventDate: Availability`. | No |
| 9. Retention-aware snapshotting (events 3 y, calendar 12 m) | `report_snapshot` table, and commits as primary history | No |
| 10. Per-instance CA bundle | `HttpClient` per connection (`ProviderDeps.http`) | No |
| 11. Stability tier marker | `manifest.stability` gates experimental GraphQL fields behind settings | No |

**Stress test beyond GitLab** (Appendix A of 05). Each row shows how a hypothetical adapter maps onto the contract.

| Provider | Hard spot | Mapping | Contract change? |
|---|---|---|---|
| Forgejo | Commits have no `since`/`until` | `semantics.commitWalk='graph_closure'` with a cost cap (same as Bitbucket). **[Verified]** 05 App. A | No |
| Gitea | Has `since`/`until`, byte languages, `/heatmap`. Traps: token in a query string, broad scopes, `files=true` on commit lists | Native `since`; `languageMeasure='bytes'`; heatmap maps to `contributionCalendar` with its own caveat. Per 05 App. A (**[Verified]** there; [gitea oauth2](https://docs.gitea.com/development/oauth2-provider)): Gitea/Forgejo accept tokens in the query string; Gitea OAuth `openid/email/profile/groups` "grants full access by default"; commit lists have `files`/`stat` params that return paths. Guards (issue 101): `HttpClient` rejects any URL whose query has `token`, `access_token` or `private_token`; full-access scopes (Gitea `openid` family, GitHub `repo`, GitLab `api`) go in `forbiddenScopes` and fail `validateConnection`; commit-list routes pin `files=false` as a required query rule, and any query parameter a route does not list is rejected (§9.5, rev3) | No |
| Azure DevOps | `changeCounts` are **file** counts. Auth is Entra OAuth. Votes: 10, 5, 0, -5, -10 per 05 App. A, but fact-check #43 says the vote values were **not re-checked** (05 line 607) | `stats.changedFiles` only, with additions and deletions `unavailable`. Vote mapping (10, 5 → `approved`; -10 → `changes_requested`; -5 → `changes_requested` as a **[Recommendation]**; 0 ignored) must be re-verified before an ADO adapter ships | **Yes, minor:** per-field `DiffStats` availability, adopted now (ADR-007) |

The ADO stress test found one leak. "All three line stats or none" is a GitHub and GitLab bias. So the domain uses
per-field availability for diff stats from the start. **[Recommendation]**

### 9.7 "Adding a provider" checklist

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

## 10. Analytics definitions

Source: [07 §6](research/07-architecture.md#6-item-10-analytics-definitions) ("6. Item 10: Analytics definitions").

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
  includeOrphaned: boolean;                // default false (§12.4)
  now: InstantUtc;                         // injected for testability
}
```

Routes: `/wrapped/:reportId` (period and filters stored in `report_snapshot.config_json`) and
`/reports/monthly/:yyyy-mm`. For non-year periods: the busiest-month screen is skipped when the range is shorter than
2 months; YoY becomes "previous equal-length period". **[Recommendation]**

`config_hash` covers scope, connections, alias set, **timezone, weekStartsOn, weekendDays and dateBasis** (issue 63).
A changed timezone makes old snapshots "not comparable" instead of silently different. **[Recommendation]**

### 10.1 Default commit scope

**Definition (default "My commits").** A canonical commit counts toward the period when **all** of these hold:

1. **Authorship.** A `commit_attribution` row exists for the developer: at least one observation has a **git author**
   that matches a **confirmed** alias (provider account ID, or commit email in the confirmed set). Name-only matches
   never count. The matched path is stored as `attributionPath` (issue 57). Co-authors do not count toward the
   headline (issue 79).
2. **Not a bot.** Bitbucket `app_user`, a GitHub `[bot]` login, or a GitLab bot user.
3. **Reachability.** `repo_seen_sha.reachable` is set: the SHA is reachable from a current branch tip, computed
   locally after the latest complete run (§12.4 step 5; scope `default_branch` uses `on_default_branch`). Commits that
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
  (**[Verified]** [git-rebase](https://git-scm.com/docs/git-rebase) rev2; `--reset-author-date` / `--ignore-date` change that). The author date tracks
  when the developer did the work.
- 01 §5 found that Git Wrapped's day and month errors came from timezone handling, not from date choice.
- GitLab exposes both dates (**[Verified]** 05 §7). GitHub GraphQL exposes `authoredDate` and `committedDate`
  (**[Verified]** 03 cap table, [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql)). GitHub's `GitTimestamp` keeps the original offset per the review
  **[Inferred]** [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql), not re-checked in rev2.
- Bitbucket's `date` is undocumented (**[Verified]** 04 OQ1), so screens show the manifest's `dateCaveat` until
  OQ-BB1 resolves.
- Late pushes: a commit authored in March and pushed in November is collected because the walk is graph-based, not
  date-filtered (§12.4), and it lands in March. Snapshots taken before the push become stale (§12.5).

**Why all branches by default.** The task asks for all branches. 03's recommendation is default branch only, for profile
parity. This conflict is recorded in §17.3.

**Known limitation.** A squash or rebase merge creates new SHAs. The branch commits and the squash commit on `main`
are then **both** authored by the user and both counted (while the branch exists). SHA dedup cannot detect this by
design, and message or time heuristics are forbidden. The scope options below let the user choose.

| Scope option | Definition | Cost | Double-count risk | Default? |
|---|---|---|---|---|
| **All collected branches** | Union of the history reachable from every branch tip recorded by the latest complete run (rev4) | Per-branch frontier-closure walks; unchanged tips are skipped (§12.4) | Squash and rebase merges count twice while the branch exists | **Yes**, with a per-repo badge [Recommendation] |
| Default branch only ("shipped") | History of the default branch | Cheapest; matches GitHub profile semantics (**[Verified]** 03 §11) | None from squash, but work on unmerged branches is lost | Offered; recommended for squash-merge teams |
| GitHub contributions | `contributionsCollection` totals | One query per year | N/A: a separate metric | Shown separately, never mixed |

Rejected: inferring squash duplicates from PR membership. It needs reliable PR→commit lists on all providers and would
still be a heuristic. Revisit after P5 as an **opt-in, explainable** filter. **[Recommendation]**

### 10.2 Metric definitions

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
| **Total commits** | In-scope canonical commits (§10.1) | `Measured{coverage}`; "at least N" when coverage < 1 | [Recommendation] |
| **Merge commits** | Canonical commits with `isMerge` and attribution to the user | Server-authored Bitbucket merges are not the user's [Assumption] | [Recommendation] |
| **Commits by provider (Venn)** | In-scope commits partitioned by the exact set of providers that observed them (cells such as {GitHub}, {GitLab}, {GitHub, GitLab}); property test: cells sum to the total (issue 78) | Per provider `Availability` | [Recommendation] |
| **Active day** | A civil date with ≥ 1 `ActivityEvent` (commit, PR opened, PR merged, review, review comment). Commits-only is a toggle. | From available sources only; label lists the sources | [Recommendation] |
| **Inactive days** | `coveredElapsedDays − activeDays`; "covered" excludes days with no successful source | `Measured` | [Recommendation] |
| **Avg commits per active day** | `totalCommits / activeDays` | zero-denominator rule | [Recommendation] |
| **Avg commits per week / month** | `totalCommits / elapsedWeeks` and `/ elapsedMonths` (calendar, clipped); "per active week" shown as a second figure | zero-denominator rule | [Recommendation] |
| **Monthly series** | Commits, PRs opened, PRs merged, reviews per month of the period | Months with incomplete cells are marked | [Recommendation] |
| **Breakdowns** | Commits by repo (lineage), provider, month, weekday (normalized), hour | Per-provider coverage per breakdown | [Recommendation] |
| **Longest streak (issue 52)** | `max run of consecutive civil dates in activeDays ∩ [period.start, min(periodEnd−1, today_tz)]`, clipped at both ends. Flags (period-neutral since rev3): `continuesFromPreviousPeriod`, `continuesIntoNextPeriod`, `previousPeriodDataAvailable: Availability<boolean>`. They describe the run reported as longest (ties: the earliest). The dashboard may show the longest unclipped run that overlaps the period, labelled. Golden tests A and B in §16 P3. | Unavailable segments add "may be longer" | [Recommendation] |
| **Current streak** | Consecutive active days ending today or yesterday (grace: today is "still possible") | Only if the last successful sync is within 24 h; else "as of <sync time>" | [Recommendation] |
| **Busiest month** | Month with most in-scope commits; ties → earliest; none if total is 0; skipped for periods < 2 months | Blocked by the coverage rule above | [Recommendation] |
| **Busiest weekday / hour** | Normalized weekday counts; hour histogram of `activityAt` in the developer timezone | Hour needs a real author time; `dateKind:'unknown'` commits included but flagged | [Recommendation] |
| **Busiest day / week** | Single date with most commits; busiest period = max rolling 7-day window | As above | [Recommendation] |
| **Verified commit share** | `verified / commitsWithVerificationAvailable` | `unavailable` on Bitbucket; `not_collected` on GitLab unless opted in | [Recommendation] |
| **Message stats** | Median `messageLength`; conventional-type distribution | Computed from columns that exist even when text is `not_collected` (§11.4) | [Recommendation] |
| **Co-authored commits** | Commits where the user appears only as a `Co-authored-by` trailer; separate metric, never in totals | `not_collected` unless message trailers were parsed | [Recommendation] |
| **PRs authored** | PRs whose author matches a confirmed provider account and `createdAt` is in the period | Per provider | [Recommendation] |
| **PRs merged** | Authored PRs with `mergedAt` in the period. "Merged, date unknown" is a separate bucket, never assigned to a year (issue 73). A `merge_commit_date` earlier than `createdAt` is rejected. | `mergedAtMethod` recorded | [Recommendation] |
| **PRs closed unmerged / open / draft** | Closed unmerged: `state='closed'` with `closedAt` in the period. Open and draft: state as of the last sync | Draft `unavailable` where the provider lacks it | [Recommendation] |
| **PR lifetime** | Cohort: PRs **merged in the period**. `mergedAt − createdAt`; median and p90 (the mean is shown in the details table, §17.3 C13) | "n of m PRs" | [Recommendation] |
| **Avg commits / files / lines per PR** | Over authored PRs with the field available | "n of m PRs" | [Recommendation] |
| **PRs by month / repo** | Counts of authored PRs | — | [Recommendation] |
| **Reviews given** | Distinct canonical PRs **not authored by the user** with ≥ 1 review event dated in the period; event count also reported | GitHub `pullRequestReviewContributions` returns only the latest review per PR (**[Verified]** 03 §9), so `PullRequest.reviews` is used for events. GitLab REST state breakdown is partial (05 §9) | [Recommendation] |
| **Review comments given** | `ReviewComment` rows by the user in the period | `not_collected` where `reviewComments` is unavailable | [Recommendation] |
| **Approvals given** | Approval events with an immutable event date in the period (issue 59) | Approvals without one go to "approved, date unknown", never assigned to a year | [Recommendation] |
| **Authored vs reviewed ratio** | `reviewsGiven / prsAuthored` | zero-denominator rule; only when the sum ≥ 5 | [Recommendation] |
| **Lines added / deleted** | Sum over in-scope **non-merge** commits with stats available; the git author only (K4 covers co-authors); root commits excluded by default with a note | Bitbucket off by default ("not collected (opt-in)"); never estimated | [Recommendation] |
| **Top repositories** | Ranked by in-scope commits over **lineages** (issue 69), tie-broken by PRs and reviews | Private names follow §11.5 | [Recommendation] |
| **GitHub contributions** | `contributionCalendar.totalContributions` and per-day counts, labelled by `semantics.calendarLabel` | Separate metric; GitHub-bucketed days (§17.3) | [Recommendation] |

**PR state mapping (issue 72).** **[Recommendation]**; state names per research files.

| Provider | `open` | `merged` | `closed` (unmerged) |
|---|---|---|---|
| GitHub | `OPEN` | `MERGED` | `CLOSED` (**[Verified]** 03 §8, [gqlschema](https://docs.github.com/public/fpt/schema.docs.graphql)) |
| Bitbucket | `OPEN` | `MERGED` | `DECLINED`, `SUPERSEDED` (**[Verified]** 04 §8, [bb-spec](https://api.bitbucket.org/swagger.json)); `originalState` kept |
| GitLab | `opened`; `locked` mapped to open (treated as a transient state **[Inferred]**) | `merged` | `closed` (states **[Verified]** 05 §8) |

**Repo lineages (issue 69).** A lineage is a connected component of user-confirmed `mirror_set` and `lineage` groups.
Repos whose in-scope SHA sets are identical, or one a subset of the other, are grouped for display only and get a
"suggested mirror" badge. Repo-level metrics (top repos, Deep Diver, new repos, Explorer) run over lineages.
**[Recommendation]**

### 10.3 Dedup pseudo-code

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

### 10.4 Identity matching rules

| Rule | Behaviour | Tag |
|---|---|---|
| Connected account | The connection's `externalUserId` is a **confirmed** alias, created automatically | [Recommendation] |
| Provider-verified emails (issue 23) | GitHub, Bitbucket and GitLab `/user/emails` entries marked verified start as **suggested**, pre-ticked in a first-run review with "confirm all". Unverified ones start unticked. Changed from rev1's auto-confirm (§17.3 C14) | [Recommendation]. Bitbucket emails endpoint: 04 strategy section. GitLab scope: 05 Q9 |
| Observed commit emails | Emails seen on commits with no linked user are listed as **suggested**, with commit and repo counts. Available for all repos walked unfiltered (§12.4), because those walks store other people's minimal rows too | [Recommendation] |
| `noreply` addresses | GitHub `ID+login@users.noreply.github.com` is suggested when the ID matches the account | [Assumption]: format not in 03; OQ-GH7 |
| Name-only | Never matched (02 §4.4) | [Recommendation] |
| Retroactivity (issues 3, 49) | Confirming or rejecting an alias recomputes `commit_attribution` from stored rows **without a re-walk** for unfiltered repos (newly attributed SHAs get one small stats batch, §12.4 step 4). For repos in filtered mode (§12.4), confirming an alias changes `authorFilterHash`, which enqueues a targeted re-walk of the new email pass with lower bound `rangeStart − 30 d`, never the watermark (rev3); the UI shows "updating N repos" | [Recommendation] |

### 10.5 Year-over-year

A YoY delta is shown only when the two periods are **comparable**:

- Same scope option, same `config_hash` inputs except the period, and the same connections (or the user accepted
  "connections differ").
- Both periods have commit coverage ≥ 0.9 and are inside every provider's retention window.
- The previous value is ≥ 10 (issue 66).
- An incomplete year compares year-to-date against the same calendar range of the previous year (issue 67).

Otherwise the UI shows the two absolute numbers with a "not directly comparable: <reason>" note. Thresholds are
**[Assumption]**. The rest is **[Recommendation]**.

### 10.6 Language methodology

The inputs are per-repo composition snapshots. GitHub's is current composition (**[Verified]** 03 §10). GitLab's and
Bitbucket's are **[Inferred]** current (05 Q7; 04 §10). ODW stores dated snapshots (§8.2), so trends exist only across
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

### 10.7 Insight rules

Insights are templated sentences, produced only when the precondition holds. **[Recommendation]**. Thresholds are
**[Assumption]**, tuned in P5. Thresholds are written as **lift** over a uniform baseline (issue 74). One night window
is shared with the archetypes: **22:00-03:59** local (6 h, baseline 25 %). Weekend days come from settings (default
Sat/Sun, from locale). Templates print the actual window.

| Insight | Precondition | Template |
|---|---|---|
| Peak month | total ≥ 20; ≥ 3 active months; peak ≥ 1.5 × median over **active** months (issue 66) | "Your busiest month was {month} with {n} commits, {x}× your typical month." |
| Busiest week | ≥ 4 active weeks; max rolling 7-day window ≥ 2 × median 7-day window | "Your busiest stretch was {start}–{end}: {n} commits." |
| Weekend share | active days ≥ 30; `weekendShare / (weekendDaysElapsed / elapsedDays) ≥ 1.4` | "{p}% of your commits landed on {weekendLabel}." |
| Night work | ≥ 50 commits with author time; `nightShare / 0.25 ≥ 1.4` | "{p}% of your commits came between 22:00 and 04:00." The share is taken over commits with a recorded author time, so when some commits only carry a committer time the sentence names that basis: "{p}% of your commits with a recorded author time …". When more than the hidden share of commits have no known date kind, the Wrapped hours screen is hidden and this insight is left out of Wrapped as well |
| Streak | longest streak ≥ 7 | "You kept a {n}-day streak from {start} to {end}." (+ ", carried over from the previous period"); when the streak may be longer (some days around it could not be collected), "You kept a streak of at least {n} days from {start} to {end}.", the same qualifier as the glance tile and the share card |
| Review balance | reviews ≥ 10 and ratio ≥ 1.5 | "You reviewed {r} PRs, more than you opened." |
| Fast merges | merged PRs ≥ 10 | "Half of your PRs merged within {median}." |
| Polyglot | ≥ 4 languages with share ≥ 5 %, language coverage ≥ 0.7 | "You worked across {k} languages, each at least 5% of your activity-weighted repository mix." |
| Top language | language coverage ≥ 0.7 | "{lang} was your most common detected language ({p}% of activity)." only when it strictly leads the next named language (share and printed percent) and the year is not quiet; otherwise "{lang} made up {p}% of activity in your repositories' language mix." `{p}` is the languages screen row percent (largest remainder), and unknown-language activity is never ranked against |
| Top repo | commit coverage gate passes | "{repo} got {p}% of your commits." |
| Top provider | ≥ 2 providers with activity; share of deduplicated commits (Venn) | "Most of your commits ({p}%) were on {provider}." (over 50%) or "The largest share of your commits ({p}%) was on {provider}." The share card's provider band splits per-host commit counts (it sums to 100%), so with commits seen on two hosts its share is lower; with no overlap both read the same percent |
| New repos (issue 68) | Per repo: decidable only if `rangeStart ≤ period.start − 1 year` or repo `createdAt` is in the period; emit only when ≥ 80 % of active repos are decidable and ≥ 3 qualify | "You started contributing to {k} new repositories." |
| YoY | comparable (§10.5) and \|Δ\| ≥ 20 % | "{Up/down} {p}% from {previous period}." |

Tone rules: never shame ("you only…" is banned); negative deltas use neutral wording; every volume insight carries the
caption rule "volume is not quality" in the details view. **[Recommendation]**

### 10.8 Archetype rules

Evaluated in priority order; **first match wins**. Each needs minimum data. Fallback: "Builder". Night and weekend
rules use the §10.7 lift definitions.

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

### 10.9 Missing-data semantics (summary)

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

## 11. Security and privacy model

Source: [07 §7](research/07-architecture.md#7-item-11-security-and-privacy-model) ("7. Item 11: Security and privacy model").

### 11.1 Trust boundaries and STRIDE-lite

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
| **S**poofing | Someone on the network reaches the ODW UI | Auth is always on (no `AUTH_MODE=none`, §17.3 C15). Better Auth, passkey + password, `disableSignUp`. Bind to `127.0.0.1` by default; public exposure needs a TLS reverse proxy. `Host` validated on **every** request against `ODW_PUBLIC_URL` / `ODW_ALLOWED_HOSTS` (DNS rebinding) | [Recommendation] (stack from 14 §6) |
| S | OAuth callback CSRF or code injection | `state` (random, single-use, 10 min TTL, bound to the session) plus PKCE S256 where supported. Exact-match redirect URI | [Recommendation] |
| **T**ampering | A modified DB file or backup injects data | Out of scope: whoever can write `/data` owns the instance. AAD binding stops ciphertext from being swapped between rows | [Recommendation] |
| T | A malicious provider response, e.g. a compromised self-managed GitLab | zod validation of every DTO. `HttpClient` host pinning, manual redirects and `baseUrl` checks (§9.5). Response size caps. No HTML rendering of provider strings | [Recommendation] |
| **R**epudiation | "Did ODW write to my repo?" | Route **allow-list** in `HttpClient` (below), unit-tested. An outbound audit log keeps method, host and route id, never query values or tokens | [Recommendation] |
| **I**nformation disclosure | Tokens in logs, errors, crash dumps | Typed log serializers; pino `redact` only as a backstop (§11.7). No telemetry | [Recommendation] |
| I | Share output leaks a private repo name or email | `ShareViewModel` built by allow-list (§11.5) | [Recommendation] |
| I | DB file or backup copied off the machine | Tokens are encrypted with a key in a separate file on a separate volume, so a DB-only or backup-only leak does not expose tokens. Private metadata in the DB and in Litestream replicas is **plaintext** (§11.6) | [Recommendation] |
| I | Source code fetched by accident | **Route allow-list** (issue 86): each manifest lists every allowed `{category, method, pathPattern, query}`; `HttpClient` rejects anything unlisted, including query parameters and values the route does not allow (fail closed; rev3). GraphQL accepts only build-time **persisted queries** whose hash is registered by the adapter; a schema-aware test asserts that no registered query selects `Blob`, `Tree`, `text` or `object(expression:)`. 03 §4 notes that Contents: read technically allows file reads | [Recommendation]; [Verified] risk 03 §4 |
| **D**enial of service | Huge account (10k repos) | Streaming pages; per-sync caps with a UI warning; large-repo filtered mode (§12.4); SQLite size alert; CPU-heavy analytics in `worker_threads` | [Recommendation] |
| D | Provider bans the token for abuse | Governor (§9.4), backoff, concurrency ≤ 4 | [Recommendation] |
| **E**levation | XSS steals the session | Strict CSP. The API never returns tokens. Re-auth for "export data", "delete everything" and "rotate keys" | [Recommendation] |
| E | Dependency supply chain | pnpm lockfile, `pnpm audit` in CI, no runtime plugin loading, no Octokit plugins (issue 99), minimal image, `USER node`, read-only root FS | [Recommendation] (14 §12) |

**Route categories** (issues 86, 87). Each `allowedRoutes` entry has a category, and each caller may use only its
category: sync code uses `read` and `graphql_read`; the connections module uses `token` (code exchange, refresh) and
`revoke`. Example: GitHub `revoke` = `DELETE /applications/{client_id}/token` and `DELETE
/applications/{client_id}/grant` with Basic auth `client_id:client_secret`; the docs say "Do not send an
Authorization: Bearer header" **[Verified]** [gh-oauth-apps-api](https://docs.github.com/en/rest/apps/oauth-applications) (rev2). Where a provider has no documented revoke
(Bitbucket, OQ-SEC1), the UI shows "revoke manually at <url>". The local credential is deleted even if revocation fails.
**[Recommendation]**

### 11.2 Data inventory and classification

| Data | Source | Class | Stored by default? | At rest |
|---|---|---|---|---|
| Instance app credentials (OAuth client ID/secret, GitHub App private key) | env or `*_FILE` only (issue 98) | **Secret** | **Never written to the DB** | Operator's env / secret files |
| Per-connection secrets: `provider_credential` fields `access_token`, `refresh_token`, `api_token`, `basic_username` (Bitbucket email) | User / OAuth | **Secret** | Yes (required) | AES-256-GCM (§11.3); all deleted on disconnect |
| Admin credentials (passkey public key, password hash) | User | Secret | Yes | Better Auth (hash) |
| Provider account ID, username, avatar URL | API | Personal | Yes | Plain |
| Emails (account, commit author, `repo_seen_sha` authors) | API | **Personal / sensitive** | Yes. Needed for attribution and suggestions | Plain in DB; never in share output |
| Repo names, descriptions | API | Confidential (private repos) | Yes | Plain; redacted in shares |
| Commit SHA, dates, parents, stats, message length, conventional type, co-author refs | API | Internal | Yes | Plain |
| Commit messages | API | **Confidential** | **No** by default (`not_collected`); `store` is opt-in | §11.4 |
| PR titles | API | Confidential | Configurable, default `store` for local listing | §11.4 |
| PR descriptions, comment bodies, diffs, file paths, source code | — | — | **Never collected**; Bitbucket diffstat paths are reduced to sums inside the adapter (issue 18) | — |
| Raw API responses | — | — | **Not stored** (`raw_cache` removed, issue 88) | — |
| Sync logs | System | Internal | Yes, 14-day rotation | Typed serializers |

All classifications are **[Recommendation]**.

### 11.3 Encryption at rest and key management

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
     dropped (§17.3 C16).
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

### 11.4 Sensitive-field toggles

Rev2 (issue 90): the HMAC mode was removed. Everything it enabled (length, conventional type, co-authors) is now
parsed at ingest into its own columns, and the text is then kept or dropped.

| Field | `store` | `not_collected` | Default |
|---|---|---|---|
| Commit message | Full text | Text discarded after parsing `messageLength`, `conventionalType`, `coAuthors` | **`not_collected`** |
| PR title | Full text (dashboard lists, local only) | Nothing | `store` (never shared) |
| Commit author email | Always stored (attribution) | — | Never exported to shares |
| Repo description | Full | Nothing | `store` |

Switching `store` → `not_collected` nulls the text in existing rows (with a warning), then runs the §11.6 secure-delete
steps. Switching back takes effect on the next sync. **[Recommendation]**

### 11.5 Share and export redaction defaults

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

### 11.6 Deletion and backups

| Action | Effect |
|---|---|
| Disconnect a connection | `AuthStrategy.revoke` where available (GitHub: §11.1 route categories), else a manual-revoke link (OQ-SEC1). Delete all `provider_credential` rows of the connection. Ask whether to keep or delete collected data |
| Delete a connection's data | Cascade delete of observations, `repo_seen_sha`, PRs, reviews, checkpoints for that `connection_id`. Rebuild canonical rows (§10.3 rebuild diff). Snapshots that reference it are marked stale |
| Delete everything | Drop all tables, `VACUUM`. Docs remind the user to delete backups |
| Export my data | JSON export of domain rows (no secrets), behind re-auth |

**Forensic traces (issue 92).** SQLite's `secure_delete` "is normally off", and applications "that wish to avoid
leaving forensic traces ... should enable the secure_delete pragma ... or else run VACUUM" **[Verified]**
[sqlite-pragma](https://www.sqlite.org/pragma.html) (rev2). ODW sets `PRAGMA secure_delete=ON` at connection open and runs `PRAGMA
wal_checkpoint(TRUNCATE)` after disconnect, delete or a toggle downgrade. **[Recommendation]**

**Backups.** Default: a scheduled local `VACUUM INTO /backups/odw-<date>.db` with N-day rotation (N = 7
[Assumption]). Litestream is **opt-in**, with a docs warning that replicas hold plaintext private metadata and keep
deleted data until their retention expires; encrypt the target storage (Litestream's own encryption support not
checked, OQ-SEC3). The key file is backed up separately (14 line 97). **[Recommendation]**

### 11.7 Hardening defaults

| Area | Default | Tag |
|---|---|---|
| Auth | Always on, single user. Better Auth with passkey or password; `disableSignUp: true` after the first admin exists | [Recommendation] |
| First-admin bootstrap (issue 95) | Primary: `odw admin create` CLI via `docker compose exec`. Fallback setup token: written to `/data/setup-token` with mode 0600, single-use, expires after 30 min, never logged | [Recommendation] (resolves rev1 OQ-STACK1) |
| Session cookie | `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, 7-day sliding expiry, rotated on login | [Recommendation] |
| CSRF | `SameSite=Lax` + `Origin` check on every non-GET + `Content-Type: application/json` required on API writes. No double-submit token | [Recommendation] |
| Host validation | Every request, GET included, against `ODW_PUBLIC_URL` / `ODW_ALLOWED_HOSTS` | [Recommendation] |
| CSP | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'` (only if Motion needs it, OQ-UI2); `img-src 'self' data: blob:` (avatars proxied, §9.5); `connect-src 'self'`; `frame-ancestors 'none'`; `base-uri 'none'`; `form-action 'self'` plus provider authorize hosts | [Recommendation] |
| Other headers | HSTS (behind TLS), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, minimal `Permissions-Policy` | [Recommendation] |
| TLS | Terminated at a reverse proxy. `X-Forwarded-*` trusted only from a configured proxy CIDR | [Recommendation] |
| Bind | `127.0.0.1:3000` by default in compose | [Recommendation] |
| Login throttling | 5 failed attempts per 15 min per IP, then backoff | [Assumption] (values) |
| Telemetry | **None.** No outbound calls except to configured providers | [Recommendation] (BRIEF) |
| Logs (issue 91) | Provider errors, requests and job payloads are never passed to the logger directly. Only typed serializers (`serializeProviderError`, `serializeJob`, `serializeRequest`) with allow-listed fields. pino `redact` is a backstop with explicit deep paths (`*.headers.authorization`, `err.request.headers.authorization`, `*.token`, `*.access_token`, `*.refresh_token`, `*.client_secret`, `commit.message`, `pr.title`); no blanket `*.message`. A P2 test seeds tokens at depth ≥ 3 and asserts they are absent | [Recommendation]; pino redact path semantics **[Inferred]** per review, not re-checked |

---

## 12. Synchronization architecture

Source: [07 §8](research/07-architecture.md#8-item-12-sync-architecture) ("8. Item 12: Sync architecture").

### 12.1 Options considered

| Option | Verdict |
|---|---|
| **SQLite `sync_job` table, one in-process worker loop, boot requeue, croner for schedules** | **Chosen.** No extra services, survives restarts, testable. One process only; no leases or heartbeats (issue 96). (14 §4) [Recommendation] |
| pg-boss | Needs PostgreSQL; ODW is SQLite-only in v1 (14 §4) |
| BullMQ / Redis, or any broker | Violates "no Redis or brokers". One user, about 10⁴ requests a day |
| In-memory queue (p-queue only) | Loses work on restart, and there is no resume |
| Webhooks | Needs a public endpoint and admin rights on repos. Not used in v1; polling only |

### 12.2 Job model

**Sync defaults (issue 16).** Initial range = current year + previous year (so YoY and "continues from last year" work
on day one). Scheduled sync every 6 h [Assumption]; "Sync now" any time. The read path (dashboard, Wrapped, share)
**never calls providers**; a P3 test asserts zero outbound requests while rendering. **[Recommendation]**

| Job type | Unit of work | Enqueued by | Dedupe key |
|---|---|---|---|
| `connection.discover` | `validateConnection`, list repos, owners and branch tips. Mark `accessState` | "Sync now", schedule, connect | `discover:<conn>` |
| `repo.commits` | Per-branch walks of one repo (§12.4); behaviour chosen by `semantics.commitWalk` | `discover` (fan-out, rev4: only repos whose branch set or any branch tip differs from the last complete run, a deleted branch included, or whose last run was incomplete) | `commits:<repo>` |
| `prs` | Authored PRs: connection-level when `semantics.prListing='viewer_authored'`, else per repo | `discover` | `prs:<conn or repo>` |
| `pr.details` | Reviews, review comments, PR commits, merged-at activity for PRs whose `updatedAt` moved | after `prs` | `prd:<canonical pr>` |
| `repo.languages` | Language snapshot | `discover` when `pushedAt` changed, plus monthly | `lang:<repo>` |
| `commit.stats` | Stats for the user's authored SHAs (GitHub batch, opt-in Bitbucket diffstat); for SHAs promoted after an alias confirmation, every column the minimal row lacks (§12.4 step 4) | after `repo.commits` | `stats:<repo>:<batch>` |
| `connection.calendar` | GitHub `contributionsCollection` for one year | daily (current year); monthly or alias change (past years, §10.9) | `cal:<conn>:<year>` |
| `reconcile` | Sweeps (§12.5) | schedule | `recon:<repo>:<kind>` |
| `analytics.rebuild` | Rebuild canonical rows, `commit_attribution`, `ActivityEvent`, report cache | sync completion, alias change | `rebuild:<dev>` |
| `secrets.rotate` | Re-encrypt with the newest key | admin | `rotate` |

Token refresh is **not** a job: the connections module refreshes lazily when `expires_at < now + 5 min`, single-flight
per connection in process (§6.2). **[Recommendation]**

**Claiming.** One process, one worker loop. A job is claimed with `UPDATE sync_job SET state='running', attempt =
attempt + 1 WHERE id = (SELECT id … WHERE state='queued' AND run_after <= :now ORDER BY priority, run_after LIMIT 1)
RETURNING *`. On boot, every `running` row is set back to `queued` (the previous process is gone). The loop runs up to
4 jobs in parallel; a job gets a slot only if its connection has fewer than 2 running jobs. **[Recommendation]**

### 12.3 State machines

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

### 12.4 Commit walks, checkpoints and incremental strategy

Rev2 rewrites this section as one unit (issues 3, 49, 50, 51, 53, 54, 55, 64, 82). Rev1 walked GitHub history
**filtered by author** and **bounded by date**, then stopped by watermark. That broke three things: emails confirmed
later were never fetched (49), commits authored months ago but pushed late were skipped (50), and force-pushed-away
commits kept counting (51). Rev3 fixes the findings of an independent verification ([07 §18.1](research/07-architecture.md#181-rev3-independent-verification)): walks are crash-safe
(`closed` rows), the boundary has hysteresis, reachability is a local traversal, and filtered-mode and alias
re-walks are bounded by `rangeStart`. Rev4 fixes a second verification ([07 §18.2](research/07-architecture.md#182-rev4-second-independent-verification)): a Bitbucket fallback without
`exclude`, the walk tip in `queryHash`, fan-out on any branch change, and reachability from recorded tips.
**[Recommendation]** for the whole design below.

**Walk model: per-branch frontier closure.**

1. `discover` lists branch tips (GitHub `refs(refs/heads/)`, Bitbucket `refs/branches`, GitLab
   `/repository/branches`; §7). The **walk tip** (rev4) is the SHA this listing returns for the branch; the same SHA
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
     the full re-walk sweep (§12.5), which clears `closed` on rows with `committer_date ≥ sweepStart` when it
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
        stream before it (§17.1 K12(d)).

     No cap closes rows silently. Treating excluded parents as boundaries instead (rejected) is safe only if each
     lies below a boundary of main's completed walk, and nothing proves that without a request: `exclude` is
     resolved when the request runs, so main may have moved since its walk, and in case A the empty stream does
     not say why the tip is absent.
   - **Why K = 100.** It equals one GitHub page, so hysteresis costs about one extra page per line of history. A
     run of ≥ K commits with falsely old committer dates still hides their ancestors (§17.1 K12).
   - **Range changes.** Moving `rangeStart` earlier clears `closed` and `lastTipSha` for the repo in one UPDATE;
     moving it later needs nothing.

   This bounds the initial walk and still reaches every commit newer than the boundary, including late-pushed old
   author dates (issue 50).
4. Full `CommitObservation` rows are written for SHAs whose author matches **any** alias (confirmed or suggested);
   stats are fetched afterwards only for SHAs attributed to the user (batched; §12.2 `commit.stats`). When an alias is
   confirmed later, matching `repo_seen_sha` rows are promoted to observations from stored data, and one small
   `commit.stats` batch fills every column the minimal row lacks (stats, message-derived columns, verification,
   raw author date and offset), so a promoted row equals the row a fresh sync would write. The minimal row stores
   `committer_date`, so `dateBasis='committer'` (§10.1) works for promoted rows. No re-walk is needed for
   unfiltered repos (issues 3, 49); filtered repos re-walk from `rangeStart − 30 d` (below).
5. **Reachability (rev3, issue 51; rev4).** A run of a repo is **complete** only if the branch listing paged to
   its end and every listed branch's walk completed; an interrupted `refs` listing makes the run incomplete. A
   complete listing drops the checkpoints of branches it no longer contains; an incomplete one drops nothing. After
   a complete run, a local traversal over stored `parents_json` from the `lastTipSha` each completed walk recorded
   (not the live tips) sets `reachable` on every row it reaches and clears it on all others; it passes through
   boundary rows. A second traversal from the default branch's recorded `lastTipSha` sets `on_default_branch` on the
   default branch's own window: the rows a from-scratch walk of that tip alone labels (`old_run` recomputed from
   the tip with every stored walk state ignored), boundary rows included, without following a boundary's parents
   (P2 amendment P2-A1). Rows below that window that an earlier, deeper walk kept or that a page fetched past a
   boundary are therefore not marked, which a fresh sync would not mark either (§17.1 K12). Both traversals end at
   unstored parents and make no requests. New rows start with `reachable = 1`; only a complete run clears it.
   Given the stored graph, the result depends only on the recorded tips; for every SHA a
   fresh sync would store, it does not depend on the order or schedule of earlier runs (§16 P2; §17.1 K12).
   Unreachable rows are kept and not counted by default (§10.1 rule 3). Filtered repos
   use the rule under **Filtered mode** below.

**Why this terminates and is complete.** A branch walk ends when its pending set is empty: every path from the tip
reaches a row that is stored and closed, a boundary, or a root. A late-pushed branch reaches closed history at its
fork point, so all its new commits are visited whatever their dates. If the cursor is lost, the walk restarts from
the tip: stored open rows are re-streamed, which costs at most the pages already fetched. After 3 restarts without
completion, or when a repo's runs stay incomplete for 5 consecutive runs (rev4) [Assumption: both limits], the job
raises `SyncIssue('walk_not_converging')` (§17.1 K12). Cost-capped runs count as incomplete, so a very large first
Bitbucket sync can raise it alongside `heuristic_stop`. **[Recommendation]**

**Per provider.**

| Provider | Walk | Ordering and filters | Tag |
|---|---|---|---|
| GitHub | `Repository.ref(name).target.history(first: 100, after:)` per moved branch, **no `since`, no `until`, no author filter** in the default (unfiltered) mode | GraphQL connection; frontier closure terminates | Endpoints **[Verified]** 03 §7. Unfiltered walk and cost: **[Recommendation]**, cost OQ-PERF1 |
| GitHub, large repos | If a repo's unfiltered volume exceeds a threshold (default 20,000 commits/year [Assumption], OQ-PERF2), switch that repo to **filtered mode**: primary filter `author:{id}` (issue 55), plus one pass per confirmed email not linked to the account (`author:{emails:[…]}`); routine runs use `since = highWatermark − 30 d`; a **rangeStart-bounded re-walk** (`since = rangeStart − 30 d`, every branch and pass) runs weekly and inside the monthly sweep [Assumption]; no `until` | `CommitAuthor{id, emails}`, "id takes precedence" **[Verified]** 03 §7. A coverage caveat is shown on the repo. Alias confirmation changes `authorFilterHash` and enqueues a targeted re-walk of the new email pass with lower bound `rangeStart − 30 d`, never the watermark (issue 49) | [Recommendation] |
| Bitbucket | Per branch from `refs/branches`: `/commits?include=<branch>&exclude=<mainbranch>` for non-main branches, `/commits?include=<mainbranch>` for main; a non-main branch whose excluded stream ends with M ≠ ∅ is re-walked with `include=<branch>` only (step 3, rev4) | Topological, newest first, "similar to git log --all" for `/commits/` **[Verified]** [bb-spec](https://api.bitbucket.org/swagger.json) (rev2; issue 53). No date filter (04 §7). Frontier closure applies directly. The rev1 "page of old commits" rule is now only a **cost cap**, emitting `SyncIssue('heuristic_stop')`; a capped walk stays incomplete and resumes next run (step 3) | `include`/`exclude` **[Verified]** [bb-spec](https://api.bitbucket.org/swagger.json); per-branch use **[Recommendation]** |
| GitLab (P7) | Per branch from `/repository/branches`: `/repository/commits?ref_name=<branch>&per_page=100` | No `since` (a server-side date filter would drop commits from the parent chain, so step 3 could not complete) and never `until` (issue 54); frontier closure as above | **[Verified]** 05 §7, §12; [gl-branches](https://docs.gitlab.com/api/branches/) |

**Filtered mode (rev3).** An author-filtered history does not return other authors' parents, so steps 3 and 5 do
not apply: a filtered walk pages until the provider's stream ends, and every returned row gets
`seen_run_id = runId`. Reachability comes only from the latest complete rangeStart-bounded re-walk of all branches
and passes (complete includes a complete branch listing, as in step 5; rev4): returned rows get `reachable = 1`, and rows whose author **and** committer dates are both
≥ `rangeStart − 30 d` but that were not returned get `reachable = 0`, whichever date `since` filters on (03 OQ4,
**[Unverified]**). The default-branch pass sets `on_default_branch` the same way. Routine runs and targeted
re-walks never clear reachability. Routine filtered runs skip a branch whose tip equals `lastTipSha`;
re-walks do not. Residual risk: late pushes older than the routine window, and force-pushes,
show up to 7 days late (§17.1 K13). **[Recommendation]**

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
| GitHub PRs | `viewer.pullRequests(states: all, orderBy: CREATED_AT DESC)`, stop at `createdAt < rangeStart` | `orderBy: UPDATED_AT DESC`, stop at `updatedAt < highWatermark − overlap` (issues 38, 61); open PRs re-fetched each run | `orderBy` fields **[Verified]** 03 §8; authored semantics **[Inferred]**, client-side `author.id` filter (§7) |
| GitHub reviews | `PullRequest.reviews` per PR via `pr.details`; review contributions per year as a cross-check | Year windows are aligned to the **developer timezone** (`from`/`to` = local midnight converted to UTC). The previous year is refreshed until Jan 15 to catch late data (issue 62) | **[Verified]** 03 §9; windows [Recommendation] |
| GitHub calendar | One `contributionsCollection(from, to)` per calendar year (≤ 1 year span) | Current year daily; past years monthly or on alias change | **[Verified]** 03 §11; span observed live, not in docs (01 §4.2) |
| Bitbucket PRs | Per repo `/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&q=updated_on>=…&fields=%2Bvalues.participants&pagelen=50` | `q=updated_on>={highWatermark − overlap}` | **[Verified]** 04 §8, strategy |
| Bitbucket merged-at, reviews | `/pullrequests/{id}/activity` for merged PRs or PRs with the user as participant | Only PRs whose `updated_on` moved | **[Verified]** 04 §8-§9 |
| Bitbucket line stats (opt-in) | `/diffstat/{sha}` for the user's own non-merge commits; summed in the adapter | New SHAs only | **[Verified]** 04 §7, strategy. Opt-in [Recommendation] |
| GitLab MRs (P7) | `/merge_requests?scope=created_by_me&created_after` + per-project MRs for reviews | `updated_after` | **[Verified]** 05 §8 |
| All: languages | On first sight | When `pushedAt` / `updated_on` changed, plus a monthly snapshot | [Recommendation] |

### 12.5 Reconciliation sweeps

| Sweep | Schedule | Action |
|---|---|---|
| Reachability | Every complete commit run | §12.4 step 5: local traversal, no requests. Filtered repos use their rangeStart-bounded re-walk (§12.4 Filtered mode). Unreachable SHAs are kept, flagged, and excluded by default |
| Filtered re-walk | Weekly, and inside the monthly full re-walk [Assumption] | `since = rangeStart − 30 d` on every branch and pass of a filtered repo; recomputes its reachability (§12.4) |
| Full re-walk | Monthly, plus on demand ("Rebuild year") | **Sweep years** (rev3): the current year, the previous year, and every year named by a "Rebuild year" request or by a report created since the last sweep (years in the developer timezone). A sweep year before `rangeStart` first moves `rangeStart` (§12.4 step 3). With `sweepStart` = Jan 1 of the oldest sweep year − 30 d, the sweep clears `closed` on stored rows with `committer_date ≥ sweepStart` when it starts and treats them as unstored until the walk returns them again, so step 3 re-streams that part of every branch, even when its tip is unchanged; older closed rows stay stops. Detects missed history after outages |
| PR reconcile | Weekly | Re-fetch PRs open at the last sync; replace derived reviews per canonical PR (§8.3) |
| Snapshot staleness | After every rebuild | Snapshots whose numbers would change (late pushes, deletions, alias changes) get a "stale: N commits changed" note (§10.3) |
| Access check | Every discover | Repos missing from discovery for 2 consecutive runs **and** returning 404 → `accessState='lost'` |

**[Recommendation]**

### 12.6 Retries, backoff, governor interaction

- **Transient errors.** Exponential backoff with full jitter: base 2 s, factor 2, cap 15 min, max 6 attempts. Then
  `failed`, with a `SyncIssue`.
- **Rate limits.** `RateLimited` errors do **not** consume attempts. The job moves to `waiting` with
  `run_after = resetAt`. Without `resetAt` (Bitbucket), it waits for the governor's estimate, at least 60 s
  (**[Verified]** [rest-rl](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) for GitHub secondary limits).
- **Per-request retries** inside `HttpClient`: at most 2 immediate retries on network errors and 502/503/504. There is
  no Octokit and no throttling plugin; the governor is the only waiting mechanism (issue 99).

All values are **[Assumption]** tunables, not provider facts.

### 12.7 Error handling table

| Case | Detection | Job effect | Connection effect | User-visible message |
|---|---|---|---|---|
| **401** | Status 401, or OAuth `invalid_token` | One single-flight refresh, then retry; else `blocked_auth` | `needs_reauth` | "{displayName} connection expired. Reconnect." |
| **Refresh revoked** | `invalid_grant`, or refresh token expired (Bitbucket: 3 months unused, **[Verified]** 04 §2) | `blocked_auth` for all jobs of the connection | `needs_reauth`; credential rows cleared | "Access was revoked or expired" |
| **PAT pending approval** | `validateConnection` sees only public resources for a fine-grained PAT targeting an org (03 line 90) | Private repos skipped | `pending_approval`, `SyncIssue('pat_pending_approval')` | "Your token awaits org approval; only public repos are visible" |
| **403, permission** | §9.3 rows 5 and 11 | Job `partial` for that repo | `SyncIssue('missing_scope')` | "Token lacks permission X for repo Y" with a fix link |
| **403, SSO or org policy** | §9.3 row 4 | Repo or org skipped | `SyncIssue('sso_required')` | "Authorize this token for SSO in org Z" |
| **Rate limit** | §9.3 rows 1-3, 6-7, 10, 12 | `waiting` | `rate_limited`, ETA shown | "Paused until 14:05 (GitHub rate limit)" |
| **404** | Known repo or PR | Repo → recheck on next discover; PR → mark deleted | `SyncIssue('access_lost')` after confirmation | "Repo no longer accessible. Data kept." |
| **5xx / GraphQL timeout** | 500-504 | `retry_scheduled`; GraphQL page size halved | none unless persistent | Only after the final failure |
| **Network** | DNS, ECONNRESET, TLS, timeouts | `retry_scheduled` | After 3 failed runs: `error` | "Cannot reach gitlab.example.com" |
| **Repo deleted** | Discovery missing + 404 | Jobs cancelled | `accessState='deleted'`; history kept | Badge on the repo |
| **Bitbucket workspace-scoped token** | 403 on other workspaces' repos | Workspace skipped | `SyncIssue('workspace_scope')` | "This token only covers workspace W" — detection rule **[Assumption]** (04 line 341 [Inferred]; issue 47) |
| **Partial GraphQL data** | `data` + `errors` | Page accepted; paths recorded | `SyncIssue` | In "sync details" |
| **Schema mismatch** | zod failure | `failed` (no retry) | `SyncIssue('adapter_bug')` | "Unexpected response from provider; please report" |

**[Recommendation]**. Detection details are in §9.3.

### 12.8 Provider isolation, idempotency, cancel and resume

- **Isolation.** Each connection has its own job slots (≤ 2 running) and failure state; governor buckets are per
  provider user (§9.4). One provider's 429 or outage never blocks another provider. **[Recommendation]**
- **Idempotent upserts.** Natural keys (§8.2). `ON CONFLICT DO UPDATE` sets only provider-owned columns, never
  user-owned ones (exclusions, alias confirmations, groups). Immutable facets (createdAt, isFork, mergedAt) merge
  monotonically and raise `immutable_field_changed` instead of being overwritten (§10.3, issue 65). Canonical tables
  are derived and rebuildable.
  **[Recommendation]**
- **Cancel.** "Cancel sync" aborts the run's `AbortController`; in-flight fetches abort; jobs move to `cancelled`;
  checkpoints keep the last committed cursor.
- **Resume.** A resumed walk starts from the persisted cursor if its `queryHash` matches and it is younger than a TTL
  (GitHub cursor lifetime is not documented, **[Assumption]**); otherwise it restarts that branch walk from the tip.
  Rows of the lost attempt are open, not stops, so they are re-streamed; a restart costs at most the pages already
  fetched (§12.4 step 3). **[Recommendation]**
- **Restarts.** One process (issue 96). On boot, `running` jobs are requeued. Splitting web and worker into separate
  containers is out of scope for v1. **[Recommendation]**

---

## 13. UI/UX concept

Source: [07 §9](research/07-architecture.md#9-item-13-uiux-concept) ("9. Item 13: UI/UX concept").

### 13.1 Information architecture

| Route | Purpose | Notes |
|---|---|---|
| `/setup` | First-run wizard: admin account (or `odw admin create`), confirm the key file is backed up, timezone, first connection, first-run email review (§10.4) | Closed after completion |
| `/` Dashboard | Period selector (year, month, custom), provider and repo filters, KPIs, heatmap, charts, per-provider panels | Default landing; reads local data only |
| `/wrapped/:reportId` | Full-screen story (11 screens); period and filters stored in `report_snapshot.config_json` (issue 4) | Keyboard, swipe and click navigation |
| `/reports/monthly/:yyyy-mm` | Monthly report: same metrics over a one-month period; screens with unmet preconditions skipped | |
| `/wrapped/:reportId/share` | Share composer with privacy toggles and a live preview | PNG card or static HTML export (§11.5) |
| `/repos` | Repo table: include or exclude (SHA-set or this copy), scope per repo, access state, filtered-mode badge, groups (mirror sets, lineages) | |
| `/identity` | Aliases: confirmed, suggested, rejected, with evidence counts | Changes trigger `analytics.rebuild` |
| `/connections` | Connect or disconnect, capabilities per connection (N/C/U with reasons), token expiry, opt-ins declared by the manifest (e.g. Bitbucket line stats) | |
| `/sync` | Runs, jobs, issues, rate-limit ETA, "Sync now", "Cancel", "Rebuild year" | |
| `/settings` | Privacy toggles (§11.4), share defaults (§11.5), theme, motion, data export and delete | Re-auth for destructive actions |
| `/about-data` | Plain-language methodology: scope, dates, dedup, languages, calendar vs commits | Linked from every caveat chip (02 §3 L8 "About this data") |

**[Recommendation]**

### 13.2 Dashboard layout

| Row | Content | Data | Unavailable behaviour |
|---|---|---|---|
| Header | Year selector, scope selector ("All branches" / "Default branch"), provider filter chips, last sync time + status | settings, `sync_run` | Stale sync gives an amber "as of" chip |
| KPI tiles (8) | Commits, active days, current streak, longest streak, active repositories, PRs merged, reviews given, lines changed (issue 20) | §10.2 | Tile states, see §13.5 |
| Activity heatmap | 53×7 SVG of active days (user timezone), with a toggle labelled by `semantics.calendarLabel` that switches the data source, never sums | `ActivityEvent`, `contribution_day` | The calendar toggle is hidden when no connection has `contributionCalendar` |
| Time charts | Monthly bars, weekday × hour punch-card (ECharts) | `activityAt` | Punch-card flags `dateKind:'unknown'` share |
| Repos and languages | Top repos (bar), languages (stacked bar + caption) | §10.6 | Coverage note |
| PRs and reviews | PR funnel (opened → merged), lifetime median/p90, review donut | §10.2 | Per-provider partial states |
| Provider split | Per-provider column cards with a capability legend | §10.2 cross-provider | Unavailable cells hatched |
| Sync issues | Collapsed list of `SyncIssue`s | `sync_issue` | — |

### 13.3 Wrapped screens

**Shared rules:**

- Every screen has a precondition. If the precondition fails, the screen is **skipped** rather than showing a zero
  superlative.
- Every screen has an "About this number" affordance that opens the method and coverage.

**[Recommendation]**

| # | Screen | Content | Data needed | Capability fallback | Animation (reduced-motion variant) |
|---|---|---|---|---|---|
| 1 | **Welcome** | "{name}'s {year} in code", avatar, connected-provider logos, scope label | profile, connections, settings | Always shown. If coverage < 1: "Some data could not be collected" | Logo stagger-in, gradient sweep (static fade) |
| 2 | **Total activity** | Commits (headline), active days, PRs, reviews; "at least" when coverage < 1 | §10.2 totals | If commits are unavailable everywhere: lead with PRs. If nothing is available: abort the Wrapped and show a "connect a provider" state. | Count-up numbers (final values shown at once) |
| 3 | **Busiest month** | Month name, count, mini 12-bar chart | monthly buckets | Skipped if total = 0, period < 2 months, or the coverage blocking rule fires (§10.2) | Bars grow, the peak glows (static chart) |
| 4 | **Busiest day** | Peak date + weekday distribution + hour-of-day | daily buckets, author times | Hour sub-panel hidden if > 50 % of commits have `dateKind:'unknown'` | Clock-hand sweep (static) |
| 5 | **Longest streak** | Streak length clipped to the period (§10.2), dates, mini heatmap; "continues from the previous period" flag (`continuesFromPreviousPeriod`); current streak if active | active days | Skipped if longest < 3. "May be longer" note if coverage gaps overlap | Heatmap cells light up in sequence (all lit) |
| 6 | **Top repositories** | Top 5 repos by commits with share bars; private names redacted per settings | per-repo counts | Shown if ≥ 2 repos with activity, otherwise a single-repo variant | Bars slide in (static) |
| 7 | **Languages** | Top 5 languages with shares + caption on method; `basisMix` note | §10.6 | Skipped if language coverage < 0.3. Repos whose provider reports `languageMeasure='label'` (today Bitbucket, §10.6) produce the "approximate" caption. | Donut draw (static donut) |
| 8 | **PR achievements** | PRs opened, merged, median time to merge, biggest PR (by lines if available, else by commits) | PRs, `mergedAt`, stats | Lifetime hidden when `mergedAt` is unavailable for > 50 %. "Biggest PR" hidden when stats are unavailable. Skipped if 0 PRs. | Funnel animation (static) |
| 9 | **Across your providers** (BRIEF's "GitHub vs Bitbucket", generalized) | Venn cells of commits (§10.2), PRs, reviews per provider; capability footnotes from manifests | per-provider aggregates | Shown only with ≥ 2 connected providers that each have activity. Unavailable metrics shown as hatched, not 0. | Split-screen slide (static) |
| 10 | **Archetype** | Archetype name, illustration, "because" line with the numbers, runners-up | §10.8 | Fallback "Builder" with an honest "not enough data for a specific archetype" when the minimum data is not met | Card flip (cross-fade) |
| 11 | **Final summary** | Shareable card: 6 KPIs, mini heatmap, top language, archetype. Buttons: Share, Download PNG, Print/PDF, Replay. | all above, via the `ShareViewModel` (§11.5) | Hides tiles whose data is unavailable rather than showing 0 | Collage assemble (static) |

The screen count is 11; with preconditions, a quiet year may show 4 to 6. **[Recommendation]**

### 13.4 Share cards and privacy controls

- **One renderer.** The same React components render on screen and into the export DOM (02 §3 L10, "one renderer for screen and export"). `modern-screenshot` captures them client-side to PNG. All fonts and images are same-origin:
  avatars are proxied through `/api/avatar/:conn` (14 §9, CORS) with the §9.5 guards.
- **Formats.**
  - 1080×1920 (story)
  - 1200×630 (link preview)
  - 1080×1080 (square)

  Print/PDF uses the browser print dialog with print CSS (14 §9).
- **Composer.**
  - Renders only from `ShareViewModel` (§11.5); "Export static share page" writes the same view-model into one HTML file.
  - Toggles from §11.5, plus a live preview.
  - A "what's in this image" checklist lists every text string the card will contain, so the user can verify that
    nothing private is included.
- **Rejected:**
  - Server-side Satori/resvg (MPL-2.0; 14 excludes it by default, conflict §17.3).
  - Playwright screenshots in production: a heavy image with a browser attack surface.
  - Remotion videos: licence risk (02 §0, §2.6).

**[Recommendation]**

### 13.5 Visual language: unavailable vs not collected vs zero

| State | Tile treatment | Text | Accessibility |
|---|---|---|---|
| Available, non-zero | Solid, accent colour, number | value | Number read as-is |
| Available, **zero** | Solid, neutral colour, **"0"** | "0 PRs merged" | "zero" |
| **Unavailable** | Diagonal hatch pattern, muted, icon `⊘`-style glyph (SVG, not an emoji), **no number** | "Not available on {displayName}" plus the reason string from the provider manifest (§9.2), e.g. "Not available on Bitbucket" | `aria-label` built from the same manifest strings, e.g. "Not available: Bitbucket does not provide language bytes" |
| **Not collected** (opt-in off / not synced yet) | Dashed outline, call to action | "Not collected. Enable line stats" | Button is focusable |
| Partial (coverage < 1) | Solid with a `≥` prefix and a corner badge | "≥ 1,204 commits, 3 repos missing" | Badge text included in the label |

Hatch plus text means the distinction never relies on colour alone (WCAG 1.4.1). **[Recommendation]**

### 13.6 Themes, accessibility, motion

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

### 13.7 Responsive layout (issue 30)

| Breakpoint | Dashboard | Wrapped | Share composer |
|---|---|---|---|
| < 640 px (phone) | One column; KPI tiles 2 × 4; heatmap scrolls horizontally with the current month in view; punch-card becomes a weekday bar + hour bar | Full-screen, swipe navigation, safe-area insets | Preview above toggles; export sizes unchanged (fixed pixel canvases) |
| 640-1024 px (tablet) | Two columns; charts stack under KPIs | Full-screen, tap zones left and right | Side-by-side if ≥ 900 px |
| > 1024 px (desktop) | Grid as in §13.2 | Centred 9:16 stage with keyboard hints | Side-by-side |

Touch targets ≥ 44 × 44 px; no hover-only information; charts keep their tabular fallbacks at every size.
**[Recommendation]**

---

## 14. Technology stack recommendation

Source: [07 §10](research/07-architecture.md#10-item-14-tech-stack-decision) ("10. Item 14: Tech stack decision").

Taken from file 14. Versions are as verified there on 2026-12-05 (npm, docs or tarball). The choice of each one is a
**[Recommendation]**. Constraint: **no Redis, no message broker, no second database service in the default
deployment.**

| Area | Choice | Version (14) | Licence | Main reason | Rejected alternatives | 14 § |
|---|---|---|---|---|---|---|
| Runtime | Node.js LTS | 26 (floor 24) | MIT | LTS; Vitest 5 and better-sqlite3 13 engine floors | Other runtimes not evaluated in 14 | 14 §0 |
| HTTP framework | Hono + `@hono/node-server` | 4.13 / 2.1 (**not** the Hono 5 RC) | MIT | Small, explicit middleware, one process with the worker | Next.js 16 standalone (documented alternative; worker bundling unclear, 14 OQ 6), Fastify 5 (equal to Hono in 14; Hono chosen for the Better Auth handler style) | 14 §1 |
| Frontend | Vite + React SPA, React Router | Vite 8, React 19, React Router 8 | MIT | Static build served by Hono; no SSR needed | Next.js (see above) | 14 §1 |
| Database | SQLite via better-sqlite3, WAL, `secure_delete=ON` (§11.6) | 13.2 | MIT | Zero-ops, file backups, single user | PostgreSQL (not in v1; no Compose profile, no second dialect to test, issue 99), `node:sqlite` (still RC) | 14 §2 |
| ORM | Drizzle ORM + drizzle-kit, SQLite dialect, behind repository interfaces | 0.45.4, **pinned** (1.0 RC changes migrations) | Apache-2.0 / MIT | Typed schema, SQL migrations | Kysely (reconsider if PG becomes v1), Prisma 7/8-RC (codegen, CLI/client version split) | 14 §3 |
| Jobs | `sync_job` table, one process, boot requeue of `running` rows (§12.1) + `croner` (`protect: true`) + `p-limit` | croner 11 | MIT | No Redis; restart-safe without leases | pg-boss (PG 13+ only), graphile-worker (PG only), BullMQ (Redis), Workflow SDKs | 14 §4 |
| GitHub client | Native `fetch` through `HttpClient` (§9.2) + zod 4 + persisted GraphQL documents | Node core / zod 4 | MIT | One retry and wait policy (the governor), route allow-list cannot be bypassed by a plugin (issue 99) | `@octokit/core` + throttling/retry/paginate plugins (14 §5's pick; rejected here because the plugins add a second waiting policy and their own request paths, §17.3 C17, ADR-018) | 14 §5 |
| Bitbucket client | Native `fetch` + zod 4 + `openapi-typescript` types from `swagger.v3.json` | zod 4 | MIT | No official TS SDK found | A generated full client from Swagger 2.0 (openapi-typescript 7 does not accept 2.0) | 14 §5 |
| App auth | Better Auth + passkey plugin, `disableSignUp` | 1.7 | MIT | Maintained; passkeys | Auth.js (now under Better Auth), Lucia (deprecated) | 14 §6 |
| Crypto | `node:crypto` AES-256-GCM + HKDF (salt `odw/v1`), key from `APP_ENCRYPTION_KEY_FILE` (auto-generated) or `APP_ENCRYPTION_KEY`; `SESSION_SECRET` (name per 14 line 349; its use as the Better Auth secret is **[Inferred]**) | Node core | — | No dependency | SQLCipher (see §11.3) | 14 §7 |
| Logging | pino; typed log serializers first, `redact` paths as a backstop (§11.7) | 10.4.0 (14 §13.1) | MIT | Structured logs with built-in redaction paths (**[Inferred]**: redact semantics not re-fetched, see References note) | Not compared in 14 | 14 §13.1 |
| Charts | Apache ECharts (tree-shaken `echarts/core`) + hand-rolled SVG heatmap for Wrapped and share | 6.1 | Apache-2.0 | Calendar heatmap + all chart types; SVG | Recharts (no heatmap), Nivo calendar (stale), visx (more code) | 14 §8 |
| Animation | Motion (`MotionConfig reducedMotion="user"`) | 15 | MIT | Story transitions, reduced-motion support | CSS-only transitions (less control over shared-element transitions) | 14 §8 |
| Share image / PDF | `modern-screenshot` (client PNG) + print CSS | 4.7 | MIT | Data stays in the browser | Satori + resvg (MPL-2.0, opt-in only), Playwright in prod, sharp (LGPL libvips) | 14 §9 |
| Fonts | Fontsource Inter, JetBrains Mono | 5.3 | OFL-1.1 | Self-hosted, same-origin for screenshots | Third-party font CDN (outbound call; breaks same-origin capture) | 14 §9 |
| Monorepo | pnpm workspaces + dependency-cruiser | pnpm 12, depcruise 18 | MIT | Fewest tools; enforced boundaries | Turborepo (later, for caching; `turbo boundaries` experimental), eslint-plugin-boundaries (optional IDE feedback) | 14 §10 |
| Tests | Vitest, MSW (`msw/node`), fast-check, Playwright | 5 / 3 / 4 / 1.65 | MIT / Apache-2.0 | Standard; MSW intercepts the `fetch` used by every adapter's `HttpClient` | Not compared in 14 | 14 §11 |
| Container | `node:26-trixie-slim`, multi-stage, `pnpm deploy --prod`, tini, `USER node`, node-fetch HEALTHCHECK, `read_only` + tmpfs, `/data` volume | — | — | Official image guidance | Alpine (possible; musl prebuilds exist) | 14 §12 |
| Backup and restore | Scheduled `VACUUM INTO /backups/odw-<date>.db` (7-day rotation [Assumption]); restore = stop, copy file to `/data/odw.db`, start; the key file is backed up **separately** (§11.3). Optional Litestream (Compose profile `backup`, opt-in, plaintext replicas warning, OQ-SEC3) | Litestream 0.5.19 | Apache-2.0 | File-level, no service | Litestream on by default (replicas would hold plaintext metadata) | 14 §2 / §12 |
| Project licence | Apache-2.0 + `THIRD_PARTY_NOTICES` | — | — | Patent grant | MIT (acceptable) | 14 §13 |

Timezone handling in `@odw/domain` (ADR-011): IANA conversion is needed for bucketing. 14 does not select a library.
The options are `Intl.DateTimeFormat` with `timeZone` (no dependency, enough for "which local date is this instant"),
the `Temporal` API (whether it is available unflagged in Node 26 was **not found in the research files**,
OQ-STACK3), or `date-fns-tz`. **[Recommendation]** Use `Intl.DateTimeFormat#formatToParts` behind a tiny
`toLocalDate(instant, tz)` helper, with property tests over DST transitions. This adds no dependency.

### 14.1 Deviations from file 14

The table above follows [research/14-tech-stack-and-self-hosting.md](research/14-tech-stack-and-self-hosting.md)
except in these points, each recorded as a conflict in §17.3 (all **[Recommendation]**):

| File 14 pick | Architecture choice | Why | Record |
|---|---|---|---|
| `@octokit/core` with throttling, retry and paginate plugins (14 §0, §5) | Native `fetch` through `HttpClient` for every provider | One waiting policy (the governor) and a complete route allow-list | C17, ADR-018 |
| Compose profile `postgres`, PostgreSQL optional and deferred (14 §0, §2, §12) | No PostgreSQL and no Compose `postgres` profile in v1 | No second dialect to test; SQL stays behind repository interfaces | ADR-001, OQ-PROD2 |
| Versioned key ring from `APP_ENCRYPTION_KEY(S)` (14 §0, §7) | `APP_ENCRYPTION_KEY_FILE` (auto-generated, separate `/secrets` volume) or `APP_ENCRYPTION_KEY`; rotation keys are extra files next to the key file | One bootstrap path; keep 14's variable names | C16, ADR-009 |
| Package names `provider-contract` and `report` (14 §10) | `provider-sdk` and `reports` | Names given by the task | C8, ADR-017 |
| Next.js 16 standalone documented as the alternative (14 §1, OQ2) | Hono + Vite SPA (14's own default, Option 1-A) | Long-running worker in the same process | Decision 6 |

### 14.2 Licence check (from file 14 §13)

The licence tables of file 14 are reproduced below. Inside §14.2, bare `§N` references use file 14's numbering.

#### 14.2.1 Direct dependencies of the recommended stack (declared licence, npm registry 2026-12-05)

| Package | Version | Licence | Status |
|---|---|---|---|
| hono, @hono/node-server | 4.13.23 / 2.1.11 | MIT | OK |
| react, react-dom, react-router | 19.3.1 / 19.3.1 / 8.5.3 | MIT | OK |
| vite | 8.4.1 | MIT | OK |
| better-sqlite3 | 13.2.0 | MIT | OK (bundles SQLite, public domain **[Unverified: SQLite licence not re-read]**) |
| drizzle-orm / drizzle-kit | 0.45.4 / 0.31.11 | Apache-2.0 / MIT | OK |
| croner, p-limit, p-queue | 11.0.1 / 7.3.3 / 10.0.0 | MIT | OK |
| @octokit/* (core, throttling, retry, paginate-rest, paginate-graphql) | see §5 | MIT | OK |
| openapi-typescript (dev) | 7.13.0 | MIT | OK |
| better-auth, @better-auth/passkey | 1.7.29 | MIT | OK |
| zod | 4.6.7 | MIT | OK |
| echarts | 6.1.0 | Apache-2.0 | OK (keep its NOTICE, §13.3) |
| motion | 15.0.1 | MIT | OK |
| modern-screenshot | 4.7.0 | MIT | OK |
| pino | 10.4.0 | MIT | OK |
| @fontsource-variable/inter, @fontsource/jetbrains-mono | 5.3.0 | OFL-1.1 | OK for fonts (ship licence text) |
| vitest, msw, fast-check, dependency-cruiser, pnpm | 5.1.2 / 3.0.9 / 4.11.0 / 18.9.0 / 12.26.0 | MIT | OK (dev) |
| playwright, @playwright/test | 1.65.2 | Apache-2.0 | OK (dev) |
| pg (deferred) | 8.23.1 | MIT | OK |

#### 14.2.2 Packages outside the MIT/Apache/BSD/ISC/OFL allow-list (need a decision)

| Package | Licence | How it would enter | Obligation | Mitigation / alternative | Recommendation |
|---|---|---|---|---|---|
| satori, @resvg/resvg-js, @vercel/og | MPL-2.0 | Server-side share cards (§9) | File-level copyleft. Tell recipients where the MPL source is. Modified MPL files stay MPL ([FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)) | Use client-side `modern-screenshot` (MIT) | **Exclude by default**. Requires explicit user approval to add |
| sharp → @img/sharp-libvips-* | LGPL-3.0-or-later (libvips binaries) | Optional dep of `next` (Option 1-B), or the satori PNG path | Distributing the Docker image distributes LGPL binaries: source availability plus the ability to replace the library **[Inferred: standard LGPL obligations, licence text not fetched]** | Option 1-A has no `next`. If Next is chosen: `images.unoptimized` + install with optional deps omitted, or document LGPL compliance | Avoid in default image |
| postgres (postgres.js) | Unlicense | Alternative PG driver | Public-domain dedication. Some legal teams avoid it **[Inferred]** | Use `pg` (MIT) | Use `pg` |
| caniuse-lite (transitive of next/browserslist) | CC-BY-4.0 | Build-time data | Attribution **[Inferred]** | Build-time only. Not shipped in Option 1-A runtime **[Unverified]** | Acceptable (data, build-time) |

#### 14.2.3 Transitive audit (scratch install)

A scripts-disabled install (`npm install --ignore-scripts --omit=optional`) of `next, react, react-dom, drizzle-orm, better-sqlite3, pg, croner, @octokit/{core,plugin-throttling,plugin-retry,plugin-paginate-rest,plugin-paginate-graphql}, better-auth, @better-auth/passkey, zod, echarts, motion, modern-screenshot, pino, @fontsource-variable/inter, satori, @resvg/resvg-js` resolved **144 packages**: MIT 122, Apache-2.0 6, ISC 5, 0BSD 4, BSD-3-Clause 3, **MPL-2.0 2 (satori, resvg-js)**, OFL-1.1 1, **CC-BY-4.0 1 (caniuse-lite)**. **[Verified]** (local tally of `node_modules/*/package.json` `license` fields, 2026-12-05. The fact-check pass re-ran the same install and got the same result: 144 packages with identical counts, and the only packages outside MIT/Apache/ISC/BSD/0BSD were `satori` and `@resvg/resvg-js` (MPL-2.0), `caniuse-lite` (CC-BY-4.0) and `@fontsource-variable/inter` (OFL-1.1).) Optional native packages (sharp/libvips, resvg binaries) were omitted from this tally. Their licences are covered in §13.2. This was a superset (it included Next and satori). A real lockfile audit with `license-checker`-style CI should follow once the stack is fixed. See Open questions.

#### 14.2.4 MIT vs Apache-2.0 for this project

| Aspect | MIT | Apache-2.0 |
|---|---|---|
| Patent grant | None explicit | §3: contributors grant a patent licence. It terminates for anyone who "institute[s] patent litigation … alleging that the Work … constitutes … patent infringement" **[Verified]** [Apache-2.0 text](https://www.apache.org/licenses/LICENSE-2.0) |
| NOTICE handling | Keep copyright notice | §4(d): if the Work includes a NOTICE file, redistributors must carry its attribution notices **[Verified]** same |
| Compatibility with deps above | All compatible **[Inferred]** | All compatible. Apache-2.0 deps (drizzle-orm, echarts) are already in the tree **[Inferred]** |
| Reuse of Git Wrapped API (MIT per BRIEF §3.1) | Compatible | Compatible (MIT code can be included in Apache-2.0 projects with its notice) **[Inferred]** |
| Ecosystem norm | Dominant in JS **[Inferred]** | Common for infra tools |

**Recommendation [Inferred]:** **Apache-2.0**. The project invites many contributors and runs in companies against their source-hosting accounts, so an explicit contributor patent grant and defensive termination is worth the small NOTICE overhead. MIT is an acceptable alternative if maximum simplicity is preferred. Either way, add `THIRD_PARTY_NOTICES` (generated) and ship OFL font licence texts.

---

## 15. Repository structure

Source: [07 §11](research/07-architecture.md#11-item-15-repository-structure) ("11. Item 15: Repository structure").

```text
open-developer-wrapped/
├─ apps/
│  ├─ server/                 # Hono API, Better Auth, composition root, job runner, croner schedules, static SPA serving
│  │  └─ src/
│  │     ├─ routes/  auth/  jobs/
│  │     ├─ connections/      # connect, refresh single-flight, disconnect, revoke (§6.2)
│  │     ├─ secrets/          # key bootstrap, seal/open, HKDF (§11.3); formerly packages/crypto
│  │     ├─ cli/              # odw admin create, odw keygen, odw credentials purge
│  │     ├─ providers.ts      # the only file that lists adapters (registry wiring)
│  │     └─ main.ts
│  └─ web/                    # Vite React SPA: dashboard, wrapped, share composer, settings
│     └─ src/
│        ├─ routes/  screens/  components/  share/  api-client/
│        ├─ ui/               # design tokens, tile states, heatmap SVG, chart wrappers (formerly packages/ui)
│        └─ capability-presentation/   # the only web folder that may name a provider (§9.7 gate)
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
| R2 | `packages/domain` imports no workspace package and has no runtime dependency (Node built-ins and `Intl` only). No exceptions: capability types live here (§7.1) | Stable core |
| R3 | `packages/provider-*` may import only `provider-sdk` and `domain`; **no provider imports another provider** | Isolation; the GitLab demo gate |
| R4 | `packages/provider-*` must not import `db`, `sync`, `analytics`, `reports`, or anything under `apps/` | Adapters cannot persist, decide metrics or read secrets |
| R5 | `apps/web` must not import `db`, `sync`, `provider-*`, or `apps/server/**` (so not `secrets` or `connections`) | Secrets and server code never reach the bundle |
| R6 | `packages/reports` imports `analytics` and `domain` only | View-models stay pure |
| R7 | `packages/sync` must not import `analytics` or `reports` (it enqueues `analytics.rebuild` by job type, not by import) | Keeps sync and metrics independent |
| R8 | No package imports from `apps/*` | Apps are leaves |
| R9 | No circular dependencies (depcruise `no-circular`) | Hygiene |
| R10 | Only `provider-sdk`'s `HttpClient` may import `undici` or call global `fetch` in server code (lint rule `no-restricted-globals` + depcruise); the avatar proxy uses `HttpClient` too | Route allow-list cannot be bypassed |
| R11 | `apps/server/src/connections` may import `provider-sdk`, `db`, `domain` and `apps/server/src/secrets`; never `analytics` or `reports`. Only `connections` may import `secrets`. `packages/sync` never imports `apps/*` (R8); it receives credentials through an injected `CredentialSource` interface defined in `provider-sdk` and implemented by `connections` | Credentials stay in one module |
| R12 | Outside `packages/provider-*`, only `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/` may contain provider ids as literals (grep check, §9.7 step 12, issue 97) | The P7 gate is testable |

**[Recommendation]** (R1, R3 and R5 extend 14 §10's proposed rules; R11 and R12 are new in rev2).

---

## 16. Implementation roadmap

Source: [07 §12](research/07-architecture.md#12-item-16-roadmap) ("12. Item 16: Roadmap").

Phases are ordered by risk:

- The contract and the truth model come first.
- GitHub is the first provider: richest data, best documented.
- Analytics are validated on one provider before the hardest provider arrives.
- Bitbucket is next: hardest semantics.
- GitLab comes last, as the proof that the abstraction holds.

This order differs from BRIEF §17 (Analytics after Bitbucket); see the mapping table below and §17.3 C12.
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
| **P1 Foundations and spikes** | M1.1 Repo scaffold, CI. M1.2 Domain and DB. M1.3 App shell. M1.4 Spikes. | pnpm workspace with the §15 layout and root OSS files (LICENSE, README, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, `.env.example`). depcruise rules R1-R12. `@odw/domain` types (§8.1). Drizzle schema and migrations (§8.2). `apps/server/src/secrets` key bootstrap (§11.3). `odw admin create`. Better Auth single admin. Hono serving the SPA. Dockerfile and Compose. `/healthz`. Docs: env-reference, dev-setup. Spike reports for OQ-GH1 (calendar under App token), OQ-GH5 (author email filter), OQ-GH7 (noreply format), OQ-BB1 (commit date semantics), OQ-BB2 (authenticated 429 shape). | `docker compose up` gives a login and an empty dashboard. First start on an empty DB generates the key file and the wizard asks for backup confirmation; a DB whose credentials use an unknown keyId refuses to start (§11.3). depcruise passes, and a deliberately bad import fails CI. Every spike answered or documented as unanswerable with a fallback chosen. | Unit: seal/open round-trip, AAD mismatch, wrong key fails closed. Key bootstrap (rev3): ciphertexts with an unknown keyId and no matching key → exit with `ODW_KEY_MISSING` and no key file written; a key file with other material at the same path → same exit (rev4); empty DB and no key → key generated. Property: `toLocalDate` across DST; `epochDay` adjacency for Feb 28 → Feb 29 (2028), Feb 28 → Mar 1 (2026), Dec 31 → Jan 1 (fast-check, issue 76). DB: migrations up on a temp file. E2E (Playwright): setup wizard, login, logout, CSRF rejection. Image: non-root user, read-only FS, healthcheck. CI credential-env guard. |
| **P2 Provider SDK, GitHub and privacy baseline** | M2.1 `provider-sdk` (contract, errors, HttpClient route allow-list, governor, paginators, testkit). M2.2 GitHub auth (App user token + fine-grained PAT). M2.3 Sync engine (jobs, boot requeue, checkpoints with `queryHash`, cancel and resume). M2.4 GitHub streams. M2.5 Privacy baseline. | `@odw/provider-sdk` v1.0.0. `@odw/provider-github`. `@odw/sync`. Fixture recorder with redaction. `/connections` and `/sync` UI. `SensitiveText` enforcement in the normalizer (commit messages `not_collected` by default, §11.4). Typed log serializers + pino `redact` backstop (§11.7). Disconnect (credential row deleted, revoke attempted, optional data delete). Docs: provider-guide, auth-setup, github-setup. | A real GitHub account syncs (manual, outside CI): discovery, all-branch commits via frontier walk, PRs, reviews, languages, calendar. A kill mid-sync resumes without duplicates. A forced 429 or secondary limit pauses and resumes. The HTTP client rejects every route not in the allow-list (contents, blobs, archive, any write) and every query parameter or value not allowed for the route, pagination URLs included. No commit message is stored with default settings. | Contract testkit on GitHub fixtures. MSW: 401→refresh→retry, refresh `invalid_grant`, 403 secondary vs forbidden, GraphQL 200 + `x-ratelimit-remaining: 0`, GraphQL partial `errors[]`, 502 page-halving, 404 repo. Private-repo visibility fixtures (private repo visible with access, `SyncIssue` without). Disconnect isolation: two connections, disconnect one, the other's rows and analytics are unchanged (BRIEF §14). Log-grep test for token and email patterns. Idempotency: run a sync twice, row counts equal. Abort test: `AbortSignal` mid-page. Governor unit tests with a fake clock. Frontier-walk property test: rebased and force-pushed branches, merge of an old branch; extended in rev3 with skewed committer dates, aborts at random pages with and without cursor loss, random sync schedules and branch orders, and branch create/delete; rev4 adds Bitbucket `exclude=<mainbranch>` fixtures for case A (branch tip on main below main's boundary) and case B (branch forked below main's boundary), an interrupted branch listing, and a pinned `today_tz`. It asserts that, for the SHAs a fresh sync of the final state stores above its boundary, attribution, `reachable`, `on_default_branch` and the analytics over them equal that fresh sync (§12.4). |
| **P3 Analytics and dashboard** | M3.1 Canonical build and identity UI. M3.2 Metrics (§10.2). M3.3 Dashboard with tile states. | `@odw/analytics`, `@odw/reports` (dashboard view-model), `/identity` (first-run email review), `/repos` (scope per repo, exclusions, lineages), dashboard (§13.2), `/about-data` | Numbers on the fixture personas match hand-computed expectations. Zero, unavailable and not-collected render differently. Alias confirmation recomputes without a re-walk (§10.4). Scope switch (all branches vs default) works per repo. | Property: dedup idempotence, order-independence, duplicate-insensitivity; streak invariants (longest ≥ current, clipping to the period); alias property (rev3): sync, then confirm an alias and rebuild, equals confirming first and syncing fresh, for unfiltered and filtered repos (§10.4); totals ≤ Σ per-repo. Every golden pins `today_tz` (rev4). Golden personas: empty year, single repo, night owl, polyglot, reviewer-heavy, partial coverage, merge-heavy, empty repo, same repo via two connections, commits missing dates or emails, custom range across a year boundary (issue 14). Year-edge streak goldens (issue 52; reconstructed in rev3): **A**, America/Los_Angeles, active days 2025-12-29 … 2026-01-03, where the only Dec 31 activity is a commit at 2026-01-01T07:30Z (Dec 31, 23:30 local): 2026 longest = 3 with `continuesFromPreviousPeriod = true`, 2025 longest = 3 with `continuesIntoNextPeriod = true`, unclipped run 6; with 2025 not collected, `previousPeriodDataAvailable` is unavailable and the tile says "may be longer". **B**, active days 2025-11-23 … 2026-01-02 (41 days) plus 2026-03-02 … 03-06: 2026 longest = 5 (March) with `continuesFromPreviousPeriod = false`, and the labelled unclipped run is 41; 2025 longest = 39 with `continuesIntoNextPeriod = true`. **Read path makes zero outbound requests**: MSW in `onUnhandledRequest: 'error'` mode while loading dashboard, Wrapped and share (issue 16). Visual regression for tile states. axe-core on the dashboard. |
| **P4 Bitbucket** | M4.1 API token + OAuth consumer. M4.2 Workspaces and repos. M4.3 Commits (per-branch walk with boundary). M4.4 PRs, activity, participants. M4.5 Opt-in diffstat. | `@odw/provider-bitbucket`; capability page; cost preview for line stats. Docs: bitbucket-setup, api-limitations. | Cross-provider SHA dedup verified on a mirrored repo. `dateKind:'unknown'` caveat visible. Workspace-scoped token yields a `SyncIssue`, not zeros. Diffstat job stays ≤ 80 % of the budget and resumes. | Contract testkit on Bitbucket fixtures. MSW: 429 text/plain without headers (governor budget clock), topological order with late old commits (boundary property test), PR default OPEN-only trap (explicit states asserted), activity-derived `mergedAt`, derived review keys stable across re-runs. Integration: GitHub only, Bitbucket only, and GitHub + Bitbucket runs give equal per-provider numbers; the mirror fixture counts each shared SHA once (issue 14). |
| **P5 Wrapped** | M5.1 Story engine and screens 1-11. M5.2 Insights. M5.3 Archetypes and threshold calibration. M5.4 Reduced motion and accessibility pass. M5.5 Monthly report. | `/wrapped/:reportId`, `/reports/monthly/:yyyy-mm`, insight templates (§10.7), archetype table (§10.8) with calibrated thresholds, `report_snapshot` | Every screen honours its precondition. The quiet-year variant has no fabricated superlatives. Archetype "because" text shows the numbers. Reduced motion yields no transform animations. | Golden view-model tests per persona (which screens appear, which are skipped). Playwright: keyboard navigation, `prefers-reduced-motion` emulation, screen reader labels (axe), phone viewport (§13.7). Snapshot tests for archetype selection order. |
| **P6 Share, self-hosting and v1.0** | M6.1 Share composer, PNG and static HTML export. M6.2 Print/PDF. M6.3 JSON export, delete-everything. M6.4 Backups and restore docs. M6.5 Release. | Share cards (3 sizes) from `ShareViewModel` (§11.5), static share page export, JSON export, delete flows, `VACUUM INTO` job, Litestream opt-in profile, docs: self-hosting, docker, security, privacy, backup-restore, testing; `THIRD_PARTY_NOTICES`, v1.0.0 image | No private repo name, email, message or title in any default share (asserted by test). Delete-everything leaves no rows and no plaintext in free pages (`secure_delete`, checkpoint). A restore from backup plus the key file works. The security checklist (§11) is fully ticked. | Share allow-list test: build `ShareViewModel` from a persona with private repos; assert at type level that only numbers, enum labels and `RevealedName` values exist, and at run time that no string from provider data appears unless revealed (issue 93). CSP header test. Restore drill test. Licence audit of the lockfile in CI. |
| **P7 GitLab (abstraction proof) and GHES** | M7.1 GitLab OAuth+PKCE and PAT. M7.2 Capability probing (`/metadata`, tier). M7.3 Streams. M7.4 GHES base URL for GitHub. | `@odw/provider-gitlab`; GHES `baseUrl` support | **Gate:** no diff in `packages/{analytics,domain,reports,db,sync}`, other `packages/provider-*`, or `apps/web/src` outside `capability-presentation/`, plus the provider-literal grep (CI check on the PR, §9.7 step 12, issue 97). Percentage languages render with the basis note. Email-only attribution works. | Contract testkit on GitLab fixtures (CE and EE variants). MSW: keyset pagination, no `x-total`, 429 with `Retry-After`, `insufficient_scope`. The full analytics suite reruns unchanged with a GitLab persona. |

**Mapping to BRIEF §17** (issue 27; [BRIEF §17](BRIEF.md)):

| BRIEF phase | This roadmap | Note |
|---|---|---|
| P0 Research & Architecture | This document and files 01-05, 14 | Done in Phase 0 |
| P1 Core infra | P1 | Same |
| P2 GitHub | P2 | Plus the privacy baseline (BRIEF §9) |
| P3 Bitbucket | P4 | Moved after analytics (§17.3 C12) |
| P4 Analytics | P3 | Moved before Bitbucket: metrics are checked on one provider first |
| P5 Wrapped UI | P5 | Same |
| P6 Self-hosting & OSS | P1 (scaffold, OSS files) + P6 (backups, docs, release) | OSS files exist from day one |
| P7 Future providers | P7 | GitLab first, as the abstraction gate |

### 16.1 ADR list

Source: [07 §13](research/07-architecture.md#13-adr-list) ("13. ADR list").

Each ADR becomes `docs/adr/NNN-title.md` in P1. All of them are **[Recommendation]**.

**ADR-001: Single process, SQLite, no broker.**
- **Context:** ODW is a self-hosted, single-user app. BRIEF forbids Redis and brokers, and 14 §0-§4 verified that a
  Hono API, a Vite SPA, an in-process worker and better-sqlite3 in WAL mode all fit in one Node process.
- **Decision:** ship one container running **one** Node process (API, SPA, scheduler, job runner). SQLite in `/data`
  is the only datastore. There is no `ODW_ROLE` split in v1 (issue 96): a second process would need leases and a
  cross-process refresh lock.
- **Consequences:**
  - Backups are `VACUUM INTO` copies (§11.6).
  - CPU-heavy analytics must run in `worker_threads`.
  - A network filesystem is unsupported (WAL).
  - PostgreSQL is not offered in v1 (no Compose profile, issue 99). All SQL stays behind repository interfaces so a
    later switch remains possible.

**ADR-002: Observations plus canonical commits, deduplicated by SHA only.**
- **Context:** BRIEF §8 requires both provenance per source and one identity per commit. DevLake's SHA-keyed table
  loses provenance (02 §4.3).
- **Decision:** `commit_observation` is keyed by `(connection, repository, sha)`. `canonical_commit` is keyed by `sha`
  and is derived and rebuildable. Repositories and PRs get canonical keys too (`canonical_repository`,
  `canonical_pull_request`, §8.2, issues 2 and 56). Dedup never uses message, time or patch heuristics. Mirror groups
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
  after the latest complete run, §12.4 step 5; unreachable SHAs excluded by default, §10.1), deduplicated by SHA,
  bucketed by author date in the user's timezone, excluding merges. The scope is selectable per repo and stored
  with each snapshot.
- **Consequences:**
  - Cost grows with the number of branches; frontier-closure walks that stop at closed `repo_seen_sha` rows and
    the tip short-circuit keep each extra branch cheap (§12.4).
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
  - GitHub: chosen by account shape in the setup wizard (§6.2, issue 100). Quick start is a fine-grained PAT (one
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
  no heartbeat, no `token.refresh` job: refresh is single-flight in memory (§6.2). `croner` schedules jobs.
  Per-connection slots. Typed state machine (§12.3).
- **Consequences:**
  - A small amount of custom code with a test burden.
  - Throughput is limited to one host, which is acceptable for a single user.

**ADR-009: Token encryption with an external key file.**
- **Context:** A DB-only leak, for example of a backup, must not reveal tokens (§11.1).
- **Decision:** AES-256-GCM with HKDF sub-keys (constant salt `odw/v1`), AAD bound to the row, versioned ciphertext.
  One bootstrap path (§11.3): `APP_ENCRYPTION_KEY_FILE` on a separate `/secrets` volume, auto-generated on first start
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
    allow-list (§11.5, issue 93), using the same components as the screens.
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
  text (`not_collected`). `store` is opt-in (§11.4).
- **Consequences:**
  - No message search and no message-based insights unless the user opts in.
  - Switching from `store` to `not_collected` deletes stored text (`secure_delete`, §11.6); the reverse needs a
    re-fetch of messages.

**ADR-015: Explicit identity confirmation.**
- **Context:** BRIEF §6 forbids assuming that cross-provider identities are the same person. DevLake's heuristic
  mapping is rejected (02 §4.4).
- **Decision:**
  - Only the connected accounts are confirmed automatically.
  - Provider-verified emails start `suggested` and are confirmed in a first-run review with "confirm all" (issue 23,
    §17.3 C14).
  - Observed emails are only suggested. Names are never matched.
- **Consequences:**
  - First-run needs an identity review step.
  - Recomputation is cheap, because observations are kept.

**ADR-016: Read-only HTTP allow-list.**
- **Context:** Several tokens technically allow writes or code reads (03 §4; 04 §4).
- **Decision:** a single `HttpClient` per connection that enforces the manifest's **route allow-list** (method + path
  pattern + category `read` / `graphql_read` / `token` / `revoke`, §9.2, issue 86), plus per-route query-parameter
  rules that are default-deny and also apply to pagination URLs (rev3), with full-match patterns and repeated names
  rejected unless the rule allows them (rev4). Anything not listed fails closed; there is no
  deny-list. GraphQL accepts only build-time persisted query documents. Host pinning, manual redirects
  and `baseUrl` SSRF checks apply (§9.5). Sync code can use only `read` and `graphql_read` routes.
- **Consequences:**
  - Adding an endpoint needs an allow-list change, which is reviewed.
  - The privacy claim becomes testable.

**ADR-017: Package names and dependency rules.**
- **Context:** The task's package names differ from 14 §10 (`provider-contract`, `report`).
- **Decision:** use `provider-sdk` and `reports` as listed in §6.0.1, with dependency-cruiser rules R1-R12 (§15).
- **Consequences:** The research file names must be mapped when reading 14.

**ADR-018: Native `fetch` for every provider, no Octokit.**
- **Context:** 14 §5 picked `@octokit/core` with throttling and retry plugins. Those plugins wait and retry on their
  own, beside the governor, and issue requests outside the route allow-list (issue 99).
- **Decision:** every adapter uses `HttpClient` (native `fetch`), zod for response parsing, and persisted GraphQL
  documents. The governor is the only waiting policy (§12.6).
- **Consequences:**
  - More hand-written pagination and type code for GitHub.
  - One retry and rate-limit policy for all providers; the allow-list is complete.
  - Recorded as a conflict with 14 (§17.3 C17).

---

## 17. Risks, limitations, and unresolved questions

This section consolidates every risk and open question from the research files and the architecture proposal.
Risks K1-K14 and the v1 limitations come from 07 §15; stack risks S1-S8 come from 14 §14. Conflicts C1-C17 and the
open-question register come from 07 §14 and §16; C18 was found while assembling this report. §17.5 maps every
open question listed in files 01, 02, 03, 04, 05 and 14 to its entry in §17.4, to a conflict, to a resolution, or
marks it as a remaining open item, so nothing is dropped and nothing is counted twice.

### 17.1 Risk register

Source: [07 §15](research/07-architecture.md#15-risks-and-limitations) ("15. Risks and limitations").

| # | Risk | Likelihood / impact | Mitigation |
|---|---|---|---|
| K1 | **OQ-GH1 fails.** The GitHub App user token cannot see private or restricted contributions. | Medium / High | The wizard recommends fine-grained PATs (already the quick-start default, §6.2) for accounts that need the calendar. With an App token the calendar becomes `unavailable` with a reason. Commits are unaffected (repo history). |
| K2 | Org policies (SSO, OAuth app restrictions, PAT policy, Bitbucket IP allowlists) hide whole orgs silently. | High / Medium | Per-org `SyncIssue`. The coverage banner lists "orgs we could not read" with the cause where the provider tells us. |
| K3 | **Bitbucket budget.** 1,000/h, with no headers on authenticated calls (04 §13, OQ2). | High / Medium | Client-side budget clock at 80 %, resumable jobs, opt-in diffstat, cost preview. |
| K4 | All-branches scope double-counts squash/rebase-merged commits, and with them their lines changed and co-author credits, while the source branch exists. | High / Low-Medium | Documented limitation. Per-repo scope switch (default branch only for squash-merge teams). Scope stored on each snapshot. Unreachable SHAs are excluded by default, so deleting the merged branch removes the duplicates at the next complete run (§10.1). |
| K5 | Email-based attribution misses commits under unknown emails, or catches someone else's commits on a shared email. In large-repo filtered mode, commits under an email not yet confirmed are not fetched until the alias is confirmed (§12.4). | Medium / Medium | First-run identity review. Suggested aliases need confirmation. The "unattributed commits in your repos" count is shown (unfiltered repos only). Confirming an alias for a filtered repo triggers a targeted re-walk (`authorFilterHash`). |
| K6 | Archetype thresholds are uncalibrated (§10.8, [Assumption]). | High / Low | Calibrate on P5 personas. Show the numbers behind the label. Allow hiding the screen. |
| K7 | Provider API drift: GitHub REST versions, GitLab experiments (05 Q11), Bitbucket changelog removals. | Medium / Medium | Contract tests on recorded fixtures, `X-GitHub-Api-Version` pinned, provider changelog review before each release. A canary against live accounts exists only as an opt-in local script (`scripts/canary`), never in CI, never with maintainer credentials in the repo (§16). |
| K8 | Losing the encryption key. | Low / Medium | Key file on a separate volume, wizard backup confirmation, `odw doctor` warns when the key file sits inside `/data`. Loss means reconnecting providers: the server refuses to start (`ODW_KEY_MISSING`) until the key file is restored or `odw credentials purge` deletes the credentials, and it never generates a replacement key silently (rev3). Collected data stays readable (only credentials are encrypted, §11.3). |
| K9 | Single SQLite writer contention during big syncs. | Low / Low | One writer connection, batched transactions per page, WAL. |
| K10 | Timezone helper bugs (ADR-011). | Medium / Medium | Property tests over DST transitions in several IANA zones. |
| K11 | Copying UI or metrics from MIT projects without attribution. | Low / Medium | Reuse concepts only. `THIRD_PARTY_NOTICES` for any copied code (01 §1.3). |
| K12 | **Commit-walk residuals (rev3; findings 50(a), 50(c), 51; rev4 N5, N7).** (a) A run of ≥ K consecutive commits whose committer dates are falsely older than `rangeStart − 30 d` hides their newer ancestors. (b) Repeated cursor loss can keep a walk from completing. (c) Rows below the boundary that an earlier, deeper walk stored can count when their author date falls in range, although a fresh sync would not fetch them. One cause (rev4 N7): `old_run` only decreases, so a value lowered through a branch that is later deleted or force-pushed stays low and the boundary stays deeper than a fresh sync's. Walks over-fetch below it: the lowering walk fetches the extra old rows, they stay stored, and every re-walk that reopens them (range change, sweep) follows them down to the deeper boundary again. (d) On a shallow or grafted repo, a parent the provider never returns is found only when a cursor-less stream ends, so `missing_parent` costs a full stream of that branch (plus a resumed or excluded stream before it), again whenever a range change or sweep reopens the child (rev4 N5). | Low / Low | K = 100 [Assumption] (§12.4 step 3). `SyncIssue('walk_not_converging')` after 3 restarts or 5 consecutive incomplete runs. The monthly sweep re-streams the sweep years (§12.5). The P2 property test pins every SHA a fresh sync stores; it cannot detect (c), because it asserts only on SHAs a fresh sync stores above its boundary. `on_default_branch` does not follow the rows of (c): the default pass covers only the default branch's own window (§12.4 step 5, P2-A1). (c) and (d) are documented. |
| K13 | **Filtered-mode staleness (rev3; finding 50(b)).** Routine filtered runs use `since = highWatermark − 30 d`, so late pushes older than that window and force-pushes are reflected only by the next rangeStart-bounded re-walk (up to 7 days). Whether GitHub `since` filters on author or committer date is open (03 OQ4). | Medium / Low | Weekly and monthly re-walks with `since = rangeStart − 30 d` (§12.5). Reachability is cleared only for rows whose author and committer dates are both inside that window. Coverage caveat on the repo. OQ-GH3 spike. |
| K14 | **Query-rule drift (rev3; finding 86).** Query rules are default-deny on provider-supplied pagination URLs too, so a provider that adds a parameter to its `next` / `Link` URLs makes `HttpClient` reject them and halts that stream. | Low / Medium | The rejection fails the job with `SyncIssue('adapter_bug')` naming the parameter; contract tests on recorded fixtures catch drift (K7); the fix is a reviewed allow-list change. |

**Stack-specific risks** (from [14 §14](research/14-tech-stack-and-self-hosting.md); file 14 rates impact only, so
likelihood is "not rated in source"):

| # | Risk | Likelihood / impact | Mitigation | Tag (from 14) |
|---|---|---|---|---|
| S1 | Drizzle 0.45 → 1.0 breaking migration format (rc.6) | Not rated in source / upgrade effort | Pin `0.45.x`. Keep the repository layer. Upgrade once, after stable | [Verified] fact / [Inferred] mitigation |
| S2 | `node:sqlite` still RC | Not rated in source / could replace the native addon later | Abstract the driver choice in `packages/db` | [Verified]/[Inferred] |
| S3 | One process hosts API and worker | Not rated in source / CPU-heavy analytics could block requests | Run analytics in `worker_threads`, and keep sync IO-bound | [Inferred] |
| S4 | Option 1-A (Hono + Vite) is less familiar than Next | Not rated in source / contributor onboarding | Document conventions. Small, explicit server | [Inferred] |
| S5 | ECharts bundle size | Not rated in source / slower first load | `echarts/core` modular imports. Lazy-load story charts | [Inferred] |
| S6 | Client screenshot fidelity (CORS, fonts) | Not rated in source / broken share images | Same-origin assets only. Fonts embedded via `@font-face` from Fontsource | [Verified] CORS limitation / [Inferred] fix |
| S7 | Hono 5 is at RC (`next` = 5.0.0-rc.1) | Not rated in source / a major upgrade soon after the project starts | Pin `hono@4.x` and keep Hono-specific code in `apps/server` route adapters | [Verified] fact / [Inferred] mitigation |
| S8 | Bitbucket app passwords (14 says "reached end of life on 2026-07-28"; see C18) | Not rated in source / setup guides or code that accept app passwords fail at runtime | Support only API tokens and OAuth 2.0 in the Bitbucket client and docs | [Verified] (14 §5) |

### 17.2 Limitations accepted for v1

All items are **[Recommendation]**:

- No source code, file paths or patches.
- No language-by-lines.
- No issues, CI or deployments.
- No multi-user tenancy.
- No server-side share images and no server-hosted public share link (static export only).
- No PostgreSQL.
- No GitLab (including Self-Managed) and no GHES before P7.
- No Bitbucket Data Center.

### 17.3 Conflicts between research files

Source: [07 §14](research/07-architecture.md#14-conflicts-between-research-files) ("14. Conflicts between research files").

Contradictions between research files, or between a research file and the task or BRIEF. Each row says how this
proposal resolves the conflict, without picking a "truth" that the sources do not support.

| # | Conflict | Sources | Resolution here |
|---|---|---|---|
| C1 | **GitHub calendar timezone.** The reference page says commits are bucketed using the commit timestamp's timezone. The concepts page says contributions use UTC. A 2-day `+11:00` window also returned 4 calendar days, which is unexplained. | 01 §5.1, §10 Q1; 03 §11; [contrib-ref](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference) vs [contrib-concepts](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile) | The calendar is a separate, caveated metric (ADR-012). ODW buckets its own commit counts in the user's timezone from `authoredAt`. Never mix the two. |
| C2 | **Bitbucket OAuth access-token lifetime.** The intro says 1 hour; the support page says 2 hours and is stale. | 04 §2, OQ3; [bb-intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) vs [bb-oauth](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) | Rely on `expires_in`. Refresh proactively at 80 % of the lifetime. |
| C3 | **GitLab MR events.** The Events API says it does not return MR events, but `target_type=merge_request` exists. | 05 Q1; [gl-events](https://docs.gitlab.com/api/events/) | MRs come from the MR API only. Events are **not used in v1** on any provider (§7.1); active days come from the derived `ActivityEvent` stream. |
| C4 | **Commit `since` date semantics.** Undocumented on GitHub (03 OQ4) and on GitLab (05 Q5, where `created_at` = `committed_date`). Bitbucket's `date` kind is unknown (04 OQ1). | 03, 05, 04 | Never send `until`. Unfiltered walks send no `since`: the boundary `rangeStart − 30 d` on committer date is applied client-side with hysteresis (§12.4 step 3). Only filtered mode sends `since` (`highWatermark − 30 d` on routine runs, `rangeStart − 30 d` on re-walks; §12.4, rev3); analytics buckets client-side on `authoredAt`, and the manifest's `dateCaveat` marks providers whose date kind is unknown (§10.1). Rev1's ±1 day over-fetch was dropped (issue 54). |
| C5 | **`contributionsCollection` 1-year span and `maxRepositories` 100.** 01 observed both live; 03 lists them as open (only community or default sources). | 01 §4.2 ([Verified], live observation, not in docs, 2026-12-05); 03 OQ2, OQ3 open | Treat both as **observed, not contractual** (issue 39). Query one window of at most one year at a time, aligned to the user's timezone (§12.4); if a call fails on span or repository count, record a `SyncIssue` instead of zeros. |
| C6 | **Satori/resvg (MPL-2.0).** 02 §3 L10 recommends one renderer for screen and export (Satori pattern), and 02 §6 calls MPL-2.0 "OK as an unmodified npm dependency". 14 §9 keeps it opt-in only. | 02 §3, §6, OQ8; 14 §9, OQ4 | Follow 14: client-side PNG by default; Satori is not in v1 (ADR-010). |
| C7 | **Default commit scope.** 03 recommends the default branch for profile parity. The task asks for all branches. | 03 strategy; task | All branches by default, deduplicated by SHA, switchable per repo (ADR-004), with the profile-parity scope offered as an option. |
| C8 | **Package names.** 14 §10 uses `provider-contract` and `report`; the task uses `provider-sdk` and `reports`. | 14 §10; task | Use the task's names (ADR-017). |
| C9 | **Bitbucket commit ordering.** The spec says both "reverse chronological" and "topological (newest first)". 04's fact-check downgraded "not strictly by date" to [Inferred]. | 04 §7, fact-check row 17; [bb-spec](https://api.bitbucket.org/swagger.json) | Assume non-monotonic dates. Walk each branch separately (`refs/branches`, [bb-spec](https://api.bitbucket.org/swagger.json)) with frontier closure and the `rangeStart − 30d` boundary rule (§12.4, issue 53), never "first older commit". |
| C10 | **GitHub permission names vs reality.** `Contents: read` is the only route to `/commits`, but it also unlocks source. "Read-only" is not "no code access". | 03 §4a | Enforced by the HTTP allow-list (ADR-016) and stated on the consent screen. |
| C11 | **Bitbucket app passwords.** Scheduled removal date 2026-07-28 (CHANGE-3222), but no "removed" entry was found. | 04 §3, OQ12 | Not supported in ODW at all. |
| C12 | **Roadmap order.** BRIEF §17 puts Bitbucket (P3) before Analytics (P4). | [BRIEF §17](BRIEF.md); §16 | Analytics before Bitbucket: metrics are validated on one provider before the provider with the hardest semantics. Mapping table in §16 (issue 27). |
| C13 | **Mean vs median for PR lifetime.** BRIEF §7.3 asks for averages; medians resist outliers (a PR open for months). | BRIEF §7.3; §10.2 | Median and p90 are headline values; the mean is shown in the details table (issue 7). |
| C14 | **Auto-confirming provider-verified emails.** Rev1 ADR-015 confirmed them automatically; BRIEF §6 forbids assuming cross-provider identity. | BRIEF §6; §10.4 | Provider-verified emails start `suggested`; a first-run review offers "confirm all" (issue 23). Only connected accounts start confirmed. |
| C15 | **Optional local auth.** BRIEF §9.5 says "optional local auth". | BRIEF §9.5; §11.7 | Auth is always on. The instance holds provider tokens, and "loopback only" is easy to break with a port mapping (issues 24, 95). The single-user cost is one passkey or password at setup. |
| C16 | **Env var names.** Rev1 used `APP_ENCRYPTION_KEYS`; 14 uses `APP_ENCRYPTION_KEY(_FILE)` and `SESSION_SECRET`. | 14 line 349; §11.3 | Follow 14's names (issue 13). Extra rotation keys are files next to the key file, not a new env var. |
| C17 | **GitHub client library.** 14 §5 picks `@octokit/core` with throttling, retry and paginate plugins. | 14 §5; §14 | Native `fetch` through `HttpClient` (ADR-018, issue 99): one waiting policy and a complete route allow-list. |
| C18 | **Bitbucket app-password status wording.** 14 §14 states that app passwords "reached end of life on 2026-07-28" (tagged **[Verified]**, citing 14 §5); 14 §5 cites Atlassian's [deprecation notice](https://community.atlassian.com/forums/Bitbucket-articles/Deprecation-notice-Bitbucket-Cloud-app-password-brownout/ba-p/3237429), which says they "will be fully removed on July 28, 2026". 04 found only the scheduled date in [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) and no "removed" entry after re-reading the full changelog (04 OQ12). Both rest on an announced schedule; neither cites a confirmation that the removal happened. | 14 §5, §14; 04 §3, OQ12; C11 | No design impact: ODW never supports app passwords (C11, ADR-006). Documentation should describe them as "scheduled for removal on 2026-07-28" until a removal entry is found. Found during report assembly. |

### 17.4 Open questions register

Source: [07 §16](research/07-architecture.md#16-open-questions) ("16. Open questions").

Items marked **spike** must be answered in P1 or before the phase that depends on them.

| ID | Question | Source | Blocks | Resolution plan |
|---|---|---|---|---|
| OQ-GH1 | Does `contributionsCollection` (including restricted and private contributions) return full data under a GitHub App user token vs a fine-grained PAT vs a minimal OAuth token? | 03 OQ1, OQ11 | ADR-006 App path for multi-org accounts; screen 10 | **spike** P1 with test accounts |
| OQ-GH2 | Exact max span of `contributionsCollection` and the `maxRepositories` ceiling | 03 OQ2, OQ3; 01 §8 L2 | None (one-year queries) | Probe in the P1 spike |
| OQ-GH3 | Does REST/GraphQL `since` filter on author or committer date? | 03 OQ4 | §10.1 bucketing | Probe with a rebased commit. Until then the §12.4 rules apply (no `until`; unfiltered walks send no `since`), so the answer affects only filtered mode (§17.1 K13). |
| OQ-GH4 | Name and shape of the SSO-required signal on a GitHub 403 | not found in 03 | §9.3 error classification | Probe against an SSO org. Fallback: classify by message text. |
| OQ-GH5 | Does `history(author:{emails})` match emails that are not linked to the account, and verified secondary or `noreply` addresses? | 03 OQ6 | §12.4 author filter | **spike** P1 |
| OQ-GH6 | `orderBy: UPDATED_AT` exists (03 §8). Does an `updatedAt` stop miss PRs whose only change is a review by someone else? | 03 §8 (ordering verified; semantics not researched) | §12.4 PR incremental | Check the schema in P2. Fallback: full re-walk of the year. |
| OQ-GH7 | Exact format of GitHub `noreply` commit emails (`ID+login@users.noreply.github.com` vs the older `login@…`) and whether `author:{id}` already covers them | not found in 03 | §10.4 suggested aliases | **spike** P1 |
| OQ-GH8 | Does `viewer.pullRequests` return only PRs the viewer authored, across orgs and forks? Signature verified, semantics [Inferred] (03 §8) | 03 §8 | §7 `pullRequests`, §12.4 | P2 fixture; client-side `author.id` filter regardless |
| OQ-GH9 | Safe `history(first:N)` batch size with `additions`/`deletions` on large repos | 03 OQ5 | Governor tuning | P2 load test |
| OQ-PERF1 | Real cost of the all-branches scope on GitHub for repos with hundreds of branches | [Assumption] in §12.4 | P2 performance | Measure on fixture repos. Cap branches per repo (configurable). |
| OQ-PERF2 | Threshold at which a GitHub repo switches to filtered mode (default 20,000 commits/year is an [Assumption]) | §12.4 | P2 performance, attribution completeness | Measure walk cost on large public repos in P2 |
| OQ-BB1 | Is Bitbucket commit `date` the author or committer date? | 04 OQ1 | `dateKind` | **spike** P1 with a rebased commit |
| OQ-BB2 | Status and headers of an authenticated 429; limits for `/user` and `/workspaces` | 04 OQ2 | Governor | **spike** P1 (test account, controlled burst) |
| OQ-BB3 | Does `commits?exclude=` accept raw SHAs? | 04 OQ7 | Cheaper incremental sync | P4 probe. Frontier closure works without it. |
| OQ-BB4 | Workspace-scoped API token: filtered list, 403 or 404 for other workspaces? `role=member` semantics? | 04 OQ14, OQ7b | Discovery issues | P4 probe |
| OQ-BB5 | Narrowed: `GET /repositories/{ws}/{repo}/refs/branches` exists ([bb-spec](https://api.bitbucket.org/swagger.json), rev2); open are its default and maximum `pagelen` and whether `target.hash` is always present | [bb-spec](https://api.bitbucket.org/swagger.json) | Per-branch walks | P4 fixtures |
| OQ-BB6 | Does any Bitbucket commit field expose signature status? | not found in 04 | `commitVerification` | Check the spec in P4. Keep `unavailable` until then. |
| OQ-BB7 | Shape of request-changes entries in PR `/activity`; `merge_commit` semantics for squash and fast-forward | 04 OQ7c, OQ9 | Review states, `mergedAt` | P4 fixtures |
| OQ-BB8 | Does Bitbucket OAuth support PKCE? Do workspace admins restrict third-party consumers? | 04 OQ4 | Hosted-mode auth | P4 |
| OQ-GL | Narrowed: `GET /projects/:id/repository/branches` exists with `commit.id` ([gl-branches](https://docs.gitlab.com/api/branches/), rev2); its default page size is not stated | [gl-branches](https://docs.gitlab.com/api/branches/) | Per-branch walks on GitLab | P7 fixtures |
| ~~OQ-GL2~~ | Resolved: a missing scope returns 403 `insufficient_scope`, and `WWW-Authenticate` lists acceptable scopes (05 line 57, [Verified]) | 05 §1 | — | Classify by status + header |
| OQ-GL3 | Does `read_api` alone allow `/events`? Which scope does `/user/emails` need? | 05 Q2, Q9 | Minimal scope set | P7 probe |
| OQ-GL4 | Commit `author` filter semantics; `since` date kind | 05 Q3, Q5 | Attribution, bucketing | P7 probe |
| OQ-GL5 | Full REST reviewer state set; per-plan rate limits from January 2027 | 05 Q16, Q10 | Review metrics, governor | P7 |
| OQ-GL6 | Is the `commits_api` rate limit flag enabled on GitLab.com, and at what value? | 05 Q4 | Governor bucket for `with_stats` | Watch 429s in P7 |
| OQ-SEC1 | Bitbucket token revoke endpoint (GitHub is covered by [gh-oauth-apps-api](https://docs.github.com/en/rest/apps/oauth-applications); GitLab `/oauth/revoke` per 05 §2) | 04 (not found) | §11.6 disconnect | P2 (disconnect ships with the first sync). Show "revoke manually at …" for Bitbucket until an endpoint is found. |
| ~~OQ-STACK1~~ | Resolved (issue 95): `odw admin create` is primary; the setup token is a file-only fallback (§11.7) | 14 OQ16 | — | — |
| OQ-SEC3 | Does Litestream 0.5.x offer client-side encryption of replicas? Not checked | 14 §12 | Litestream docs warning | Check Litestream docs before P6 |
| OQ-STACK2 | Hono 4 vs 5 (RC) and `@hono/node-server` compatibility | 14 OQ17 | P1 scaffold | Check at scaffold time |
| OQ-STACK3 | Temporal availability in the targeted Node version | not found in 14 | ADR-011 | Check Node release notes in P1 |
| OQ-UI2 | Does Motion require `style-src 'unsafe-inline'` under a strict CSP? | not found in 14 | §11.7 CSP | P5 test with a strict CSP in Playwright |
| OQ-UI3 | Is ECharts or Observable Plot used for the heatmap? Observable Plot features unverified (HTTP 429) | 14 OQ8 | P3 charts | P3 prototype |
| OQ-LIC1 | Full lockfile licence audit; OFL/LGPL texts | 14 OQ10, OQ11 | Release | CI gate in P6 |
| OQ-PROD1 | Should a quiet-year user see the Wrapped at all, or only the dashboard? | design | P5 | User testing |
| OQ-PROD2 | Is PostgreSQL ever a v1 requirement? | 14 OQ3 | ADR-001 | Product decision; default no |
| OQ-ADO1 | Azure DevOps reviewer vote values (10, 5, 0, -5, -10) were not re-checked against the REST 7.1 docs (05 line 607, fact-check #43) | 05 App. A | §9.6 stress-test row only | Re-check before any ADO adapter; no v1 impact |

### 17.5 Ledger of per-file open questions

Every open question from the research files, with its status in this report. "In §17.4" means the question is
tracked in the register above under the given ID. "Open (not in §17.4)" means the question is still open and has no
register entry: these are mostly informational or belong to a later phase. Question texts are shortened; the full
wording is in each research file's "Open questions" section.

**01 Git Wrapped** ([research file, §10](research/01-git-wrapped-source-analysis.md#10-open-questions))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 01 Q1 | Which timezone the GitHub contribution calendar uses; why a 2-day `+11:00` window returned 4 days | Conflict, handled | C1; ADR-012 keeps the calendar separate. Root cause still open |
| 01 Q2 | Official source for the 1-year span and the 100-repo `maxRepositories` cap | In §17.4 | OQ-GH2; C5 |
| 01 Q3 | When `ownerAffiliations: [OWNER, COLLABORATOR]` includes other people's repos for a non-self viewer | Open (not in §17.4) | Reference-implementation behaviour |
| 01 Q4 | Minimum token for the Git Wrapped query (no-scope classic PAT vs fine-grained PAT) | In §17.4 (related) | OQ-GH1 spike covers token types |
| 01 Q5 | git-wrapped.com backend source, licence, language method and private-contribution handling | Open (not in §17.4) | Informational; source not public |
| 01 Q6 | Can `GraphqlResponseError` carry the auth header? | Open (not in §17.4) | Relevant to log redaction (§11.3, §11.7); ODW uses no Octokit (ADR-018) |
| 01 Q7 | `$FILE` not substituted; fact-check referred to a non-existent file name | Orchestration | §17.6 |
| 01 Q8 | Does `contributionsCollection` include SAML-SSO org contributions when the token is not SSO-authorized? | In §17.4 (related) | OQ-GH1, OQ-GH4; K2 |

**02 Alternatives** ([research file, §7](research/02-alternatives.md#7-open-questions))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 02 Q1 | `$FILE` empty; canonical file name | Orchestration | §17.6 |
| 02 Q2 | github-unwrapped's OAuth scopes not found in code | Open (not in §17.4) | Informational |
| 02 Q3 | git-rewind's claim: no read-only GitHub OAuth scope for private repos | Resolved in 02 fact-check | Consistent with §3.4b |
| 02 Q4 | Bitbucket API-token scope names | Resolved in 02 fact-check; `read:pullrequest:bitbucket` includes PR commenting | §4.4; consent screen (ADR-006) |
| 02 Q5 | DevLake stateful collector behaviour not read | Open (not in §17.4) | Informational; ODW defines its own checkpoints (§12.4) |
| 02 Q6 | DevLake Bitbucket plugin and additions/deletions; which writer wins on the SHA-keyed `commits` row | Partly resolved; remainder open (not in §17.4) | Informational |
| 02 Q7 | Remotion 5.0 licence changes; does the rendering-service clause apply to a self-hosted instance? | Partly resolved; remainder open (not in §17.4) | Remotion not in the stack (§14, ADR-010) |
| 02 Q8 | Is MPL-2.0 (Satori) allowed by the dependency-licence policy? | Decision | C6, ADR-010; Decision 9 |
| 02 Q9 | No OSS project aggregating GitHub + Bitbucket at commit/PR level found; deeper search not done | Open (not in §17.4) | Informational |
| 02 Q10 | Middleware Bitbucket support outside `exapi/` | Open (not in §17.4) | Informational |
| 02 Q11 | gh-skyline, commit-sync, gitfusion collection methods not read | Open (not in §17.4) | Informational |
| 02 Q12 | lowlighter/metrics development branch | Open (not in §17.4) | Informational |
| 02 Q13 | Grafana GitLab/Bitbucket data sources not checked | Open (not in §17.4) | Informational |
| 02 Q14 | BetterTyped/react-wrapped and small `github-wrapped` repos not evaluated | Open (not in §17.4) | Informational; animation uses Motion (§14) |

**03 GitHub** ([research file, Open questions](research/03-github-api-capabilities.md#open-questions-to-resolve-with-a-spike-before-implementation))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 03 OQ1 | `contributionsCollection` completeness under App user token vs fine-grained PAT vs `read:user` OAuth token | In §17.4, **spike** | OQ-GH1; K1 |
| 03 OQ2 | Maximum `contributionsCollection` span | In §17.4 | OQ-GH2; C5 |
| 03 OQ3 | `maxRepositories` upper bound | In §17.4 | OQ-GH2; C5 |
| 03 OQ4 | Does `since`/`until` filter on author or committer date? | In §17.4 | OQ-GH3; C4 |
| 03 OQ5 | GraphQL cost and safe `history(first:N)` batch size with line stats | In §17.4 | OQ-GH9 |
| 03 OQ6 | Does `history(author:{id})` match verified secondary and `noreply` emails? | In §17.4, **spike** | OQ-GH5, OQ-GH7 |
| 03 OQ7 | Fine-grained PATs and SAML SSO | Resolved in 03 fact-check | §3.1 |
| 03 OQ8 | Is Metadata: read always granted implicitly to GitHub Apps? | Open (not in §17.4) | App path (ADR-006) |
| 03 OQ9 | Permission for `GET /user/installations`; user-level "Events" permission | Open (not in §17.4) | App path discovery (ADR-006) |
| 03 OQ10 | GHES ≥ 3.20 support for `changedFilesIfAvailable`, `signature.verifiedAt`, `PullRequest.stack`, REST `2026-03-10` | Open (not in §17.4) | P7 (GHES) |
| 03 OQ11 | Do installation-scoped user tokens see contributions in orgs without the app installed? | In §17.4 | OQ-GH1 |
| 03 OQ12 | Collect per-commit `files[]` for language-by-lines? | Decided | Not in v1 (limitations, §17.2) |

**04 Bitbucket** ([research file, Open questions](research/04-bitbucket-api.md#open-questions))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 04 OQ1 | Is commit `date` the author or committer date? | In §17.4, **spike** | OQ-BB1; C4 |
| 04 OQ2 | Authenticated 429 status and headers; limits for `/user/*` and `/workspaces/*` | In §17.4, **spike** | OQ-BB2; K3 |
| 04 OQ3 | OAuth access-token lifetime 1 h or 2 h | Conflict, handled | C2 (rely on `expires_in`) |
| 04 OQ4 | PKCE support; cross-workspace consumers; admin restrictions | In §17.4 | OQ-BB8 |
| 04 OQ5 | Is the `private consumer` flag needed only for `client_credentials`? | Open (not in §17.4) | P4 setup docs |
| 04 OQ6 | Is there an `archived` repository flag or endpoint? | Open (not in §17.4) | P4 discovery |
| 04 OQ7 | Does `commits?exclude=` accept raw SHAs? | In §17.4 | OQ-BB3 |
| 04 OQ7b | `role=member` semantics; is every readable repo listed without `role`? | In §17.4 | OQ-BB4 |
| 04 OQ7c | Shape of request-changes entries in PR `/activity` | In §17.4 | OQ-BB7 |
| 04 OQ8 | Do BBQL `reviewers.uuid` / `participants.user.uuid` filters work on PRs; `user.uuid` on comments? | Open (not in §17.4) | P4 review metrics; capability matrix `reviewComments` (§7) |
| 04 OQ9 | `merge_commit` for fast-forward and squash merges; relation to MERGED activity date | In §17.4 | OQ-BB7 |
| 04 OQ10 | Is `repository.language` always manual; fixed value list? | Open (not in §17.4) | P4 languages (weak hint only) |
| 04 OQ11 | Data-retention limits for PRs, activity, commits on deleted branches | Open (not in §17.4) | P4 historical coverage |
| 04 OQ12 | Official "removed" entry for app passwords | Conflict, handled | C11, C18 |
| 04 OQ13 | `$FILE` not substituted | Orchestration | §17.6 |
| 04 OQ14 | Workspace-scoped API token: filtered list, 403 or 404? | In §17.4 | OQ-BB4 |
| 04 OQ15 | Can Atlassian Guard or org admins shorten expiry or bulk-revoke API tokens? | Open (not in §17.4) | P4 token lifecycle |
| 04 OQ16 | Does Premium IP allowlisting block REST calls from a self-hosted server? | Open (not in §17.4) | K2 (org policies hide orgs) |
| 04 OQ17 | Does diffstat return more than 100 rows per page when `pagelen` > 100? | Open (not in §17.4) | P4 diffstat cost (ADR-013) |
| 04 OQ18 | Maximum `pagelen` for PR `/activity` and the workspace per-user PR endpoint | Open (not in §17.4) | P4 fixtures |

**05 GitLab** ([research file, Open questions](research/05-gitlab-api-analysis.md#open-questions))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 05 Q1 | Events API vs `target_type=merge_request` | Conflict, handled | C3 (events not used in v1) |
| 05 Q2 | Does `read_api` alone authorize `GET /events`? | In §17.4 | OQ-GL3 |
| 05 Q3 | Commits `author` filter semantics | In §17.4 | OQ-GL4 |
| 05 Q4 | Is the `commits_api` rate limit enabled on GitLab.com? | In §17.4 | OQ-GL6 |
| 05 Q5 | Do commits `since`/`until` filter on committer or author date? | In §17.4 | OQ-GL4; C4 |
| 05 Q6 | `approved_by[].approved_at` on CE | Largely answered in 05 fact-check; one CE probe remains | Not in §17.4; P7 |
| 05 Q7 | Language percentages: default branch only; refresh timing | Open (not in §17.4) | P7 languages |
| 05 Q8 | Is `/users/:username/calendar.json` supported or stable? | Open (not in §17.4) | Avoid unless confirmed (05) |
| 05 Q9 | Which legacy scope `GET /user/emails` needs | In §17.4 | OQ-GL3 |
| 05 Q10 | When Premium/Ultimate per-plan limits take effect | In §17.4 | OQ-GL5 |
| 05 Q11 | Stability of GraphQL experiments `Repository.commits`, `User.contributionCalendar` | Open (not in §17.4) | K7 (API drift) |
| 05 Q12 | Can a hosted ODW use fine-grained OAuth? | Open (not in §17.4) | P7; plan on legacy `read_api read_user` |
| 05 Q13 | Forgejo commits endpoint lacks `since`/`until` | Open (not in §17.4) | Out of scope (§5.A) |
| 05 Q14 | Gitea OAuth token default lifetime | Open (not in §17.4) | Out of scope (§5.A) |
| 05 Q15 | Azure DevOps language metrics doc URL returned 404 | Open (not in §17.4) | Out of scope; see OQ-ADO1 |
| 05 Q16 | Full REST reviewer `state` value set | In §17.4 | OQ-GL5 |
| 05 Q17 | Does fine-grained PAT enforcement affect legacy OAuth tokens? | Open (not in §17.4) | P7 hosted OAuth |
| 05 Q18 | Are Projects/Groups API limits active on a given Self-Managed instance? | Open (not in §17.4) | P7; conservative defaults, rely on 429 + `Retry-After` |

**14 Stack** ([research file, §15](research/14-tech-stack-and-self-hosting.md#15-open-questions))

| Q | Question (short) | Status | Where now |
|---|---|---|---|
| 14 OQ1 | `$FILE` placeholder not expanded | Orchestration | §17.6 |
| 14 OQ2 | Hono + Vite SPA (1-A) vs Next.js 16 standalone (1-B) | Decision | Decision 6; §14 |
| 14 OQ3 | Is PostgreSQL a v1 requirement? | In §17.4 | OQ-PROD2; Decision 5 |
| 14 OQ4 | Allow server-side share cards (MPL-2.0) ever? | Decision | C6, ADR-010; Decision 9 |
| 14 OQ5 | Better Auth single-admin bootstrap | Resolved | ~~OQ-STACK1~~ (`odw admin create`) |
| 14 OQ6 | Second worker bundle under Next (1-B only) | Moot if Decision 6 is approved | §14 |
| 14 OQ7 | No built-in MSW fixture recorder found | Open (not in §17.4) | P1/P2: custom recorder with redaction |
| 14 OQ8 | Observable Plot features unverified | In §17.4 | OQ-UI3 |
| 14 OQ9 | Motion reduced-motion API resolved; `motion/react` import path unconfirmed | Partly resolved; remainder open (not in §17.4) | P5; related OQ-UI2 |
| 14 OQ10 | OFL-1.1 and LGPL-3.0 licence texts not fetched | In §17.4 | OQ-LIC1 |
| 14 OQ11 | Full lockfile licence audit in CI | In §17.4 | OQ-LIC1 |
| 14 OQ12 | `pnpm deploy --prod` resolved; pnpm catalogs unchecked | Partly resolved; remainder open (not in §17.4) | P1 scaffold |
| 14 OQ13 | Docker buildx multi-arch not verified | Open (not in §17.4) | P6 release |
| 14 OQ14 | Does Bitbucket `swagger.v3.json` match runtime responses? | Open (not in §17.4) | P4 fixtures |
| 14 OQ15 | Fact-check named a non-existent `06-…` file | Orchestration | §17.6 |
| 14 OQ16 | Single-admin bootstrap: seed CLI vs first-run route | Resolved | ~~OQ-STACK1~~ |
| 14 OQ17 | Hono 4 vs 5 and `@hono/node-server` compatibility | In §17.4 | OQ-STACK2; S7 |

### 17.6 Orchestration and naming items

These items concern how the Phase 0 files were produced, not the product. **[Recommendation]**: keep the current
file names, because this report and the architecture link to them.

| Item | Sources | Status |
|---|---|---|
| The research tasks' output-path placeholder `$FILE` was not substituted; each author chose the `NN-name.md` file name. | 01 Q7, 02 Q1, 04 OQ13, 14 OQ1 | Settled by this report: the file names in [docs/research/](research/) are canonical. |
| Fact-check tasks referred to file names that do not exist (`01-git-wrapped-analysis.md`, `02-alternatives-comparison.md`, `06-stack-and-selfhosting.md`); the existing files were audited instead. | 01 Q7, 02 Q1, 14 OQ15 | Settled as above. |
| There is no `06-…` research file. The stack research is file 14, numbered after BRIEF §19 item 14; the task's "01..06" input range therefore maps to 01-05 plus 14. | 14 OQ1, OQ15 | Informational. |

---

## References

Every URL cited in this report, extracted from the text above and deduplicated, grouped by publisher. The research files in [docs/research/](research/) hold the full source lists and fact-check logs. Live-probe URLs (for example the Bitbucket P1-P8 probes in §4) are listed because they are cited as evidence; API base URLs and placeholder hosts used in examples are not listed.

**[Inferred] references** (from 07 §17): `git log` semantics in §12.4 beyond the rebase page, and pino `redact` options in §11.7 and §14, are cited from knowledge of the tools' behaviour and were not re-fetched.

### GitHub (docs, schema, repositories and source files)

- <https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile>
- <https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions>
- <https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference>
- <https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user>
- <https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app>
- <https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens>
- <https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private>
- <https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps>
- <https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps>
- <https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party>
- <https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner>
- <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>
- <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation>
- <https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/about-github-enterprise-cloud-with-data-residency>
- <https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/feature-overview-for-github-enterprise-cloud-with-data-residency>
- <https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps>
- <https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on>
- <https://docs.github.com/en/enterprise-server@latest/admin/all-releases>
- <https://docs.github.com/en/enterprise-server@latest/graphql/guides/forming-calls-with-graphql>
- <https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api>
- <https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api>
- <https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api>
- <https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api>
- <https://docs.github.com/en/graphql/reference/users>
- <https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions>
- <https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization>
- <https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages>
- <https://docs.github.com/en/rest/about-the-rest-api/api-versions>
- <https://docs.github.com/en/rest/about-the-rest-api/breaking-changes>
- <https://docs.github.com/en/rest/activity/events>
- <https://docs.github.com/en/rest/apps/installations>
- <https://docs.github.com/en/rest/apps/oauth-applications>
- <https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-user-access-tokens>
- <https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>
- <https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps>
- <https://docs.github.com/en/rest/commits/commits>
- <https://docs.github.com/en/rest/metrics/statistics>
- <https://docs.github.com/en/rest/orgs/orgs>
- <https://docs.github.com/en/rest/pulls/comments>
- <https://docs.github.com/en/rest/pulls/pulls>
- <https://docs.github.com/en/rest/pulls/reviews>
- <https://docs.github.com/en/rest/rate-limit/rate-limit>
- <https://docs.github.com/en/rest/repos/repos>
- <https://docs.github.com/en/rest/search/search>
- <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api>
- <https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api>
- <https://docs.github.com/en/search-github/searching-on-github/searching-commits>
- <https://docs.github.com/public/fpt/schema.docs.graphql>
- <https://github.blog/changelog/2025-03-18-fine-grained-pats-are-now-generally-available/>
- <https://github.com/acaudwell/Gource>
- <https://github.com/Adam014/commit-sync>
- <https://github.com/alexandear/import-gitlab-commits>
- <https://github.com/alpvelioglu/git-contribution-calendar-angular>
- <https://github.com/anuraghazra/github-readme-stats>
- <https://github.com/anuraghazra/github-readme-stats/blob/54a7985aeefda00d5eadb55b80c17c7f976c37d2/src/fetchers/stats.js>
- <https://github.com/apache/devlake>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/common/base.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/commit.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/commit_parent.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_comment.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_commit.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/pull_request_reviewers.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/ref.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/repo.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/code/repo_commit.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/account.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/user.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/crossdomain/user_account.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/didgen/domain_id_generator.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/models/domainlayer/domainlayer.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_datasource.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_meta.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/core/plugin/plugin_task.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/api/blueprint_v200.go#L134>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/tasks/commit_convertor.go>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/bitbucket/tasks/commit_convertor.go#L74>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/gitextractor/impl/impl.go#L118>
- <https://github.com/apache/devlake/blob/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins/github/tasks/pr_convertor.go#L87>
- <https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d>
- <https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/helpers/pluginhelper/api>
- <https://github.com/apache/devlake/tree/825a15143b4c1c3f55042deda2273b5d0b59088d/backend/plugins>
- <https://github.com/avgupta456/github-trends>
- <https://github.com/camilocbarrera/git2026>
- <https://github.com/Codpal-Limited/deckgauge>
- <https://github.com/DenverCoder1/github-readme-streak-stats>
- <https://github.com/DenverCoder1/github-readme-streak-stats/blob/74c6ece2c615b8efbbee6f39be302c74749eae45/src/stats.php>
- <https://github.com/dora-team/fourkeys>
- <https://github.com/ejwa/gitinspector>
- <https://github.com/emmybxt/bitbucket-wrapped>
- <https://github.com/gabriel-pineda/git-wrapped-api>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/.eslintrc.json>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/.gitignore>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE#L12-L13>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE#L3>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/next.config.js>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/postcss.config.js>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L12-L22>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L3>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L81-L83>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/_app.tsx>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/_document.tsx>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L11-L13>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L138-L149>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L144-L149>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L151-L158>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L153-L158>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L161-L164>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L167-L214>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L168-L207>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L188>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L2>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L21-L37>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210-L214>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L218-L223>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L226-L244>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L235-L248>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L251-L254>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L260-L269>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L271-L274>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L277-L293>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L283>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L284>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L286-L289>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L292>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L295>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L296-L302>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L297>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L4>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L40-L69>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L6-L13>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L6-L9>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L71-L78>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L80-L83>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L90-L98>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#Lx-Ly>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/index.tsx>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/index.tsx#L22>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/styles/globals.css>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/tailwind.config.ts>
- <https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/tsconfig.json>
- <https://github.com/gabriel-pineda/git-wrapped-api/commit/ca2b9650103f8383d21229f552cbfe3cfd09720c>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/11>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/12>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/14>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/4>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/5>
- <https://github.com/gabriel-pineda/git-wrapped-api/issues/8>
- <https://github.com/gabriel-pineda/git-wrapped-api/pull/1>
- <https://github.com/gabriel-pineda/git-wrapped-api/pull/10>
- <https://github.com/gabriel-pineda/git-wrapped-api/pull/13>
- <https://github.com/gabriel-pineda/git-wrapped-api/pull/6>
- <https://github.com/git-quick-stats/git-quick-stats>
- <https://github.com/github/gh-skyline>
- <https://github.com/github/rest-api-description>
- <https://github.com/grafana/github-datasource>
- <https://github.com/grubersjoe/github-contributions-api>
- <https://github.com/grubersjoe/react-github-calendar>
- <https://github.com/habibiahmada/wrapyourgit>
- <https://github.com/habibiahmada/wrapyourgit/blob/a80be3cbc9c5c16874b844a6bc49c12a9f7a925c/docs/development/setup.md>
- <https://github.com/hoxu/gitstats>
- <https://github.com/hoxu/gitstats/blob/master/doc/LICENSE>
- <https://github.com/ishandeveloper/github-wrapped>
- <https://github.com/jasonlong/isometric-contributions>
- <https://github.com/jubalh/gontributions>
- <https://github.com/linear-b/gitstream>
- <https://github.com/lowlighter/metrics>
- <https://github.com/mergestat/mergestat>
- <https://github.com/mergestat/mergestat-lite>
- <https://github.com/middlewarehq/middleware>
- <https://github.com/middlewarehq/middleware/blob/844eb425ff95fcd408e408d78f21b8df860503fc/backend/analytics_server/mhq/service/code/sync/etl_provider_handler.py>
- <https://github.com/middlewarehq/unwrapped>
- <https://github.com/middlewarehq/unwrapped/blob/9656fa5a817eb731eb7c1b4ef5f30a613b4089f9/src/pages/api/auth/%5B...nextauth%5D.ts#L58>
- <https://github.com/mikelane/git-rewind>
- <https://github.com/ndkprd/gitlab-wrapped-api>
- <https://github.com/ndkprd/gitlab-wrapped-api/blob/67b9fce903dcda729768aa70c6452504e055c5c6/internal/gitlab/client.go>
- <https://github.com/ndkprd/gitlab-wrapped-web>
- <https://github.com/neat-run/wrapped>
- <https://github.com/o2sh/onefetch>
- <https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/error.ts>
- <https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/graphql.ts#L75-L84>
- <https://github.com/octokit/graphql.js/blob/v8.2.2/src/graphql.ts#L76-L84>
- <https://github.com/octokit/request-error.js/blob/7302ac8a07cbcdd85d004e7e195f03da62550d23/src/index.ts#L48-L65>
- <https://github.com/PankajKumardev/Gitstory>
- <https://github.com/pellouin/contributions>
- <https://github.com/Platane/snk>
- <https://github.com/remotion-dev/github-unwrapped>
- <https://github.com/remotion-dev/github-unwrapped/blob/128d9bdd72ea4bb6d05447c11208707378765724/src/server/commits/github-commits.ts>
- <https://github.com/remotion-dev/remotion>
- <https://github.com/remotion-dev/remotion/blob/main/LICENSE.md>
- <https://github.com/remotion-dev/remotion/pull/3750>
- <https://github.com/src-d/hercules>
- <https://github.com/src-d/hercules/blob/master/LICENSE.md>
- <https://github.com/thainapires/gitfusion>
- <https://github.com/thomas-zahner/commitoria>
- <https://github.com/tomgi/git_stats>
- <https://github.com/topics/github-wrapped>
- <https://github.com/topics/year-in-review>
- <https://github.com/vercel/next.js/blob/681d59f76004734c98d5e4e257b75870b50c2402/packages/next/src/build/analysis/get-page-static-info.ts#L563-L572>
- <https://github.com/vercel/satori>
- <https://github.com/vn7n24fzkq/github-profile-summary-cards>
- <https://github.com/Xe/Xe>
- <https://github.community/t/how-can-i-get-all-public-repos-i-have-contributed-to/13932>

### Atlassian and Bitbucket

- <https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commit/470864645f82>
- <https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50>
- <https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5695>
- <https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?pagelen=51>
- <https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants>
- <https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=100>
- <https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=200>
- <https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?q=date%3C2000-01-01&pagelen=10>
- <https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100>
- <https://api.bitbucket.org/swagger.json>
- <https://community.atlassian.com/forums/Bitbucket-articles/Deprecation-notice-Bitbucket-Cloud-app-password-brownout/ba-p/3237429>
- <https://dac-static.atlassian.com/cloud/bitbucket/swagger.v3.json>
- <https://developer.atlassian.com/cloud/bitbucket/bitbucket-api-changes-gdpr/>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1913>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1970>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2368>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2441>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2705>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2868>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2887>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3079>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3081>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3162>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3167>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3401>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3407>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3488>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3530>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3539>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3622>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-442>
- <https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-699>
- <https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/>
- <https://developer.atlassian.com/cloud/bitbucket/rest/intro/>
- <https://developer.atlassian.com/cloud/bitbucket/rest/intro/#filtering>
- <https://developer.atlassian.com/server/bitbucket/rest/>
- <https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/>
- <https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/>
- <https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/>
- <https://support.atlassian.com/bitbucket-cloud/docs/integrate-another-application-through-oauth/>
- <https://support.atlassian.com/bitbucket-cloud/docs/map-existing-commits-to-username-aliases/>
- <https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/>
- <https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/>
- <https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation>

### GitLab

- <https://docs.gitlab.com/administration/instance_limits/>
- <https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/>
- <https://docs.gitlab.com/api/>
- <https://docs.gitlab.com/api/branches/>
- <https://docs.gitlab.com/api/commits/>
- <https://docs.gitlab.com/api/discussions/>
- <https://docs.gitlab.com/api/events/>
- <https://docs.gitlab.com/api/graphql/>
- <https://docs.gitlab.com/api/graphql/reference/enums/>
- <https://docs.gitlab.com/api/graphql/reference/objects/>
- <https://docs.gitlab.com/api/merge_request_approvals/>
- <https://docs.gitlab.com/api/merge_requests/>
- <https://docs.gitlab.com/api/metadata/>
- <https://docs.gitlab.com/api/notes/>
- <https://docs.gitlab.com/api/oauth2/>
- <https://docs.gitlab.com/api/projects/>
- <https://docs.gitlab.com/api/repositories/>
- <https://docs.gitlab.com/api/rest/>
- <https://docs.gitlab.com/api/rest/authentication/>
- <https://docs.gitlab.com/api/user_email_addresses/>
- <https://docs.gitlab.com/api/users/>
- <https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/>
- <https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/>
- <https://docs.gitlab.com/integration/oauth_provider/>
- <https://docs.gitlab.com/rate_limits/>
- <https://docs.gitlab.com/rate_limits/api/>
- <https://docs.gitlab.com/rate_limits/api/groups/>
- <https://docs.gitlab.com/rate_limits/api/projects/>
- <https://docs.gitlab.com/security/tokens/access_token_scopes/>
- <https://docs.gitlab.com/user/gitlab_com/rate_limits/>
- <https://docs.gitlab.com/user/group/contribution_analytics/>
- <https://docs.gitlab.com/user/group/settings/group_access_tokens/>
- <https://docs.gitlab.com/user/profile/contributions_calendar/>
- <https://docs.gitlab.com/user/profile/personal_access_tokens/>
- <https://docs.gitlab.com/user/project/settings/project_access_tokens/>

### Other (stack, licences, other providers, standards)

- <https://code.forgejo.org/swagger.v1.json>
- <https://devlake.apache.org/docs/Configuration/TeamConfiguration>
- <https://devlake.apache.org/docs/DataModels/DevLakeDomainLayerSchema>
- <https://devlake.apache.org/docs/Overview/Architecture>
- <https://devlake.apache.org/docs/Plugins/gitextractor>
- <https://docs.gitea.com/development/oauth2-provider>
- <https://forgejo.org/docs/latest/user/token-scope/>
- <https://git-scm.com/docs/git-rebase>
- <https://git-wrapped.com/>
- <https://git-wrapped.com/api/stats?username=torvalds&year=2025>
- <https://gitea.com/swagger.v1.json>
- <https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/oauth?view=azure-devops>
- <https://learn.microsoft.com/en-us/rest/api/azure/devops/git/commits/get-commits?view=azure-devops-rest-7.1>
- <https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests?view=azure-devops-rest-7.1>
- <https://registry.npmjs.org/@vercel/og/0.5.20>
- <https://www.apache.org/licenses/LICENSE-2.0>
- <https://www.mozilla.org/en-US/MPL/2.0/FAQ/>
- <https://www.sqlite.org/pragma.html>

---

## P1 amendments (2026-12-05)

Phase 1 (core infrastructure) changed or added the items below relative to the approved text above. Nothing above this
heading was rewritten. Status: **decided** means implemented and covered by tests or the CI guard; **[Recommendation]
pending owner** means the owner has not yet confirmed it. Each code claim was checked against the repository on
2026-12-05.

### A. Deviations from the approved text

| # | Report said | Implemented | Why | Status |
|---|---|---|---|---|
| A1 | TypeScript version not pinned (§14) | TypeScript pinned to 6.0.3 (root `package.json`) | dependency-cruiser 18 cannot parse code with TypeScript 7.0, and R1-R12 depend on it | decided |
| A2 | §11.7 Host validation: "Every request, GET included" | `/healthz` is exempt from the Host allow-list (`apps/server/src/http/security.ts`); every other request is checked | Orchestrator and container probes call `/healthz` with an internal Host. It returns `{status:"ok"}` only | decided |
| A3 | §11.7 session cookie: `__Host-` prefix | Cookie names are `__Host-odw.*` when `ODW_PUBLIC_URL` is https and `odw.*` over plain http (`authCookieNames` in `apps/server/src/auth.ts`). `useSecureCookies` is off in Better Auth; the names are set explicitly | Browsers reject `__Host-` cookies over http, which would break local development | decided |
| A4 | §11.7 CSRF: `Content-Type: application/json` required on API writes | A write that names another content type, or sends a body without a JSON type, gets 415 `{error:"unsupported_media_type"}`, including Better Auth routes. A write with no body and no `Content-Type` is allowed (`requireJsonWrites` in `apps/server/src/http/api.ts`) | Covers form-encoded bodies on Better Auth routes; the web client's bodyless `confirm-backup` POST must keep working | decided |
| A5 | §11.7 login throttling: "5 failed attempts per 15 min per IP, then backoff" [Assumption] (values) | 5 credential failures in a sliding 15-minute window per client IP, in memory, no escalation: the lock lasts until the oldest of the last 5 failures leaves the window, and a success clears the count. Limits: 10,000 tracked clients with LRU eviction (locked or in-flight clients are never evicted); state resets on restart (`apps/server/src/http/login-throttle.ts`) | A fixed window is simpler and testable. The escalating `LOGIN_MAX_LOCK_MS` was removed. See A6 for what counts as a failure | decided (values remain an [Assumption]) |
| A6 | Not specified which responses count | `classifySignInResponse`: 2xx = success; 401 = failure; passkey 400 `AUTHENTICATION_FAILED` = failure; everything else (400 validation or `CHALLENGE_NOT_FOUND`, 403, 413, 415, 429, 5xx, thrown errors) is neutral. In-flight attempts count until they finish, so parallel requests cannot exceed the limit | The first implementation counted every request; 5 malformed JSON bodies from one client locked every client behind a proxy | decided |
| A7 | §11.7 TLS: "`X-Forwarded-*` trusted only from a configured proxy CIDR" (no variable named) | New opt-in env var `ODW_TRUSTED_PROXIES` (comma-separated IPv4/IPv6 addresses and CIDR ranges, default empty) in `config.ts`; parsing and matching in `apps/server/src/client-ip.ts`. `X-Forwarded-For` is read only when the TCP peer is trusted: the rightmost untrusted entry wins, and parsing stops at an unparsable entry. A bad entry fails startup with `ConfigError('ODW_TRUSTED_PROXIES entry N ...')`, which names the position and never echoes the value. A `/0` range logs a warning. The derived address feeds the throttle key, Better Auth (`x-odw-client-ip`, any client-sent copy deleted) and the session `ip_address` | See A8. This is a **contract change**: the shared env table did not list the variable. Wired in `.env.example`, `docker/compose.yaml` and `docker/compose.caddy.yaml`/`docker/Caddyfile`; documented in `docs/env-reference.md` | decided |
| A8a | Throttle details not covered by §11.7 | The window slides, so `Retry-After` can be under 900 s. IPv6 clients are keyed per `/64`. A passkey `400 AUTHENTICATION_FAILED` (assertion for a known credential fails) counts as a failure; `CHALLENGE_NOT_FOUND` and validation 400s do not. The 10,000-client bound is soft (locked or in-flight entries are never evicted). Better Auth's own limiter (10 sign-in requests/min per address) counts malformed requests too, so a shared address can be blocked for up to 1 minute. Operators should trust the proxy's exact IP, not the Docker network range, because the range contains the gateway that published-port clients arrive from. `::ffff:a.b.c.d` entries are accepted and normalised to IPv4 | Measured and adversarially verified through a real proxy | decided |
| A8 | Throttle keyed on "IP" with no source defined | Evidence behind A5-A7, measured with Docker on OrbStack/macOS (socket probe and `caddy:2`): Docker reports the socket peer as IPv4-mapped IPv6, and every host-side client of the published port arrives from the network gateway (`::ffff:<subnet>.1`). Behind Caddy every request arrives from Caddy's address with the real client in `X-Forwarded-For` (Caddy replaces a spoofed header). The old build confirmed the defect: 5 malformed sign-ins from client A through Caddy returned 400 x 5, then client B got 429 | Without a trusted-proxy rule, every client behind a reverse proxy shares one throttle bucket | decided |
| A9 | §11.3 step 4: rotation files `odw.<keyId>.key`; "the newest encrypts, all decrypt" | Rotation files are `odw.<label>.key` beside the key file; the label is informational, because each file's `keyId` is an HKDF fingerprint of its contents. The newest key file **by mtime** encrypts (ties: key file, then the rotation file whose name sorts last); every loaded key (key file, rotation files, env) decrypts. `APP_ENCRYPTION_KEY` only decrypts when a key file exists, with a warning if they differ. `ODW_KEY_MISSING` is raised only for a stored `keyId` that no loaded key matches, before anything is written. A key file must be base64/base64url text; exactly 32 raw bytes are accepted only if at least one byte is non-printable (`apps/server/src/secrets/key-bootstrap.ts`, `master-key.ts`) | mtime makes "newest" defined without parsing names; the printable rule stops a 32-character text key from being read as raw material | decided |
| A10 | §11.7 Bind `127.0.0.1:3000` | Compose publishes `${ODW_BIND:-127.0.0.1}:${ODW_HOST_PORT:-3000}:3000`; image from `${ODW_IMAGE:-odw:local}`; the `odw` CLI is at `/usr/local/bin/odw` (shell wrapper around `dist/cli/index.js`). `ODW_BIND=0.0.0.0` exposes plain HTTP and bypasses host-level protections, as the compose comment says | Operators need to change port and image without editing the file | decided |
| A11 | §15 / R10: `no-restricted-globals: fetch` (ESLint) | `scripts/check-no-fetch.mjs`, a TypeScript-AST script, enforces R10 over `apps/server/src` and `packages` (except `packages/provider-sdk/src/http/`). It flags calls, `const f = fetch`, `globalThis.fetch`, `globalThis["fetch"]` and `const { fetch } = globalThis`. Known limit: it inspects syntax only, so type-erased aliases (a global fetch reached through a value the script cannot resolve) are not caught | An ESLint toolchain was not added (no new dependencies) | decided; limits accepted [Recommendation] pending owner |
| A12 | CI audit policy not specified | CI runs `pnpm audit --prod --audit-level high`; it blocks on high and critical only (`.github/workflows/ci.yml`, `audit:prod` script) | Lower-severity advisories do not fail the build | [Recommendation] pending owner |
| A13 | §15 / §11.1: runtime image has only production code | The Docker prod-image cleanup is a **denylist stopgap** (`docker/Dockerfile`): it removes sources, tsconfigs, source maps and a fixed list of dev-only packages that the lockfile pulls in through better-auth's optional peers (drizzle-kit, react, react-dom, tsx/esbuild closures). `scripts/check-image.sh` checks that the pruned image still boots, creates the admin and signs in | A permanent fix is `files: ["dist"]` in each workspace package plus keeping better-auth's optional peers out of the production tree | stopgap decided; permanent fix [Recommendation] pending owner |
| A14 | Provider client credential variable names not specified | `ODW_{GITHUB,BITBUCKET,GITLAB}_CLIENT_ID` and `_CLIENT_SECRET`, empty in `.env.example`. These names are **invented placeholders**: not read in Phase 1, and CI fails if any is non-empty | Reserve a naming scheme without committing secrets | [Recommendation] pending owner |
| A15 | §11.7 TLS: reverse proxy example only | `docker/compose.caddy.yaml` overlay ships Caddy (`docker/Caddyfile`) on a dedicated network with a pinned address, removes odw's host port, and presets `ODW_PUBLIC_URL`, `ODW_ALLOWED_HOSTS` and `ODW_TRUSTED_PROXIES` to that exact address (not the range) | Behind a proxy without `ODW_TRUSTED_PROXIES` every client shares one lockout bucket (A7, A8); shipping the pinned address makes the lockout per client by default | decided |

### B. Schema changes beyond §8.2

All in `packages/db/src/schema.ts` unless noted.

| # | §8.2 said | Implemented | Why | Status |
|---|---|---|---|---|
| B1 | Timestamps unspecified | Every instant is TEXT in the canonical `InstantUtc` form `YYYY-MM-DDTHH:MM:SS.sssZ`, with a `GLOB` CHECK. The CHECK checks **format only**; full validation is in the domain (`parseInstantUtc`). **Known limit:** the database accepts a well-formed but impossible value such as hour 24 or month 13 if it is written with raw SQL | Fixed width makes SQL text order equal time order | decided; limit accepted |
| B2 | `pull_request`: `state`, `merged_at`, `title_mode`... | Adds `lines_status/lines_reason`, `additions`, `deletions` and `files_status/files_reason`, `changed_files` diff-stat columns | `DiffStats` (§8.1) also applies to PRs | decided |
| B3 | `canonical_commit`: `stats_*` | Split into `stats_lines_*` (additions, deletions) and `stats_files_*` (changed files). §8.1 `DiffStats` has three availability fields, the schema stores two, so the mapper must give `additions` and `deletions` the same status. The same two-field shape is used by `commit_observation` and `pull_request` | Additions and deletions come from the same provider field in every provider that reports them | decided |
| B4 | `source_json` not listed | `source_json NOT NULL` (CHECKed as JSON) on `repository`, `review`, `review_comment`, `language_stat` and `contribution_day`; `commit_observation` and `pull_request` also have it | Stores `SourceRecord` provenance | decided |
| B5 | `canonical_repository`: `full_name`, `visibility`, ... | Adds `provider_created_at` and `provider_updated_at` | Repository creation and update times are provider facts shared across connections | decided |
| B6 | `*_mode` columns unspecified | Persisted `SensitiveText` mode literals are `'stored'` and `'not_collected'` (CHECK ties `'stored'` to a non-null text column). The **setting** literal stays `'store'` (`packages/domain/src/identifiers.ts` maps `'store'` to `{mode:'stored'}`) | The stored value describes state, the setting describes intent | decided |
| B7 | SHA columns unspecified | CHECK: a SHA is 40 or 64 lowercase hex characters | Rejects abbreviated or upper-case SHAs at the database | decided |
| B8 | `sync_job` partial unique `(dedupe_key)` where `state IN ('queued','running')` | Implemented exactly as written. **Inconsistency still open:** §12.3 also has `waiting`, `retry_scheduled` and `blocked_auth` states, which do not hold the key, so a parked job's requeue could hit UNIQUE if another job with the same key was inserted meanwhile. Rule for P2: the enqueuer must reuse an existing non-terminal job with the same key instead of inserting a new one | Documented in the schema comment and a `db.test.ts` case | open; P2 owner decision needed |

### C. Spikes (report §17.4; details in `docs/spikes/`)

| Spike | Status | Result and fallback |
|---|---|---|
| OQ-BB1 | Answered by public probe, **partly** | Bitbucket `date` is not reliably the author date; that it is the committer date is an inference. Offsets are normalised to UTC. A comparison against a `git clone` was **not** run. Fallback: screens keep the manifest's `dateCaveat` |
| OQ-GH1 | Needs the owner's authenticated run | Calendar under a GitHub App user token vs fine-grained PAT vs OAuth. Fallback in force: ADR-006 and K1 (App path for public and commit data only; calendar `unavailable` with `auth_type_limitation`) |
| OQ-GH5 | Needs the owner's authenticated run | GraphQL `history(author:{emails})` is untested. **[Recommendation]:** unless every confirmed alias is a provider-linked identity, use the unfiltered all-branch walk and filter locally by confirmed alias. Filtered mode only when the author filter is proven to cover all aliases |
| OQ-GH7 | Format answered from docs; the `author:{id}` coverage half needs the OQ-GH5 run | Both `ID+USERNAME@users.noreply.github.com` and legacy `USERNAME@users.noreply.github.com` exist. **[Recommendation]:** treat both as provider-verified aliases of the connected account, still confirmed by the user (§10.4) |
| OQ-BB2 | Needs the owner's authenticated run | Shape of an authenticated Bitbucket 429 (status, body, headers) and limits outside `/2.0/repositories/*` are not documented; the §9.3 row 10 fixture stays anonymous-only until then |

### D. Follow-ups carried into Phase 2

- Normalise `provider_credential.expiresAt` through `parseInstantUtc` before every write (the repository layer in `packages/db/src/repositories.ts` stores the string as given, so a non-canonical value would fail the instant CHECK).
- `RepositoryDTO` (`packages/provider-sdk/src/dto.ts`) has no `description`, and the domain `Repository` has `description` and `updatedAt`: needs a decision (add to the DTO, or drop from the domain type).
- No end-to-end test for the passkey flow; `apps/web/e2e` covers setup, password sign-in and CSRF only.
- An expired setup token (30 minutes) can only be replaced by restarting the server.
- `.github/workflows/ci.yml` has never run on GitHub Actions; its steps are unproven in that environment.
- Login lockout state is in memory: it resets on restart and is per process (acceptable while ODW is a single process, §12).

## P2 amendments (2026-12-05)

Phase 2 (provider SDK, GitHub, sync engine) changed the items below relative to the approved text above. Nothing above
this heading was rewritten. Status as in the P1 amendments.

### A. Deviations from the approved text

| # | Report said | Implemented | Why | Status |
|---|---|---|---|---|
| P2-A1 | §16 P2 test plan: the frontier-walk property test asserts that `on_default_branch` over the SHAs a fresh sync stores above its boundary equals that fresh sync; §12.4 step 5: for every SHA a fresh sync would store, reachability does not depend on the order or schedule of earlier runs. | §12.4 step 5 now restricts the default-branch traversal to the default branch's own window: `Frontier` over the stored rows with every walk state ignored (`closed`, `old_run`, `is_boundary`), from the default tip, with the walk's `oldBefore` and K; `on_default_branch` is the set it labels, boundary rows included. `reachable` still follows every stored row. `packages/sync/src/walk/frontier-sync.test.ts` (200 runs through the engine and SQLite) asserts, for every SHA a fresh sync stores above its boundary and without exception, that `reachable`, `on_default_branch`, commit attribution and the analytics inputs equal the fresh sync, and that `on_default_branch` equals the window computed from the world model. | When the default pass followed every stored row, its result depended on which rows below a boundary each database stored: (1) an earlier, deeper walk (a branch tip below the default boundary, later deleted; K12) kept a default-branch path a fresh sync never fetches (incremental 1, fresh 0); (2) a page straddling the boundary stored a row the walk never processed (fresh 1, incremental 0). Both are pinned as examples and now give 0 in both databases. Cost: a commit on the default branch more than K old commits below the default tip's newest history is not marked `on_default_branch` even when it is an ancestor of the tip; such commits are older than `rangeStart − 30 d` by committer date (only skewed dates, K12(a), can put them in range). Restricting the traversal to closed rows was rejected: it removes (2) but keeps (1). | [Recommendation] pending owner (implemented; reverting means restoring the unrestricted traversal and the narrowed assertion) |
| P2-A2 | §16 P2 test plan: Bitbucket `exclude=<mainbranch>` fixtures for rev4 cases A and B. | Cases A (branch tip on the default branch below its boundary) and B (branch forked below that boundary) are generated by the engine-level property test, counted to prove the generator reaches them, and pinned as engine examples for GitHub's `graph_closure` walk. | `@odw/provider-bitbucket` has no adapter in P2 and GitHub declares `semantics.commitWalk: 'graph_closure'`, which never sends `exclude`. The `exclude` fixtures move to the Bitbucket phase. | [Recommendation] pending owner |
| P2-A3 | §16 P2 test plan: the property compares "the analytics over" the SHAs. | The property compares the analytics inputs per SHA (canonical commit and every observation, without fetch timestamps). | `@odw/analytics` has no metrics yet (P3). Equal inputs give equal metrics once they exist. | [Recommendation] pending owner |
| P2-A4 | §12.7: a 5xx or timeout is user-visible only after the final failure. | The engine records `SyncIssue('transient_error')` only when the last attempt fails, scoped to the job's repository when it has one; a later run's successful job of the same stream and repository resolves it, a sibling job in the same run does not. | Earlier, every retried attempt left an open issue that nothing resolved. | decided |

## P4 amendments (2026-12-06)

Phase 4 (Bitbucket Cloud) adds Bitbucket as a second provider behind the existing provider contract, which is bumped
additively to 1.1.0. Nothing above this heading was rewritten. These entries record the phase plan's decisions as
written while the phase was being implemented in parallel lanes; they were **not** re-checked against the merged
code, so every entry is a **[Recommendation] pending owner** until the owner confirms it. File names are the ones
the plan assigns. User-facing documentation: [bitbucket-setup.md](bitbucket-setup.md),
[api-limitations.md](api-limitations.md), [provider-guide.md](provider-guide.md) §1a, [privacy.md](privacy.md) and
[env-reference.md](env-reference.md).

### A. Decisions

| # | Report said | P4 decision | Why | Status |
|---|---|---|---|---|
| P4-A1 | §9.2: contract 1.0.0 | `PROVIDER_CONTRACT_VERSION` becomes `1.1.0`, additive only: optional `ProviderAdapter.getPullRequestMergeInfo` and `getCommitDetails`, optional `PullRequestDTO.participants` (`PullRequestParticipantDTO`: user, role `reviewer` or `participant`, `approved`, state `approved`, `changes_requested` or null), `CapabilityState.optIn` (`CapabilityOptIn`: `requestsPerItem`, `requestsPerHour`, `skipMergeCommits`), and the `listRepositories` `workspace_scope` partial convention. The GitHub adapter needs no change | Bitbucket needs a merge-time read, a commit-detail read, PR participants and a per-connection opt-in; making all of them optional keeps 1.0.0 adapters valid | [Recommendation] pending owner |
| P4-A2 | §12.4 and 04 strategy: reviewed PRs found per repo with `fields=+values.participants`, filtered locally | PR listing for Bitbucket is **generic in sync**, driven by `semantics.prListing === 'per_repo'`: per-repo checkpoints, explicit states, an `updatedSince` watermark, then a client-side filter. Viewer-authored PRs get full details, PRs the viewer participated in or reviewed get review details only, all others are dropped unstored. Rejected: an adapter-side `listReviewedPullRequests`, because the adapter would have to re-enumerate workspaces on its own | One listing per repo serves both authored and reviewed PRs; the adapter stays a thin reader | [Recommendation] pending owner |
| P4-A3 | §4.8: no `merged_on`; merge time from activity, fallback merge-commit date, never `updated_on` | `mergedAt` comes from the `pr.details` step through `getPullRequestMergeInfo`, called **only for kept merged PRs**, instead of fetching activity inside the listing. The listing reports `not_collected` for merged PRs. Methods `activity_log`, then `merge_commit_date`; `updated_on` is never used. An available `merged_at` is never downgraded by a later run | Avoids a team-wide activity fan-out on shared repositories; monotonic merge (§10.3, issue 65) | [Recommendation] pending owner |
| P4-A4 | ADR-013: expensive capabilities are opt-in, per connection, with a cost preview (storage not specified) | The line-stats opt-in is stored in a new column `provider_connection.opt_ins_json text NOT NULL DEFAULT '{}'` (migration `0002`, a JSON map from capability key to boolean), deleted with the connection, not in `app_settings`. `packages/db` exports `getConnectionOptIns` and `setConnectionOptIn`. The adapter never knows the toggle (R4). Sync combines the stored `capability.optIn` with the setting in one `statsGate`, used at all three stats sites | Per-connection state belongs to the connection and must disappear with it; one gate keeps the three enqueue sites consistent | [Recommendation] pending owner |
| P4-A5 | K3, §9.4: client-side budget clock at 80 % | The 80 % budget is enforced by the existing rate governor: a 1,000-per-hour bucket with `paceFraction 0.8`, counted by the client. A Bitbucket 429 (text/plain, no headers) uses the governor's existing minimum back-off of 60 s for an unknown limit. No SDK governor change | The governor already had both features; Bitbucket sends no rate-limit headers to API-token or OAuth clients | [Recommendation] pending owner |
| P4-A6 | Not specified | Merge commits are skipped through `optIn.skipMergeCommits`. Their rows stay `not_collected` (`expensive_opt_in`) and the stats selector excludes them, so they are never re-enqueued | A first-parent diffstat of a merge commit counts the merged branch's lines again | [Recommendation] pending owner |
| P4-A7 | §4.14: use `account_id` (primary) or `uuid` | Every Bitbucket `externalUserId` (connection account, commit `author.user`, PR author, participants, reviewers, comment authors) is `account_id` when present, otherwise `uuid` with braces kept | The existing `author.externalUserId === conn.externalAccountId` filter then works unchanged | [Recommendation] pending owner |
| P4-A8 | §4.3: API token uses the Atlassian account email as the Basic-auth user name | Auth method `bitbucket_api_token` (kind `token`) uses the existing `extraFields: ['username']` slot for the Atlassian account email, stored as the encrypted Basic-auth user name; no change to the credential-field CHECK. The web app labels the field "Atlassian account email" in capability-presentation. Server side: `GET /api/providers` returns `tokenLabel`, `extraFields` and `expiry` per token method, and the token connect body accepts `username` and `email`, each required exactly when listed (otherwise `400 missing_field`) and rejected when not listed | Reuses an existing credential slot; no provider literal outside the R12 folders | [Recommendation] pending owner |
| P4-A9 | §4.2: PKCE not found in docs (OQ-BB8) | Method `bitbucket_oauth` (kind `oauth`, web flow) declares `pkce: 'unknown'`, so the server sends no `code_challenge`; the consumer secret authenticates the exchange. Revoke returns `not_supported` with manual revocation guidance, because Bitbucket has no revoke endpoint | Sending an unsupported PKCE parameter could break the exchange; nothing to call for revocation | [Recommendation] pending owner |
| P4-A10 | OQ-BB4: workspace-scoped API token behaviour unknown | Handled through `Page.partial { reason: 'workspace_scope', affected: [workspace, ...] }`. Discover records one `workspace_scope` sync issue per owner (stream `repositories`, no repository, detail `{ owner }`), resolved when a later discover lists that owner without a partial. Workspace listing omits the role; a `403` or `404` for a workspace is a coverage issue (OQ-BB4 fallback). The existing `partial_listing` path is unchanged when `affected` is absent | §16 P4 acceptance: a workspace-scoped token yields a `SyncIssue`, not zeros | [Recommendation] pending owner |
| P4-A11 | A14 (P1): `ODW_BITBUCKET_CLIENT_*` reserved, not read | `DEFAULT_PROVIDER_IDS` becomes `['github', 'bitbucket']` (`ODW_PROVIDERS` default `github,bitbucket`): the API-token method needs no server registration. `ODW_BITBUCKET_CLIENT_ID` and `ODW_BITBUCKET_CLIENT_SECRET` become active and optional; the OAuth method stays unavailable until both are set. The GitLab names stay reserved. The plan names the builder export `createBitbucketProvider(o?: { oauthClientId?, oauthClientSecret? })` | Bitbucket works out of the box with a pasted token; app credentials stay in the environment only | [Recommendation] pending owner |
| P4-A12 | P3-C3 (P3 follow-up): an observation promoted from a graph-only row (§12.4 step 4) can lack message, signature verdict and author date when no stats read fills them | **Resolved, not deferred**: a generic `getCommitDetails` plus a new `commit.detail` sync job, enqueued from reattribute for `promoted_from_seen` rows that lack detail, independently of the stats opt-in. Bitbucket implements it with `GET /2.0/repositories/{workspace}/{repo}/commit/{sha}` | On Bitbucket the stats read (diffstat) carries no detail, and it is opt-in; promoted rows must not depend on it | [Recommendation] pending owner |
| P4-A13 | §13: dashboard view model, `schemaVersion` 1 | `DashboardViewModel` gains `dateKindCaveat: { count, text, providerIds } or null`; `schemaVersion` stays 1. Server and web ship together, and the web treats a missing field as null | §16 P4 acceptance: the `dateKind: 'unknown'` caveat is visible; additive field, no consumer outside the instance | [Recommendation] pending owner |
| P4-A14 | ADR-013: cost preview | The dashboard lines tile's call to action reads "Enable line stats in Connections". The exact "Enable line stats (~N hours of API budget)" text is on the connection's opt-in toggle, which knows the per-connection pending count. `GET /api/connections/:id/opt-ins` returns `{ capability, enabled, pendingItems, requestsPerItem, requestsPerHour, estimatedHours }` per opt-in capability, with `estimatedHours = ceil(pendingItems × requestsPerItem / requestsPerHour × 10) / 10`; `PUT /api/connections/:id/opt-ins/:capability` with `{ enabled }` returns the same view, `404 not_found` for an unknown connection, `404 not_opt_in` for a capability without `optIn`, and requests a sync when enabling. Both are admin-only, with the usual origin and CSRF rules. The plan has `packages/sync` export `optInPendingCount` (same selector as the stats enqueue, opt-in assumed on; 0 for any capability other than `commitStats`) | The dashboard aggregates several connections and cannot state one connection's cost | [Recommendation] pending owner |
| P4-A15 | §7 capability matrix | Bitbucket commit stats default to `not_collected` (`expensive_opt_in`); commit verification is `unavailable` (`provider_does_not_support`, OQ-BB6 treated as absent); `isArchived` and the contribution calendar are unavailable; `semantics.commitDateKind` is `unknown`; language measure is `label`. Nothing is fabricated | Capability honesty (non-negotiable 7) | [Recommendation] pending owner |
| P4-A16 | §4.9: reviews from participants and activity | Reviews are derived from the activity log only: an approval date or a changes-requested date (that entry's shape is undocumented, OQ-BB7, and parsed defensively). An approval present on the participant list with no activity entry is stored with an `unavailable` `eventDate`. `participated_on` is never used. The existing `reviewKey()` hashing is unchanged, because the unique key `(canonical_pull_request_id, review_key)` already scopes it to the PR | `participated_on` is the last-comment time for non-approvers; derived keys must stay stable across re-runs (§16 P4 test plan) | [Recommendation] pending owner |
| P4-A17 | Not specified (phase organisation) | One lane owns `provider-sdk`, `domain`, `db` and all sync files except `packages/sync/src/handlers/prs.ts` (owned by the PR lane), so the contract has a single owner; every other lane codes against the shared definitions of the plan | Avoids conflicting contract edits between parallel lanes | [Recommendation] pending owner |
| P4-A18 | §16 P4 test plan; P2-A2 moved the `exclude` fixtures to this phase | All Bitbucket end-to-end tests (P2-A2 cases A and B with `exclude=<mainbranch>`, the mirrored-repository dedup, the boundary property, the diffstat budget and resume, the workspace scope) live in the `apps/server` sync-e2e harness, extended to several providers. Provider ids are imported from `fixtures/` modules to satisfy R12 | One harness exercises the real engine, database and both adapters over MSW fixtures | [Recommendation] pending owner |
| P4-A19 | §14: dependency set | No new npm packages. `@odw/provider-bitbucket` reuses `zod 4.6.7` and the `msw 3.0.9` dev dependency; `apps/server` gains `@odw/provider-bitbucket workspace:*` (lockfile refreshed by the integrator). The root `tsconfig.json` already references the package | Smaller supply-chain surface | [Recommendation] pending owner |
| P4-A20 | §4.1, §4.3: app passwords deprecated | Bitbucket credentials are a scoped read-only Atlassian API token (`read:user:bitbucket`, `read:workspace:bitbucket`, `read:repository:bitbucket`, `read:pullrequest:bitbucket`; mandatory expiry of at most one year) or an OAuth 2.0 consumer registered by the self-hoster (Account Email and Read, Repositories Read, Pull requests Read). App passwords are not offered. Setup docs disclose that the PR read scope also permits commenting while ODW sends only `GET` requests | Standing decision for this phase; matches §4.4's minimal sets | [Recommendation] pending owner |
| P4-A21 | §9.3: Bitbucket identifiers | `instanceBaseUrl` is `https://bitbucket.org`, the API origin `https://api.bitbucket.org`; `externalRepositoryId` is the repository `uuid` and `fullName` is `full_name` (`workspace/slug`) | Stable ids across renames; `full_name` is what the per-repo routes need | [Recommendation] pending owner |
| P4-A22 | §16 P4 exit criterion: the diffstat job "resumes" | The resume guarantee is: a SHA whose line stats were stored before a stop (or crash) is never requested again; a diffstat read in flight when the stop aborts it is requested exactly once more after the resume, so at most one in-flight read per running `commit.stats` job repeats (on Bitbucket one read is one SHA's diffstat). A SHA is not marked as requested before its read, because an aborted read would then never be fetched and its stats would stay missing. The resume test in `bitbucket-diffstat-budget.test.ts` asserts that no stored SHA repeats, that the repeats equal the reads cut off by the stop and were in flight when it came, and that each repeats once | An aborted HTTP response is lost; re-reading it once is the only way to store it, and it costs one request per running job | [Recommendation] pending owner |

### B. Standing decisions carried into P4

All P2 and P3 decisions stay in force: `sync_job` reuse for a non-terminal job with the same key (B8), the
credential kinds, the OQ-GH5 and OQ-GH7 fallbacks, the login lockout of 5 failures in 15 minutes, TypeScript 6.0.3,
pnpm 12.26.0, analytics computed at read time from observations, and P2-A1 (narrowed `on_default_branch`). The
dashboard, repositories, connections, sync, identity and the new opt-in routes are admin-only (single-admin
instance, sign-up disabled).

### C. Open questions after P4

| Question | Status in P4 | Fallback in force |
|---|---|---|
| OQ-BB1 (commit `date` kind) | Unchanged: partly answered by a public probe | `commitDateKind: 'unknown'` and the dashboard `dateKindCaveat` (P4-A13) |
| OQ-BB2 (authenticated 429 shape) | Unchanged: needs an authenticated run | Fixtures use the anonymous shape (429, text/plain, no headers); back-off of at least 60 s (P4-A5) |
| OQ-BB3 (`exclude=` with raw SHAs) | Not needed: walks exclude the main branch by name | Frontier closure as for GitHub |
| OQ-BB4 (workspace-scoped token: filtered list, 403 or 404) | Not probed | Any per-workspace `403` or `404` becomes a `workspace_scope` issue (P4-A10) |
| OQ-BB6 (signature field) | Not found | `commitVerification` unavailable (P4-A15) |
| OQ-BB7 (request-changes activity shape, merge-commit semantics) | Not probed | Defensive parsing; unreadable entries skipped (P4-A16); merge-commit date only as the second merge-time source (P4-A3) |
| OQ-BB8 (PKCE) | Not probed | `pkce: 'unknown'`, no `code_challenge` (P4-A9) |

## P5 amendments (2026-12-06)

Phase 5 (Wrapped) adds the story player, insights, archetypes, the monthly report and frozen report snapshots, and
closes four P4 carry-overs. Nothing above this heading was rewritten. As in the P4 amendments, these entries record
the phase plan's decisions as written while the phase was being implemented in parallel lanes; they were **not**
re-checked against the merged code, so every entry is a **[Recommendation] pending owner** (P5-A9 is an
**[Assumption]** pending owner) until the owner confirms it. File and type names are the ones the plan assigns.
User-facing documentation: [privacy.md](privacy.md) ("Wrapped and reports"), [api-limitations.md](api-limitations.md)
and [env-reference.md](env-reference.md) ("Wrapped and report API").

### A. Decisions

| # | Report said | P5 decision | Why | Status |
|---|---|---|---|---|
| P5-A1 | §13.3: 11 screens with preconditions; §8 `report_snapshot` stores "frozen report JSON" (shape not specified) | `WrappedViewModel` (`schemaVersion: 1`) in `packages/reports/src/wrapped-types.ts`, exported from `@odw/reports`: `kind` `wrapped` or `monthly`; `period {start, end, label, kind year/month/custom}`; `throughDate`; `quietYear`; `status` `ready` or `no_data` (with a `noData` title, body and a CTA to `/connections`); `coverage {ratio, blocking, note}`; `insights`; `yoy`; and `screens`. When `status` is `ready`, `screens` always holds 11 slots in the fixed order `welcome`, `total_activity`, `busiest_month`, `busiest_day`, `longest_streak`, `top_repos`, `languages`, `pull_requests`, `providers`, `archetype`, `summary`; it is empty when `status` is `no_data`. A slot is either `shown` with its typed screen, or `skipped` with a `skipReason` and a plain-language `detail`. Every screen carries `index`, `title`, an `ariaSummary` sentence, an `about` link (always `/about-data#<anchor>`, from the web's about-page anchor list) and `notes` | A screen whose precondition fails is still listed, so the player, the tests and the "About" page can say why it is missing instead of silently showing fewer screens | [Recommendation] pending owner |
| P5-A2 | §13.5: unavailable, not collected, zero and partial look different | Every number on a screen is a `WrappedFigure`: `value` (`display` is the formatted number; a real `0` stays `0`), `lower_bound` (`display` with the `≥` prefix plus a `note`), `unavailable` (`display` is "Not available", a `caveat` and the `providerIds` concerned) or `not_collected` (`display`, the `NotCollectedReason`, and a CTA label and link). No figure is ever filled with an estimate | §10.9 and standing decision 4 of the phase: no fabricated numbers; partial data is worded as a lower bound | [Recommendation] pending owner |
| P5-A3 | §13.3: "skipped rather than showing a zero superlative" (no reason vocabulary) | Closed `WrappedSkipReason` union: `no_activity`, `period_too_short`, `coverage_blocking`, `below_threshold`, `capability_unavailable`, `single_provider`, `no_pull_requests`. The reasons pinned per screen are in section B; the screen-level `capability_unavailable` reason is distinct from the archetype evaluation status of the same name (P5-A12) | The UI and the golden tests branch on a closed set; `detail` carries the human sentence | [Recommendation] pending owner |
| P5-A4 | §10.9: "Whole period empty: short quiet-year variant" (no threshold); OQ-PROD1 | `quietYear = commits + PRs + reviews < 20` **or** active days < 10. A quiet year still renders the Wrapped (screens with failing preconditions are skipped), so OQ-PROD1 keeps the fallback "show the short variant". When nothing at all is available, `status` is `no_data` and the page shows the "connect a provider" state of §13.3 screen 2 | A number for "quiet" makes the variant testable; no superlative is shown on thin data | [Recommendation] pending owner |
| P5-A5 | §13.3 screen 3: skipped if total = 0, period < 2 months, or coverage blocking; screen 4: no minimum | Superlative screens need more than the quiet-year line: **busiest month** needs total ≥ 20 and ≥ 3 active months (the §10.7 peak-month data minimum), **busiest day** needs ≥ 10 active days; otherwise each is skipped as `below_threshold`. A period shorter than 2 months still skips busiest month as `period_too_short` | A "busiest month" out of two active months, or a "busiest day" out of three, is a fabricated superlative | [Recommendation] pending owner |
| P5-A6 | §10.2 coverage blocking rule; §13.3 screen 3 "blocked by the coverage rule"; P3 decision that stricter Wrapped blocking lands in P5 | When coverage is **blocking**, busiest month and busiest day are skipped as `coverage_blocking` and the commit-based archetype rules evaluate to `insufficient_data`. When coverage is **partial** (ratio < 1, not blocking), numbers become `lower_bound` figures ("≥ N") and the welcome screen's `coverageNote` reads "Some data could not be collected". The providers overlap is the exception: a group such as "only on one provider" can shrink when missing data arrives, so its counts are not lower bounds. Instead the screen shows a `vennNote` scoping the counts to "the data that could be collected". The streak screen sets `mayBeLonger` with a "may be longer" note when coverage gaps overlap the streak | A missing top repository can change which month or day is the peak; a partial total is still a true lower bound | [Recommendation] pending owner |
| P5-A7 | §13.4: avatars proxied through `/api/avatar/:conn`; §13.6 Fonts: Inter and JetBrains Mono via Fontsource | Wrapped pages use the **system font stack** and an **initials avatar** (`welcome.initials`); provider badges are inline SVG or initials rendered by `apps/web/src/capability-presentation`. No `@font-face`, no external or proxied images and no analytics on Wrapped pages, so they make **no external requests** | Privacy guarantee without a font package or an avatar proxy; the read path stays local | [Recommendation] pending owner |
| P5-A8 | §13.6 Reduced motion: `MotionConfig reducedMotion="user"` and `useReducedMotion()` (`motion/react`); §11.7 CSP allows `style-src 'unsafe-inline'` "only if Motion needs it" (OQ-UI2); OQ-UI3 (chart library for the heatmap) | **No motion library.** Animations are CSS keyframes in stylesheets, with a `prefers-reduced-motion: reduce` variant that removes every transform animation and shows final values at once; charts are SVG with attribute-based geometry (no inline styles). The CSP stays `style-src 'self'`. OQ-UI2 is resolved by avoiding the question; 14 OQ9 (`motion/react` import path) becomes moot. Wrapped charts are plain SVG | Keeps the strict CSP and the dependency set; §16 P5 exit criterion "reduced motion yields no transform animations" is checked with Playwright emulation | [Recommendation] pending owner |
| P5-A9 | §10.7, §10.8: thresholds are [Assumption], "calibrated in P5 with fixture personas" | The §10.7 and §10.8 thresholds are kept as the calibrated defaults and exported from `@odw/analytics` as `INSIGHT_THRESHOLDS` and `ARCHETYPE_THRESHOLDS` (`packages/analytics/src/story/thresholds.ts`). Persona calibration may change a value only with a rationale recorded next to it in that file; section C lists the values in force | The plan keeps the approved values as an assumption pending persona calibration; a recorded rationale keeps later tuning reviewable (risk K6) | [Assumption] pending owner |
| P5-A10 | §15: `@odw/reports` holds the Wrapped view model (no split specified) | Story signals, insights and archetypes are computed in `@odw/analytics` (numbers only, no text). English templates and the `WrappedViewModel` builder live in `@odw/reports`. The web renders the view model only, importing its types with type-only imports | One place for numbers, one for words; the web cannot recount | [Recommendation] pending owner |
| P5-A11 | §16 P5 test plan: golden view-model tests per persona | Story signals reuse the `computeAnalytics` internals (facts, windows, gates) instead of counting again, and a property test asserts that every Wrapped number equals the dashboard number for the same query | Wrapped and dashboard can never disagree about the same period | [Recommendation] pending owner |
| P5-A12 | §10.8: "An archetype whose capability is `unavailable` for most of the user's activity is skipped" (no threshold) | Each archetype rule is evaluated to `matched`, `not_met`, `insufficient_data` (minimum data not met, or commit rules under blocking coverage) or `capability_unavailable` (skipped). Night Owl and Early Bird are `capability_unavailable` when commits with an `unknown` date kind exceed 50 % or commits with an author time are under 50 %; Polyglot when most active repositories are label-only (`languageMeasure: 'label'`). The `ArchetypeCard` lists every evaluation with its metrics, threshold and comparator (`>=` or `<=`), the "because" line with the numbers, and `fallbackNote` when Builder is the fallback ("No archetype rule matched your activity." for `no_rule_matched`, "Not enough data for a specific archetype." for `insufficient_data`, a coverage sentence for `coverage_blocking`). The fallback reason is `no_rule_matched` only when at least one rule was decided (`not_met`) and no more rules lacked minimum data than were decided; otherwise it is `insufficient_data`. Every number in a "because" line comes from the evaluation metrics or the screen figures; partial coverage reads "at least N" or is scoped to "the data that could be collected", and unavailable data is named as unavailable, never as `0` | §16 P5 exit criterion: "because" shows the numbers; a Bitbucket-heavy year is not called "Night Owl" from dates of unknown kind | [Recommendation] pending owner |
| P5-A13 | §13.3 screen 10: "runners-up" (no rule) | At most **2** runners-up: other `matched` rules first (in priority order), then `not_met` rules by smallest relative gap to their threshold, only when the gap is below 1 and at most **0.75** (`ARCHETYPE_THRESHOLDS.runnerUp.maxGap`). `insufficient_data` and `capability_unavailable` rules are never runners-up | A runner-up must be something the data could support; a rule far from its threshold (for example 4 reviews against 1089 authored PRs) is not close. The 0.75 proximity cap is an [Assumption] | [Recommendation] pending owner; the 0.75 cap is [Assumption], pending owner |
| P5-A14 | §10.7 New repos (issue 68) | Unchanged rule, made concrete: a repository is decidable when its repo sync `rangeStart ≤ period.start − 1 year` or its `createdAt` lies inside the period; the insight is emitted only when ≥ 80 % of active repositories are decidable and ≥ 3 qualify | Without history before the period, "new" cannot be told from "not synced yet" | [Recommendation] pending owner |
| P5-A15 | §9.7, R12: provider ids as literals only in provider packages, `apps/server/src/providers.ts` and capability-presentation | `@odw/reports` strings never name a provider. The `top_provider` insight text contains the literal token `{provider}`, and the providers screen and figures carry `providerIds`; both are resolved to display names only in `apps/web/src/capability-presentation` | R12 and `scripts/check-provider-literals.mjs` stay green; adding a provider changes no report template | [Recommendation] pending owner |
| P5-A16 | §8 `report_snapshot`: "frozen report JSON"; §11.6: snapshots that reference deleted data "are marked stale" | Migration `0004` adds `config_json`, `schema_version` and `digest` to `report_snapshot`. A Wrapped snapshot is the frozen view-model JSON plus the normalized request it was built from. `GET /api/wrapped/:id` recomputes the view model with the stored config and compares digests: `stale: {stale, reason}` with `data_changed` (the data moved on) or `schema_changed` (the stored `schema_version` is older). The snapshot itself is **never mutated** by a read; a fresh report is a new `POST`. "Marked stale" in §11.6 is therefore computed at read time, not written on delete. The recomputation runs as of the snapshot's `createdAt`, not the read time, so the clock alone never marks a current-period report stale; activity dated after `createdAt` lies outside the frozen report and does not mark it stale either. The cut is at the instant, not the day: create and read both pass `asOf = createdAt` to analytics, which drops commits, PRs, reviews and review comments dated after it and reads a PR merged or closed after it as still open. Data without a per-event instant is not cut (contribution-calendar day counts, language bytes, coverage cells, PR fields such as line counts that the provider updates in place, merges with no usable date), so a later sync of those can still mark a same-day report stale. Monthly views share the same input builder and are also computed as of their request time | The frozen copy survives later access loss (§8, 03 §15) while the reader still learns that today's numbers differ | [Recommendation] pending owner |
| P5-A17 | §16 M5.5 Monthly report; route `/reports/monthly/:yyyy-mm` (storage not specified) | The monthly report is computed **live** by `GET /api/reports/monthly/:yyyy-mm` (`kind: 'monthly'`) and **not stored** in P5. A malformed month is a `400`; a month after the current month is `400 {error: 'future_period'}`. The `monthly` kind is accepted by the snapshot code so a later phase can save monthly reports | Nothing to keep fresh; a monthly snapshot can be added without a migration | [Recommendation] pending owner |
| P5-A18 | §11.1 route categories (Wrapped access not specified) | `/api/wrapped` and `/api/reports/*` are **admin-only** like the other data routes (`401 {error: 'unauthorized'}` without a session, `403 {error: 'forbidden'}` for a non-admin). Snapshot ids are `crypto.randomUUID()`. `report_snapshot.kind` (`wrapped`, `monthly`) is validated in code, because adding a SQLite `CHECK` to an existing table needs a table rebuild. The endpoint shapes are in [env-reference.md](env-reference.md) | Single-admin instance, sign-up disabled; unguessable ids; migration 0004 only adds columns | [Recommendation] pending owner |
| P5-A19 | §13.3 screen 11: buttons Share, Download PNG, Print/PDF, Replay; screen 6: "private names redacted per settings" | Screen 11 offers **Replay** and **Print** (browser print dialog with print CSS) in P5. **Share** and **Download PNG** wait for the P6 `ShareViewModel` (§11.5). Private repository names are shown in P5, because the Wrapped is admin-only and is not a share; redaction (§11.5) belongs to the P6 share cards | No share output exists before the allow-list view model that makes it safe | [Recommendation] pending owner |
| P5-A20 | §13.6 Keyboard: ←/→, Space, Esc; Autoplay: off by default, optional with a pause control | **Manual advance only**, no autoplay in P5. Keys: ArrowRight and Space go to the next screen, ArrowLeft to the previous one, Home and End to the first and last, Escape back to `/wrapped`. On every screen change focus moves to the screen's `h1`, and an `aria-live="polite"` region announces the screen's `ariaSummary`. Routes: `/wrapped` (list and create), `/wrapped/:reportId` (player), `/reports/monthly/:yyyy-mm` | Without autoplay no pause control is needed (WCAG 2.2.2); Home/End and focus management make the story usable by keyboard and screen reader | [Recommendation] pending owner |
| P5-A21 | §8.1 `NotCollectedReason`: `disabled_by_user`, `not_synced_yet`, `expensive_opt_in`, `out_of_range` | The closed union gains **`out_of_scope`**: in the domain type, the provider-sdk zod enum, the to-domain reason list, the reports CTA text and the web reason text. It is used for the `commit_count` of a pull request the user only reviewed (someone else's PR, for which only review details are kept, P4-A2) | Such a value is not missing because of an opt-in, sync state or range; it is outside what ODW collects for that PR | [Recommendation] pending owner |
| P5-A22 | Not specified; the P4 Bitbucket adapter returned `unavailable` `access_lost` for a per-commit diffstat `404` | A per-commit diffstat `404` is stored as `unavailable` with reason **`commit_not_found`**, excluded from re-selection by the stats selector. Existing `access_lost` rows from this cause self-heal on the next stats batch. No migration | The repository is still readable, so `access_lost` was wrong; re-requesting a commit Bitbucket does not have wastes the budget | [Recommendation] pending owner |
| P5-A23 | §10.3: canonical commit built deterministically and order-independently from observations | `canonical_commit` stats and `activity_at` are recomputed from the observations in **connection priority order** (connection `created_at`, then `id`, then `repository_id`, the order used by to-domain and the analytics `buildCanonical`). Available stats are never downgraded to a weaker state. A run-start `repairCanonicalCommits` fixes rows that were written in write order before this change. Deleting a connection's data (`delete_data`) rebuilds shared canonical rows from the surviving observations in the same priority order, so no committer date becomes the activity date and the next repair finds nothing to change | P4 sync wrote canonical values in arrival order, so the stored row could differ from the analytics rebuild | [Recommendation] pending owner |
| P5-A24 | P4-A4: one `statsGate` combining the stored `capability.optIn` and the connection setting, used at the three stats sites | The gate is **re-read from `provider_connection.opt_ins_json` before every `getCommitStats` page or batch**. When it is off, the loop stops and nothing further is persisted | Turning line stats off takes effect within one page, not at the end of a long job | [Recommendation] pending owner |
| P5-A25 | §9.5 `withCostCap(iter, cap)` and §12.4 `heuristic_stop`: a cost cap on Bitbucket commit walks | **Not implemented.** The spec gives no numeric cap, so `withCostCap` (present in `@odw/provider-sdk`) is not applied to the Bitbucket walk and `heuristic_stop` is never raised. Walks run to the frontier boundary below the range start, bounded by governor pacing and the `walk_not_converging` limits. Documented in [api-limitations.md](api-limitations.md) | A guessed cap would silently drop commits from first syncs; correctness does not depend on it (§9.5: "a cost cap only") | [Recommendation] pending owner |
| P5-A26 | §8.2 schema | Migration `0004` (`report_snapshot` columns, P5-A16) is the **only** migration in P5. The carry-over fixes (P5-A22, P5-A23) repair stored data in sync code, not in SQL | One schema change to review; data repair stays testable through the engine | [Recommendation] pending owner |
| P5-A27 | §14: dependency set | **No new npm dependencies.** Playwright 1.65.2 and `@axe-core/playwright` 4.14.1 are already root dev dependencies. TypeScript stays 6.0.3 (P1-A1) and pnpm runs only as `npx -y pnpm@12.26.0` | Smaller supply-chain surface; no motion, font or chart package (P5-A7, P5-A8) | [Recommendation] pending owner |
| P5-A28 | Not specified (phase organisation) | Five lanes with disjoint paths: story core (`packages/analytics/src`, `packages/reports/src`, the domain `NotCollectedReason`), server reports (db schema, migration 0004, routes, read models, zero-outbound read tests), sync carry-overs, web Wrapped (player, routes, CSS motion, Playwright specs including the P4 screens spec) and docs. Merge order: story core first (it owns the pinned `NotCollectedReason` and `WrappedViewModel` contracts), then the server, sync and web lanes, then docs. Every lane compiled against the same pinned contracts | One owner per contract; parallel lanes cannot drift | [Recommendation] pending owner |

### B. Screens and skip reasons

Pinned by the plan or by §13.3. In the "Skipped as" column, "never" means the screen is always shown when `status`
is `ready`, and "not pinned" means the screen has a precondition but the plan names no reason for it; the builder
chooses one from the P5-A3 vocabulary and the golden tests pin it.

| # | Screen | Shown when | Skipped as | Partial states on the screen |
|---|---|---|---|---|
| 1 | `welcome` | Always (when `status` is `ready`) | never | `coverageNote` "Some data could not be collected" when coverage < 1; `initials`, `scopeLabel`, `providerIds` |
| 2 | `total_activity` | Always (when `status` is `ready`) | never | `lead` is `pull_requests` when commits are unavailable everywhere, or when the period has no commits but has pull requests; figures for commits, active days, PRs opened and reviews; an empty period shows `0` figures, and unavailable figures are named as unavailable in the summary text |
| 3 | `busiest_month` | Period ≥ 2 months, total ≥ 20, ≥ 3 active months, coverage not blocking | `period_too_short`; `below_threshold`; `coverage_blocking` | 12-bar chart with the peak marked; peak-month insight |
| 4 | `busiest_day` | ≥ 10 active days, coverage not blocking | `below_threshold`; `coverage_blocking` | Hour panel hidden (`hoursHiddenReason`) when > 50 % of commits have an `unknown` date kind |
| 5 | `longest_streak` | Longest streak ≥ 3 days (§13.3) | not pinned | `continuesFromPreviousPeriod`; `mayBeLonger` when coverage gaps overlap; current streak if active |
| 6 | `top_repos` | `variant: 'list'` with ≥ 2 active repositories, `variant: 'single'` with one (§13.3) | not pinned | Commit figures follow the coverage rules (P5-A6); private names shown (P5-A19) |
| 7 | `languages` | Language coverage ≥ 0.3 (§13.3) | not pinned | `approximate` caption when label-measured repositories carry > 30 % of the weight (§10.6) |
| 8 | `pull_requests` | At least one PR | `no_pull_requests` | Median time to merge hidden (`lifetimeHiddenReason`) when `mergedAt` is unavailable for > 50 %; biggest PR by lines, else by commits, hidden when neither is available |
| 9 | `providers` | ≥ 2 providers that each have activity | `single_provider` | Unavailable metrics are `unavailable` figures with capability footnotes, never `0` |
| 10 | `archetype` | Always (when `status` is `ready`) | never | Builder with `fallbackNote` when no rule matches or data is too thin |
| 11 | `summary` | Always (when `status` is `ready`) | never | Tiles whose data is unavailable are hidden, not shown as `0`; Replay and Print (P5-A19) |

### C. Calibrated thresholds

Exported as `INSIGHT_THRESHOLDS` and `ARCHETYPE_THRESHOLDS` (P5-A9). The values equal the approved §10.7 and §10.8
text; the P5 additions come from P5-A4, P5-A5, P5-A12 and P5-A14. A value changed during persona calibration must
carry its rationale in `packages/analytics/src/story/thresholds.ts` and be mirrored here.

| Rule | Threshold | Source |
|---|---|---|
| Quiet year | commits + PRs + reviews < 20, or active days < 10 | P5-A4 |
| Busiest month screen | total ≥ 20 and ≥ 3 active months; period ≥ 2 months | P5-A5, §10.2 |
| Busiest day screen | ≥ 10 active days | P5-A5 |
| Peak month insight | total ≥ 20; ≥ 3 active months; peak ≥ 1.5 × median over active months | §10.7 |
| Busiest week insight | ≥ 4 active weeks; max rolling 7-day window ≥ 2 × median 7-day window | §10.7 |
| Weekend share insight | active days ≥ 30; weekend lift ≥ 1.4 | §10.7 |
| Night work insight | ≥ 50 commits with author time; night (22:00-03:59) lift ≥ 1.4 over the 25 % baseline | §10.7 |
| Streak insight | longest streak ≥ 7 | §10.7 |
| Review balance insight | reviews ≥ 10 and reviews / PRs opened ≥ 1.5 | §10.7 |
| Fast merges insight | merged PRs ≥ 10; `mergedAt` unknown for ≤ 50 % of merged PRs (the PR screen hides the median above that, section B row 8) | §10.7 |
| Polyglot insight | ≥ 4 languages with share ≥ 5 %; language coverage ≥ 0.7 | §10.7 |
| Top language insight | language coverage ≥ 0.7 | §10.7 |
| Top repo insight | commit coverage gate passes | §10.7 |
| Top provider insight | ≥ 2 providers with activity; shares on deduplicated commits | §10.7 |
| New repos insight | ≥ 80 % of active repos decidable and ≥ 3 qualify | §10.7, P5-A14 |
| YoY insight | comparable (§10.5) and \|Δ\| ≥ 20 % | §10.7 |
| Reviewer | reviews ≥ 1.5 × PRs authored and reviews ≥ 25 | §10.8 |
| Streak Keeper | longest streak ≥ 30; minimum 60 active days | §10.8 |
| Night Owl | night share lift ≥ 1.6; minimum 100 author-time commits; `capability_unavailable` when `unknown` date kinds > 50 % or author-time commits < 50 % | §10.8, P5-A12 |
| Early Bird | 05:00-08:59 share lift ≥ 1.6; minimum and capability rule as Night Owl | §10.8, P5-A12 |
| Weekend Warrior | weekend active-day lift ≥ 1.6; minimum 40 active days | §10.8 |
| Shipper | merged PRs ≥ 50 and median PR lifetime ≤ 24 h; minimum 50 merged PRs with `mergedAt` | §10.8 |
| Polyglot | ≥ 5 languages with share ≥ 5 %; language coverage ≥ 0.7; `capability_unavailable` when most active repos are label-only | §10.8, P5-A12 |
| Deep Diver | top lineage / deduplicated total ≥ 0.7; minimum 100 commits | §10.8 |
| Explorer | ≥ 15 lineages with ≥ 3 in-scope commits each; minimum 100 commits | §10.8 |
| Sprinter | top 4 clipped weeks hold ≥ 40 % of commits; minimum 100 commits | §10.8 |
| Steady Builder | active weeks / elapsed weeks ≥ 0.75; minimum 26 elapsed weeks | §10.8 |
| Runners-up | at most 2; not_met only within relative gap 0.75 [Assumption] | P5-A13 |

Archetype priority order is unchanged from §10.8. The Builder fallback reason is `coverage_blocking` when a rule was
blocked by coverage, `no_rule_matched` when at least one rule was decided (`not_met`) and the rules lacking minimum
data number at most 1 × the decided ones (`fallback.maxInsufficientPerDecided`, [Assumption]), and `insufficient_data`
otherwise. The YoY insight on a monthly report compares with the previous month (§10.5 window) and says so.

### D. Standing decisions carried into P5

All P2 to P4 decisions stay in force: the credential kinds, analytics computed at read time from observations,
admin-only data routes, provider contract 1.1 (additive), opt-ins stored in `provider_connection.opt_ins_json`,
TypeScript 6.0.3 and pnpm 12.26.0. The read path, Wrapped included, makes zero outbound requests (§12.2; asserted by
the server's read tests with MSW in `onUnhandledRequest: 'error'` mode).

### E. Open questions after P5

| Question | Status in P5 | Fallback in force |
|---|---|---|
| OQ-UI2 (Motion under a strict CSP) | Moot: no motion library (P5-A8) | CSS keyframes; CSP `style-src 'self'` |
| OQ-PROD1 (quiet-year users) | Not user-tested | Quiet-year variant with skipped superlatives (P5-A4) |
| K6 (archetype calibration) | Defaults kept (P5-A9) | Numbers shown behind every archetype; all evaluations listed on the card |
| §9.5 / §12.4 Bitbucket cost cap | Not implemented (P5-A25) | Full walk to the frontier boundary; `walk_not_converging` limits |

## P6 amendments (2026-12-06)

Phase 6 (share, self-hosting and v1.0) adds the share composer and its exports, the data lifecycle actions (export
my data, delete everything), scheduled backups and restore, the outbound audit log, the licence audit and the 1.0.0
release. Nothing above this heading was rewritten. As in the P4 and P5 amendments, these entries record the phase
plan's decisions as written while the phase was being implemented in parallel lanes; they were **not** re-checked
against the merged code, so every entry is a **[Recommendation] pending owner** until the owner confirms it. Entries
P6-A30 to P6-A33 are different: they are controls of §11 that the P6 security-checklist survey found unimplemented,
and their deferral is **proposed by the survey, not decided by the plan**. File names are the ones the plan assigns.
User-facing documentation: [sharing.md](sharing.md), [security.md](security.md) (the §11 checklist with evidence),
[backup-restore.md](backup-restore.md), [self-hosting.md](self-hosting.md), [docker.md](docker.md),
[reverse-proxy.md](reverse-proxy.md), [privacy.md](privacy.md), [testing.md](testing.md),
[architecture.md](architecture.md), [env-reference.md](env-reference.md) and [release-checklist.md](release-checklist.md).

### A. Decisions

| # | Report said | P6 decision | Why | Status |
|---|---|---|---|---|
| P6-A1 | Not specified (phase organisation) | Five lanes with disjoint paths: share core (`packages/reports` and the server share read model and route; owns the pinned `ShareViewModel` contract and the P5 wording fixes), data lifecycle (server wiring, re-auth, export, delete everything, backups and maintenance, the `odw backup` and `odw restore` CLI, the restore drill test, the outbound audit log, the CSP header test), web (share composer, card renderer, print CSS, data settings, Playwright specs 19-22), ops (Dockerfile, compose overlays, licence audit, generated notices, docker restore drill, CI) and docs. Merge order: share core first (it writes `packages/reports/src/share/types.ts` before anything else), then data lifecycle and web, then ops, then docs. Checks that span lanes (env consistency, report paths, the docker restore drill) are exit criteria, not lane acceptance | One owner per contract; lanes compile against the same pinned types (as P5-A28) | [Recommendation] pending owner |
| P6-A2 | §11.5: the share route fetches the `ShareViewModel` from `GET /api/share/:reportId` (freshness not specified) | The `ShareViewModel` is built on the server by `buildShareViewModel` in `@odw/reports` (`apps/server/src/read-model/share.ts`, route `apps/server/src/http/routes/share.ts`). It is recomputed from the snapshot's stored config as of the snapshot's `createdAt`, because repository visibility is not part of the frozen `WrappedViewModel`. A **stale** snapshot (P5-A16) is refused with `409 {"error":"snapshot_stale"}`; it is never shared with numbers that differ from what the user saw | Share figures and private ordinals match the Wrapped the user created; a share never mixes frozen and current numbers | [Recommendation] pending owner |
| P6-A3 | §11.5: `ShareViewModel` built by allow-list; a structural test checks every text node | The allow-list is enforced **by types**: `ShareViewModel` (`packages/reports/src/share/types.ts`) has no free string field. Text comes from template functions in `@odw/reports/share`; the only data strings are the branded `RevealedName`, `LanguageName` (sanitized by `LANGUAGE_NAME_PATTERN`) and `ShareProviderKey`. A type-level test and run-time inventory tests (`apps/server/src/read-e2e/share-allow-list.test.ts`) enforce it. `ShareComposerInfo` (private full names, used only for the reveal toggles) is a separate admin-only response field that the card never renders | A provider string cannot reach a card without passing through a brand constructor; language names come from provider data too, so they are sanitized rather than trusted | [Recommendation] pending owner |
| P6-A4 | §11.5: "Private repo #1…n, numbered by rank" ("private" not defined) | **Private means not provably public.** A lineage counts as public only if every repository in it maps to visibility `public`; `internal` and unknown visibility count as private. Private ordinals follow the `repos.top` order (commits descending, then `lineageId`), so they are stable per report | A mirror of a private repository on another provider must not reveal it; unknown visibility fails closed | [Recommendation] pending owner |
| P6-A5 | §11.5: per-day heatmap and hour-of-day "hidden when any private repo contributes" | The activity pattern option `auto` hides the heatmap and the hour-of-day panel whenever **any** activity in the period comes from a private lineage (as defined in P6-A4) | A heatmap of private work reveals when private work happened | [Recommendation] pending owner |
| P6-A6 | §11.5: "Username and avatar: shown; toggle: replace with initials" | Identity is the developer display name, or initials with the toggle. The card **never embeds an avatar image**; it shows an initials monogram in every mode | Zero outbound requests and no remote images in exported files (P5-A7) | [Recommendation] pending owner |
| P6-A7 | §13.4: share privacy controls (persistence not specified) | Share options are **not persisted** in P6. Every composer session starts from the §11.5 defaults; no migration | A forgotten reveal from an earlier session can never leak into a later share | [Recommendation] pending owner |
| P6-A8 | §16 M6.1: share composer (sources not specified) | Only Wrapped snapshots (`report_snapshot`) can be shared in P6. Monthly reports are computed live (P5-A17) and have **no share entry point** | Staleness and private ordinals need a frozen snapshot | [Recommendation] pending owner |
| P6-A9 | §11.5: "PNG card, rendered client-side (modern-screenshot)"; §13.4 | PNG and static page with **no new dependencies**: one pure layout function (`CardNode[]`) feeds both the React SVG preview and an SVG string serializer that uses presentation attributes only (no `style`, no images, no `foreignObject`, system fonts). PNG: SVG Blob, then `Image`, then canvas, then `toBlob`, all in the browser, under the existing `img-src 'self' data: blob:`. **Rejected:** Satori and resvg, Playwright screenshots, Remotion (§13.4) and modern-screenshot (a new dependency, and DOM capture would pull in CSP-sensitive inline styles) | Nothing leaves the machine; the strict CSP stays unchanged (P5-A8) | [Recommendation] pending owner |
| P6-A10 | §11.5: "Export static share page: a self-contained HTML file" (policy not specified) | The static share page is one self-contained HTML file with its own meta CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`), inline SVG and **no scripts**. The server never serves share pages and there are **no public links** | The file can be hosted anywhere without trusting the host; nothing in it can run or load | [Recommendation] pending owner |
| P6-A11 | §16 M6.2: Print/PDF | Print/PDF is the browser print dialog with print CSS on the share screen; no server-side PDF | No PDF dependency; the browser already does this well | [Recommendation] pending owner |
| P6-A12 | R5 comment in `.dependency-cruiser.cjs`: the web takes "view-model and domain types only" | The web takes a **run-time** import from `@odw/reports/share`, a new subpath export (`packages/reports/package.json`) whose modules import nothing from `@odw/analytics`; a source-import test enforces that. Every other web import of `@odw/reports` stays type-only, enforced by the dependency-cruiser rule `R5-web-reports-runtime-share-only`. This amends the "types only" reading of R5's comment; the R5 path rule itself is unchanged | The card text templates must run in the browser for the PNG and static exports, without pulling analytics into the bundle | [Recommendation] pending owner |
| P6-A13 | §11.1 E: "Re-auth for export data, delete everything and rotate keys" (mechanism not specified) | Re-auth is **password re-entry**, verified with `verifyPassword` from `better-auth/crypto` (exported in 1.7.29) against the credential account row (`apps/server/src/http/reauth.ts`). Failures count in the existing fixed 5-per-15-minutes `LoginThrottle` (`apps/server/src/http/login-throttle.ts`), shared with sign-in. Passkey-only re-auth is out of scope: the single admin always has a password. Rotate keys has **no HTTP route** (key rotation is file-based on the host), so re-auth does not apply to it | A stolen session alone cannot export or erase the instance; re-auth cannot be used to brute-force the password faster than sign-in | [Recommendation] pending owner |
| P6-A14 | §11.6: "Delete everything: drop all tables, VACUUM" | Delete everything **clears all rows** (one `BEGIN IMMEDIATE` transaction with deferred foreign keys), then runs `PRAGMA wal_checkpoint(TRUNCATE)`, `VACUUM` and another checkpoint. The final checkpoint's `busy` flag decides the answer: when another connection's read snapshot blocks it, the route answers 500 `wipe_incomplete` (the setup token is still re-issued, a restart finishes the checkpoint) and never `deleted`. A wipe is refused with 409 `export_running` while an export stream is open (exports register with the `MaintenanceLock`). Tables are not dropped, so the schema and migrations stay valid without re-migrating; with `secure_delete=ON` the privacy effect is that of §11.6. The setup token is re-issued in process (no restart), the key file is kept, and backups are **not** deleted: the response and the docs remind the user (`apps/server/src/http/routes/account.ts`, `apps/server/src/http/routes/account.test.ts`, `packages/db/src/lifecycle.test.ts`) | Dropping tables would leave the migration journal inconsistent; free pages are overwritten either way | [Recommendation] pending owner |
| P6-A15 | §11.6: "Export my data: JSON export of domain rows (no secrets), behind re-auth" | Export is streamed JSON (`format: "odw-export"`, `version: 1`) built from explicit `EXPORT_TABLES` and `EXPORT_EXCLUDED_TABLES` lists; a test forces every new table into one of them. Auth tables, `provider_credential`, OAuth state and every ciphertext, nonce and key-id column are excluded | A new table cannot silently join or miss the export | [Recommendation] pending owner |
| P6-A16 | §11.6: "scheduled local `VACUUM INTO /backups/odw-<date>.db` with N-day rotation (N = 7 [Assumption])"; §11.2: sync logs "14-day rotation"; §11.1 D: "SQLite size alert" | Backups are opt-in through `ODW_BACKUP_DIR`, scheduled by **`ODW_MAINTENANCE_CRON`** (default `30 3 * * *`, server timezone), kept for `ODW_BACKUP_RETENTION_DAYS` (default 7, range 1 to 365) dates. The same daily maintenance job prunes finished sync history older than 14 days and logs `db.size_warning` when the database exceeds `ODW_DB_SIZE_WARN_MB` (default 2048; `0` disables). Variables parsed in `apps/server/src/config.ts`; the job is `apps/server/src/jobs/maintenance.ts`. Process logs rotate through the compose `json-file` options (10 MB × 5) | One job for every housekeeping task; the operator chooses where backups live | [Recommendation] pending owner |
| P6-A17 | §14 row "Backup and restore": "restore = stop, copy file to `/data/odw.db`, start" | Restore is a **verified file swap**: `odw restore <file> --yes` with the server stopped, plus `odw backup verify <file>`. Key ids in the backup are checked against the loaded keys without ever generating a key file (`apps/server/src/cli/lifecycle.ts`, `packages/db/src/backup.ts`, `packages/db/src/lifecycle.test.ts`; docker drill `scripts/restore-drill.sh`) | A restore that would end in `ODW_KEY_MISSING` is refused before the live database is replaced | [Recommendation] pending owner |
| P6-A18 | §15: `docker/compose.yaml (profile: backup)` | The backup volume ships as the **overlay** `docker/compose.backup.yaml` (volume `odw-backups` at `/backups`) instead of a profile inside `compose.yaml`. The Dockerfile pre-creates `/backups` owned by `node`, mode 0700 | Compose profiles select services; they cannot add a volume or environment to an existing service. The overlay matches the existing `docker/compose.caddy.yaml` pattern | [Recommendation] pending owner |
| P6-A19 | §11.6: Litestream opt-in with a plaintext warning (OQ-SEC3) | Litestream is an opt-in overlay, `docker/compose.litestream.yaml`, with a pinned image tag verified by the ops lane, configured by `LITESTREAM_REPLICA_URL`, `LITESTREAM_ACCESS_KEY_ID` and `LITESTREAM_SECRET_ACCESS_KEY`. CI validates it only with `docker compose config`. The docs carry the warning: replicas are plaintext private metadata, keep deleted data until their retention expires, the target storage must be encrypted, and the key file is never replicated. Litestream's own encryption stays **OQ-SEC3** (deferred) | Replication is useful but must never be on by default (§14) | [Recommendation] pending owner |
| P6-A20 | §11.1 R: "An outbound audit log keeps method, host and route id, never query values or tokens" | An optional, additive `audit` hook on the provider-sdk `HttpClient` logs an info-level `provider.request` event with method, host, route pattern, category, status and duration; never tokens, query values or path values. The hook lives in `packages/provider-sdk/src/http/guard.ts` and is wired in `apps/server/src/bootstrap.ts`. The `ProviderAdapter` contract is unchanged and stays 1.1.0 (`packages/provider-sdk/src/contract.ts`) | Answers "did ODW write to my repository?" from the instance's own logs | [Recommendation] pending owner |
| P6-A21 | §11.1 D: "CPU-heavy analytics in `worker_threads`" | **Deferred past 1.0.** Analytics run at read time for a single admin and no measured need exists. The security checklist marks the row Deferred, not Done | No evidence of event-loop starvation at single-user scale | [Recommendation] pending owner |
| P6-A22 | §16 P6 test plan: "Licence audit of the lockfile in CI" (policy not specified) | Production allow-list: MIT, ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD, BlueOak-1.0.0, CC0-1.0, Unlicense, Python-2.0. Development dependencies may also be MPL-2.0 or CC-BY-4.0 (for example axe-core), since they are not distributed. SPDX `OR` and `AND` expressions are evaluated; anything else fails, `UNKNOWN` included. The audit (`scripts/check-licenses.mjs`) uses `pnpm -r licenses list`, because at the repository root without `-r` it returns `{}`. The current production set (MIT, ISC, Apache-2.0, BSD-3-Clause, 0BSD) passes | A licence change in a transitive dependency fails CI instead of shipping | [Recommendation] pending owner |
| P6-A23 | §15: `THIRD_PARTY_NOTICES` (hand-maintained placeholder) | `THIRD_PARTY_NOTICES` is **generated** from the production licence list by `scripts/generate-notices.mjs`, with licence and NOTICE texts read from the packages and no file-system paths. It is committed, and CI checks it with `--check` | The notices always match the shipped dependency set | [Recommendation] pending owner |
| P6-A24 | P5-A16: the snapshot digest covers the whole view model | Unchanged: `wrappedDigest` hashes the whole view model, text included. The P5-R2-01 and P5-R2-03 wording fixes (P6-A25) therefore make affected pre-1.0 snapshots report `changed` once. Accepted, with a CHANGELOG note, rather than splitting the digest | A split digest would add a schema change for a one-time effect | [Recommendation] pending owner |
| P6-A25 | P5 review findings P5-R2-01, P5-R2-03, P5-C5, P5-R1-04, P5-R1-06 | **R2-01 fixed**: the busiest-month summary no longer says "more than any other month" when months tie. **R2-03 fixed**: the total-activity summary no longer reads "pull requests not available opened" when pull-request figures are unavailable (both in `packages/reports/src/wrapped.ts`). **C5 and R1-04 verified** and pinned in `packages/reports/src/wrapped-honesty.test.ts` (zero-period tests; the archetype "because" test loops over every persona). **R1-06 verified**: `scripts/report-paths.test.ts` pins `packages/analytics/src/story/thresholds.ts`, and no document names a thresholds path outside `story/` | Closes the P5 review | [Recommendation] pending owner |
| P6-A26 | §16 M6.5 Release | The root and every workspace `package.json` move to version 1.0.0, except `packages/provider-sdk`, which is already 1.0.0 and carries provider contract 1.1.0. The image carries the `ODW_VERSION` build argument as a label. Tagging and pushing stay with the maintainer ([release-checklist.md](release-checklist.md)) | One version for the product; the provider contract is versioned on its own | [Recommendation] pending owner |
| P6-A27 | Not specified | The CHANGELOG 1.0.0 entry is dated with the planning date (2026-12-06); the release checklist sets it to the tag date | The release date is known only when the maintainer tags | [Recommendation] pending owner |
| P6-A28 | §14: dependency set | **No new npm dependencies** in P6 (as P5-A27). TypeScript stays 6.0.3 and pnpm runs only as `npx -y pnpm@12.26.0` | Smaller supply-chain surface | [Recommendation] pending owner |
| P6-A29 | §11.7 CSP: "`form-action 'self'` plus provider authorize hosts" | The CSP keeps `form-action 'self'` and lists **no** provider authorize hosts (`apps/server/src/http/security.ts`, header test `apps/server/src/http/security.test.ts`). The OAuth web flow reaches the provider by a server redirect, not by a form post, so no provider host needs to be a form target. The security checklist marks the provider-host part Deferred: it is added only if a provider ever requires a form post | A narrower policy with no functional loss | [Recommendation] pending owner |
| P6-A30 | §11.1 T: "Response size caps" on provider responses | **Gap found by the P6 survey, since implemented.** The provider-sdk fetch transport reads each response body as a stream with a timeout and a byte cap (`maxResponseBytes`, default 32 MiB, counted after decompression; a larger declared `Content-Length` is refused before reading). An oversized body cancels the response and fails the request with a non-retryable `InvalidResponse`, reported to the transport observer as `response_too_large` (`packages/provider-sdk/src/http/fetch-client.ts`). zod validation, host pinning, manual redirects and the route allow-list are in place | A hostile self-managed provider could send an oversized body; the request timeout alone bounded it only in time | Implemented |
| P6-A31 | §11.1 D: "per-sync caps with a UI warning; large-repo filtered mode (§12.4)" | **Gap found by the P6 survey.** The filtered-mode columns and labels exist (`packages/db/src/schema.ts`, `apps/web/src/capability-presentation/index.ts`), but sync never switches a repository into filtered mode and no per-sync cap or warning exists. Walks are bounded by governor pacing and the `walk_not_converging` limits (P5-A25). Deferral past 1.0 is proposed | Needs a numeric threshold the spec does not give (as P5-A25) | Deferral proposed by the survey, pending owner |
| P6-A32 | §11.3 Rotation: "A `secrets.rotate` job re-encrypts every row with the newest key, then reports when the old key can be removed" | **Gap found by the P6 survey.** No rotation job exists. A new rotation file becomes the encrypting key and every loaded key still decrypts (P1-A9, `apps/server/src/secrets/key-bootstrap.ts`); a credential moves to the new key only when it is written again (for example on reconnect), and nothing reports when an old key file can be removed. Deferral past 1.0 is proposed; until then, keep every rotation file that may still be in use (`ODW_KEY_MISSING` names a missing key id at boot) | Rotation without the job is safe but manual | Deferral proposed by the survey, pending owner |
| P6-A33 | §11.4: "Switching `store` → `not_collected` nulls the text in existing rows ... then runs the §11.6 secure-delete steps" | **Gap found by the P6 survey.** Sync honours the stored settings and their defaults at ingest (`packages/sync/src/store.ts`, `packages/sync/src/commit-detail.ts`, `packages/sync/src/handlers/prs.ts`, `packages/sync/src/handlers/discover.ts`), but there is no UI, API or CLI to change them and the downgrade that clears stored text is not implemented. Commit messages are therefore never stored, and PR titles and repository descriptions are stored, as the defaults say. Deferral past 1.0 is proposed | The defaults are the privacy-preserving setting for messages; changing the others needs the downgrade path first | Deferral proposed by the survey, pending owner |

### B. Standing decisions carried into P6

All P1 to P5 decisions stay in force: a single admin with sign-up disabled; every data route (dashboard, repos,
connections, sync, identity, wrapped, reports, and now share and account) admin-only; the Caddy overlay for TLS
with `ODW_TRUSTED_PROXIES` pinned to Caddy; the fixed 15-minute login lockout (P1-A5); provider contract 1.1.0,
additive only; analytics computed at read time, every metric with an availability state and no fabricated numbers;
Wrapped with CSS-only motion, system fonts and zero external requests; snapshots in `report_snapshot` with a WAL
checkpoint on delete; the read-only fine-grained PAT or GitHub App user token as the default GitHub credential, with
a classic PAT only through the opt-in Full coverage mode and its persistent write-scope warning. GitLab and GitHub
Enterprise Server remain P7.

### C. Open questions after P6

| Question | Status in P6 | Fallback in force |
|---|---|---|
| OQ-SEC3 (Litestream encryption) | Not checked (P6-A19) | Opt-in overlay only; plaintext-replica warning; encrypt the target storage |
| §11.1 D `worker_threads` | Deferred (P6-A21) | Analytics at read time, single admin |
| §11.1 T response size caps | Done (P6-A30) | Streamed body read with a byte cap (default 32 MiB); request timeout; zod validation; route allow-list |
| §12.4 filtered mode and per-sync caps | Gap, deferral proposed (P6-A31) | Full walks bounded by governor pacing and `walk_not_converging` limits |
| §11.3 `secrets.rotate` | Gap, deferral proposed (P6-A32) | Manual rotation with rotation files; boot check `ODW_KEY_MISSING` |
| §11.4 field toggles | Gap, deferral proposed (P6-A33) | Defaults enforced at ingest |

## P7 amendments (2026-12-06)

Phase 7 adds GitLab (GitLab.com and self-managed, Community and Enterprise Edition) as a new read-only provider
package and a GitHub Enterprise Server (GHES) mode inside the GitHub provider. It is the abstraction proof of §16:
the core packages, the Bitbucket adapter and the web app outside `capability-presentation/` are meant to stay
unchanged. Nothing above this heading was rewritten. As in the P4 to P6 amendments, these entries are the phase
plan's decisions, **recorded as planned while lanes ran in parallel, not re-checked against merged code**, so every
entry is a **[Recommendation] pending owner** until the owner confirms it. File names are the ones the plan assigns.

### A. Decisions

| # | Report said | P7 decision | Why | Status |
|---|---|---|---|---|
| P7-A1 | §9.4: `baseUrl` is set per connection and validated (§9.5); §5.18: per-instance `clientId`, `clientSecret` and `baseUrl` for GitLab | The self-managed base URL is set **once per server, per provider**, through `ODW_GITLAB_BASE_URL` and `ODW_GITHUB_BASE_URL`, and passed as a factory option (`providers.ts` → `createGitlabProvider({ baseUrl })` / `createGithubProvider({ baseUrl })`) into `manifest.defaultBaseUrl` and `authOrigin`. Limitation: one instance per provider per server; changing it needs a disconnect and reconnect (documented in `docs/gitlab-setup.md` and `docs/github-setup.md`). Rejected: a per-connection URL field | A per-connection field needs changes in `connections/service.ts` and `apps/web/src`, which the P7 gate forbids; one instance per server fits a single-admin instance | [Recommendation] pending owner |
| P7-A2 | §9.5: host pinning to the connection `baseUrl`; `https:` only; loopback, link-local and metadata addresses refused, private ranges only with an opt-in | `authOrigin` for GitLab and GHES is pinned to the **same origin** as the API base URL, so the existing per-connection `validateBaseUrl` (DNS resolution, private-range checks, `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS`) also covers the OAuth authorize and token exchange. `config.ts` adds syntactic checks only: `https:`, no user info, no query, no fragment | One SSRF check covers both the API and the token endpoint; no credential can be sent to a second host | [Recommendation] pending owner |
| P7-A3 | §8.1: `instanceBaseUrl` distinguishes github.com, GHES and self-managed GitLab (form not specified) | The GitLab `defaultBaseUrl` and `ContributorRef.instanceBaseUrl` are the **instance root** (`https://gitlab.com`, `https://gitlab.example.com/gitlab`); every route carries the `/api/v4` prefix, so relative URL roots work through the guard's prefix matching | Identity keys stay stable whatever API version the routes use; relative URL roots need no special case | [Recommendation] pending owner |
| P7-A4 | Not specified (GitLab accepts a numeric project id or a URL-encoded path) | GitLab project identifiers in paths are **always numeric ids**. `getRepository(fullName)` resolves through an in-adapter cache filled by `listContributedRepositories`, falling back to `/projects?search=…&search_namespaces=true` with an exact `path_with_namespace` match | The route guard refuses `%2F`-encoded path values, and numeric ids survive project renames | [Recommendation] pending owner |
| P7-A5 | §6.1 auth comparison table: GitLab OAuth 2.0 authorization code + PKCE, `read_api` + `read_user`, refresh rotates both tokens; PAT as an alternative | `gitlab_oauth`: web flow, **PKCE S256 required**, confidential client, scopes `read_api read_user`, rotating refresh. `gitlab_pat`: legacy personal access token with `read_api` and `read_user`. **Fine-grained personal access tokens (GA in GitLab 19.2) are documented as unsupported in P7** | Matches the researched default; fine-grained tokens would need a separate permission model and test matrix | [Recommendation] pending owner |
| P7-A6 | §6.2: "Avoid `api`" (enforcement not specified) | Scope policy is an **allow-list**: only `read_api`, `read_user`, `read_repository`, `read_registry`, `openid`, `profile` and `email` are accepted; any other scope (`api`, `write_*`, `sudo`, `admin_mode`, `ai_features`, `self_rotate`, …) fails the connection check with `forbidden_scope_present` and nothing is stored | A deny-list misses scopes GitLab adds later; read-only integrations are a core principle | [Recommendation] pending owner |
| P7-A7 | §16 M7.2: capability probing (`/metadata`); §5.0 item 10: version detection via `/api/v4/version` and `/metadata` | Minimum GitLab is **16.0**, probed through `/api/v4/metadata` with `/api/v4/version` as the fallback. An older instance fails `validateConnection` with code `instance_version_too_old`, which surfaces as the generic `connection_check_failed` because `KNOWN_CHECK_CODES` in `connections/service.ts` stays unchanged; `capability-presentation` adds a hint for it | The gate forbids changing `connections/service.ts`; the plan sets 16.0 as the supported floor | [Recommendation] pending owner |
| P7-A8 | §16 M7.2: capability probing including "tier"; §5.0 item 10: provider config gets `edition` | "Tier" means **edition** (CE or EE, from `metadata.enterprise` or the `-ee` version suffix) plus cloud or self-managed. The licence tier (Free, Premium, Ultimate) is not probed, because no Premium-only endpoint is used. Rate seeds use the GitLab.com Free values; self-managed instances follow the `RateLimit-*` headers | Probing a licence tier would need an endpoint the adapter never otherwise calls | [Recommendation] pending owner |
| P7-A9 | §9 capability model; §10 availability states | GitLab semantics: `commitWalk` `graph_closure`, `branchExclude` false, `commitDateKind` author, `languageMeasure` percentage, `prListing` viewer_authored. **Unavailable**: contribution calendar (the calendar endpoint is internal and unsupported), commit verification, merge request line stats. Commit line stats are an **opt-in** at one request per commit | Every metric keeps an availability state; no estimated values for what GitLab does not report | [Recommendation] pending owner |
| P7-A10 | §12.4 commit walks (GitLab row): per branch with `ref_name`, no `since`, never `until`; §10 attribution | Commits are listed **per branch with `ref_name` only**, never `since` or `until`; the sync frontier stops at known SHAs. Commit authors carry an email only (no `externalUserId`), so attribution relies on the viewer's emails: confirmed `/user/emails` entries, the primary email and `commit_email`, and the generated noreply `<id>-<username>@users.noreply.<host>` | GitLab commit objects have no author user id; unconfirmed addresses could claim other people's commits | [Recommendation] pending owner |
| P7-A11 | §12.4 pull request listing (GitLab row): `scope=created_by_me` plus per-project MRs for reviews | Reviews come from per-project endpoints. Approvals become `approved`, dated by `approved_at`, else by the approver's system note, else unavailable. A reviewer state `requested_changes` becomes `changes_requested`; `reviewed` becomes `reviewed`. A CE `404` on approvals means an empty list. Reviewed merge requests are found with `/merge_requests?scope=all&reviewer_id=…` and `approved_by_ids[]=…`, deduplicated. **System-note bodies are read only transiently for classification and are never stored** | No cross-project review search exists; CE lacks parts of the approvals API; note text is user content and must not be persisted | [Recommendation] pending owner |
| P7-A12 | §16 P7 test plan: "MSW: keyset pagination, no `x-total`" | Pagination: **keyset (`id_after`) only for `/projects`**; offset with `x-next-page` or the `Link` page everywhere else. `x-total` and `x-total-pages` are never read. Raw `Link` URLs are never followed: the cursor stores only the phase, `idAfter` or the page number, and the adapter rebuilds the query | GitLab supports keyset on few list endpoints; totals are omitted on large lists; rebuilding the query keeps host pinning and the route allow-list in force | [Recommendation] pending owner |
| P7-A13 | Not specified (GitLab repository discovery) | Contributed-repository discovery is the **union** of push events (`/events?action=pushed`, source `contributions`) and the projects of `created_by_me` merge requests (source `pr_search`). Unreadable projects are skipped and the page is marked partial. Integration check: sync records that as one `partial_listing` issue (reason `access_lost`, without the project ids), not as coverage items (`packages/sync/src/handlers/discover.ts`, `discoverContributed`); see section C | Events are purged after 3 years; merge requests cover older projects; skipped projects stay visible in the coverage report | [Recommendation] pending owner |
| P7-A14 | §9.7 step 10: GitLab joins the default provider list | `DEFAULT_PROVIDER_IDS` becomes `github,bitbucket,gitlab`. The PAT method needs no server registration; the OAuth method stays unavailable until both `ODW_GITLAB_CLIENT_ID` and `ODW_GITLAB_CLIENT_SECRET` are set (same pattern as Bitbucket) | Follows the report; a fresh instance can connect GitLab with a token at once | [Recommendation] pending owner |
| P7-A15 | §16 M7.4: "GHES base URL for GitHub" (details not specified) | GHES is a **separate manifest inside `provider-github`**, used when the base URL is not github.com: REST at `/api/v3`, GraphQL at `/api/graphql`, OAuth on the instance origin; version from `/api/v3/meta` `installed_version` or the `X-GitHub-Enterprise-Version` header; **minimum 3.9**, docs list 3.19 to 3.22 as tested; a `/rate_limit` `404` means rate limiting is disabled; its own persisted GraphQL documents use `changedFiles` instead of `changedFilesIfAvailable`; the noreply domain is per host. The github.com manifest is unchanged. Setting `ODW_GITHUB_BASE_URL` switches the whole `github` provider id to GHES: github.com and GHES cannot both be connected on one server | Keeps github.com behaviour byte-for-byte; GHES schema and route differences stay isolated; one provider id per instance follows from P7-A1 | [Recommendation] pending owner |
| P7-A16 | §16 P7 test plan: "The full analytics suite reruns unchanged with a GitLab persona" | Satisfied in two parts: `packages/analytics` keeps zero diff, so its suite runs as is; a new server end-to-end test syncs an MSW GitLab world through the real sync engine and asserts that its analytics equal a provider-neutral `FixtureBuilder` persona on a defined set of metrics. Rejected: GitLab goldens inside `packages/analytics` | The gate forbids changes in `packages/analytics`; equality with a neutral persona proves the provider adds no special case | [Recommendation] pending owner |
| P7-A17 | §16 P7 gate: "Percentage languages render with the basis note" | Verified at the report and API level: `languages.caption === LANGUAGE_CAPTION` and `basisMix.percentage === 1`. `DashboardScreen` renders the caption unconditionally and is provider-agnostic | New tests in `apps/web/src` outside `capability-presentation/` are forbidden by the gate | [Recommendation] pending owner |
| P7-A18 | §16 P7 gate: no diff in `packages/{analytics,domain,reports,db,sync}`, other `packages/provider-*`, or `apps/web/src` outside `capability-presentation/` | The gate script `scripts/check-p7-gate.mjs` also forbids `packages/provider-sdk` and non-test `apps/server/src` source other than `providers.ts` (registers the loader and base URL, and pins connections to the configured instance, P7-A27), `config.ts` (parses and validates the env) and `bootstrap.ts` (passes the base URL into the registry clients and adds the special-purpose address screen, P7-A25). Server test paths (`*.test.ts`, `sync-e2e/`, `read-e2e/`, `test-support/`) are allowed | The provider contract stays 1.1.0 with no change; the three server files are the only wiring a new provider needs | [Recommendation] pending owner |
| P7-A19 | §16 P7 gate: "CI check on the PR" | The gate also forbids any diff to the four guard scripts (`check-provider-literals.mjs`, `check-no-fetch.mjs`, `ci-credential-guard.mjs`, `check-fixtures.mjs`). It is exposed as the root script `lint:p7-gate` and **kept out of `ci.yml`**; it compares against `ODW_P7_BASE` (default `b758eaa`, the last commit before P7) and exits 2 when that commit is missing. Its unit test covers the pure classifier only | The gate is phase-scoped (later phases legitimately change the core) and CI clones may be shallow; guards must not be loosened to pass it | [Recommendation] pending owner |
| P7-A20 | Not specified (phase organisation) | Five lanes with disjoint paths: GitLab provider (all of `packages/provider-gitlab`, one lane because its index, adapter, transport and contract test depend on each other), GitHub GHES (`packages/provider-github`), server wiring (all of `apps/server`, plus `scripts/env-reference.test.ts`, `.env.example` and `docs/env-reference.md`, so its tests are self-consistent), web presentation (`apps/web/src/capability-presentation`), gate and docs. Cross-lane checks live in the exit criteria | Parallel lanes cannot conflict on files | [Recommendation] pending owner |
| P7-A21 | §14: dependency set | **No new npm dependencies.** `provider-gitlab` reuses the pinned zod 4.6.7 and msw 3.0.9 plus workspace links (`@odw/domain`, `@odw/provider-sdk`); `apps/server` gains `@odw/provider-gitlab` `workspace:*`. The Docker image copies the new package manifest for the frozen install | Smaller supply-chain surface (as P5-A27 and P6-A28) | [Recommendation] pending owner |
| P7-A22 | Not specified | Shared root files are edited by the integrator only: the root `tsconfig.json` reference to `packages/provider-gitlab`, the root `package.json` script `lint:p7-gate`, and `pnpm-lock.yaml` refreshed with `npx -y pnpm@12.26.0 install`. No `.dependency-cruiser.cjs` or `vitest.config.ts` change is expected: their rules and globs are already generic over `packages/provider-*` | Lanes cannot conflict on shared files | [Recommendation] pending owner |
| P7-A23 | Not specified | The CHANGELOG gets an `[Unreleased]` section, not a version bump; the version number is the owner's release decision. This report gets these P7 amendments, marked pending owner | A release is cut by the maintainer, not by a phase | [Recommendation] pending owner |
| P7-A24 | Not specified | P6 leftovers that touch core packages are **not** fixed in P7. A real abstraction leak found while implementing (for example a missing `UnavailableReason` or `ForbiddenCause` value) is reported as an open item with evidence, and the nearest existing value is used | A core change would break the abstraction proof; leaks are worth recording, not patching quietly | [Recommendation] pending owner |
| P7-A25 | §9.5 base URL screening (found in P7 review) | The server wraps the SDK screen (`screenedValidateBaseUrl` in `apps/server/src/bootstrap.ts`, the production `depsSdk`) with the special-purpose ranges the SDK screen treats as public: `192.0.0.0/24` and `100::/64` are forbidden, `198.18.0.0/15` is private, and NAT64 `64:ff9b::/96`, 6to4 `2002::/16` and IPv4-mapped addresses are judged by the IPv4 address they carry. The host is resolved once for both screens | Self-managed hosts make the screen reachable from configuration; `packages/provider-sdk` is gate-forbidden in P7 (P7-A18), so the extra ranges live in the server wiring | [Recommendation] pending owner |
| P7-A26 | §9.5 DNS rebinding (found in P7 review) | **Accepted risk:** the deps factory caches a successful base URL check per URL for the server's lifetime (`baseUrlFor` in `apps/server/src/connections/deps-factory.ts`); a DNS change after the first check is not noticed before a restart. The docs say so instead of claiming a check per connection | A TTL or per-request pinning needs a change in `deps-factory.ts`, which the P7 gate forbids (P7-A18); the configured host is chosen by the operator | [Recommendation] pending owner |
| P7-A27 | §9.7 token and revoke routes against a changed instance (found in P7 review) | Every registered factory with a `defaultBaseUrl` is wrapped by `pinConfiguredInstance` (`apps/server/src/providers.ts`): a connection whose stored instance root differs from the configured one fails adapter creation with a non-refreshable `AuthExpired`, so sync marks it needs_reauth, no refresh runs and disconnect skips the revoke. A `connection.instance_changed` warning names the provider only | The token, revoke and authorize routes follow the configured instance, which never issued the connection's credentials | [Recommendation] pending owner |

### B. Standing decisions carried into P7

All P1 to P6 decisions stay in force: a single admin with sign-up disabled; every data route admin-only; provider
contract 1.1.0, additive only and unchanged in P7; analytics computed at read time, every metric with an availability
state and no fabricated numbers; provider tokens encrypted at rest (AES-256-GCM), never logged and never returned to
the web app; read-only integrations with route allow-lists and no source-code endpoints; R12 provider literals only in
provider packages, `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/`.

### C. Open questions after P7

| Question | Status in P7 | Fallback in force |
|---|---|---|
| §5.0 item 10: custom CA trust for self-managed instances (`caBundle`) | Not implemented | The instance needs a certificate that the Node.js runtime trusts |
| Several instances of one provider on one server (P7-A1) | Not supported | One instance per provider; disconnect before switching |
| GitLab fine-grained personal access tokens (P7-A5) | Unsupported | Legacy personal access token or OAuth |
| `instance_version_too_old` as its own connection-check code (P7-A7) | Mapped to `connection_check_failed` | A hint in `capability-presentation` |
| Approvals without `approved_at` and without a matching system note (P7-A11) | Date unavailable | The approval is counted; its date is shown as unavailable |
| Contributed-only GitLab projects that answer `403`/`404` as coverage items (P7-A13, found at integration) | Not implemented: `discoverContributed` creates coverage rows only for yielded items and turns `Page.partial` into a `partial_listing` issue without the affected ids. Showing them needs a core change in `packages/sync`, which the P7 gate forbids (P7-A24) | A `partial_listing` sync issue (reason `access_lost`) and a partial run; listed member projects that answer `404` still become unreachable coverage rows |
| Rejecting `ODW_GITLAB_BASE_URL` ending in `/api/v4` in `config.ts` (found at integration) | Not implemented: R12 keeps provider-specific literals out of `config.ts` | `createGitlabProvider` throws a `TypeError` at startup, so the server still refuses to start; the message comes from the provider, not from a `ConfigError` |

- Deviation from §16 P7 gate ("CI check on the PR"): the project has no remote and no pull-request flow, so there is no
  PR for a CI check to run on. The gate is instead a pinned local check of the P7 commit range: `scripts/check-p7-gate.mjs`
  compares `ODW_P7_BASE..ODW_P7_HEAD` (defaults `b758eaa..1b7021a`, the last commit before P7 and the last P7 commit),
  ignores the working tree, and therefore keeps its result after later commits. It stays out of CI (see P7-A19).

## P8 hardening amendments

Phase 8 (2026-12-06) hardens what P7 left open: co-authored commits, a commit walk cost cap, the large-repository
filtered mode of §12.4, and the security and configuration findings of the P7 reviews (the P7-SEC, P7-R2-SEC and
P7-CFG items). Unlike P7, P8 may change the core packages. Nothing above this heading was rewritten: where a P8
decision replaces an earlier amendment, the earlier row stays as it was and the supersession is recorded here only.
As in the P4 to P7 amendments, these entries are the phase plan's decisions, **recorded as planned while lanes ran in
parallel, not re-checked against merged code**, so every entry is a **[Recommendation] pending owner** until the
owner confirms it. File names are the ones the plan assigns.

### A. Decisions

| # | Report said | P8 decision | Why | Status |
|---|---|---|---|---|
| P8-A1 | §9.2 provider contract (1.1.0 through P7), additive changes only | Provider contract **1.2.0** (additive): optional `CommitDTO.coAuthors`, an array of `{ email, externalUserId }` (normalised email and/or provider account id), and the capability semantics `walkCostCap` and `authorFilteredWalk`. Adapters built for `^1.1.0` keep working | Co-authors and the two walk capabilities need contract fields; additive changes keep every existing adapter valid | [Recommendation] pending owner |
| P8-A2 | §11.4 and "Decisions needing approval" item 8: co-author trailers are parsed at ingest and the message is `not_collected` by default (where the parsing runs is not specified) | Each adapter parses `Co-authored-by:` trailers inside the adapter with a shared parser in `@odw/provider-sdk` (`co-authors.ts`): trailer lines only, case-insensitive key, emails normalised, duplicates and the primary author dropped, at most 20 per commit. Only the derived emails and ids cross the adapter boundary; the message text never does | Keeps the `not_collected` default intact: co-authors are derived like the message length and conventional-commit type | [Recommendation] pending owner |
| P8-A3 | Not specified (GitHub co-authors) | GitHub (github.com and GHES) reads co-authors from `Commit.authors(first: 5)` in the existing commit-listing GraphQL query. The first entry is the commit author, so **at most 4 co-authors per commit** are detected; the limit is documented in `docs/api-limitations.md` | No extra request or rate cost; GitHub already parses the trailers and links accounts | [Recommendation] pending owner |
| P8-A4 | §11.2: "co-author refs" are Internal (the column that holds them is not specified) | Co-authors are stored on the walked commit, `repo_seen_sha.co_authors_json` (migration `0005_p8_hardening.sql`): a JSON array of `{"e","u"}` objects, `'[]'` when parsed and none found, NULL when the provider gave no information. Classified **Internal** like other email addresses, included in the JSON export, never in shares. Page upserts use `COALESCE`, so a later page without co-author data never overwrites parsed data with NULL, and existing rows are backfilled as later syncs walk them | Co-authors belong to the walk, not to the attributed-commit row; `COALESCE` keeps the backfill monotonic | [Recommendation] pending owner |
| P8-A5 | §10.2 "Co-authored commits": commits where the user appears only as a `Co-authored-by` trailer, a separate metric never in totals, `not_collected` unless trailers were parsed (matching and coverage not specified) | `coAuthored` counts **distinct non-merge SHAs that are not attributed to the viewer** and whose co-author list contains an email or account id matching one of the viewer's **confirmed** aliases. It is **never added to commit totals**. Availability: `not_collected` when no commit in scope has parsed co-authors, otherwise Measured with repository coverage (repositories without parsed co-authors, and filtered repositories, count as uncovered) | Commits the viewer authored are already counted; unconfirmed aliases could claim other people's work; coverage keeps a partial figure honest | [Recommendation] pending owner |
| P8-A6 | §9.5 `withCostCap`, §12.4 `heuristic_stop`; P5-A25 left the cap unimplemented | Bitbucket declares `walkCostCap: { defaultMaxPages: 300 }`: a commit walk stops after **300 pages per repository per run**, overridable for every capped provider by `ODW_COMMIT_WALK_MAX_PAGES` (1 to 100,000). A capped run raises `heuristic_stop`, is marked **incomplete**, and the next run resumes from the checkpoint. Providers without `walkCostCap` (GitHub, GitLab) walk under the **engine default of 5000 pages** per repository per run (the same override applies), and their branch listing stops after 200 pages (`partial_listing`, reason `page_cap`). Under the engine default, a repository counts capped runs since its walk last genuinely completed: a capped run, or one spending at least 90 % of the budget, adds one; a run that completes the walk (complete listing, pages walked to their end, no branch cursor left, no unfinished stream dropped with a vanished branch) or a "Sync now" run that is not capped resets it; a run that walks nothing leaves it unchanged. At 5 the repository gets `walk_not_converging` (`halted: true`) and scheduled runs request no commit page until the count is reset; each "Sync now" walks one more budget. **Supersedes P5-A25** | Bitbucket's hourly budget makes an unbounded first walk the main cost risk; resuming means no commit is dropped, only delayed | [Recommendation] pending owner |
| P8-A7 | §11.1 D and §12.4 ("GitHub, large repos"): filtered mode above a volume threshold; P6-A31 deferred it | Filtered mode is **implemented** per §12.4, §12.5 and §13.1: an eligible repository above the volume threshold (P8-A9) is walked with an author filter instead of the full graph walk, and its coverage is reported as partial. **Supersedes P6-A31**; the §11.1 D row in `docs/security.md` moves from Deferred to Done | The deferral waited for a numeric threshold; P8-A9 sets one | [Recommendation] pending owner |
| P8-A8 | §12.4: primary filter `author:{id}` plus one `author:{emails}` pass per confirmed email not linked to the account; OQ-GH5 recommendation (P2 amendments): filtered mode only when the author filter is proven to cover every alias | Eligibility follows the **OQ-GH5 fallback**: a repository is eligible only when **every confirmed alias of the viewer is provider-linked** (has a provider account id), and the filter uses `author: { id }` only, never email filters. A viewer with any email-only alias keeps the full walk | Email filters were not verified to match unverified or secondary emails; an id filter cannot miss a linked alias | [Recommendation] pending owner |
| P8-A9 | §12.4 and OQ-PERF2: default 20,000 commits per year [Assumption] (how volume is measured not specified) | Volume is measured as **stored commit rows dated in the last 365 days** (committer date, or the provider's date kind), compared with `ODW_FILTERED_MODE_THRESHOLD`, default **20,000** (1,000 to 10,000,000) | Stored rows are known without an extra request; the default leaves ordinary repositories on the full walk | [Recommendation] pending owner |
| P8-A10 | §8.1: `authorFilterHash` is set only in filtered mode (when a repository leaves filtered mode not specified) | A repository stays filtered once switched: the `'commits'` checkpoint carries a non-null `authorFilterHash` (sha256 of the author filter), and a non-null hash keeps the repository on the filtered walk even when its volume later falls below the threshold | Flapping between modes would rewalk the graph and change coverage from run to run | [Recommendation] pending owner |
| P8-A11 | §12.5: the filtered re-walk runs weekly and inside the monthly full re-walk [Assumption] | A filtered repository gets a **weekly reachability re-walk** keyed on the checkpoint's `lastReconciledAt`. **No monthly sweep** in P8 (open question, section C) | Weekly re-walks catch force-pushes and deleted branches; a monthly full sweep is the cost filtered mode exists to avoid | [Recommendation] pending owner |
| P8-A12 | Not specified (fields of a filtered walk) | Filtered walks request commit fields `'full'`, like the graph walk, so per-commit metrics stay comparable. Co-authored commits are **invisible** in filtered repositories (an author filter returns only the viewer's own commits), so those repositories count as uncovered for `coAuthored` (P8-A5) | Avoids a second, lossy field set; the co-authored gap is reported as coverage, not hidden | [Recommendation] pending owner |
| P8-A13 | P7-A26: the base URL check was cached for the server's lifetime (accepted risk); P7-SEC-3 | The deps factory reuses a successful base URL check for at most **60 seconds** (`BASE_URL_REVALIDATE_TTL_MS` in `apps/server/src/connections/deps-factory.ts`); after that the host is resolved and screened again, and a host that now resolves to a refused address is refused. Failed checks are not cached. **Residual risk accepted:** the check resolves separately from the connection that sends the request, so a DNS change between the two (rebinding within the window) is not caught. **Supersedes P7-A26** | A short TTL bounds the rebinding window without a DNS lookup per request; per-request IP pinning would need a custom dispatcher | [Recommendation] pending owner |
| P8-A14 | P7-A27: disconnect skips the revoke for a connection on a changed instance (through adapter-creation failure); P7-SEC-1 | `connections/service.ts` asks `instanceChanged` (wired to `connectionInstanceChanged` in `apps/server/src/providers.ts`) before disconnecting: on drift it reads no credential, builds no auth strategy and sends no revoke, and answers `revoke: 'skipped_instance_changed'`. Refresh is stopped and credentials deleted as before | The skip no longer depends on an adapter error path; the answer tells the admin why no revoke happened | [Recommendation] pending owner |
| P8-A15 | Not specified (disconnect notices); P7-R2-SEC-2 | The disconnect response carries the stored **`instanceBaseUrl`** (for github.com connections the API host, `https://api.github.com`), and the web app shows a notice per `revoke` value with a link to revoke the token by hand on that instance | An admin cannot revoke on an instance the server no longer talks to without knowing which one it was | [Recommendation] pending owner |
| P8-A16 | P7 section C: rejecting `ODW_GITLAB_BASE_URL` ending in `/api/v4` was not implemented; P7-CFG-1 | Provider factories are built at registry load (`buildProvider` in `apps/server/src/providers.ts`); a `TypeError` from a factory given a base URL becomes a **`ProviderConfigError`** that names the `ODW_<ID>_BASE_URL` variable and replaces the value with `<value>`. `main.ts` and the CLI print `odw: <message>` and exit 1, before anything listens. GHES URLs ending in `/api/v3` are accepted and reduced to the instance root. R12 still keeps provider literals out of `config.ts`. **Closes the P7 C row** | A configuration error should read like one, name the variable and never echo a URL that may carry secrets | [Recommendation] pending owner |
| P8-A17 | Not specified (startup order) | The provider registry is loaded **before the database is opened** (`apps/server/src/bootstrap.ts`), so a provider configuration error creates no database, master key or setup token | A refused start leaves no state behind | [Recommendation] pending owner |
| P8-A18 | P7-A25: the server wrapped the SDK screen with extra special-purpose ranges | Address classification moves into the provider SDK, `classifyAddress` in `packages/provider-sdk/src/http/base-url.ts`, and the server's `screenedValidateBaseUrl` is removed. Every resolved address is classified, the worst wins. Additions: Teredo `2001::/32`, ORCHID `2001:10::/28` and `2001:20::/28`, and `192.88.99.0/24` are **forbidden**; the local-use NAT64 prefix `64:ff9b:1::/48` is decoded under **every RFC 6052 layout** that fits a /48 and takes the worst result, **never better than private**; ISATAP and SIIT forms are judged by their IPv4 address; the TEST-NETs and `2001:db8::/32` stay **public**. Network-specific NAT64 prefixes chosen by an operator cannot be recognised. **Supersedes P7-A25** | One screen in one package, tested once, used by every caller; the P7 gate that forced the server wrapper no longer applies | [Recommendation] pending owner |
| P8-A19 | P6-A20: one audit event per request | The HTTP transport reports each attempt through an optional **`TransportObserver`** (`packages/provider-sdk/src/infra.ts`); the guard logs one `provider.request` audit event **per attempt**, retries included, with an `attempt` number. A client that reports no attempts still produces one event | Retried requests were invisible in the audit log | [Recommendation] pending owner |
| P8-A20 | P6-A3 share allow-list (owner disclosure not specified) | The share checklist counts `privateOwnersInNames` and `privateOwnerLabels` separately and shows exactly one of four fixed owner lines (shown in names and as labels, in names only, as labels only, hidden) | The admin sees how private owners appear before sharing | [Recommendation] pending owner |
| P8-A21 | Not specified (GitLab 429 handling) | A GitLab `429` waits for `Retry-After` (seconds or HTTP date), else `RateLimit-Reset` (epoch seconds), else `RateLimit-ResetTime` (HTTP date), else one minute | The most specific header GitLab sends wins | [Recommendation] pending owner |
| P8-A22 | P7-A7: `instance_version_too_old` surfaced as `connection_check_failed` | `KNOWN_CHECK_CODES` in `connections/service.ts` includes `instance_version_too_old`, so connecting to a too-old instance answers **HTTP 422 `instance_version_too_old`**. **Supersedes the mapping part of P7-A7** (the 16.0 floor stays) and **closes the P7 C row** | The P7 gate that forbade the change no longer applies; a specific code gives a specific message | [Recommendation] pending owner |
| P8-A23 | Not specified | Two new variables, `ODW_FILTERED_MODE_THRESHOLD` and `ODW_COMMIT_WALK_MAX_PAGES`, parsed in `apps/server/src/config.ts` and passed to the sync engine as `commitWalk.filteredThresholdPerYear` and `commitWalk.maxPagesOverride`. The boundary threshold `boundaryK` stays internal (not an environment variable). Both are listed in `.env.example` and `docs/env-reference.md` | Operators can tune the two costs that depend on their repositories; out-of-range values stop startup | [Recommendation] pending owner |
| P8-A24 | Not specified (phase organisation) | Six lanes with disjoint paths: provider-SDK HTTP and transport; server wiring and docs; contract, co-author parsing and the three provider adapters; domain, sync and database schema; analytics, reports and the read model; web app. Shared root files (`package.json`, `tsconfig.json`, `.dependency-cruiser.cjs`, `vitest.config.ts`, `pnpm-lock.yaml`) and `apps/server/src/test-support/` are edited by the integrator only. The CHANGELOG gets P8 entries under `[Unreleased]`, with no version bump | Parallel lanes cannot conflict on files; a release is the maintainer's decision | [Recommendation] pending owner |
| P8-A25 | P8-A2 (shared trailer parser); P8 review SEC-P8-1 | The `Co-authored-by:` parser (`coAuthorTrailerEmail` in `packages/provider-sdk/src/co-authors.ts`, used by the adapters' `parseCoAuthorTrailers` and by `packages/sync/src/message.ts`) uses **no backtracking regex**: a case-insensitive prefix compare and one linear scan for the first `<local@domain>`, with the same matches as before. Trailer lines longer than **1,000 characters** after trimming (`MAX_CO_AUTHOR_LINE`) are skipped | The parser runs on the full message of every listed commit, including other people's commits in GitLab and Bitbucket graph walks; the earlier regexes were quadratic, so one pushed commit with a long trailer line could block the server's event loop for minutes on every walk | [Recommendation] pending owner |
| P8-A26 | P8-A6 ("the next run resumes from the checkpoint"); P8 review F1 | Under a run `PageBudget` (every provider: its `walkCostCap`, or the engine default of P8-A6), a branch checkpoint that holds a graph-walk cursor started at an **earlier tip** (the branch, or the excluded default branch, moved since) is **resumed from that cursor** before the current tip is walked, in the same mode, when the earlier tip is stored. Adapter cursors are scoped to repository, branch name and excluded branch names, never to a tip SHA. That carried stream either completes (its rows close and the current tip's walk then only reads the pages above the earlier tip), is capped again (the cursor stays), or is **abandoned** without a restart count when its cursor is stale or its stream ends with pending SHAs (a rewritten branch); the current tip is then walked from scratch. Every walk runs under a budget now (P8-A6), so this applies to every provider (`carriedWalk` and `walkBranchResuming` in `packages/sync/src/handlers/commits.ts`) | With the tip in the cursor's validity check, a capped walk restarted from each new tip and never got past the first capped pages of a branch with pushes between runs | [Recommendation] pending owner |
| P8-A27 | P8-A6 (the cap bounds graph-walk pages only); P8 review F2 | Under a run `PageBudget` (`walkCostCap` or the engine default, P8-A6), the observation pass (`fields: 'full'`) is **charged to the same per-run page budget**, after the graph walks. Own commits it cannot reach before the budget runs out are **promoted from their graph rows** (`promoteSeenRow`, as in retroactive attribution, §10.4) and their message comes from `commit.detail` (one request per own commit, once). A row without any date cannot be promoted and still raises `observation_unavailable`. Since P8-A6 every provider runs under a budget, so this applies to GitHub and GitLab too | The pass lists from the branch tips every run, so uncharged it read about k × cap pages in the k-th run of a capped backfill; the cap must bound every commit-listing page of a run | [Recommendation] pending owner |
| P8-A28 | §10.3 "not o.author.isBot"; §10.4 promotion of stored graph rows (bot flag not specified on `repo_seen_sha`); P8 review COR-P8-R2-1 | `repo_seen_sha.author_is_bot` (nullable, migration `0006_p8_seen_author_is_bot.sql`) keeps `CommitDTO.author.isBot` from the graph walk. Page upserts use `COALESCE`, so a page without the flag never erases it. Both promotion paths (the starved observation pass under a page budget, P8-A27, and `reattribute`) copy it to `commit_observation.author_is_bot`. Rows walked before 0006 are covered by P8-A29 | Without it, promoted bot commits had a NULL flag and were attributed by email when a run was capped but excluded when it was not. Metrics must not depend on the budget | [Recommendation] pending owner |
| P8-A29 | P8-A28 ("rows walked before 0006 keep NULL until a later page lists them again"); §12.4 step 4 and the Retroactivity row ("without a re-walk" for unfiltered repos); P8 verification V1-COR-1 | Incremental walks never list a row stored before 0006 again, so its NULL flag would be permanent and a bot commit among them would be attributed once its email became an alias, unlike on a fresh install. Migration 0006 also adds `repo_seen_sha.author_is_bot_pending` (NOT NULL, default false) and sets it on every existing row; any page that lists a row clears it. Neither promotion path (`reattribute`, the starved pass) promotes a pending row. `reattribute` enqueues one `repo.commits` (run_id NULL) for each walkable repository holding pending reachable own rows without an observation; its observation pass (`fields: 'full'`) fetches them with the flag. Under `walkCostCap` a pending row the pass does not reach stays `observation_unavailable`. A filtered repository's run (§12.4) has no observation pass and lists only the account's commits since rangeStart − 30 d, so a pending own row outside that window is never fetched: each such run records it as `observation_unavailable` (count of those rows) and the commits checkpoint as `partial`, so coverage reads the repository as incomplete. Observations an earlier build already promoted with NULL are not backfilled | §10.3 must hold on an upgraded database as on a fresh one. Leaving a commit uncounted (and the repository incomplete) is preferred to attributing a bot commit | [Recommendation] pending owner |
| P8-A30 | P8-A27 and P8-A29 (`observation_unavailable` is raised, its resolution is not specified); §10.9 | `observation_unavailable` (stream `observations`, one row per repository) is **resolved by the first `repo.commits` run of the repository that leaves no own commit unavailable**: count 0 of the reachable own rows without an observation after the observation pass and the starved promotion (unfiltered), or of the never-collected (`author_is_bot_pending`) reachable own rows without an observation (filtered, `wantedShas(…, pendingOnly)`). While the count is above 0 each run keeps the one row open and refreshes `detail.count` and `run_id`. A run that ends early (branch listing unsupported, an error) neither raises nor resolves it. The code is **not** one of the read model's `COVERAGE_ISSUE_CODES`: coverage already reads the repository as incomplete through the commits checkpoint, which every run that raises the issue records as `partial` (reason `partial_sync`) and the run that resolves it rewrites, so the open issue and the `partial` reading start and end on the same run | Before, the issue stayed open after the commits were observed, so the sync issue list kept reporting a gap the coverage view no longer showed | [Recommendation] pending owner |
| P8-A31 | P7-A1 (one self-managed instance per provider per server; a per-connection URL field rejected); §5.1 several accounts; §8.2 connection key | Several connections of one provider, added before the 1.0.0 tag. **Instances:** `ODW_<ID>_BASE_URL` stays the **primary** instance (with the OAuth client values); `ODW_GITHUB_EXTRA_BASE_URLS` and `ODW_GITLAB_EXTRA_BASE_URLS` list up to **16** more instance roots, comma separated. `apps/server/src/providers.ts` builds one factory per instance with the provider's own factory function (extras get `baseUrl` only, so they offer **token methods only**), refuses an instance listed twice or equal to the primary after normalization (`ProviderConfigError`), and registers one routing factory per provider whose `create` hands a connection to the factory of its stored `instanceBaseUrl` (`findInstance`, `apps/server/src/connections/instances.ts`); a connection of no configured instance gets a non-refreshable `AuthExpired`, as in P7-A27. The provider-sdk registry contract is unchanged (one entry per provider; the server's `InstanceRegistry` adds `instances(provider)`). `GET /api/providers` adds `instances: [{ baseUrl, label, primary, authMethods }]`; the token and device connect bodies and the OAuth start query accept an optional `instanceBaseUrl` that must match a configured root (`400 unknown_instance`; OAuth on an extra instance `422 method_unavailable`); absent means the primary. Governors are keyed per provider and instance root. **Names:** migration `0008_multi_connection_label.sql` adds nullable `provider_connection.label`; `PATCH /api/connections/:id` with `{ label: string \| null }` (trimmed, 1 to 64 characters, no control characters or line separators) sets or clears it; the label is never logged. `ConnectionView` adds `instanceBaseUrl`, `instanceLabel` and `label`; the web app names a connection "<Provider> · <name or login>", adding the instance when one provider's connections span several (`apps/web/src/connections/connection-labels.ts`). The connection key (`provider`, `instance_base_url`, `external_account_id`, `credential_scope_key`) is unchanged, so no backfill. Rejected: one provider id per instance (`github-2`; breaks canonical keys and R12), an instance-keyed provider-sdk registry (contract change for a server concern), and a free URL field in the connect form (the admin's input would choose the host the server resolves and sends credentials to) | Two accounts already worked; github.com next to GHES, or two GitLab instances, did not. An operator-listed catalog keeps every contacted host chosen by configuration | [Recommendation] pending owner |
| P8-A32 | §10.2 contribution calendar (sum over connections); P8-A31 | Contribution calendar days are combined **per account**: `ConnectionInfo.accountKey` (`accountKeyOf` in `apps/server/src/read-model/to-domain.ts`: provider, instance root, external account id) groups connections of one account; within an account each date counts the **maximum** any of its connections reports, and accounts are summed. A connection without `accountKey` is its own account. Commits stay counted once per SHA (`canonical_commit`, global, so a SHA on two instances counts once) and pull requests and reviews once per canonical pull request. The dashboard's per-connection split still shows each connection's own view | Two connections of the same account (the App and a token, or the same account on two connection methods) each stored the account's calendar, which was summed twice | [Recommendation] pending owner |
| P8-A33 | P8-A31 (one registry entry per provider, whose factory is the primary instance's); report §9.2 (the registry validates every factory it registers) | Every instance factory `buildInstances` builds, extra ones included, passes `validateProviderFactory` (`packages/provider-sdk/src/registry.ts`, exported from the provider SDK; the checks `register` runs: id, contract range, plain https `authOrigin`, auth-origin routes, persisted GraphQL documents present and read-only, no duplicate rate bucket) before it is used. A failing extra instance is a startup error, like a failing primary one. The registry contract itself is unchanged | The registry only saw the routing factory, which carries the primary's manifest and GraphQL documents; an extra instance's manifest and documents were used for its connections without those checks. The per-request guard still refused non-read-only GraphQL, so this restores defense in depth rather than closing a hole | [Recommendation] pending owner |

Superseded and closed entries (the earlier rows above this section are unchanged):

- **P5-A25** (no cost cap on Bitbucket commit walks) is superseded by P8-A6.
- **P6-A31** (filtered mode and per-sync caps deferred) is superseded by P8-A6 and P8-A7.
- **P7-A7**, the mapping of `instance_version_too_old` to `connection_check_failed`, is superseded by P8-A22.
- **P7-A25** (special-purpose screen in the server) is superseded by P8-A18.
- **P7-A26** (base URL check cached for the server's lifetime) is superseded by P8-A13.
- **P7-A1**, "one instance per provider per server", is superseded by P8-A31: the base URL variable now selects the
  primary instance and `ODW_<ID>_EXTRA_BASE_URLS` adds more. The rest of P7-A1 (set by the operator, never per
  connection) stays in force.
- P7 section C rows closed: "`instance_version_too_old` as its own connection-check code" (P8-A22), "Rejecting
  `ODW_GITLAB_BASE_URL` ending in `/api/v4`" (P8-A16) and "Several instances of one provider on one server" (P8-A31).
- **P6-A24** says the P6-A25 wording fixes make affected pre-1.0 snapshots report `changed` once. A read never
  rewrites the stored digest (P5-A16), so such a snapshot reports `data_changed` on every read until a fresh Wrapped
  is created for the period. The same holds for snapshots whose contributions figure changed under P8-A32.
- The §5.1 "Several accounts" row lists "several fine-grained PATs for one account (one per owner)" as a typical case.
  That case is corrected by P8-A31: GitHub fine-grained tokens share the credential scope key `fg:<login>`, so a
  second such token of one account re-authorizes the first connection (see section C below).

### B. Standing decisions carried into P8

All P1 to P7 decisions not superseded above stay in force: a single admin with sign-up disabled; every data route
admin-only; analytics computed at read time, every metric with an availability state and no fabricated numbers;
provider tokens encrypted at rest (AES-256-GCM), never logged and never returned to the web app; read-only
integrations (GET and GraphQL queries only) with route allow-lists and no source-code endpoints; commit messages
`not_collected` by default; R12 provider literals only in provider packages, `apps/server/src/providers.ts` and
`apps/web/src/capability-presentation/`; self-managed instances chosen by the operator, never per connection (P7-A1,
P8-A31).

### C. Open questions after P8

| Question | Status in P8 | Fallback in force |
|---|---|---|
| OQ-GH5: do GitHub author email filters match unverified or secondary emails? | Not verified | Filtered mode only for viewers whose confirmed aliases are all provider-linked, filtering by `author: { id }` (P8-A8) |
| OQ-PERF2: is 20,000 commits per year the right filtered-mode threshold? | Not measured on real instances | Default 20,000, configurable with `ODW_FILTERED_MODE_THRESHOLD` (P8-A9) |
| Monthly full re-walk of filtered repositories (§12.5) | Not implemented | Weekly reachability re-walk keyed on `lastReconciledAt` (P8-A11) |
| OAuth on an extra instance (P8-A31): one OAuth client per instance | Not implemented | Extra instances take personal access tokens; the OAuth app serves the primary instance |
| Several GitHub fine-grained tokens of one account, one per owner (P8-A31) | Not supported: the provider's credential scope key is `fg:<login>`, so a second such token re-authorizes the first connection | The GitHub App installed on each owner, or Full coverage |

## 1.0 account settings amendments

Added before the 1.0.0 tag (2026-12-06): the account actions the `/api/auth/*` allow-list left without a route
(`docs/security.md`, the former "Known limitations in 1.0"). Nothing above this heading was rewritten. As with the
P4 to P8 amendments, each entry is a **[Recommendation] pending owner** until the owner confirms it.

### A. Decisions

| # | Report said | Decision | Why | Status |
|---|---|---|---|---|
| ACC-A1 | §11.1 E and the 1.0 allow-list: passkey enrollment, password change and session revocation had no route | The allow-list keeps its **five entries** (`AUTH_ALLOWED_ROUTES`). New app routes under `/api/account`: `GET /security` (passkeys and the count of other sessions), `POST /password`, `POST /sessions/revoke-others`, `POST /passkeys/options`, `POST /passkeys`, `POST /passkeys/delete`. They call Better Auth through `auth.api.*` server-side (`OdwAccountApi` in `apps/server/src/auth.ts`); `disabledPaths` still keeps those Better Auth endpoints off its HTTP router. Every route needs a session and sits behind the `Origin` check and the JSON content-type rule | Better Auth's own endpoints check the password with only a session cookie and outside the login lockout; the app's routes add both | [Recommendation] pending owner |
| ACC-A2 | P6-A13: re-authentication failures count toward the login lockout | Every password check (`createReauthVerifier`) uses the **sign-in throttle's counters, lockout and 429** (`too_many_attempts` with `Retry-After`, same values as sign-in). A wrong password answers `401 reauth_failed` rather than Better Auth's sign-in body. A new password that breaks the 12 to 128 rule, or equals the current one, is refused **before** the password is checked and is not counted. Passwords travel only in POST JSON bodies and are never logged | One lockout for every guess, wherever it is made; a refused new password says nothing about the current one | [Recommendation] pending owner |
| ACC-A3 | Not specified (two-request enrollment) | Passkey enrollment is two requests. `POST /passkeys/options` checks the password and returns the WebAuthn creation options and a **step-up token**: 32 random bytes, stored in memory as a SHA-256 hash, **single-use**, valid **5 minutes**, bound to the **session id** and the purpose `passkey-register` (`apps/server/src/http/step-up.ts`, at most 32 live tokens). The signed registration challenge cookie is kept **in the step-up record on the server**; `POST /passkeys` redeems the token and passes that cookie to Better Auth, so the browser cannot swap the challenge, and a challenge minted by `generate-authenticate-options` is refused (its ceremony is not `registration`). A token presented by another session, reused or expired is refused (`403 step_up_required`) and burned. A password change and "sign out other sessions" clear every token | A stolen session cannot complete enrollment without the password; the token cannot be replayed or moved to another session | [Recommendation] pending owner |
| ACC-A4 | Better Auth default `session.freshAge` (one day) | `freshAge` is **0**: Better Auth's fresh-session check is off, and nothing is authorized by session age. Each sensitive action needs the password in the request or a step-up token minted by a password check | A fresh stolen session is exactly the threat; freshness cannot tell it apart from the owner | [Recommendation] pending owner |
| ACC-A5 | Not specified | `GET /api/setup/status` returns **`passkeyAvailable`** (whether any passkey is enrolled), and the login page shows "Sign in with a passkey" only when it is true. Accepted **one-bit disclosure** to anonymous visitors, documented in `docs/security.md` | A button that can never work misleads; the bit names no user, credential or count | [Recommendation] pending owner |
| ACC-A6 | §11.2 retention (WebAuthn challenge rows not covered) | The daily maintenance job deletes `verification` rows whose `expires_at` has passed (`pruneExpiredVerifications`, `packages/db/src/auth-records.ts`) and logs only the count | Challenge rows otherwise accumulate for every abandoned ceremony | [Recommendation] pending owner |
| ACC-A7 | Not specified (what a password change does to sessions) | A password change uses Better Auth's `revokeOtherSessions: true`: every session of the user is deleted and the calling browser receives a **new** session cookie. "Sign out other sessions" keeps the caller's session. Passkeys survive both | Matches the user's expectation that changing the password locks out other devices without signing this one out | [Recommendation] pending owner |
| ACC-A8 | ACC-A3 ("stored in memory"); ACC section B "Step-up tokens across restarts or several server processes" | Step-up tokens live in the database table **`step_up_token`** (migration `0007_acc_step_up_token.sql`): `token_hash` (SHA-256 hex, primary key, CHECKed to 64 characters; the token itself is never stored), `session_id` (foreign key to `session.id`, **ON DELETE CASCADE**), `purpose` (CHECKed to `passkey-register`), `data` (the signed registration challenge cookie value) and `expires_at` (ms). Redemption is one `DELETE … RETURNING` on the hash, so a token is redeemed at most once even by two requests on two connections; session, purpose and expiry (5 minutes, `expires_at <= now` is expired) are checked afterwards and a mismatch still burns the row. Minting first deletes expired rows, then the oldest rows beyond **32**, in one IMMEDIATE transaction. A password change and "sign out other sessions" still delete **every** row, the caller's included; deleting a session or user deletes its rows. The daily maintenance job deletes expired rows (`pruneExpiredStepUpTokens`) and logs only the count. The table is excluded from "Export my data" and emptied by "Delete everything". `data` is stored as is: on its own it cannot complete an enrollment, which needs the unhashed token presented by the same session | A pending enrollment survives a restart and works when several processes share the database; the guarantees of ACC-A3 (single use, five minutes, one session, hash only) are unchanged | [Recommendation] pending owner |

Superseded and closed entries (the rows above are unchanged):

- **ACC-A3**, "stored in memory", is superseded by ACC-A8; the rest of ACC-A3 stays in force.
- Section B row closed: "Step-up tokens across restarts or several server processes" (ACC-A8).

### B. Open questions after the account settings

| Question | Status | Fallback in force |
|---|---|---|
| Listing and ending sessions one by one | Not implemented | "Sign out other sessions" ends all but the caller's; a new `SESSION_SECRET` ends every session |
| Step-up tokens across restarts or several server processes | Closed by ACC-A8: stored in the database | None needed |

## Fine-grained token amendments (after 1.1.0)

Added after the 1.1.0 tag (2026-12-08). A second GitHub fine-grained token of one account (for example one created for
an organization) re-authorized the account's first fine-grained connection, so the personal connection seemed to
disappear. Nothing above this heading was rewritten. Like the earlier amendments, each entry is a
**[Recommendation] pending owner** until the owner confirms it.

### A. Decisions

| # | Report said | Decision | Why | Status |
|---|---|---|---|---|
| FG-A1 | P8-A31 section C ("Several GitHub fine-grained tokens of one account, one per owner": not supported); §5.1 "Several accounts"; §8.2 connection key | The fine-grained method lists the extra field `resourceOwner` (provider-sdk `extraFields` gains `'resourceOwner'`; `AuthValidation` gains optional `resourceOwner` and `legacyCredentialScopeKey`). The token form asks for it (label "Resource owner"). `validate` trims it and checks its syntax. If it is not the viewer (case-insensitive), it sends one `GET /users/{username}`, a new read-only allow-list route: `404` → `422 unknown_resource_owner`, `200` → the canonical login. It returns the credential scope key `fg:<login>:<owner, lower case>` and the legacy key `fg:<login>`. A token's real owner cannot be read from the API, so the typed owner is a label checked to be the viewer or an existing organization (another user, or a 403/404 lookup, is `unknown_resource_owner`), not proof. At sync time (no owner in hand) the provider still answers `fg:<login>`. Migration `0010_fg_resource_owner.sql` adds nullable `provider_connection.resource_owner`, and `ConnectionView` adds `resourceOwner`. The connection key is unchanged, so there is no backfill. Old rows keep `fg:<login>` until upgraded | One account can now hold one fine-grained connection per resource owner. The owner field keeps the server provider-agnostic: the server never parses provider keys (R12) | [Recommendation] pending owner |
| FG-A2 | P4 connect semantics (a token for an already connected account silently re-authorizes it) | Pasted-token connect asks before it replaces a live credential. If a connection with the same natural key exists, the answer is `409 would_replace` with `{ connectionId, label, login, resourceOwner }`, unless the connection is `needs_reauth` or `disabled` (a repair) or the body has `confirm: "replace"`. If only a legacy `fg:<login>` row of the account exists, the answer is `409 legacy_owner_choice`. `confirm: "replace"` re-keys that row onto the new key in one transaction (`reconnect(…, fromCredentialScopeKey)`), keeping its id and synced data. `confirm: "add"` creates a new connection. The checks run before any write, so a refused or unanswered connect leaves the old credential intact. Error bodies may carry string details beside `error` (`ConnectionError.details`). The web form shows the question inline and resubmits with `confirm`. It holds the submitted body only while the question is on screen. Device and web OAuth flows cannot resubmit, so they still re-authorize silently | A silent replacement was the reported failure. The same prompt now covers every token method (a Bitbucket or GitLab token renewal of a live connection asks once) | [Recommendation] pending owner |
| FG-A3 | §10 coverage report | A repository is not reported as unreachable for a connection when another connection of the same account (provider, instance root and external account id) reaches it (`buildCoverage`, `packages/sync/src/view.ts`). The web app names connections that share a login "<Provider> · <login> (<owner>)", and the card shows a "Resource owner" row | With a personal token and an organization token side by side, each would otherwise list the other's repositories as unreachable | [Recommendation] pending owner |

Superseded and closed entries (the rows above are unchanged):

- P8-A31 section C row "Several GitHub fine-grained tokens of one account, one per owner" is closed by FG-A1 and FG-A2.
- The P8 note that the §5.1 "several fine-grained PATs for one account (one per owner)" case is "corrected by
  P8-A31" is superseded: that case is supported again, with one connection per resource owner.

### B. Open questions after the fine-grained token amendments

| Question | Status | Fallback in force |
|---|---|---|
| Does `GET /users/{username}` answer for an organization login when the token's organization blocks fine-grained tokens? | Partly verified: GitHub lists `GET /users/{username}` under "Endpoints available for fine-grained personal access tokens" **[Verified]**. The answer under an organization block was not tested | A `404` blocks the connect with `unknown_resource_owner`. Any other refusal fails the connect check, and the user can retry |
| Asking before replacement in device and web OAuth flows | Not implemented | They re-authorize the account's connection silently, as before |
