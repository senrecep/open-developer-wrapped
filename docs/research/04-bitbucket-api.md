# Bitbucket Cloud API: capability analysis for Open Developer Wrapped

> Research date: 2026-12-05. Scope: Bitbucket Cloud REST API 2.0 (`https://api.bitbucket.org/2.0`). Bitbucket Data Center is only noted in section 16.
>
> **Evidence tags**
> - **[Verified]**: read in a primary source at the linked URL, or *observed in a live response* (anonymous GETs against public Atlassian repositories on 2026-12-05).
> - **[Inferred]**: a conclusion drawn from verified facts.
> - **[Unverified/Assumption]**: from community or secondary sources, or not confirmed.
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

---

## 1. Authentication options (overview)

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

## 2. OAuth 2.0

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

## 3. API tokens and app passwords

### API tokens (personal, Atlassian account)
| Aspect | Detail | Tag / source |
|---|---|---|
| Auth | HTTP Basic with the **Atlassian account email** as the username and the token as the password. `Authorization: Bearer <token>` is also supported since 2026-08-18 | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [CHANGE-3387](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387) |
| Expiry | An expiry date is required at creation, with a maximum of 1 year | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) (the [support: using API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) page does not state the 1-year maximum; citation narrowed to the intro (corrected in fact-check)) |
| Scopes | **Granular** scopes (`read:repository:bitbucket`, …), chosen at creation. They can't be viewed or changed afterwards | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Git over HTTPS | Username `x-bitbucket-api-token-auth` (or the Bitbucket username) plus the token | [Verified] [support: using API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) |
| Workspace scoping | API tokens "can be further scoped to a particular Bitbucket Cloud workspace" and "can't be used to manage workspace actions". A token scoped to one workspace will not reach the user's other workspaces, so multi-workspace discovery (section 5) silently shrinks. The UI must tell users to create an unscoped (all-workspace) token, or one token per workspace (added in fact-check) | [Verified] [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/); [Inferred] for the discovery impact |
| Org-admin control | "org admins have the ability to limit the creation of new API tokens for their managed users. However, this restriction does not extend to Bitbucket." Whether admins can revoke or shorten expiry of Bitbucket tokens is **not found in the Bitbucket docs** (added in fact-check) | [Verified] [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/); expiry/revocation controls [Unverified/Assumption] |
| UX implication | The user must paste an email and token, and rotate the token at least yearly. Suited to a single-user self-host | [Inferred] |

