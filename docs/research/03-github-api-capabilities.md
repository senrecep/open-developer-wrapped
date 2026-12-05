# 03 — GitHub API capability analysis (github.com; GHES / ghe.com notes)

- Phase: 0 (research only, no implementation)
- Researched on: 2026-12-05
- Scope: github.com REST (`X-GitHub-Api-Version: 2026-03-10`) and GraphQL v4, plus a short note on GHES and ghe.com as a future base-URL concern.
- Primary sources:
  - docs.github.com pages, read through the docs markdown API.
  - The official OpenAPI description ([github/rest-api-description][openapi]).
  - The public GraphQL schema ([schema.docs.graphql][gqlschema]).
  - GraphQL facts below are cited to the schema file, because the HTML reference pages returned only index stubs during research.

**Evidence tags**

| Tag | Meaning |
|---|---|
| **[Verified]** | Stated in the linked official source, which was read during this research. |
| **[Inferred]** | Follows from verified facts, or from the absence of something in an enumerated list, but no doc sentence states it directly. |
| **[Unverified/Assumption]** | From community sources, or not found in the official docs. Must be validated with a spike before it is relied on. |

> **Correction to the task premise:** the Events API is **not** a 90-day source. It returns at most 300 events, and only from the past **30 days** ([rest-events]). **[Verified]**

> **REST versioning:** the current REST version is `2026-03-10`. Requests without `X-GitHub-Api-Version` default to `2022-11-28`. An older version stays supported for at least 24 months after a newer one ships ([api-versions]). **[Verified]**
>
> Breaking changes in `2026-03-10` that matter to us ([breaking]) **[Verified]**:
> - `merge_commit_sha` is removed from pull request responses.
> - The `rate` object is removed from `/rate_limit`; use `resources.core` instead.
> - The singular `assignee` field is removed.
> - Also removed or deprecated (added in fact-check): the `has_downloads` property on Repository responses, and support for the `beta` media type ([breaking]). Neither is needed by Wrapped, but a client must not send `application/vnd.github.beta+json`.
>
> The client should pin the version header explicitly.

---

## 1. Authentication options compared

| Aspect | GitHub App, user access token (user-to-server) | OAuth App | Fine-grained PAT | Classic PAT |
|---|---|---|---|---|
| Who registers | Self-hoster registers their own app; no maintainer credentials | Self-hoster registers their own app | End user creates it in settings | End user creates it in settings |
| Permission model | Fine-grained permissions. Effective access is the **intersection** of the app's permissions, the user's access, and the accounts where the app is installed ([app-on-behalf]). **[Verified]** | Coarse scopes ([oauth-scopes]). **[Verified]** | Same fine-grained permissions as GitHub Apps, per repo selection ([fg-perms]). **[Verified]** | Coarse scopes ([oauth-scopes]). **[Verified]** |
| Read-only private repos possible? | Yes (Contents: read and others) | **No.** `repo` is full read and write **[Verified]**; no read-only private scope is listed **[Inferred]** (§4b) | Yes | **No** (same scopes as OAuth) **[Inferred]** |
| Multi-org in one credential | Yes, if the app is installed in each org ([app-on-behalf]). **[Verified]** | Yes, subject to each org's OAuth app access restrictions ([oauth-restrictions]). **[Verified]** | **No.** "Each token is limited to access resources owned by a single user or organization" ([pat-manage]). **[Verified]** | Yes |
| Token lifetime | Access token 8 h (`expires_in` = 28800). Refresh token (`ghr_…`) 6 months (15897600 s) ([app-user-token], [app-refresh]). **[Verified]** | Non-expiring unless expiring tokens are enabled or `offline_access` is requested ([oauth-authorize]). **[Verified]** | 1–366 days or `none`; default 30 days ([pat-manage]). **[Verified]** | Optional expiry |
| Org gate | The app must be **installed** on the org: by an owner, or by request from a member ([app-install-3p], [app-request-org]). **[Verified]** | OAuth app access restrictions are **on by default for new orgs**; an unapproved app cannot reach private org resources ([oauth-restrictions]). **[Verified]** | "Require administrator approval" is the **default** org policy. Owners' tokens are exempt ([pat-policy]). **[Verified]** | No approval flow. An org can block classic PATs by policy ([pat-policy]). **[Verified]** |
| SAML SSO | The user may need an active SSO session for the org before authorizing or installing ([saml-apps]). **[Verified]** | The user must authorize while holding an SSO session ([saml-apps]). **[Inferred]** | No separate step: "Fine-grained personal access tokens are authorized during token creation, before access to the organization is granted" ([pat-sso]). Org approval policy still applies (§3). **[Verified]** (corrected in fact-check) | Must be explicitly authorized with "Configure SSO" after creation ([pat-sso]). **[Verified]** |
| Outside-collaborator repos | Requires installation on the owning org | Works with `repo` | **Not supported.** "Outside collaborators can only use personal access tokens (classic)…" ([pat-manage]). **[Verified]** | Works |
| Auto-revocation | Expiry and refresh rotation | Revoked automatically after 1 year unused ([token-revoke]). **[Verified]** | Revoked automatically after 1 year unused ([token-revoke]). **[Verified]** | Same |
| Count limits | n/a | 10 tokens per user/app/scope combination, and 10 created per hour ([oauth-authorize]). **[Verified]** | 50 fine-grained tokens per user ([pat-manage]). **[Verified]** | n/a |
| REST / GraphQL budget | 5,000 req/h REST and 5,000 points/h GraphQL, shared per user ([rest-rl], [gql-rl]). **[Verified]** | Same | Same | Same |

### Platform-wide dates

- **2027-01-05:** newly registered GitHub Apps and OAuth apps on github.com will **only** support expiring user tokens ([app-user-token]). **[Verified]**
- **2027-02-01:** github.com will reject authorization requests whose redirect URL contains a fragment ([oauth-authorize]). **[Verified]**

### Self-hosting implications

1. A **private** GitHub App "can only be installed on the account that owns the app" ([app-public-private]). **[Verified]**
2. A self-hoster who wants org repos must do one of two things: register the app **under that org**, or make the app **public** so that org owners can install it. **[Inferred]**
3. The intersection model means the app itself never sees more than the user can. Even so, org owners decide whether it is installed at all. **[Verified]** ([app-on-behalf])

---

## 2. OAuth flow support (web, PKCE, device)

