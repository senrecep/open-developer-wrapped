# 05 - GitLab API Capability Analysis (Phase 0 research)

- Status: research only. This file contains no implementation code.
- Date: 2026-12-05
- Scope: GitLab.com and GitLab Self-Managed (CE/EE), REST v4 and GraphQL. A short appendix covers Gitea, Forgejo and Azure DevOps.
- Tag legend:
  - **[Verified]**: stated in the linked official documentation.
  - **[Inferred]**: my reasoning from verified facts. The docs do not state it.
  - **[Unverified/Assumption]**: not found in the docs, or found only outside official docs. Each one is listed again under Open questions.

- Fact-check: 2026-12-05. Claims were re-checked against the GitLab doc sources on the `master` branch (rendered at docs.gitlab.com). Corrections carry "(corrected in fact-check)". See "## Fact-check log" at the end.

Primary sources (all fetched 2026-12-05):

- REST: https://docs.gitlab.com/api/
- GraphQL: https://docs.gitlab.com/api/graphql/
- OAuth: https://docs.gitlab.com/api/oauth2/
- Rate limits: https://docs.gitlab.com/user/gitlab_com/rate_limits/

---

## 0. TL;DR for the provider contract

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

## 1. Authentication options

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

## 2. OAuth details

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

## 3. Personal access tokens