### App passwords
| Date | Event | Source |
|---|---|---|
| 2025-06-09 | Deprecation announced. The blog's original "full deprecation" date was 2026-06-09; the changelog later turned that date into the start of brownouts and moved full deprecation to 2026-07-28 (added in fact-check) | [Verified] [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation), [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |
| 2025-09-09 | Creation of new app passwords disabled | [Verified] [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation) |
| 2026-06-09 | Brownouts start: the API returns 401 and Git returns 410 during brownouts | [Verified] [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |
| 2026-07-28 | "Fully deprecated" | [Verified] [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |

**[Inferred]** App passwords no longer work as of 2026-12-05. No separate "removed" changelog entry was found, so this conclusion rests on the scheduled date. **Do not implement app passwords.**

---

## 4. Minimal read-only scopes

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

## 5. Repository discovery across workspaces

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

## 6. Private repositories

| Aspect | Detail | Tag / source |
|---|---|---|
| Visibility flag | `repository.is_private` (boolean) | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Access | Any of the scopes in section 4 reach private repos the user can read. The classic `repository` scope makes no public/private distinction | [Verified] [intro scope descriptions](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Privacy mode for Wrapped | The app can aggregate private-repo stats and drop repo names by filtering on `is_private` before rendering | [Inferred] |
| Workspace privacy | The `workspace` schema has `is_private` and `is_personal` | [Verified] [spec](https://api.bitbucket.org/swagger.json) |

---

## 7. Commit history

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

## 8. Pull requests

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

## 9. Reviews

Bitbucket has no "review" object. Review signals come from participants and the activity log.

| Signal | Endpoint / field | Detail | Tag / source |
|---|---|---|---|
| Reviewer list and current verdict | PR `participants[]`: `user`, `role` (`PARTICIPANT` or `REVIEWER`), `approved` (bool), `state` (`approved`, `changes_requested` or null), `participated_on` | For approvers, `participated_on` is the approval time. Otherwise it is the time of the last comment, or null | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Approval events with time | `GET …/pullrequests/{id}/activity`. Entries hold `approval{date, user}`, `comment{…}`, `update{state, date, author, …}`, or a request-changes entry (key name not documented) | Gives the review history, not just the final state. The spec text says the endpoint "returns reviewer comments, updates, approvals and request changes", but documents no example or key name for request-changes entries. The `changes_requested{date,user}` shape is an assumption | [Verified] [spec](https://api.bitbucket.org/swagger.json) for comments/updates/approvals; `approval.date` observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)); [Unverified/Assumption] for the request-changes key |
| Comments written by the user | `GET …/pullrequests/{id}/comments` (global, inline and replies; oldest first; `q`/`sort`) | Possible filter: `q=user.uuid="{…}"` | [Verified] [spec](https://api.bitbucket.org/swagger.json); [Unverified/Assumption] that this BBQL field works |
| Cross-PR review discovery | No endpoint lists "PRs I reviewed" across a workspace. Workaround: iterate repo PRs with `fields=%2Bvalues.participants` and filter locally. Whether BBQL accepts `reviewers.uuid=` is unverified | [Inferred]; [Unverified/Assumption] for the BBQL field |

The activity log has a **repo-wide** form: `GET /2.0/repositories/{ws}/{repo}/pullrequests/activity`. It can replace per-PR calls. [Verified] [spec](https://api.bitbucket.org/swagger.json)

---

## 10. Language

| Aspect | Detail | Tag / source |
|---|---|---|
| Field | A single `repository.language` string, with no description in the spec | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Source of the value | Community sources say it is chosen by the owner in *Repository settings → Repository details → Advanced* and is **not auto-detected**. Often empty | [Unverified/Assumption] |
| Byte breakdown (GitHub `/languages` style) | **None.** Not present in the OpenAPI spec | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Wrapped implication | Use `repository.language` as a weak hint. Alternatively, derive language from the file extensions in diffstat `new.path`, which costs one request per commit and needs no file content | [Inferred] |

---

## 11. Contribution and activity data

| Need | Bitbucket support | Tag / source |
|---|---|---|
| Contribution calendar or heatmap | **No endpoint.** Not present in the OpenAPI spec. Compute it from commit `date` values | [Verified] (absence); [Inferred] (calculation) |
| User activity or event feed | **No user-level event feed.** Only per-PR and per-repo PR activity exist | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Issues | The issue-tracker APIs were **removed** on 2026-08-20 | [Verified] [CHANGE-3401](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3401) |
| Code search | The **legacy** code search API (`/repositories/{ws}/{repo}/search/code`, `/workspaces/{ws}/search/code`) became permanently unavailable on 2026-11-15. A replacement workspace code search API exists (`POST /workspaces/{workspace}/codesearch`). Not needed for Wrapped (corrected in fact-check) | [Verified] [CHANGE-3167](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3167), [CHANGE-3539](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3539), [spec](https://api.bitbucket.org/swagger.json) |
| Workspace members | `GET /2.0/workspaces/{ws}/members`. Admins and workspace tokens can filter by email | [Verified] [spec](https://api.bitbucket.org/swagger.json) |
| Pipelines (optional extra) | `/repositories/{ws}/{repo}/pipelines` exists. It needs the `pipeline` / `read:pipeline:bitbucket` scope and is out of scope for the MVP | [Verified] [spec](https://api.bitbucket.org/swagger.json); [Inferred] for scope fit |

---

## 12. Pagination

| Aspect | Detail | Tag / source |
|---|---|---|
| Envelope | `{size?, page?, pagelen, next?, previous?, values[]}`. Only `values` and `next` are guaranteed | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| `pagelen` | "Globally, the minimum length is 10 and the maximum is 100. Some APIs may specify a different default" | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Observed limits | `/commits`: default 30, max 100. `/pullrequests`: default 10, **max 50**. `/diffstat`: 100 accepted; `pagelen=500`, `1000` and `5000` were also echoed back without error on a 5-file commit (fact-check probe; whether more than 100 rows are actually returned per page is untested). PR `/activity`: 50 accepted (51/100 untested: the fact-check probes hit the anonymous 429) | [Verified] observed live ([P2](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?pagelen=200), [P3](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?pagelen=51), [P7](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100), [P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)) |
| Rule | Follow `next`; don't build page URLs. Iterator endpoints such as commits use an opaque `ctx` token | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); `ctx` observed live |
| Partial responses | `fields=-values.links,%2Bvalues.participants`, with wildcards allowed. `+` must be URL-encoded as `%2B` | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| Filtering / sorting | BBQL `q` and `sort` on many collections (PRs, repos, comments, workspaces). **Not honored on `/commits`** | [Verified] [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/); commits observed live |

---

## 13. Rate limits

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

## 14. Restrictions and gotchas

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

## 15. Historical data

| Aspect | Detail | Tag / source |
|---|---|---|
| Commits | The full Git history stays reachable via `/commits` as long as the refs exist. There is no time-window limit in the docs | [Inferred]; retention limits **not found in docs** |
| PRs | Old PRs are still served. A 2019 PR was retrieved live, including its 2019 activity entries | [Verified] observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50)) |
| Date filtering | PRs: BBQL on `created_on` and `updated_on`. Commits: **no server-side date filter**, so walk pages until well past the range | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P1](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/commits?q=date%3C2000-01-01&pagelen=10)) |
| Deleted branches or repos | Commits only reachable from deleted branches are presumably gone from `/commits`. Deleted repos are gone | [Unverified/Assumption] |
| Per-commit line stats | `GET /2.0/repositories/{ws}/{repo}/diffstat/{sha}` returns per-file `status` (`added`, `removed`, `modified`, `renamed`), `lines_added`, `lines_removed`, `old`, `new`. A single-commit spec diffs against the **first parent** | [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P7](https://api.bitbucket.org/2.0/repositories/atlassian/aws-s3-deploy/diffstat/1bdbb7dbe014019eaf03b00c6f14a40768549c04?pagelen=100)) |

---

## 16. Self-hosted: Bitbucket Data Center (note only)

- Bitbucket Data Center has a **different REST API**: `/rest/api/1.0/...`, with personal access tokens and different pagination using `start`, `limit` and `isLastPage`. It is documented separately at <https://developer.atlassian.com/server/bitbucket/rest/>. [Verified] the docs URL exists; [Unverified/Assumption] for the API-shape details, which were not reviewed in this research.
- Supporting it would need a separate provider adapter (`bitbucket-datacenter`). It is out of scope here. [Inferred]

---

## Recommended Bitbucket collection strategy

### Auth
1. **Hosted or multi-user instance:** OAuth 2.0 authorization-code flow with a consumer **registered by the self-hoster**. Configure:
   - scopes `account`, `email`, `pullrequest`;
   - refresh-token rotation, persisting the new refresh token **every time**;
   - token refresh before the `expires_in` deadline;
   - Bearer header to `api.bitbucket.org`.

   [Verified] mechanics in sections 2 and 4.
2. **Single-user self-host:** an API token with the four `read:*:bitbucket` scopes, sent as email + token (Basic) or as Bearer. Remind the user before the token's expiry (at most 1 year). [Verified] in section 3.
3. Never support app passwords or OAuth 1. Disclose that the scopes technically allow PR comments. [Verified] in sections 3 and 4.

### Discovery
`GET /user` → `GET /user/workspaces` (all pages) → for each workspace, `GET /repositories/{ws}?fields=…&pagelen=100` (no `role`; see section 5).

Store `uuid`, `full_name`, `is_private`, `language`, `parent` and `mainbranch`. Let the user exclude workspaces or repos. If an API token was scoped to one workspace, `/user/workspaces` results outside that workspace will fail; surface this as a per-workspace partial failure, not as zero activity (added in fact-check, [Inferred]). [Verified] endpoints in section 5.

### Commits (per repo, per year)
- Call `GET /repositories/{ws}/{repo}/commits?pagelen=100` with no refs (all branches), or `include={mainbranch}` for "shipped" work.
- **Stopping rule:** ordering is topological and there is no date filter, so do **not** stop at the first commit older than the range start. Stop only after a whole page, or N consecutive commits, all fall below `range_start − margin` (for example 30 days). [Inferred]
- Dedupe commits by `hash` across repos and forks.
- Attribute a commit to the user when `author.user.account_id == me.account_id`, or when `author.raw`'s email is in `/user/emails`. Exclude `app_user` authors and merge commits (`parents.length > 1`) from line stats. [Inferred]
- Incremental re-sync could use `exclude={last_seen_head_sha}`. Whether `exclude` accepts raw SHAs as well as ref names is unverified. Open question.

### Per-commit additions and deletions (diffstat): cost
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

### Pull requests
1. **Authored PRs:** `GET /workspaces/{ws}/pullrequests/{account_id}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`, or per repo `GET …/pullrequests?state=…&q=author.uuid="{uuid}" AND created_on>=…&pagelen=50`. Note the **max pagelen of 50**. [Verified]
2. **Reviewed PRs:** per repo, `GET …/pullrequests?state=…&q=updated_on>={range_start}&fields=%2Bvalues.participants&pagelen=50`. Filter locally on `participants[].user.account_id == me` with `role=REVIEWER` or `approved`/`state`. [Verified] the `fields` expansion was observed live ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)); [Inferred] for the filter strategy.
   - The `updated_on` query is only a **superset pre-filter**: `updated_on` can change years after a PR closes ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants)). Decide whether a review falls in range from `participants[].participated_on` or from activity `approval` dates, not from the PR matching the query. [Inferred]
3. **Review events with timestamps:** `GET …/pullrequests/{id}/activity`, or the repo-wide `GET …/pullrequests/activity`, collecting `approval.date` for the user. [Verified] [spec](https://api.bitbucket.org/swagger.json), [P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50). Request-changes entries are documented but their key name is not; parse them defensively. [Unverified/Assumption]

### PR merge date derivation (in order of preference)
1. **Activity `update` with `state == "MERGED"`**: its `update.date`. The spec states "Updates include a state property of OPEN, MERGED, or DECLINED" (added in fact-check). Live, PR 5157 shows MERGED at 2019-03-21T22:28:28Z. [Verified] [spec](https://api.bitbucket.org/swagger.json); observed live ([P5](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests/5157/activity?pagelen=50))
2. **The `merge_commit.hash` commit's `date`**, via `GET /commit/{hash}`. Live: 2019-03-21T22:28:23Z, five seconds before the activity entry. This may not hold for fast-forward or squash strategies. [Verified] observed ([P6](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commit/470864645f82)); [Unverified/Assumption] for other strategies
3. **`updated_on`**: last resort only. Live evidence shows it can change years after the merge. [Verified] observed ([P4](https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/pullrequests?state=MERGED&pagelen=50&fields=%2Bvalues.participants))

The same `update`-with-state approach yields the **declined date**. [Inferred] from the spec's OPEN/MERGED/DECLINED update states.

### Capability table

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

### Request budget sketch for one user and one year (1,000/h bucket)
- 5 workspaces, 40 repos, about 2,000 commits seen (100 per page), 150 authored PRs, and 300 PRs touched in range.
- Discovery: about 10 requests.
- Commits: about 20–60 requests.
- PR lists: about 20–40 requests.
- Per-PR activity for 300 PRs: about 300 requests, or less using repo-wide activity.
- Diffstat for 1,200 own commits: about 1,200 requests.
- **Total without diffstat:** about 400 requests, under 1 h. **With diffstat:** about 1,600 requests, about 2 h.

[Inferred]: illustrative numbers, not measured.

---

## Open questions
1. Is commit `date` the author date or the committer date? The spec is silent, and the `committer` object was absent from live responses.
2. What status and headers come back when an **authenticated** (OAuth / API token) request exceeds the limit? Anonymous calls get 429 with a text/plain body and no `Retry-After` (observed in fact-check). Are there limits for `/user/*` and `/workspaces/*`? (updated in fact-check)
3. OAuth access-token lifetime: 1 h (intro) or 2 h (support page)? The plan is to rely on `expires_in`.
4. Does Bitbucket OAuth support PKCE? Can users from other workspaces authorize a consumer owned by one workspace, and can workspace admins restrict third-party OAuth apps?
5. Is the `private consumer` flag required only for `client_credentials`? This is unofficial.
6. Is there an `archived` repository flag or endpoint? It was not found in the spec.
7. Does `commits?exclude=` accept raw SHAs, to allow incremental sync?
7b. Does `GET /repositories/{ws}?role=member` ("explicit read access") exclude repos the user can read only through project- or workspace-level permissions? Without `role`, does the list include every repo the caller can read?
7c. What key name and shape do request-changes entries in PR `/activity` have? The spec only says the endpoint returns "request changes".
8. Do BBQL fields such as `reviewers.uuid` and `participants.user.uuid` work in PR `q` filters? Does `user.uuid` work on comments?
9. For fast-forward and squash merges, what does `merge_commit` hold, and how does its date relate to the activity MERGED date?
10. Is `repository.language` always set manually, or can it be auto-detected? Is there a fixed list of allowed values?
11. Are there data-retention limits for PRs, activity or commits on deleted branches?
12. Is there an official "Removed" changelog entry confirming app passwords are fully gone? Only the scheduled 2026-07-28 date was found. Fact-check (2026-12-05) re-read the full changelog: still only CHANGE-3222, with no later removal entry. (updated in fact-check)
13. What is the output path? `$FILE` was not substituted by the harness, so this document was written to `docs/research/04-bitbucket-api.md` by the author's choice.
14. For an API token scoped to one workspace, what do `/user/workspaces` and `/repositories/{other_ws}` return: a filtered list, 403, or 404? (added in fact-check)
15. Can Atlassian Guard / org admins shorten expiry or bulk-revoke Bitbucket API tokens? The Bitbucket page only says creation limits "do not extend to Bitbucket". (added in fact-check)
16. Does Premium IP allowlisting also block REST API calls from a self-hosted server's IP (OAuth and API token)? The access-control support page does not say. (added in fact-check)
17. Does diffstat really return more than 100 rows per page when `pagelen` is above 100? Values up to 5000 were accepted but only tested on a 5-file commit. (added in fact-check)
18. What is the maximum `pagelen` for PR `/activity` and for the workspace-level per-user PR endpoint? The re-probe hit the anonymous 429 before it got an answer. (added in fact-check)

---

## Fact-check log

Fact-check run 2026-12-05 by an independent reviewer. Sources were re-downloaded fresh: the [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), the [OpenAPI spec](https://api.bitbucket.org/swagger.json), the [changelog](https://developer.atlassian.com/cloud/bitbucket/changelog/) (raw JSON from `dac-changelogs.services.atlassian.com/changes`, 158 entries with the default type filter), and the support pages linked below. The live probes P1-P8 were re-run anonymously. A later batch of probes hit the anonymous 429, so its results (diffstat `pagelen=10000`, activity `pagelen` 51/100, the workspace-PR `pagelen`, and status codes of the removed endpoints) are **not** counted as evidence.

| # | Claim | Result | Source |
|---|---|---|---|
| 1 | Bearer auth for API tokens since 2026-08-18; Basic still works | confirmed | [CHANGE-3387](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3387) |
| 2 | API token: Basic auth with Atlassian email; expiry required, max 1 year; scopes can't be changed | confirmed; citation narrowed to the intro (the support page does not state the 1-year cap) | [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| 3 | API tokens can be scoped to one workspace; org admins can't block Bitbucket token creation | added (omission) | [support: API tokens](https://support.atlassian.com/bitbucket-cloud/docs/api-tokens/) |
| 4 | App passwords: announced 2025-06-09, creation stopped 2025-09-09, brownouts 2026-06-09 (API 401 / Git 410), fully deprecated 2026-07-28 | confirmed; added note that the blog's original end date was 2026-06-09 | [blog](https://www.atlassian.com/blog/bitbucket/bitbucket-cloud-transitions-to-api-tokens-enhancing-security-with-app-password-deprecation), [CHANGE-3222](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3222) |
| 5 | No later "app passwords removed" changelog entry | confirmed (only CHANGE-3222, plus 2022 format changes) | [changelog](https://developer.atlassian.com/cloud/bitbucket/changelog/) |
| 6 | OAuth 1.0 / implicit: deprecated 2026-02-27, brownouts from 2026-02-28, removed 2026-03-14 | confirmed | [CHANGE-2887](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2887), [CHANGE-3079](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3079) |
| 7 | From 2026-05-04: Bearer header only, `api.bitbucket.org` only, rotating refresh tokens, 3-month refresh-token expiry, `scope` not `scopes`, `client_credentials` gets no refresh token and acts as `app_user` | confirmed; the host rule covers "all token based authenticated requests", not only OAuth | [CHANGE-3052](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3052), [CHANGE-3139](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3139), [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) |
| 8 | Access token lifetime: 1 h in the intro vs 2 h on the support page | confirmed (the conflict is real) | [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [support](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) |
| 9 | Scopes are set on the consumer; `scope` parameter not supported | confirmed. Nuance: if a `scope` parameter is sent, it is validated, and asking for fewer scopes does not narrow the token | [support](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/) |
| 10 | Classic `pullrequest` implies `repository` and allows commenting and tasks; granular `read:pullrequest` allows commenting and does not imply `read:repository`; granular scopes imply nothing | confirmed | [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [support: API token permissions](https://support.atlassian.com/bitbucket-cloud/docs/api-token-permissions/) |
| 11 | Per-endpoint scopes: `/user` account/read:user; `/user/emails` email/read:user; `/user/workspaces` account/read:workspace; `/repositories/{ws}` repository/read:repository; PR endpoints pullrequest/read:pullrequest | confirmed | [spec](https://api.bitbucket.org/swagger.json) |
| 12 | Cross-workspace endpoints removed (sunset 2026-04-14, brownouts from 2026-03-23) and absent from the spec | corrected: `POST /snippets` is still in the spec | [CHANGE-2770](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2770), [CHANGE-3081](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3081), [spec](https://api.bitbucket.org/swagger.json) |
| 13 | `/user/workspaces` (filters `administrator` and `slug`; sort by slug only) and `/user/workspaces/{ws}/permission` (owner / create-project / collaborator / member) | confirmed | [CHANGE-3022](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3022), [spec](https://api.bitbucket.org/swagger.json) |
| 14 | `role` semantics on `/repositories/{ws}` (`member` = explicit read access) | confirmed; capability table corrected (it still said `?role=member`) | [spec](https://api.bitbucket.org/swagger.json) |
| 15 | Repository schema has no `archived` flag | confirmed | [spec](https://api.bitbucket.org/swagger.json) |
| 16 | Commits: no date parameters; `q` silently ignored; default `pagelen` 30, 100 accepted, 200 rejected; opaque `ctx` | confirmed (re-probed) | [spec](https://api.bitbucket.org/swagger.json), P1, P2 |
| 17 | Commit ordering is "topological, not strictly by date" | downgraded to [Inferred] (the spec also says "reverse chronological") | [spec](https://api.bitbucket.org/swagger.json) |
| 18 | PR list: default OPEN only, repeatable `state`, `pagelen` max 50 (51 and 100 rejected), default 10 | confirmed (re-probed) | [spec](https://api.bitbucket.org/swagger.json), P3 |
| 19 | `participants`/`reviewers` are omitted from collections; `fields=%2Bvalues.participants` adds them | confirmed | [intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), P4 |
| 20 | No `merged_on`/`closed_on` field | confirmed against 50 MERGED PRs (P4), not just the OPEN P8 | [spec](https://api.bitbucket.org/swagger.json), P4 |
| 21 | `updated_on` changed years after merge (PR 5157 → 2026-03-11); activity MERGED 2019-03-21T22:28:28Z; merge commit date 22:28:23Z | confirmed (re-probed) | P4, P5, P6 |
| 22 | Activity `update.state` values OPEN/MERGED/DECLINED | confirmed: now also spec-verified (it was only observed live before) | [spec](https://api.bitbucket.org/swagger.json) |
| 23 | Participant schema: `role` PARTICIPANT/REVIEWER, `state` approved/changes_requested/null, `participated_on` semantics | confirmed | [spec](https://api.bitbucket.org/swagger.json) |
| 24 | Draft PRs (2025-03-31) always `state=OPEN`; comment/task IDs int64 from 2025-08-18; per-user workspace PR endpoint replaced `/pullrequests/{user}` (removed 2025-02-20) | confirmed | [CHANGE-2441](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2441), [CHANGE-2705](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2705), [CHANGE-2368](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2368), [CHANGE-1913](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1913) |
| 25 | `/commit/{sha}/pullrequests` maps a commit to its PRs | corrected: needs the "Pull Request Commit Links app" installed | [spec](https://api.bitbucket.org/swagger.json) |
| 26 | Diffstat single-commit spec diffs against the first parent; topic diff default from 2025-11-17; `merge` parameter removed 2026-09-04 (the spec still lists it) | confirmed | [spec](https://api.bitbucket.org/swagger.json), [CHANGE-2868](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-2868), [CHANGE-3407](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3407) |
| 27 | Diffstat `pagelen` 100 accepted | confirmed; also found that 500/1000/5000 are echoed back (effect untested) | P7 re-probe |
| 28 | Rate limits: anonymous 60/h per IP; authenticated counted per user ID; `/2.0/repositories/*` 1,000/h (scaled up to 10,000 for access tokens or Forge `asApp`, Standard/Premium, 100 or more paid users); Git 60,000/h; raw 5,000/h; archives 1,500/h; webhooks 1,000/h; app properties 2,000/h; invitations 100/min | confirmed | [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/), [CHANGE-1970](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-1970) |
| 29 | `X-RateLimit-*` headers "returned on scaled endpoints only" | corrected: returned only for access-token and Forge `asApp` requests, so OAuth/API-token clients get none. Throttling advice updated | [rate limits](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) |
| 30 | Status on limit exceeded "not found" | added: anonymous calls get 429, text/plain, no `Retry-After` (observed live) | live probe 2026-12-05 |
| 31 | Issue tracker APIs removed 2026-08-20 | confirmed | [CHANGE-3401](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3401) |
| 32 | "The code search API was removed on 2026-11-15" | corrected: only the legacy API was removed; `POST /workspaces/{ws}/codesearch` replaces it | [CHANGE-3167](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3167), [CHANGE-3539](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3539) |
| 33 | GCM before 3.0.0 blocked for OAuth Git from 2026-11-30 | confirmed | [CHANGE-3488](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3488) |
| 34 | Access tokens: max 25 per resource; project and workspace tokens need Premium | confirmed | [access tokens](https://support.atlassian.com/bitbucket-cloud/docs/access-tokens/) |
| 35 | GDPR: usernames removed 2019-04-29; `account_id` is the unique ID; `nickname` is not unique | confirmed | [GDPR changes](https://developer.atlassian.com/cloud/bitbucket/bitbucket-api-changes-gdpr/), [CHANGE-442](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-442) |
| 36 | 160 changelog entries | corrected: the fact-check fetch returned `totalCount` 158 with the type filter used. A count of 160 could not be reproduced, so the text now says "about 160 (158 observed)" | changelog service (`cl_0.json`) |
| 37 | SSH host move to `ssh.bitbucket.org` | added (omission; relevant only to the opt-in clone path) | [CHANGE-3162](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3162), [CHANGE-3530](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3530) |
| 38 | Diffstat `pagelen` above 100 returns more than 100 rows per page | downgraded: `pagelen` 500/1000/5000 are echoed back, but row count is untested (5-file commit); a `pagelen=10000` probe hit 429. See open question 17 | P7 re-probe; [Unverified/Assumption] |
| 39 | PR `/activity` and workspace per-user PR `pagelen` caps | downgraded: not established; probes hit the anonymous 429. The body makes no verified claim about these caps. See open question 18 | live re-probe 2026-12-05 (429) |
| 40 | Every live probe in this file is anonymous, against public `atlassian/*` repos | confirmed. Scope enforcement and authenticated rate-limit behaviour are verified from the spec and docs only, not live | probe URLs P1-P8 |