| Feature | GitHub App | OAuth App | Source |
|---|---|---|---|
| Web flow (`/login/oauth/authorize` → `/login/oauth/access_token`) | Yes | Yes | [app-user-token], [oauth-authorize] **[Verified]** |
| PKCE | `code_challenge` with `code_challenge_method` = `S256`; "the `plain` code challenge method is not supported" | PKCE parameters are documented on the authorize page | [app-user-token], [oauth-authorize] **[Verified]** |
| Client secret with PKCE | **Still required** in the web flow: in the code-for-token exchange `client_secret` is simply "**Required.**" ([app-user-token]). The quote "Required unless the user access token was generated using the device flow" belongs to the **refresh** request ([app-refresh]); so a device-flow token can be refreshed without a secret, a web-flow token cannot. PKCE is extra protection, not a public-client mode. (corrected in fact-check) | Same model | [app-user-token], [app-refresh] **[Verified]** |
| Device flow | Supported. Must be enabled in app settings. Codes expire in 900 s by default. Respect `interval`; a `slow_down` error adds 5 s to it. | Supported | [app-user-token], [oauth-authorize] **[Verified]** |
| Loopback redirect (native or CLI) | `http://127.0.0.1:<port>/path` with a port chosen at runtime. The docs recommend `127.0.0.1` or `::1` over `localhost`. | Same | [oauth-authorize] **[Verified]** |
| Refresh | `grant_type=refresh_token`. Every refresh returns a new pair; the old refresh token stops working. | Only when expiring tokens are enabled | [app-refresh] **[Verified]** |
| OAuth scopes in the request | A GitHub App uses its registered permissions, not scopes. The one exception: `scope=offline_access` is accepted and forces an expiring token plus refresh token even if expiration is otherwise opted out. (corrected in fact-check) | `scope=` list (§4) | [app-user-token], [app-refresh], [oauth-scopes] **[Verified]** |

**Design consequences** **[Inferred]**

- The self-hosted server keeps the `client_secret` server-side. The web flow fits a server deployment.
- The device flow fits a CLI or desktop collector, because it needs no `client_secret`.
- Refresh tokens are single-use. Concurrent refreshes from two workers will lose one token pair, so refresh must be serialized per user.

---

## 3. Personal access tokens (fallback / power-user path)

| Item | Fine-grained PAT | Classic PAT | Source |
|---|---|---|---|
| Status | Generally available since 2025-03-18 | Legacy, still supported | [fgpat-ga] **[Verified]** |
| Resource owner | One user **or** one org per token | All accessible orgs | [pat-manage] **[Verified]** |
| Expiry | 1–366 days or none. Org default maximum lifetime policy is 366 days. | Optional. Orgs can set a maximum. | [pat-manage], [pat-policy] **[Verified]** |
| Org approval | Default policy "Require administrator approval". Until approved, only public resources are reachable. | No approval step | [pat-policy] **[Verified]** |
| Permission discovery | The `X-Accepted-GitHub-Permissions` response header names the permission an endpoint needs | n/a | [fg-perms] **[Verified]** |
| `/user/orgs` | Returns 200 with an **empty list** for fine-grained PATs, so it is useless for org discovery | Needs `read:org` or `user` | [rest-orgs] **[Verified]** |

**Product stance** **[Inferred]**

- Accept a fine-grained PAT as the "no app registration" path for single-owner users.
- Accept a classic PAT only with an explicit warning that `repo` grants write access (§4).
- PATs share the same 5,000/h user budget (§13).

---

## 4. Minimal read-only permissions / scopes per auth type

### 4a. GitHub App and fine-grained PAT (same permission catalogue)

| Data need | Permission (read) | Endpoints covered (from [fg-perms]; the GitHub App equivalents are in [perm-apps]) | Tag |
|---|---|---|---|
| Repo list, repo metadata, languages, `/stats/*`, contributors, repo events | **Metadata** (repository) | `GET /user/repos`, `GET /repos/{o}/{r}`, `/languages`, `/stats/code_frequency`, `/stats/commit_activity`, `/stats/contributors`, `/stats/participation`, `/stats/punch_card`, `/contributors`, `/repos/{o}/{r}/events` | **[Verified]** |
| Commit list, single commit (stats and files), compare, branches | **Contents** (repository) | `GET /repos/{o}/{r}/commits`, `/commits/{ref}`, `/compare/{basehead}`, `/branches`, `/git/commits/{sha}` | **[Verified]** |
| PRs, PR commits and files, reviews, review comments, commit→PR | **Pull requests** (repository) | `GET /pulls`, `/pulls/{n}` (marked in the table as having additional permission rules: per the page intro this means either several permissions are required or any one of a set suffices; it also appears under Contents) (corrected in fact-check), `/pulls/{n}/commits`, `/pulls/{n}/files`, `/pulls/{n}/reviews`, `/pulls/{n}/comments`, `/pulls/comments`, `/commits/{sha}/pulls` | **[Verified]** |
| Verified emails, for author matching | **Email addresses** (user) | `GET /user/emails` | **[Verified]** |
| Private events of the authenticated user | **Events** (user) | `GET /users/{username}/events`: "use the fine-grained token with … 'Events' user permissions (read) to view private events" ([rest-events]) | **[Verified]** on the events page, but **sources conflict**: neither [fg-perms] nor [perm-apps] lists a *user* "Events" permission (only an *organization* "Events" one). Non-critical, since the Events API is not used for history. |

**Privacy caveat** **[Inferred]**

- No "commits only" permission appears in the enumerated catalogue ([fg-perms]).
- **Contents: read** is the permission behind `/commits`, and it also unlocks the repository contents endpoints. A token able to list commits can technically read source code.
- The product must therefore guarantee in code, and state in the privacy docs, that it never calls contents or blob endpoints. This matches the BRIEF's rule against collecting source code.

Two more notes:

- **Metadata is mandatory?** Some sources say Metadata: read is always granted to apps. No such sentence was found in the docs read. **[Unverified/Assumption]**
- `GET /user/installations` and `GET /user/installations/{id}/repositories` are listed as available to user access tokens ([app-uat-endpoints], [rest-installations]). **[Verified]**
- The GitHub App permissions page lists `GET /user/installations/{installation_id}/repositories` under **Metadata: read**, for user access tokens ([perm-apps]). **[Verified]**
- `GET /user/installations` is not a row on that page, so its required permission was not found in the docs.

### 4b. OAuth App and classic PAT scopes ([oauth-scopes])

| Need | Minimal scope | Note | Tag |
|---|---|---|---|
| Public repos and public data only | *(no scope)* | "Grants read-only access to public information" | **[Verified]** |
| Private repos (any data) | `repo` | "Grants **full access** to public and private repositories including read and write access to code…" It also covers org projects, invitations, team membership and webhooks. | **[Verified]** |
| Public repos, write | `public_repo` | Still read and write | **[Verified]** |
| Org membership list | `read:org` | Needed for `/user/orgs` | **[Verified]** |
| Profile and emails | `read:user`, `user:email` | — | **[Verified]** |

**There is no read-only private-repository scope.** None appears in the enumerated scope list at [oauth-scopes]. Any OAuth App or classic PAT that reads private commits therefore holds **write** access to code. **[Inferred]**, because the conclusion comes from the list itself; the `repo` description explicitly says "read and write". This is the strongest argument for the GitHub App (or fine-grained PAT) path.

---

## 5. Repository discovery