| Item | Value | Tag |
|---|---|---|
| Expiry | Required by default. Default and maximum are 365 days. Admins can disable the requirement on Self-Managed. Expiry emails go out at 60, 30 and 7 days | [Verified] [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| Disabling PATs (added in fact-check) | GitLab.com: group Owners (Premium/Ultimate) can "Disable personal access tokens for enterprise users" (GA 17.3), which disables existing PATs. Self-Managed: admins (Premium/Ultimate) can disable access tokens (17.3) | [Verified] [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| Fine-grained enforcement (added in fact-check) | Top-level group Owners can block **legacy** PATs from the group's resources after a set date. Self-Managed admins can enforce fine-grained tokens instance-wide, which blocks creating or rotating legacy PATs (existing ones work until they expire). Not applied to service accounts or group/project tokens. Flags in 18.11; GA on Self-Managed in 19.2; group enforcement on Self-Managed/Dedicated in 19.6. Effect on OAuth tokens is **not stated** (Q17) | [Verified] [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Reach | A PAT reaches everything the user can access, filtered by its scopes | [Verified] [access_token_scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| Fine-grained PAT boundaries | Group and project, User, Global. Each request needs **both** the token permission and the owner's role permission | [Verified] [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| Fine-grained permissions ODW needs | `Project: Read` (covers `GET /projects` and `/projects/:id/languages`), `Commit: Read` (`/repository/commits`), `Merge Request: Read` (MR list/single, approvals, approval_state, commits, reviewers, discussions), `Event: Read` (`/events`, `/users/:id/events`, `/projects/:id/events`), `User: Read` (`GET /user`), `Email: Read` (`GET /user/emails`), `Group: Read` (`GET /groups`). MR **notes** are listed under `Work Item: Read` | [Verified] [fine-grained REST](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/) |

## 4. Minimal read-only scopes (legacy scopes)

| Scope | Grants | Needed by ODW? | Tag |
|---|---|---|---|
| `read_api` | Read access to the API, including all groups and projects. "Most endpoints accept the `read_api` scope only for `GET` and `HEAD` requests", which is not a guarantee for every GET/HEAD endpoint (corrected in fact-check). "Sufficient for queries" in GraphQL | **Yes** | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (wording), [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [rest/authentication](https://docs.gitlab.com/api/rest/authentication/), [GraphQL](https://docs.gitlab.com/api/graphql/) |
| `read_user` | `GET /user` plus read-only `/users` endpoints. Personal tokens only. Docs list it as required (or `api`) for `/events` and `/users/:id/events` | **Yes** (events) | [Verified] [events](https://docs.gitlab.com/api/events/) |
| `read_repository` | Read (pull) access through Git-over-HTTP or the Repository Files API. That it does **not** cover the REST commits API is an inference; the doc does not say so explicitly (corrected in fact-check) | No | [Verified] [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) / [Inferred] commits API exclusion |
| `api` | Full read/write | **No** (avoid) | [Verified] [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| `openid profile email` | OIDC identity | Optional (login only) | [Verified] [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |

- [Inferred] `read_api` is a superset of read for the endpoints we need. The docs explicitly name `read_user` for events. Whether `read_api` alone satisfies `/events` is not stated, so request both scopes. (Open question Q2.)

## 5. Repository (project) discovery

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

## 6. Private projects

- [Verified] Private projects appear in `/projects` when the token owner can access them. `read_api` grants "read access to the API, including all groups and projects".
  - Sources: [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) (quoted wording) (corrected in fact-check), [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/), [projects](https://docs.gitlab.com/api/projects/)
- [Verified] Fine-grained tokens can be scoped to a group or project boundary, so users can exclude private areas.
  - Source: [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/)
- [Verified] Private contributions show in the contribution calendar only if the user enables "Include private contributions on my profile".
  - Source: [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/)
- [Inferred] ODW must persist a per-project `visibility` value so the share card can redact private project names. This is a product decision; see BRIEF privacy requirements.

## 7. Commits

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

## 8. Merge requests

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

## 9. Reviews: approvals, reviewers, discussions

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

## 10. Languages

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

## 11. Contribution and activity events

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

## 12. Pagination

| Type | Details | Tag |
|---|---|---|
| Offset | `page`, `per_page` (default 20, **max 100**). Headers: `Link`, `x-next-page`, `x-page`, `x-per-page`, `x-prev-page`, `x-total`, `x-total-pages` | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Large result sets | Above 10,000 records, `x-total`, `x-total-pages` and `rel="last"` are omitted | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Commits | Never returns `x-total`/`x-total-pages` | [Verified] [commits](https://docs.gitlab.com/api/commits/) |
| Keyset | `pagination=keyset&order_by=...&sort=...`. Next page via `Link rel="next"` (and `X-NEXT-CURSOR` where applicable). Supported only for selected resources: Projects (`order_by=id`), Users, Groups (unauthenticated only), Issues, and a few others. **Commits and MRs are not listed** | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| Offset ceiling | Projects: up to 50,000 via offset, then keyset is required. Users: offset deprecated, keyset enforced above 50,000. Self-Managed `offset_pagination_limit` (no explicit default in the doc; its sample limits dump shows 50,000, and 10,000 appears only in a console example, [Unverified/Assumption] default) applies only to endpoints that also support keyset (corrected in fact-check) | [Verified] [projects](https://docs.gitlab.com/api/projects/), [instance_limits](https://docs.gitlab.com/administration/instance_limits/) |
| GraphQL | Cursor connections (`first`/`after`), max page size 100 | [Verified] [graphql](https://docs.gitlab.com/api/graphql/) |

- [Inferred] The provider iterator should follow `Link rel="next"` (or `x-next-page`) generically. It should not compute pages from totals. For commits and MRs, time-window slicing (`since`/`until`, `created_after`/`created_before`) keeps result sets well under the 10,000-record threshold.

## 13. Rate limits

### 13.1 GitLab.com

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

### 13.2 Self-Managed

Source: https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/

- [Verified] The five user and IP rate limits listed on that page (unauthenticated API and web per IP, authenticated API and web per user, authenticated dependency proxy) are **disabled by default**. This does not mean "no limits" (corrected in fact-check):
  - **Projects and Groups API limits are on by default** (GA in 18.1, Self-Managed and Dedicated). Defaults: `GET /projects` 2,000 per 10 min authenticated (400 unauthenticated), `GET /projects/:id` 400/min, `GET /users/:user_id/projects` 300/min, `GET /users/:user_id/contributed_projects` 100/min, `GET /groups` 200/min, `GET /groups/:id` 400/min, `GET /groups/:id/projects` 600/min. Per user, or per IP when unauthenticated. **Exception:** instances upgraded to 18.0 or later have these limits set to `0` (disabled). Sources: [Projects API rate limits](https://docs.gitlab.com/rate_limits/api/projects/), [Groups API rate limits](https://docs.gitlab.com/rate_limits/api/groups/)
  - Other endpoint-specific limits (list repository commits, compare refs, MR diff read) are flag-gated and **off by default**. Source: [rate_limits](https://docs.gitlab.com/rate_limits/), [commits](https://docs.gitlab.com/api/commits/), [merge_requests](https://docs.gitlab.com/api/merge_requests/)
  - A Users API rate-limit page also exists (followers, status, SSH and GPG keys); its defaults were not reviewed. Source: [API rate limits](https://docs.gitlab.com/rate_limits/api/)
- [Verified] When enabled, the defaults are: authenticated API 7,200 requests per 3,600 s per user, and unauthenticated 3,600 per IP.
- [Verified] Headers: `RateLimit-Limit`, `-Name`, `-Observed`, `-Remaining`, `-Reset`, `-ResetTime`.
- [Inferred] Admins can set any value, so the client must be header-driven and must not hard-code GitLab.com numbers.

### 13.3 GraphQL limits

[Verified] [graphql](https://docs.gitlab.com/api/graphql/)

- Max page size: 100
- Query complexity: 250 authenticated, 200 unauthenticated
- Query size: 10,000 characters
- Request timeout: 30 s
- `Commit.diffStatsSummary`: at most 10 commits per request

## 14. Restrictions and stability

| Item | Detail | Tag |
|---|---|---|
| REST versioning | Major version is 4. Experimental/beta fields and fields behind a disabled feature flag can be removed **without notice** | [Verified] [rest](https://docs.gitlab.com/api/rest/) |
| GraphQL deprecations | Deprecated items stay for at least six releases. **Experiments are exempt** from the deprecation process. Reverting from EE to CE causes breaking changes | [Verified] [graphql](https://docs.gitlab.com/api/graphql/) |
| Experiments ODW might touch | `Repository.commits` (18.4), `User.contributionCalendar` (19.5) | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| Tier-gated | Approval rules and `approval_state` (Premium+). `approver_ids[]` filter (Premium+). Project and group access tokens on GitLab.com (Premium+) | [Verified] (see §9, §1) |
| Role-gated | `statistics=true` needs Reporter+ | [Verified] [projects](https://docs.gitlab.com/api/projects/) |
| Visibility | GraphQL calendar returns null if the profile is not readable. Private contributions show in the calendar only if the user opts in. Whether `/users/:id/events` hides events for private profiles is not stated in the Events doc | [Verified] [objects](https://docs.gitlab.com/api/graphql/reference/objects/), [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) / [Unverified] events |

## 15. Historical data availability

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

## 16. Self-Managed considerations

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

## 17. Capability table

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

## 18. What the provider contract must accommodate (GitLab-driven)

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

## Open questions

| # | Question | Why it matters | How to resolve |
|---|---|---|---|
| Q1 | The Events API says it does not return MR events, yet `target_type=merge_request` exists. Which is true on current GitLab.com? | Whether MR activity can come from events | Probe with a test account |
| Q2 | Does `read_api` alone authorize `GET /events`, or is `read_user` strictly required? | Minimal scope set | Probe: token with `read_api` only |
| Q3 | Commits `author` filter: name or email, exact or partial match? | Server-side attribution accuracy | Probe and read source |
| Q4 | Is `rate_limit_project_repository_commits_api` enabled on GitLab.com, and at what value? | `with_stats` sync budget | Watch 429s/headers; GitLab.com settings page |
| Q5 | Do commits `since`/`until` filter on committer date or author date? | Year bucketing correctness for rebased commits | Probe with a rebased commit |
| Q6 | On CE, is `approved_by[].approved_at` present? **Largely answered**: the CE example response includes it (fact-check) | Approval timing metrics on CE | One probe against a CE instance to confirm |
| Q7 | Are language percentages computed on the default branch only, and when are they refreshed? | Language accuracy | Not found in docs; probe |
| Q8 | `/users/:username/calendar.json`: is it a supported or stable route? | Cheap calendar fallback | Not documented; avoid unless confirmed |
| Q9 | `GET /user/emails`: the doc only says "You must be authenticated". Which legacy scope is required (`read_user` or `read_api`)? Fine-grained permission is `Email: Read` | Email-based commit attribution (§7) depends on listing all user emails | Probe with a `read_api read_user` token |
| Q10 | When exactly do the Premium/Ultimate per-plan limits take effect ("planned for January 2027")? | Budget planning | Watch the rate-limit doc |
| Q11 | Stability of the GraphQL experiments `Repository.commits` and `User.contributionCalendar` | Can ODW depend on them? | Track GraphQL deprecation and experiment notes |
| Q12 | Can a hosted ODW use fine-grained OAuth? Only group-owned or instance-wide apps support it, tokens then get only the `granular` scope, and the feature is behind `granular_oauth_tokens` (19.6, disabled by default, "not ready for production use") | Least-privilege OAuth | For now plan on a legacy `read_api read_user` app; track the flag |
| Q16 | REST reviewer `state`: what is the full value set beyond `unreviewed`/`reviewed` (for example `requested_changes`, `approved`)? Not found in docs | Whether REST alone can give per-reviewer "changes requested" | Probe on GitLab.com |
| Q17 | Does fine-grained PAT enforcement (group or instance) affect OAuth tokens from legacy (non-fine-grained) apps? Not stated in docs | Hosted OAuth may break in enforcing groups | Probe against an enforcing group; watch docs |
| Q18 | On a given Self-Managed instance, are the Projects/Groups API limits active (fresh install defaults) or `0` (upgraded to 18.0+)? Which flag-gated limits are enabled? The values are not exposed by a documented read-only API for non-admins | Self-Managed sync budget | Use GitLab.com-like conservative defaults; rely on 429 + `Retry-After` |
| Q13 | Forgejo commits endpoint lacks `since`/`until` in swagger. Confirm, and identify the workaround (paginate and stop by date) | Appendix provider design | Probe Forgejo instance |
| Q14 | Gitea OAuth token default lifetime (the docs example shows `expires_in: 3600`) | Token refresh design | Gitea config docs (`ACCESS_TOKEN_EXPIRATION_TIME`) [Unverified] |
| Q15 | Azure DevOps language metrics API (`projectanalysis/languagemetrics`): the 7.1 docs URL returned 404 | Language metric for ADO | Find current doc page |

---

## Appendix A: Gitea, Forgejo and Azure DevOps (quick comparison)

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

## Fact-check log

- Date: 2026-12-05. Method: each claim was re-checked against the GitLab doc source files on the `master` branch (`gitlab-org/gitlab/doc/**`), which render at the docs.gitlab.com URLs cited below. No live API probes were made.
- The task named this file `05-gitlab-api.md`; the file that exists is `05-gitlab-api-analysis.md`. It was edited in place.

| # | Claim | Result | Source |
|---|---|---|---|
| 1 | `/projects/:id/languages` returns percentages; GraphQL `RepositoryLanguage {name, share, color}` | confirmed | [projects](https://docs.gitlab.com/api/projects/), [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| 2 | REST MR has no additions/deletions; `changes_count` string capped `"1000+"`, async | confirmed (unit of `changes_count` undocumented; "line counts" framing corrected) | [merge_requests](https://docs.gitlab.com/api/merge_requests/) |
| 3 | Commits list omits `x-total`/`x-total-pages` | confirmed | [commits](https://docs.gitlab.com/api/commits/) |
| 4 | Commits API rate limit: 19.6, flag `rate_limit_project_repository_commits_api` off by default, 5,000/min, `with_stats` 1 unit/commit, `all` +3, 429 | confirmed | [commits](https://docs.gitlab.com/api/commits/) |
| 5 | Commit params (`all`, `author`, `since`/`until`, `follow` 18.10, `trailers`, `order`, `first_parent`, `path`); `created_at` = `committed_date`; signature 404 if unsigned | confirmed | [commits](https://docs.gitlab.com/api/commits/) |
| 6 | Contributors API excludes merge commits | corrected: only the commit count is stated to exclude merges | [repositories](https://docs.gitlab.com/api/repositories/) |
| 7 | MR params: `scope` default `created_by_me`, `state` default all, `merge_user_id` 17.0, `order_by=merged_at` 17.2, `draft` 19.0, `wip` deprecated, `approver_ids[]` Premium+ | confirmed | [merge_requests](https://docs.gitlab.com/api/merge_requests/) |
| 8 | `/changes` deprecated 15.7, removal in API v5; MR diff read limit 19.7 flag off by default | confirmed | [merge_requests](https://docs.gitlab.com/api/merge_requests/) |
| 9 | GraphQL `MergeRequest.diffStatsSummary`, `commitCount`, `approvedBy`, `reviewers`, `mergeUser`; `Commit.diffStatsSummary` max 10 per request | confirmed | [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| 10 | Approvals endpoint is Free; CE reduced attribute set; CE `approved` = at least one approval | confirmed | [mr_approvals](https://docs.gitlab.com/api/merge_request_approvals/) |
| 11 | `approved_at` likely missing on CE (TL;DR 4, §9, §16, §17, §18, Q6) | corrected: the CE example response includes `approved_by[].approved_at` | [mr_approvals](https://docs.gitlab.com/api/merge_request_approvals/) |
| 12 | "Changes requested" only via GraphQL; REST reviewer state coarse | corrected: per-reviewer yes, but REST has MR-level `detailed_merge_status=requested_changes`; full REST reviewer state set downgraded to [Unverified/Assumption] (Q16) | [merge_requests](https://docs.gitlab.com/api/merge_requests/), [enums](https://docs.gitlab.com/api/graphql/reference/enums/) |
| 13 | `MergeRequestReviewState` has 6 values | confirmed | [enums](https://docs.gitlab.com/api/graphql/reference/enums/) |
| 14 | `/events` needs `read_user` or `api`; MR-events contradiction (Q1); bulk push `commit_count: 0` | confirmed | [events](https://docs.gitlab.com/api/events/) |
| 15 | Events retained 3 years; calendar 12 months; private contributions opt-in | confirmed | [contributions_calendar](https://docs.gitlab.com/user/profile/contributions_calendar/) |
| 16 | GraphQL `User.contributionCalendar` experiment 19.5; `Repository.commits` experiment 18.4; `Group.contributions` max 93 days | confirmed (`Repository.commits` also has `order`) | [objects](https://docs.gitlab.com/api/graphql/reference/objects/) |
| 17 | GitLab.com per-plan limits (Free 5,000/h + 100/min; Premium 15,000/h + 1,250/min; Ultimate 25,000/h + 2,000/min; unauth 60/h), Premium/Ultimate planned Jan 2027, endpoint table | confirmed; added sustained-precedence, combined traffic, group limits not yet in effect, brownouts | [rate_limits (.com)](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| 18 | 429 with `Retry-After`/`RateLimit-ResetTime`; no headers on Projects/Groups/Users APIs | confirmed | [rate_limits (.com)](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| 19 | Expired OAuth token limits 60/h per token, 1,200/h per IP, "401 then 429", cited to oauth2 | corrected: numbers confirmed but source is the GitLab.com rate-limits page; "401 then 429" not found and removed | [rate_limits (.com)](https://docs.gitlab.com/user/gitlab_com/rate_limits/) |
| 20 | Self-Managed rate limits off by default; defaults 7,200/3,600 s and 3,600 | corrected: only the five user/IP throttles are off by default; Projects/Groups API limits are on by default since 18.1 (set to 0 on upgrade to 18.0+) | [user_and_ip_rate_limits](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/), [rate_limits](https://docs.gitlab.com/rate_limits/), [Projects API rate limits](https://docs.gitlab.com/rate_limits/api/projects/), [Groups API rate limits](https://docs.gitlab.com/rate_limits/api/groups/) |
| 21 | GraphQL: page size 100, complexity 250/200, query size 10,000 chars, timeout 30 s, deprecations >= 6 releases, experiments exempt | confirmed | [graphql](https://docs.gitlab.com/api/graphql/) |
| 22 | REST pagination: `per_page` max 100; totals omitted above 10,000; keyset resource list excludes commits and MRs; Projects offset up to 50,000 | confirmed | [rest](https://docs.gitlab.com/api/rest/), [projects](https://docs.gitlab.com/api/projects/) |
| 23 | `offset_pagination_limit` "e.g. 10,000" | corrected: 10,000 is only a console example; the doc gives no explicit default, but its sample limits dump shows 50,000 (default value downgraded to [Unverified/Assumption]) | [instance_limits](https://docs.gitlab.com/administration/instance_limits/) |
| 24 | PAT: midnight UTC expiry, default/max 365 days, 400 days behind flag (17.6), emails at 60/30/7 days | confirmed | [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| 25 | PAT disabling (enterprise users on GitLab.com; Self-Managed disable access tokens) | added (omission) | [PAT](https://docs.gitlab.com/user/profile/personal_access_tokens/) |
| 26 | Fine-grained PAT beta 18.10, GA 19.2; boundaries; dual permission check; REST permission names incl. `Email: Read` | confirmed | [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/), [fine-grained REST](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/) |
| 27 | Fine-grained enforcement blocking legacy PATs (group and instance) | added (omission) | [fine-grained](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) |
| 28 | Project/group access tokens Premium+ on GitLab.com | confirmed | [PrAT](https://docs.gitlab.com/user/project/settings/project_access_tokens/), [GrAT](https://docs.gitlab.com/user/group/settings/group_access_tokens/) |
| 29 | OAuth `expires_in` 7200; refresh invalidates old access and refresh token; header+param returns 400; `root_namespace_id` | confirmed | [oauth2](https://docs.gitlab.com/api/oauth2/), [rest/authentication](https://docs.gitlab.com/api/rest/authentication/) |
| 30 | OAuth lifetime admin-configurable (19.1), cited to oauth2 | corrected: source is oauth_provider | [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| 31 | Device grant 17.1+ | corrected: overview says 17.1, history says 17.2 behind flag, GA 17.9; 19.7 fine-grained device tokens added | [oauth2](https://docs.gitlab.com/api/oauth2/), [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| 32 | Implicit and ROPC "not offered" | downgraded to [Inferred]: doc lists three flows and notes OAuth 2.1 omits them, but does not say they are rejected | [oauth2](https://docs.gitlab.com/api/oauth2/) |
| 33 | `redirect_uri` must exactly match the registered URI | corrected / downgraded: only "must match the original request on refresh" and "HTTP allowed for development" found | [oauth2](https://docs.gitlab.com/api/oauth2/) |
| 34 | Fine-grained OAuth apps | confirmed; added flag `granular_oauth_tokens` (19.6, off by default, not production-ready) | [oauth_provider](https://docs.gitlab.com/integration/oauth_provider/) |
| 35 | `read_api` accepted for every GET/HEAD endpoint | corrected: "most endpoints" | [rest/authentication](https://docs.gitlab.com/api/rest/authentication/) |
| 36 | `read_repository` does not cover the commits API | downgraded to [Inferred] | [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| 37 | `read_user` personal-only, `/user` plus read-only `/users` | confirmed | [scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/) |
| 38 | `/api/v4/version` and `/metadata` return `version` and `enterprise` | confirmed | [metadata](https://docs.gitlab.com/api/metadata/) |
| 39 | `DiscussionNote` absent from Notes and Events APIs; discussions 20/page; `activity_filter` values | confirmed | [discussions](https://docs.gitlab.com/api/discussions/), [notes](https://docs.gitlab.com/api/notes/) |
| 40 | `/user/activities` details unverified | corrected: Self-Managed/Dedicated only, last-activity dates, not useful | [users](https://docs.gitlab.com/api/users/) |
| 41 | Projects params (`membership`, `min_access_level` values, `statistics` Reporter+, `last_activity_after`, `with_programming_language`); `contributed_projects` past year | confirmed | [projects](https://docs.gitlab.com/api/projects/) |
| 42 | Appendix A: Gitea commits `since`/`until`; Forgejo lacks them; both languages in bytes; ADO OAuth deprecated (no new registrations since April 2025, full deprecation 2026) | confirmed | [gitea swagger](https://gitea.com/swagger.v1.json), [forgejo swagger](https://code.forgejo.org/swagger.v1.json), [ADO oauth](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/oauth?view=azure-devops) |
| 43 | Appendix A: Gitea/Forgejo auth scope details, ADO commits/PR parameters and vote values | not re-checked | - |
| 44 | Self-Managed Projects/Groups API limits (omitted originally) | added (omission): on by default since 18.1, 0 after upgrade to 18.0+ | [Projects API rate limits](https://docs.gitlab.com/rate_limits/api/projects/), [Groups API rate limits](https://docs.gitlab.com/rate_limits/api/groups/) |