| Method | Endpoint | Key behaviour | Tag |
|---|---|---|---|
| All repos the user can access | `GET /user/repos` | `visibility` = all/public/private. `affiliation` = owner, collaborator, organization_member (default is all three). `type` cannot be combined with `visibility` or `affiliation` (422). `sort` = created/updated/pushed/full_name. `since`/`before`. `per_page` ≤ 100. | [rest-repos], [openapi] **[Verified]** |
| GitHub App user token | `GET /user/installations` → `GET /user/installations/{installation_id}/repositories` | Returns only repos the user can access **in installations of this app** | [rest-installations], [app-uat-endpoints] **[Verified]** |
| GraphQL | `viewer.repositories(affiliations, ownerAffiliations = [OWNER, COLLABORATOR], privacy, visibility, isFork, isArchived, orderBy, first ≤ 100)` | `ownerAffiliations` **defaults to [OWNER, COLLABORATOR]**, so pass `ORGANIZATION_MEMBER` explicitly for org repos. `privacy` and `visibility` cannot be combined in one call ([gqlschema]) (added in fact-check). Can nest `languages` and `defaultBranchRef`. | [gqlschema] **[Verified]** |
| Repos contributed to | `viewer.repositoriesContributedTo(...)` and `contributionsCollection.commitContributionsByRepository(maxRepositories: Int = 25)` | `repositoriesContributedTo` is documented as repos the user "**recently** contributed to", so it is not a complete historical list (added in fact-check). The `maxRepositories` upper bound was **not found in docs** | [gqlschema] **[Verified]** / bound **[Unverified/Assumption]** |
| Org list | `GET /user/orgs` | Fine-grained PAT returns an empty list (§3) | [rest-orgs] **[Verified]** |

**Gap** **[Inferred]**

- Repos the user contributed to *without* current access are invisible to every repo-listing call: for example, a leaving employee's org repos, or deleted forks.
- Only `contributionsCollection` still counts them, and its private-count visibility depends on profile settings (§11).

---

## 6. Private repository access

| Auth type | Private user repos | Private org repos | Blocking conditions | Tag |
|---|---|---|---|---|
| GitHub App user token | If the app is installed on the user account with those repos selected | If the app is installed on the org and the user has access | Org owner must install; SSO session; a private app cannot be installed outside its owner | [app-on-behalf], [app-public-private], [saml-apps] **[Verified]** |
| OAuth App | `repo` scope (read and write) | `repo` scope, plus org approval when OAuth access restrictions are on (default for new orgs) | Org restriction policy; SSO | [oauth-scopes], [oauth-restrictions] **[Verified]** |
| Fine-grained PAT | Contents/Metadata/PR read on the selected repos | Only if the token's resource owner **is** that org, and it is approved | One owner per token; approval; org may ban PATs; no outside-collaborator repos | [pat-manage], [pat-policy] **[Verified]** |
| Classic PAT | `repo` | `repo` plus SSO authorization | Org may ban classic PATs | [pat-policy], [pat-sso] **[Verified]** |

Revocation: when a user revokes a GitHub App authorization, the app receives the `github_app_authorization` webhook ([app-user-token]). **[Verified]** The collector must treat a 401 as "re-authorization needed" and must not retry it. **[Inferred]**

---

## 7. Commit history

### 7a. REST

| Endpoint | What it gives | Limits / caveats | Tag |
|---|---|---|---|
| `GET /repos/{o}/{r}/commits` | List of commits. Params: `sha` (branch or SHA; default branch if omitted), `path`, `author` (GitHub login **or email**), `committer`, `since`, `until`, `per_page` ≤ 100, `page` | `since` is described only as "Only show results that were last updated after the given time". Timestamps must fall between 1970-01-01 and 2099-12-31 (REST). The GraphQL `history(since, until)` doc gives a different bound, 1970-01-01 to **2099-12-13**, outside which "unexpected results may be returned" ([gqlschema]) (added in fact-check). List items carry **no** `stats`/`files`. | [rest-commits], [openapi] **[Verified]** |
| `GET /repos/{o}/{r}/commits/{ref}` | One commit with `stats{additions, deletions, total}` and `files[]` | Over 300 files → paginated, up to 3000 files in total. **One request per commit** is needed to get line stats. | [rest-commits] **[Verified]** |
| `GET /repos/{o}/{r}/compare/{basehead}` | Commits between two refs | Without paging, returns up to 250 commits | [rest-commits] **[Verified]** |
| Signature verification | The `commit.verification` object has `verified`, `reason`, `signature`, `payload`, `verified_at` | `reason` values: expired_key, not_signing_key, gpgverify_error, gpgverify_unavailable, unsigned, unknown_signature_type, no_user, unverified_email, bad_email, unknown_key, malformed_signature, invalid, valid | [rest-commits] **[Verified]** |
| Merge detection | `parents[]` length > 1 | Computed by the client | [rest-commits] **[Verified]** / derivation **[Inferred]** |

**Date semantics** **[Inferred]**

- Whether `since`/`until` filter by committer date or author date is **not stated** in the docs. Git semantics suggest committer date.
- Treat this as an open question. To be safe, filter client-side on `commit.author.date`, which is what the profile graph uses ([contrib-ref]).

### 7b. GraphQL (preferred)

`Repository.defaultBranchRef.target ... on Commit { history(author: CommitAuthor, since, until, path, first ≤ 100, after) }` ([gqlschema]) **[Verified]**

- `CommitAuthor { id, emails }`. The `id` filter returns "only commits authored by this user"; `id` takes precedence over `emails`. **[Verified]**
- Per-commit fields **[Verified]**:
  - `oid`, `authoredDate`, `committedDate`
  - `additions`, `deletions`, `changedFilesIfAvailable`. Use this one, not `changedFiles`: `changedFiles` "will cause your request to return an error if GitHub is unable to calculate the number of changed files".
  - `authors` (co-authors), `parents`, `committedViaWeb`, `associatedPullRequests`
  - `signature { isValid, state, signer, wasSignedByGitHub, verifiedAt }`
- **Line stats arrive inside the list page.** This removes the REST N+1 problem. **[Verified]** (fields exist) / the performance impact is **[Inferred]**
- `history` walks the history of **one ref**. Covering all branches needs three steps: enumerate `refs(refPrefix: "refs/heads/")`, walk each branch, then dedupe by `oid`. **[Inferred]**

---

## 8. Pull requests

| Method | Details | Tag |
|---|---|---|
| `GET /repos/{o}/{r}/pulls` | Params: `state` (open/closed/all), `head`, `base`, `sort` (created/updated/popularity/long-running), `direction`, `per_page` ≤ 100. **No author or date filter** appears in the parameter list. List items (pull-request-simple) **lack** `additions`, `deletions`, `changed_files`, `commits`. | [rest-pulls], [openapi] **[Verified]** / "no filter" **[Inferred]** from the enumerated list |
| `GET /repos/{o}/{r}/pulls/{n}` | Full object: `additions`, `deletions`, `changed_files`, `commits`, `merged_at`, `draft`, `stack`. API 2026-03-10 removed `merge_commit_sha`. | [rest-pulls], [breaking] **[Verified]** |
| `GET /pulls/{n}/commits` | At most 250 commits. For more, use the list-commits endpoint. | [rest-pulls] **[Verified]** |
| `GET /pulls/{n}/files` | At most 3000 files | [rest-pulls] **[Verified]** |
| `GET /repos/{o}/{r}/commits/{sha}/pulls` | Maps a commit to its PRs | [rest-commits], [fg-perms] **[Verified]** |
| GraphQL, user-centric | `User.pullRequests(states, orderBy: IssueOrder{field: CREATED_AT\|UPDATED_AT\|COMMENTS}, baseRefName, headRefName, labels, first ≤ 100)`. The schema describes it only as "A list of pull requests associated with this user". It is assumed to mean PRs the user authored across repos, so filter client-side on `author.login`. | [gqlschema] **[Verified]** (signature and description) / "authored" semantics **[Inferred]** |
| GraphQL, PR fields | `additions`, `deletions`, `changedFiles`, `commits`, `createdAt`, `mergedAt`, `closedAt`, `merged`, `isDraft`, `state` (OPEN/CLOSED/MERGED), `reviewDecision`, `latestReviews`, `mergedBy`, `stack` | [gqlschema] **[Verified]** |
| GraphQL, contributions | `contributionsCollection.pullRequestContributions` (paginated, bounded by `from`/`to`) | [gqlschema] **[Verified]** |
| Search | `GET /search/issues?q=is:pr author:USER created:YYYY-MM-DD..YYYY-MM-DD` | Capped at 1,000 results per query (§12). [rest-search] **[Verified]** |

**Why use the user-centric path** **[Inferred]**

- On busy org repos, scanning `/pulls?state=all` per repo is unbounded work, because there is no author filter.
- `User.pullRequests` sorted by `CREATED_AT DESC` can stop paging at the first PR older than the year start.
- With a GitHub App token, it can still only see repos where the app is installed (§1).

---

## 9. Reviews and review comments

| Method | Details | Tag |
|---|---|---|
| `GET /pulls/{n}/reviews` | Chronological. Fields include `state`, `submitted_at`, `user`, `commit_id` | [rest-reviews] **[Verified]** |
| `GET /pulls/{n}/comments`, `GET /repos/{o}/{r}/pulls/comments` | Line-level review comments, per PR or per repo | [rest-pr-comments] **[Verified]** |
| GraphQL `PullRequest.reviews(author: String, states: [PullRequestReviewState])` | States: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING | [gqlschema] **[Verified]** |
| GraphQL `contributionsCollection.pullRequestReviewContributions` | "Returns the most recently submitted review for each PR reviewed by the user", so it is **not** every review event | [gqlschema] **[Verified]** |
| `totalPullRequestReviewContributions` | Count for the window | [gqlschema] **[Verified]** |

**Coverage gap** **[Inferred]**

- To get *every* review a user gave (for example, three rounds on one PR), list `PullRequest.reviews(author: login)` on each PR found through `pullRequestReviewContributions`.
- The contributions list alone gives one review per PR.

---

## 10. Languages

| Method | Details | Tag |
|---|---|---|
| `GET /repos/{o}/{r}/languages` | Bytes per language | [rest-repos] **[Verified]** |
| GraphQL `Repository.languages(first, orderBy)` | `LanguageConnection { totalSize, edges { size, node { name, color } } }`. Can be nested in the repo listing, so no extra calls. | [gqlschema] **[Verified]** |
| Computation | Computed by Linguist, refreshed after a push to the default branch | [languages] **[Verified]** |

**Unavailable natively: languages *per commit or per user*** **[Inferred]**

- The API gives repo-level bytes only.
- A "languages you wrote this year" stat must be calculated. One option weights repo bytes by the user's commit or line share. The other classifies file extensions from per-commit `files[]`, which costs one REST call per commit.
- File paths are not source code, but they are still sensitive metadata. Product decision.

---

## 11. Contribution calendar and the Events API

### 11a. `User.contributionsCollection(from, to, organizationID)` ([gqlschema])

| Field / rule | Detail | Tag |
|---|---|---|
| Window | `from` defaults to a year ago. `to` defaults to "the current time or one year from the provided from argument". | [gqlschema] **[Verified]** |
| Maximum span of 1 year | Widely reported; requests longer than 1 year error | Community sources only ([community-1y]). **[Unverified/Assumption]** |
| `contributionCalendar` | `totalContributions`; `weeks { contributionDays { date, contributionCount, contributionLevel, weekday } }` | [gqlschema] **[Verified]** |
| `contributionYears` | All years with contributions, used to drive per-year queries | [gqlschema] **[Verified]** |
| Totals | `totalCommitContributions`, `totalPullRequestContributions`, `totalPullRequestReviewContributions`, `totalRepositoriesWithContributedCommits`, … | [gqlschema] **[Verified]** |
| `restrictedContributionsCount` | "contributions … that the viewer cannot access. Only non-zero when the user has chosen to share their private contribution counts" | [gqlschema] **[Verified]** |
| `commitContributionsByRepository(maxRepositories: Int = 25)` | Per-repo, per-day `commitCount`. Upper bound for `maxRepositories`: **not found in docs**. | [gqlschema] **[Verified]** / bound **[Unverified/Assumption]** |

**What counts toward the graph** ([contrib-ref], [contrib-missing]) **[Verified]**

- The commit's email must be linked to the account, or be the GitHub `noreply` address.
- The commit must be in a standalone repo (not a fork), on the **default** or `gh-pages` branch.
- The user must be a collaborator or org member, have forked the repo, or have opened an issue or PR there.
- Display may lag by **up to 24 h**.
- Removing an email removes its historical contributions. Generic emails (for example `jane@computer.local`) can never be linked.
- The profile places commits by **author date** in the commit's own time zone. Repository views use the commit date.
- GHES contributions shared to github.com cover only the past 90 days.
- GitHub "limits the number of these items [issues, PRs, discussions] when displaying the contribution graph", so the calendar may undercount heavy users ([contrib-ref]). **[Verified]** (added in fact-check)
- On a rebase, both the original author and the person who rebased receive contribution credit ([contrib-ref]). **[Verified]** (added in fact-check)

**Implication** **[Inferred]**

- The calendar differs from repo commit history. The calendar excludes non-default branches, forks and unlinked emails.
- Repo history includes them and excludes repos the user has lost access to.
- The BRIEF's requirement to keep the two separate is confirmed. Show both, labelled.

### 11b. Events API

| Item | Detail | Tag |
|---|---|---|
| `GET /users/{username}/events` | Private events are visible when authenticated as that user. A fine-grained token needs the "Events" user permission. | [rest-events] **[Verified]** |
| Window | **Up to 300 events, past 30 days only** | [rest-events] **[Verified]** |
| Latency | "anywhere from 30s to 6h" | [rest-events] **[Verified]** |
| Polling | ETag → a 304 does not count against the limit. `X-Poll-Interval` (for example 60) | [rest-events] **[Verified]** |

**Verdict** **[Inferred]**

- The Events API is useless for a year in review.
- It is usable only as an incremental "what changed since the last sync" hint.

---

## 12. Pagination

| API | Mechanism | Limits | Tag |
|---|---|---|---|
| REST | `link` header with `rel="next\|prev\|first\|last"`. Depending on the endpoint, pages use `page`, `before`/`after` or `since`. | `per_page` max 100, default 30 for **most** endpoints (some differ); a larger value is silently clamped to the maximum (corrected in fact-check) | [rest-pagination] **[Verified]** |
| GraphQL | Cursor connections. `first` or `last` is **required** on every connection, from 1 to 100. Use `pageInfo { endCursor, hasNextPage }`. | At most 500,000 nodes per call | [gql-pagination], [gql-rl] **[Verified]** |
| Search (REST) | Normal REST pagination | **1,000 results maximum** per search. The search covers up to 4,000 matching repos. Queries over 256 characters, or with more than five `AND`/`OR`/`NOT` operators, are rejected. `incomplete_results` on timeout. **Separate search rate limit:** 30 req/min authenticated (code search 10/min), 10 req/min unauthenticated (added in fact-check). | [rest-search] **[Verified]** |
| Commit search specifics | Default branch only. Qualifiers include `author:`, `author-email:`, `committer-email:`, `author-date:`, `committer-date:`, `user:`, `org:`, `is:public`, `is:private`, `merge:` | [search-commits] **[Verified]** |

---

## 13. Rate limits (github.com)

### Primary limits

| Budget | Limit | Tag |
|---|---|---|
| REST, unauthenticated | 60 req/h | [rest-rl] **[Verified]** |
| REST, user (PAT, OAuth token, GitHub App user token: **shared**) | 5,000 req/h. A GitHub App owned by a GitHub Enterprise Cloud org gets 15,000 req/h. | [rest-rl] **[Verified]** |
| REST, installation token | 5,000/h, plus 50/h per repo above 20 and per user above 20, capped at 12,500. 15,000 on Enterprise Cloud. | [rest-rl] **[Verified]** |
| GraphQL, user | 5,000 **points**/h per user. 10,000 for apps owned by Enterprise Cloud orgs. | [gql-rl] **[Verified]** |
| REST vs GraphQL | **Separate** primary budgets: "The REST API also has a separate primary rate limit" | [gql-rl] **[Verified]** |
| GraphQL point cost | Add up the connection requests, assuming each `first`/`last` is fully used. Divide by 100 and round. The minimum is 1. Inspect with `rateLimit { cost, remaining, resetAt, nodeCount }`. | [gql-rl] **[Verified]** |
| Headers | `x-ratelimit-limit`, `-remaining`, `-used`, `-reset`, `-resource`. `GET /rate_limit` does not count against the primary limit. | [rest-rl], [rest-ratelimit-ep] **[Verified]** |

### Secondary limits ([rest-rl], [gql-rl]) **[Verified]**

Only the concurrency limit is documented as shared between REST and GraphQL. The others are stated per API.

| Limit | Value |
|---|---|
| Concurrent requests | ≤ 100, **shared** REST and GraphQL |
| Points per minute per endpoint | REST 900. GraphQL 2,000. A GET or a GraphQL query costs 1 point; a mutation or REST write costs 5. Some REST endpoints have undisclosed costs. |
| CPU time | ≤ 90 s of CPU per 60 s of real time, of which ≤ 60 s may be GraphQL |
| OAuth token requests | ≤ 2,000 per hour |
| Response | **REST:** 403 or 429. **GraphQL:** a primary-limit hit returns **200** with an error and `x-ratelimit-remaining: 0`; a secondary-limit hit returns **200 or 403** ([gql-rl]). Clients must therefore inspect the GraphQL `errors` array, not only the status. Honour `retry-after`; otherwise wait ≥ 60 s, then back off exponentially. (corrected in fact-check) |
| GraphQL timeout | 10 s; the response status is **502 or 504** ([gql-rl]). A timeout **deducts additional points** for the next hour. Resource-heavy queries return partial data plus an error. |

---

## 14. Restrictions and gotchas

| Restriction | Effect on Wrapped | Source / tag |
|---|---|---|
| `/stats/*` endpoints return **202** while computing (a background job fires; retry later) | Non-deterministic latency, so poll with backoff | [rest-stats] **[Verified]** |
| `/stats/*` exclude **merge commits**. Contributor stats also exclude **empty** commits. | Numbers differ from a raw history count | [rest-stats] **[Verified]** |
| `/stats/contributors` returns **0 additions and deletions** for repos with ≥ 10,000 commits. `/stats/code_frequency` returns **422** for them. | Large monorepos need per-commit data | [rest-stats] **[Verified]** |
| Commit search covers the default branch only and caps at 1,000 results | Not a primary source | [search-commits], [rest-search] **[Verified]** |
| PR commit list ≤ 250. PR files ≤ 3000. Commit files ≤ 3000. | Truncation on huge PRs or commits | [rest-pulls], [rest-commits] **[Verified]** |
| `changedFiles` (GraphQL) may error. Use `changedFilesIfAvailable`. | Null handling | [gqlschema] **[Verified]** |
| Fine-grained PAT: single owner, no outside-collaborator repos, org approval | Multi-org users need several tokens, or the App | [pat-manage], [pat-policy] **[Verified]** |
| OAuth / classic: no read-only private scope | Over-privileged | [oauth-scopes]: `repo` read and write **[Verified]**; absence of a read-only scope **[Inferred]** |
| A private GitHub App "can only be installed on the account that owns the app. Only members of the organization that owns it can authorize it" | Org data needs a public app or an org-owned registration. Effect: a self-hoster's private app cannot be installed on, or authorized by members of, any other org **[Inferred]** (added in fact-check) | [app-public-private] **[Verified]** |
| Refresh tokens are single-use and rotate | Serialize refresh per user | [app-refresh] **[Verified]** |
| Languages are repo-level only. Linguist "only works for repositories with fewer than 100,000 files" | Per-user language mix must be calculated; huge monorepos may have no language data (added in fact-check) | [languages] **[Verified]** / **[Inferred]** |
| Search API has its own rate limit: 30 req/min authenticated (code search 10/min), 10/min unauthenticated | Any search-based discovery (e.g. `/search/issues` for PRs) must be throttled separately (added in fact-check) | [rest-search] **[Verified]** |
| `x-ratelimit-*` headers "are the authoritative source" and may differ from `GET /rate_limit`; values can vary by region between responses | Pace on headers, never on an exact remaining count (added in fact-check) | [rest-rl] **[Verified]** |
| [pat-manage] lists as a fine-grained PAT limitation: "contribute to repositories where the user is an outside or repository collaborator" | Likely that repos owned by other users where the user is only a collaborator cannot be read with a FG PAT either; spike needed (added in fact-check) | [pat-manage] **[Verified]** / effect **[Inferred]** |
| Contributions graph rules (default branch, linked email, no forks, 24 h lag) | The calendar is not the commit log | [contrib-ref] **[Verified]** |

---

## 15. Historical data availability

| Data | How far back | Tag |
|---|---|---|
| Git commit history (REST list / GraphQL `history`) | Full history of any accessible ref. Git timestamps must fall within 1970–2099. | [rest-commits], [gqlschema] **[Verified]** |
| PRs and reviews | All PRs ever (`state=all`). No documented retention limit. | [rest-pulls] **[Verified]** (no limit is stated; the retention claim is **[Inferred]**) |
| Contribution calendar | Any year in `contributionYears`. One query per year; the 1-year span cap is **[Unverified/Assumption]**. | [gqlschema] **[Verified]** |
| `/stats/commit_activity` | Last year only. `/stats/participation`: last 52 weeks. | [rest-stats] **[Verified]** |
| Events API | 30 days / 300 events | [rest-events] **[Verified]** |
| Lost access (left org, repo deleted or made private) | Repo-level data becomes unreachable. Only calendar counts may remain, and they appear as restricted counts only if the user shares private counts. | [gqlschema] **[Verified]** / overall **[Inferred]** |
| Rewritten history, removed emails | Profile counts become stale, or are removed | [contrib-missing] **[Verified]** |

**Product implication** **[Inferred]**

- Wrapped can be generated for any past year where access still exists.
- Persisting a snapshot at generation time is the only way to survive later loss of access.

---

## 16. Self-hosted GitHub Enterprise Server (GHES) and ghe.com (future base-URL concern)

| Item | GHES | ghe.com (GitHub Enterprise Cloud with data residency) | Tag |
|---|---|---|---|
| REST base URL | `http(s)://HOSTNAME/api/v3` | `https://api.SUBDOMAIN.ghe.com` | [ghes-start], [ghecom-about] **[Verified]** |
| GraphQL endpoint | `http(s)://HOSTNAME/api/graphql` | `https://api.SUBDOMAIN.ghe.com/graphql` | [ghes-graphql] **[Verified]** / ghe.com path **[Inferred]** from the REST host |
| OAuth host | `https://HOSTNAME/login/oauth/...` | `https://SUBDOMAIN.ghe.com/login/oauth/...` | **[Inferred]** |
| Rate limits | **Disabled by default**; the admin may configure them | Same model as github.com **[Inferred]** | [ghes-rl] **[Verified]** |
| Versions | Latest GA is **3.22**, released 2026-09-08, closing down 2027-09-08. **3.23 is only a release candidate**: candidate 2026-11-19, no release date listed yet. 3.19 closes down 2026-12-09. Schema and features drift per version. | n/a | [ghes-releases] **[Verified]** |
| Auth | GitHub Apps and OAuth apps are registered per instance. "`offline_access` scope [may] have no effect" on GHES. | Enterprise Managed Users only, so no public repositories. "You must authenticate all API requests to GHE.com". GitHub Marketplace is unavailable. | [oauth-authorize], [ghecom-about], [ghecom-features] **[Verified]** |

**Design requirement** **[Inferred]**

- The GitHub provider must take `apiBaseUrl`, `graphqlUrl` and `webBaseUrl` as configuration.
- No hard-coded `api.github.com`.
- Feature detection must not assume that the GraphQL schema fields of github.com exist on older GHES versions.

---

## Recommended GitHub collection strategy

### Auth recommendation (conditional)

1. **Primary: a GitHub App, using user access tokens.**
   - The self-hoster registers it: public, or owned by their org.
   - Permissions: Metadata, Contents, Pull requests and Email addresses, all read-only.
   - Web flow with PKCE for the server. Device flow for a CLI collector.
   - Why: it is the only option that gives read-only private-repo access across several orgs with one credential (§1, §4). **[Inferred]**
   - **Condition:** this recommendation holds only if a spike confirms that `contributionsCollection`, including private and restricted counts, returns the same data under a GitHub App user token as under a classic PAT (Open question 1).
   - **Fallback** if the spike fails: use the App for repo, commit and PR data, and accept a reduced calendar. Alternatively, offer an OAuth App with `read:user` only for the calendar, which needs no `repo` scope. Whether `read:user` is enough for private calendar counts is part of Open question 1.
2. **Secondary: a fine-grained PAT**, for single-owner users who do not want to register an app.
3. **Last resort: a classic PAT or an OAuth App with `repo`.** Show a clear "this token can write to your repos" warning (§4b).

### Per-data-type API choice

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

### Cost estimate: a user with 200 repos and 5,000 commits a year (all **[Inferred]**; arithmetic shown)

**Assumptions**

- 200 accessible repos, of which all 200 are scanned. This is the worst case; pruning by `pushedAt < year start` would reduce it.
- 5,000 authored commits on default branches.
- About 300 PRs authored and about 500 PRs reviewed. These numbers are illustrative.
- Default branch only.
- GraphQL point formula from [gql-rl]: the sum of connection requests ÷ 100, rounded, with a minimum of 1.
- The REST and GraphQL primary budgets are **separate**: 5,000 req/h and 5,000 points/h ([gql-rl]).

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

1. **The 10 s GraphQL timeout.** `history(first:100)` with `additions`, `deletions` and `changedFilesIfAvailable` on large repos, multiplied by aliasing, risks timeouts. Timeouts also deduct extra points ([gql-rl]). Start with `first: 50` and 1–5 repos per query, and shrink adaptively on timeout or partial-result errors.
2. **The secondary CPU limit:** ≤ 60 s of GraphQL CPU per 60 s of real time ([rest-rl]). Serialize heavy history queries; keep concurrency at 2–4, well below the cap of 100.
3. **The 2,000 points/min GraphQL secondary limit.** At 1 point per query this is not binding for ~800 queries spread over a few minutes ([gql-rl]).
4. **Shared user budget.** A user's other tools (CI scripts, `gh` CLI) draw from the same 5,000/h ([rest-rl]). Read `rateLimit` and `x-ratelimit-*`, and pause below a threshold.

---

## Capability table (github.com)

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

## Open questions (to resolve with a spike before implementation)

1. **(Blocks the auth decision.)** Does `contributionsCollection`, including `restrictedContributionsCount` and private-repo contributions, return full data under (a) a GitHub App user access token, (b) a fine-grained PAT, (c) an OAuth token with only `read:user`? Which permission or scope does it need? Not found in docs.
2. Is the maximum `from`→`to` span of `contributionsCollection` exactly 1 year? Only community sources say so ([community-1y]); the official schema states defaults only.
3. What is the upper bound for `maxRepositories` on `commitContributionsByRepository`? Not found in docs.
4. Do the REST `since`/`until` parameters on `GET /repos/{o}/{r}/commits` filter by committer date or author date? The docs say only "last updated". GraphQL `history(since, until)` has the same question.
5. What are the real GraphQL cost and timeout behaviour of `history(first:100)` with `additions`/`deletions` on large repos (10k+ commits, big diffs)? What is a safe batch size?
6. Does `history(author: {id})` match commits whose author email is a verified secondary email or the `noreply` address? Is that consistent with contributions counting?
7. ~~Are fine-grained PATs authorized for SAML SSO automatically at creation?~~ **Resolved in fact-check:** yes, "Fine-grained personal access tokens are authorized during token creation, before access to the organization is granted" ([pat-sso]). Classic PATs still need "Configure SSO".
8. Is Metadata: read always granted implicitly to GitHub Apps? Not found in the docs read.
9. Which permission, if any, does `GET /user/installations` require? It is not listed on [perm-apps]. The `/repositories` sub-endpoint needs Metadata: read. Also: is there a user-level "Events" permission? The events page names one, but neither permissions page lists it.
10. On GHES (≥ 3.20), are `changedFilesIfAvailable`, `Commit.signature.verifiedAt`, `PullRequest.stack` and the `2026-03-10` REST version present? A per-version schema diff is needed.
11. Do installation-scoped user tokens see contributions in orgs where the app is **not** installed, given that the calendar is a user-level object?
12. Do we want per-commit `files[]` (paths only) for a language-by-lines stat? This is a privacy decision, and it costs one REST call per commit.

---

## Sources

[openapi]: https://github.com/github/rest-api-description
[gqlschema]: https://docs.github.com/public/fpt/schema.docs.graphql
[api-versions]: https://docs.github.com/en/rest/about-the-rest-api/api-versions
[breaking]: https://docs.github.com/en/rest/about-the-rest-api/breaking-changes
[app-on-behalf]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user
[app-user-token]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
[app-refresh]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
[app-public-private]: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private
[app-install-3p]: https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party
[app-request-org]: https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner
[app-uat-endpoints]: https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-user-access-tokens
[fg-perms]: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
[perm-apps]: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
[oauth-scopes]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
[oauth-authorize]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
[oauth-restrictions]: https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions
[pat-manage]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
[pat-policy]: https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization
[pat-sso]: https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on
[saml-apps]: https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps
[token-revoke]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation
[fgpat-ga]: https://github.blog/changelog/2025-03-18-fine-grained-pats-are-now-generally-available/
[rest-orgs]: https://docs.github.com/en/rest/orgs/orgs
[rest-installations]: https://docs.github.com/en/rest/apps/installations
[rest-repos]: https://docs.github.com/en/rest/repos/repos
[rest-commits]: https://docs.github.com/en/rest/commits/commits
[rest-pulls]: https://docs.github.com/en/rest/pulls/pulls
[rest-reviews]: https://docs.github.com/en/rest/pulls/reviews
[rest-pr-comments]: https://docs.github.com/en/rest/pulls/comments
[rest-stats]: https://docs.github.com/en/rest/metrics/statistics
[rest-events]: https://docs.github.com/en/rest/activity/events
[rest-search]: https://docs.github.com/en/rest/search/search
[search-commits]: https://docs.github.com/en/search-github/searching-on-github/searching-commits
[rest-pagination]: https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
[gql-pagination]: https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api
[rest-rl]: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
[rest-ratelimit-ep]: https://docs.github.com/en/rest/rate-limit/rate-limit
[gql-rl]: https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
[languages]: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages
[contrib-ref]: https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference
[contrib-missing]: https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions
[community-1y]: https://github.community/t/how-can-i-get-all-public-repos-i-have-contributed-to/13932
[ghes-start]: https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api
[ghes-graphql]: https://docs.github.com/en/enterprise-server@latest/graphql/guides/forming-calls-with-graphql
[ghes-rl]: https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api
[ghes-releases]: https://docs.github.com/en/enterprise-server@latest/admin/all-releases
[ghecom-about]: https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/about-github-enterprise-cloud-with-data-residency
[ghecom-features]: https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/feature-overview-for-github-enterprise-cloud-with-data-residency

Visible list (the reference definitions above are hidden when rendered):

- `openapi`: https://github.com/github/rest-api-description
- `gqlschema`: https://docs.github.com/public/fpt/schema.docs.graphql
- `api-versions`: https://docs.github.com/en/rest/about-the-rest-api/api-versions
- `breaking`: https://docs.github.com/en/rest/about-the-rest-api/breaking-changes
- `app-on-behalf`: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user
- `app-user-token`: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
- `app-refresh`: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
- `app-public-private`: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private
- `app-install-3p`: https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party
- `app-request-org`: https://docs.github.com/en/apps/using-github-apps/requesting-a-github-app-from-your-organization-owner
- `app-uat-endpoints`: https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-user-access-tokens
- `fg-perms`: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- `perm-apps`: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
- `oauth-scopes`: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
- `oauth-authorize`: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- `oauth-restrictions`: https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/about-oauth-app-access-restrictions
- `pat-manage`: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
- `pat-policy`: https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization
- `pat-sso`: https://docs.github.com/en/enterprise-cloud@latest/authentication/authenticating-with-saml-single-sign-on/authorizing-a-personal-access-token-for-use-with-saml-single-sign-on
- `saml-apps`: https://docs.github.com/en/enterprise-cloud@latest/apps/using-github-apps/saml-and-github-apps
- `token-revoke`: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation
- `fgpat-ga`: https://github.blog/changelog/2025-03-18-fine-grained-pats-are-now-generally-available/
- `rest-orgs`: https://docs.github.com/en/rest/orgs/orgs
- `rest-installations`: https://docs.github.com/en/rest/apps/installations
- `rest-repos`: https://docs.github.com/en/rest/repos/repos
- `rest-commits`: https://docs.github.com/en/rest/commits/commits
- `rest-pulls`: https://docs.github.com/en/rest/pulls/pulls
- `rest-reviews`: https://docs.github.com/en/rest/pulls/reviews
- `rest-pr-comments`: https://docs.github.com/en/rest/pulls/comments
- `rest-stats`: https://docs.github.com/en/rest/metrics/statistics
- `rest-events`: https://docs.github.com/en/rest/activity/events
- `rest-search`: https://docs.github.com/en/rest/search/search
- `search-commits`: https://docs.github.com/en/search-github/searching-on-github/searching-commits
- `rest-pagination`: https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
- `gql-pagination`: https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api
- `rest-rl`: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- `rest-ratelimit-ep`: https://docs.github.com/en/rest/rate-limit/rate-limit
- `gql-rl`: https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
- `languages`: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-repository-languages
- `contrib-ref`: https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference
- `contrib-missing`: https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions
- `community-1y`: https://github.community/t/how-can-i-get-all-public-repos-i-have-contributed-to/13932
- `ghes-start`: https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api
- `ghes-graphql`: https://docs.github.com/en/enterprise-server@latest/graphql/guides/forming-calls-with-graphql
- `ghes-rl`: https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/rate-limits-for-the-rest-api
- `ghes-releases`: https://docs.github.com/en/enterprise-server@latest/admin/all-releases
- `ghecom-about`: https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/about-github-enterprise-cloud-with-data-residency
- `ghecom-features`: https://docs.github.com/en/enterprise-cloud@latest/admin/data-residency/feature-overview-for-github-enterprise-cloud-with-data-residency

---

## Fact-check log

Independent re-check of the most decision-relevant claims against the official sources, re-fetched 2026-12-05. Link keys resolve to the Sources section above. Results: confirmed / corrected / downgraded. **No [Verified] claim had to be downgraded**; one [Unverified/Assumption] claim (FG PAT SSO) was upgraded to [Verified]. New facts added during the check are marked "(added in fact-check)" in the body.

| # | Claim | Result | Source |
|---|---|---|---|
| 1 | Current REST version `2026-03-10`; default `2022-11-28`; ≥ 24 months support; unsupported version → 410 | confirmed | [api-versions] |
| 2 | `2026-03-10` removes `rate` from `/rate_limit`, `merge_commit_sha`, singular `assignee` | confirmed; added `has_downloads` removal and `beta` media type deprecation | [breaking] |
| 3 | App user token 8 h (28800 s); refresh token `ghr_` 6 months (15897600 s) | confirmed | [app-user-token], [app-refresh] |
| 4 | PKCE S256 only; `plain` not supported | confirmed | [app-user-token] |
| 5 | `client_secret` "Required unless … device flow" in the web-flow exchange | **corrected**: that text is from the refresh request; the code exchange says plainly "Required." Conclusion (secret needed) unchanged | [app-user-token], [app-refresh] |
| 6 | GitHub App ignores OAuth scopes | **corrected**: `scope=offline_access` is accepted and forces an expiring token | [app-refresh], [app-user-token] |
| 7 | Device flow: enable in settings, 900 s code lifetime, `slow_down` adds 5 s | confirmed | [app-user-token], [oauth-authorize] |
| 8 | Loopback: prefer `127.0.0.1`/`::1` over `localhost` | confirmed | [oauth-authorize] |
| 9 | OAuth tokens: 10 per user/app/scope, 10 created per hour | confirmed | [oauth-authorize] |
| 10 | Effective access = intersection of app permissions, user access, installations | confirmed | [app-on-behalf] |
| 11 | OAuth app access restrictions on by default for new orgs | confirmed | [oauth-restrictions] |
| 12 | FG PAT: single resource owner; outside collaborators need classic PAT; 50-token limit; 1–366 days or none, default 30 | confirmed (added: limitation also covers repository collaborators; read-access effect [Inferred]) | [pat-manage] |
| 13 | FG PAT org policy: "Require administrator approval" is default; owners exempt; public resources readable before approval | confirmed | [pat-policy] |
| 14 | FG PAT GA 2025-03-18 | confirmed | [fgpat-ga] |
| 15 | FG PAT SAML SSO handling not documented (was [Unverified/Assumption]; Open question 7) | **corrected → [Verified]**: authorized automatically during token creation; Open question 7 resolved | [pat-sso] |
| 16 | OAuth/PAT tokens auto-revoked after 1 year unused | confirmed | [token-revoke] |
| 17 | `/user/orgs` returns 200 + empty list for FG PATs | confirmed | [rest-orgs] |
| 18 | REST: 60/h unauth; 5,000/h per user shared; 15,000/h Enterprise Cloud apps; installation 5,000 + 50/repo/user above 20, cap 12,500 | confirmed | [rest-rl] |
| 19 | GraphQL 5,000 points/h; 10,000 Enterprise Cloud; separate from REST; cost formula | confirmed | [gql-rl] |
| 20 | Secondary limits: 100 concurrent (shared), 900/2,000 points/min, 90 s CPU per 60 s (≤ 60 s GraphQL), 2,000 OAuth token requests/h | confirmed | [rest-rl], [gql-rl] |
| 21 | Rate-limit response "403 or 429" | **corrected**: REST only. GraphQL primary → 200 + error; secondary → 200 or 403; timeout → 502/504 | [gql-rl] |
| 22 | GraphQL `first`/`last` required 1–100; 500,000 nodes; 10 s timeout deducts points | confirmed | [gql-pagination], [gql-rl] |
| 23 | REST `per_page` max 100, default 30 | **corrected**: true for "most" endpoints; oversize values silently clamped | [rest-pagination] |
| 24 | Commits: `author` = login or email; `since` = "last updated"; dates 1970-01-01..2099-12-31; single commit 300/3000 files; compare 250 | confirmed (GraphQL `history` bound 2099-12-13 added as a new fact) | [rest-commits], [gqlschema] |
| 25 | PR commits ≤ 250, PR files ≤ 3000; reviews list chronological | confirmed | [rest-pulls], [rest-reviews] |
| 26 | Events API: 300 events / 30 days; 30 s–6 h latency; 304 free | confirmed | [rest-events] |
| 27 | `/stats/*`: 202 while computing; no merge commits; ≥ 10k commits → 0 additions/deletions or 422 | confirmed | [rest-stats] |
| 28 | Search: 1,000 results; 4,000 repos; 256 chars; 5 operators; commit search default branch only | confirmed; added search rate limit 30/min (10/min unauth, code 10/min) | [rest-search], [search-commits] |
| 29 | `contributionsCollection` from/to defaults; `restrictedContributionsCount` wording; `maxRepositories = 25` | confirmed | [gqlschema] |
| 30 | `contributionsCollection` max span 1 year | not confirmed (already [Unverified/Assumption]; community only) | [community-1y] |
| 31 | `ownerAffiliations` default `[OWNER, COLLABORATOR]` | confirmed (`privacy`+`visibility` exclusivity added as a new fact) | [gqlschema] |
| 32 | `repositoriesContributedTo` usable as contributed-repo list | confirmed with caveat added: schema says "**recently** contributed to" | [gqlschema] |
| 33 | Contribution rules (default/`gh-pages`, linked email, no forks, 24 h lag, author date, GHES 90 days) | confirmed; added display cap on issues/PRs/discussions and rebase double credit | [contrib-ref], [contrib-missing] |
| 34 | Private GitHub App installable only on owner account | confirmed (added "Only members of the organization that owns it can authorize it"; cross-org effect tagged [Inferred]) | [app-public-private] |
| 35 | Linguist language computation | confirmed; added < 100,000 files limit | [languages] |
| 36 | `x-ratelimit-*` headers vs `GET /rate_limit` | confirmed (new fact added): headers are authoritative; values may vary by region | [rest-rl] |
| 37 | Fine-grained permission mapping (Metadata, Contents, Pull requests, Email addresses) and Contents privacy caveat | confirmed; wording of the `/pulls/{n}` "additional permission" mark **corrected** | [fg-perms], [perm-apps] |
| 38 | User-level "Events" FG permission | confirmed as stated (the file already flags the source conflict: events page vs permissions pages) | [rest-events], [fg-perms] |
| 39 | Metadata: read always granted to Apps | not confirmed (already [Unverified/Assumption]) | [perm-apps] |
| 40 | GHES: rate limits off by default; `/api/v3`, `/api/graphql`; 3.22 GA 2026-09-08; 3.23 RC only; 3.19 closes 2026-12-09 | confirmed | [ghes-rl], [ghes-start], [ghes-graphql], [ghes-releases] |
| 41 | ghe.com: `api.SUBDOMAIN.ghe.com`; all requests authenticated; EMU only; no Marketplace | confirmed | [ghecom-about], [ghecom-features] |
