# 01 — Git Wrapped reference implementation: source analysis

> Phase 0 research deliverable #1 (see [BRIEF.md §3.1, §19](../BRIEF.md)). Research only. No implementation code.
> Analysis date: 2026-12-05. Analyst: research subagent.
>
> **Snapshot analysed:** `gabriel-pineda/git-wrapped-api` at HEAD commit
> [`ca2b9650103f8383d21229f552cbfe3cfd09720c`](https://github.com/gabriel-pineda/git-wrapped-api/commit/ca2b9650103f8383d21229f552cbfe3cfd09720c)
> (committed 2026-12-01, four days before this analysis). That commit changed the year-window, `totalCommits` and
> language semantics. Open PRs [#10](https://github.com/gabriel-pineda/git-wrapped-api/pull/10) and
> [#13](https://github.com/gabriel-pineda/git-wrapped-api/pull/13) would change them again. Everything below describes
> **this snapshot only**. All line references point at permalinks pinned to that SHA.

## Tag legend

| Tag | Meaning |
|---|---|
| **[Verified]** | Read in the cloned source file, in an official doc, or in the live GitHub GraphQL schema (introspection) during this task, with link. |
| **[Verified-empirical]** | Observed from a live API call during this task (date 2026-12-05, query shape and error text quoted). Not stated as such in the docs found. |
| **[Inferred]** | Reasoned from verified facts; not tested. |
| **[Unverified/Assumption]** | Third-party claim or something that could not be confirmed. |

Permalink shorthand used below: `stats.ts#Lx-Ly` =
`https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#Lx-Ly`.

Live tests were run with the analyst's own `gh` CLI token, not with the Git Wrapped server token. Visibility-dependent
results (private repos, restricted counts) can differ for another token. Public users (`torvalds`, `archiewood`) were used
as test subjects.

---

## 0. Headline findings (read this first)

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
   [BRIEF §5.1](../BRIEF.md) says repo commit history and the contribution graph are not equivalent, and BRIEF §9 is
   the privacy model.

---

## 1. License findings

### 1.1 API repository — `gabriel-pineda/git-wrapped-api`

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

### 1.2 Website — git-wrapped.com

| Item | Finding | Tag / source |
|---|---|---|
| Separate public frontend repo by the author | **Not found.** The author's public repos (`gh api users/gabriel-pineda/repos`) are `ai-rewind-skill, ascii-flowers, ascii-gift, basic-x, git-wrapped-api, hoop-upload, shopify-app-feedback-board, terminal-hub`. None is the website. | **[Verified-empirical]** |
| GitHub search for the site's code | `gh search repos git-wrapped` and `gh search code "git-wrapped.com"` / `"api/github/wrapped"` only return profile READMEs embedding the card, unrelated "wrapped" clones, and this API repo. | **[Verified-empirical]** |
| Licence / OSS statement on site | None. Footer reads "© 2026 GitHub Wrapped · Request a feature · Sponsor · 2025 edition". No repo links, privacy policy or terms links. | **[Verified]** (fetched [git-wrapped.com](https://git-wrapped.com/) 2026-12-05) |
| Site endpoints not in repo | `https://git-wrapped.com/api/github/wrapped-card?username=<u>&theme=0` (embedded in e.g. [Xe/Xe README](https://github.com/Xe/Xe)), `https://git-wrapped.com/api/github/wrapped?username=<u>&year=<y>` (named in [issue #11](https://github.com/gabriel-pineda/git-wrapped-api/issues/11)) | **[Verified-empirical]**: `GET /api/github/wrapped?username=torvalds&year=2025` → HTTP 200, keys `username, name, avatarUrl, year, calendar(365 × {date,count,weekday}), stars, languages(8)` |
| README claim vs live site (added in fact-check) | README L3: "Git Wrapped is the API that powers git-wrapped.com". The live site returns **404** for the repo's route `/api/stats?username=torvalds&year=2025`, while `/api/github/wrapped-card?username=torvalds&theme=0` returns `200 image/png`. | README **[Verified]** [README.md#L3](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L3); HTTP codes **[Verified-empirical]** (curl, 2026-12-05) |
| Conclusion | The website's code is **not public**, and its licence is **unknown/proprietary by default**. Do **not** treat the site's UI, copy, card designs, or `/api/github/*` behaviour as MIT. | **[Inferred]** from the rows above |
| Site uses a GitHub sign-in? | The homepage asks only for a username, with no OAuth prompt. [Issue #4](https://github.com/gabriel-pineda/git-wrapped-api/issues/4) (closed) complained about being "forced to star to use the service" at some point. | **[Verified]** page fetch; #4 is **[Unverified/Assumption]** about historical site behaviour |

### 1.3 What MIT requires if we reuse anything

| Requirement | Detail | Tag |
|---|---|---|
| Keep notice | "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software." So any copied substantial portion must carry `Copyright (c) 2024 gabriel-pineda` plus the full permission text (e.g. in `THIRD_PARTY_NOTICES.md` or a header in the copied file). | **[Verified]** [LICENSE#L12-L13](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE#L12-L13) |
| Compatibility | MIT code can be included in an MIT or Apache-2.0 project ([BRIEF §15](../BRIEF.md)) if the notice is kept. | **[Inferred]** (standard permissive-licence compatibility; no legal review done) |
| Ideas / metrics | Re-implementing the *concepts* (streak, best month, sqrt weighting) without copying expression needs no attribution. A credit line in the docs is still courteous. | **[Inferred]** |
| Recommendation | **Do not copy code.** The single 303-line file has nothing worth copying verbatim (see §8). Reuse concepts only and credit Git Wrapped in `docs/` as inspiration. | Recommendation |

---

## 2. Architecture

### 2.1 File inventory (all 17 tracked files read)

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

### 2.2 Tech stack

| Layer | Choice | Source |
|---|---|---|
| Framework | Next.js **13.5.7**, **Pages Router** (`src/pages`) | **[Verified]** [package.json](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json) |
| Runtime | API route declares `export const runtime = "edge"` | **[Verified]** [stats.ts#L4](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L4). Next 13.5.7 honours a top-level `runtime` export in `pages/` (`resolvedRuntime = runtime \|\| config.runtime`) **[Verified]** [next.js v13.5.7 get-page-static-info.ts](https://github.com/vercel/next.js/blob/681d59f76004734c98d5e4e257b75870b50c2402/packages/next/src/build/analysis/get-page-static-info.ts#L563-L572) |
| GitHub client | `@octokit/rest` ^21.0.2, used **only** for `octokit.graphql(...)`. No REST method is called anywhere. | **[Verified]** [stats.ts#L2](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L2), [#L210](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210) (only Octokit call site; grep for `octokit.` finds L11 and L210 only) |
| UI | React 18, Tailwind 3, `react-json-view` 1.21.3 | **[Verified]** package.json |
| Persistence | None (no DB, KV, files) | **[Verified]** (no imports besides `next/server` and `@octokit/rest` in stats.ts L1-L2) |
| Tests / CI | None in repo | **[Verified]** (17-file inventory) |
| Deploy target | Vercel implied (`.vercel` in `.gitignore`, `vercel.svg`) | **[Inferred]** |

### 2.3 Request flow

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

## 3. Auth flow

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
opposite of [BRIEF §5.1/§9](../BRIEF.md) (user-authorized GitHub App/OAuth, least privilege, per-user credentials).
Do not adopt it.

---

## 4. Data collection (endpoint table)

There is exactly **one** upstream call per request **[Verified]** ([stats.ts#L210-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210-L214)).

| # | Transport | Endpoint | Variables | Pagination | Source |
|---|---|---|---|---|---|
| 1 | GraphQL POST via `octokit.graphql` | `https://api.github.com/graphql` (Octokit default base URL) | `username` (raw query param), `from` = `Y-01-01T00:00:00.000Z`, `to` = `min(now, Y-12-31T23:59:59.000Z)` ISO strings | **None.** No `pageInfo`/`after` requested anywhere | [stats.ts#L167-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L167-L214) |
| — | REST | **none** | — | — | grep: no `octokit.rest`/`octokit.request`/`fetch(` in stats.ts |

### 4.1 The actual query (verbatim fields, [stats.ts#L168-L207](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L168-L207))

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

### 4.2 Field semantics (from the live GitHub GraphQL schema, introspected 2026-12-05)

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

### 4.3 What is *not* collected (negative findings)

| Not collected | Evidence |
|---|---|
| Individual commits (SHA, message, author/committer date, additions/deletions) | No `history`, `Commit`, or REST `/repos/{o}/{r}/commits` in query/code **[Verified]** |
| Repository list beyond top-100-by-stars, or repo names at all | `nodes { stargazerCount primaryLanguage { name } }` only; no `nameWithOwner` **[Verified]** L198-L205 |
| Pull requests, reviews, issues (as entities) | Not in query **[Verified]** |
| Hour-of-day data | Calendar is day-granular. No hourly stats possible **[Inferred]** |
| User profile (name, avatar) | Not in query. The git-wrapped.com API returns `name`/`avatarUrl`, which is more evidence of a separate backend **[Verified-empirical]** |
| Any source code / diffs | Not collected **[Verified]** |

---

## 5. Metric derivation table

| Output metric | Source field(s) | Direct / Derived | How (file:line) | Caveats |
|---|---|---|---|---|
| `calendarData` | `contributionCalendar.weeks[].contributionDays[]` | **Direct** (filtered) | Flatten + keep `fromDay <= date <= toDay` (string compare on `YYYY-MM-DD`) [L218-L223](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L218-L223) | Day counts are **all contribution types** (§0.3). The comment says GitHub "pads the calendar to full weeks". Padding was **not observed** for 2024/2025 full-year windows (first day = Jan 1, last = Dec 31) **[Verified-empirical]**, so the filter is defensive. |
| `totalCommits` | Sum of filtered `contributionCount` | **Derived** | [L271-L274](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L271-L274) | **Misnamed.** These are contributions (commits + PRs opened + issues opened + PR reviews + discussions opened/answered (added in fact-check) + repos created/forked + restricted private counts if the user opted in). Per [What counts as a contribution](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference), commits only count if made with an email linked to the account, in a non-fork, on the default or `gh-pages` branch, plus extra conditions. The schema offers `totalCommitContributions` ("How many commits were made by the user in this time span."), but the code does not use it. |
| `commitRank` | `totalCommits` | **Derived (heuristic)** | Hard-coded thresholds 5000/2000/1000/500/200/50 → "Top 0.5%-1%" … "Bottom 30%" [L90-L98](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L90-L98) | No data source cited. The comment says "approximations based on general GitHub activity patterns". The percentile claim is **unsupported**, so it breaks the [BRIEF §7.5](../BRIEF.md) "no unsupported claims" rule. Also inherits the contribution-vs-commit inflation. |
| `longestStreak` | Filtered calendar days | **Derived** | Consecutive days with `contributionCount > 0` within the window [L260-L269](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L260-L269) | Capped at the year (a streak crossing Jan 1 is cut). Contribution-based. No `currentStreak` in the output (the `currentStreak` variable is a loop temp). The old >366-day bug (closed PR [#6](https://github.com/gabriel-pineda/git-wrapped-api/pull/6) "[Bug] streak greater than 366 days"; it is a PR, not an issue (corrected in fact-check)) is prevented by the year filter at HEAD **[Inferred]**. |
| `mostActiveMonth.name` / `.commits` | Filtered calendar days | **Derived** | Month via `new Date(day.date).getMonth()+1`, summed, sorted desc, first [L226-L244](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L226-L244), [L286-L289](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L286-L289) | `new Date("YYYY-MM-DD")` parses as UTC midnight, while `getMonth()` uses the **runtime's local** time zone. On a host west of UTC, the 1st of each month falls into the previous month's bucket, and Jan 1 falls into the December bucket (`TZ=America/Los_Angeles node -e 'new Date("2025-01-01").getMonth()+1'` → `12`; `"2025-03-01"` → `2`) **[Verified-empirical]** (Node, local test). On a UTC runtime (e.g. Edge) this is benign **[Inferred]**. Ties: keys `"10"`,`"11"`,`"12"` are canonical integer keys and iterate before `"01"`…`"09"`, so after the stable sort a tie (e.g. a zero-activity full year) resolves to **October** (or to the earliest-inserted month if the window ends before October) **[Verified-empirical]** (Node test of the same `Object.entries(...).sort` pattern). Contribution-based. |
| `mostActiveDay.name` | Filtered calendar days | **Derived** | Sum per `weekday` (0-6), sorted desc, first [L235-L248](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L235-L248), name via `WEEKDAY_NAMES` [L283](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L283) | Ties resolve to the lowest weekday index (Sunday) because integer-like object keys iterate ascending **[Verified-empirical]** (Node test of the same pattern returned `'0'`). A user with zero activity gets "Sunday"/"October" rather than "no data", which breaks the BRIEF "missing ≠ zero" rule. |
| `mostActiveDay.commits` | Same | **Derived** | `round(sumForWeekday / (days/7))`, i.e. the **average per occurrence** of that weekday, not a total [L284](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L284) | Field name implies a count, but the value is an average. Approximate divisor (`days/7`, not the exact number of that weekday). |
| `starsEarned` | `repositories(first:100, orderBy STARGAZERS).nodes[].stargazerCount` | **Derived** (sum) | [L251-L254](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L251-L254) | **Not year-scoped**: lifetime stars, not "earned" this year. Top 100 repos only. Default `ownerAffiliations: [OWNER, COLLABORATOR]` could include repos the user doesn't own **[Verified]** default; whether that explains [#5](https://github.com/gabriel-pineda/git-wrapped-api/issues/5) ("5000+ stars") is **[Unverified]**. A test with `archiewood` using the analyst's token returned only self-owned repos for the default affiliation, so #5 was not reproduced at HEAD **[Verified-empirical]**. #5 may have concerned the website's separate backend. Includes forks and viewer-visible private repos. |
| `topLanguages` (primary path) | `commitContributionsByRepository[].contributions.totalCount` + `repository.languages(first:6)` | **Derived** | Only if window commit total ≥ `MIN_YEAR_COMMITS` (3). For each repo: `Σ_lang (edge.size/totalSize) × sqrt(repoCommits)`, top 3 [L40-L69](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L40-L69), [L80-L83](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L80-L83) | Max 100 repos, max 6 languages per repo. `totalSize` covers all languages, but only 6 edges are summed. Uses **current** repo composition, not what the user changed. Repos the viewer cannot see are absent. The sqrt weighting is a design choice with no cited basis. |
| `topLanguages` (fallback) | `repositories(first:100).nodes[].primaryLanguage.name` | **Derived** | Count of repos per primary language, top 3 [L71-L78](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L71-L78) | Used when fewer than 3 visible commit contributions exist, or when no language sizes resulted. **Not year-scoped**, top 100 by stars. The response does not tell the caller which path was used (no provenance flag). |
| `year` | Query param or current UTC year | **Direct** (input echo) | [L151-L158](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L151-L158), [L292](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L292) | Range 2008..current UTC year. `parseInt` accepts trailing garbage (`"2025abc"` → 2025) **[Inferred]**. |

### 5.1 Yearly aggregation summary

- Window: `[YYYY-01-01T00:00:00Z, min(now, YYYY-12-31T23:59:59Z)]`, passed to `contributionsCollection(from,to)` **[Verified]** [L161-L164](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L161-L164), [L210-L214](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L210-L214).
- The window is UTC. GitHub buckets commits using "the time zone information in the commit timestamp". PRs/issues opened on GitHub use "your browser's time zone" **[Verified]** [What counts as a contribution](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference). The user's local timezone is never considered by Git Wrapped **[Verified]** (no tz input).
- **Conflicting official text (added in fact-check):** the concepts page states "Contributions are timestamped according to Coordinated Universal Time (UTC) rather than your local time zone." **[Verified]** ([Contributions on your profile](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile)), while the reference page says commits "use the time zone information in the commit timestamp" **[Verified]** ([reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference)). The two docs do not agree on how calendar days are bucketed; the observation below is consistent with neither being a simple UTC-day rule. Not resolved; see open question 1.
- Unexplained observation: a window `2025-03-01T00:00:00+11:00 .. 2025-03-03T00:00:00+11:00` (normalised by GitHub to `startedAt 2025-02-28T13:00:00Z, endedAt 2025-03-02T13:00:00Z`) returned **four** calendar days (02-28 … 03-03) **[Verified-empirical]**. The calendar's day bucketing relative to `from/to` is therefore **not** simply UTC-day aligned. This is recorded as an open question; no claim is made.
- Before HEAD (commit `695a295`), the route queried the default last-365-days window and filtered from a hard-coded `2024-01-01`, so 2025 commits leaked into "2024" ([#8](https://github.com/gabriel-pineda/git-wrapped-api/issues/8)) **[Verified]** via `git show ca2b965` diff and the commit message.

---

## 6. Response schema

### 6.1 Success — HTTP 200 (`GitHubStats`, [stats.ts#L21-L37](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L21-L37), built at [L277-L293](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L277-L293))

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

### 6.2 Errors

| Case | HTTP | Body | Source |
|---|---|---|---|
| Missing `username` | 400 | `{"error":"Username parameter is required"}` | [L144-L149](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L144-L149) |
| Bad `year` | 400 | `{"error":"Year must be between 2008 and <currentYear>"}` | [L153-L158](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L153-L158) |
| Anything else (unknown user, GitHub error, rate limit, network, runtime TypeError) | **500** | `{"error": error.message \|\| "Failed to fetch GitHub statistics"}` | [L296-L302](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts#L296-L302) |
| Unknown user specifically | 500 | Octokit throws `GraphqlResponseError` whenever `errors` is present, with message `"Request failed due to following response errors:\n - Could not resolve to a User with the login of '<u>'."` | Throw behaviour **[Verified]** on octokit/graphql.js `main`. Resolved version (fact-check, npm registry 2026-12-05, no lockfile so this can change): `@octokit/rest ^21.0.2` → 21.1.1 → `@octokit/core ^6.1.4` (6.1.6) → `@octokit/graphql ^8.2.2`; the same `if (response.data.errors) … throw new GraphqlResponseError` exists at [graphql.js v8.2.2 graphql.ts#L76-L84](https://github.com/octokit/graphql.js/blob/v8.2.2/src/graphql.ts#L76-L84) **[Verified]** (corrected in fact-check: was "resolved version not checked") [octokit/graphql.js graphql.ts#L75-L84](https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/graphql.ts#L75-L84) and [error.ts](https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/error.ts); GitHub error text (`type: NOT_FOUND`) **[Verified-empirical]**. The 404-vs-500 mapping is missing. |

---

## 7. Caching, rate limits, errors, privacy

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

## 8. Limitations & bugs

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

## 9. What can be reused conceptually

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

## 10. Open questions

1. **Calendar day bucketing vs `from/to`**: why did a 2-day window (`+11:00` offsets) return 4 calendar days? Which timezone does `contributionCalendar` use to assign dates (UTC, commit-embedded tz, or profile setting)? Docs say commits use "the time zone information in the commit timestamp", but the concepts page says contributions are "timestamped according to Coordinated Universal Time (UTC)" (conflict added in fact-check; the 4-day observation was re-run 2026-12-05 and reproduced). Needs a controlled test with known commits.
2. **Hard limits not in docs**: the 1-year span and the 100-repo `maxRepositories` cap are known only from live error messages. Is there an official doc page stating them? (Not found.)
3. **`ownerAffiliations: [OWNER, COLLABORATOR]` on another user**: when does COLLABORATOR include other people's repos for a non-self viewer? The `archiewood` test returned only owned repos.
4. **Minimum token for this query**: does a no-scope classic PAT or a fine-grained PAT with no repo permissions return identical public results? (Inferred yes. Not tested.)
5. **git-wrapped.com backend**: source and licence are not public. Its `/api/github/wrapped` schema differs. Its language method (per #11) and private-contribution handling (#14) are unverified.
6. **Does `GraphqlResponseError` ever carry the auth header?** Inferred no. Not tested.
7. **Orchestration**: the task's output path placeholder `$FILE` was not substituted. This report was written to `docs/research/01-git-wrapped-source-analysis.md`. The fact-check task referred to `docs/research/01-git-wrapped-analysis.md`, which does not exist; this file was audited instead (added in fact-check).
8. **SSO-protected org contributions via API** (added in fact-check): does `contributionsCollection` queried with the user's own PAT/GitHub App user token include contributions to SAML-SSO orgs when the token is not SSO-authorized? Docs found cover only the profile UI.

---

## Sources

- Repo at HEAD: <https://github.com/gabriel-pineda/git-wrapped-api/tree/ca2b9650103f8383d21229f552cbfe3cfd09720c>
- Issues/PRs: [#1](https://github.com/gabriel-pineda/git-wrapped-api/pull/1), [#4](https://github.com/gabriel-pineda/git-wrapped-api/issues/4), [#5](https://github.com/gabriel-pineda/git-wrapped-api/issues/5), [#6](https://github.com/gabriel-pineda/git-wrapped-api/issues/6), [#8](https://github.com/gabriel-pineda/git-wrapped-api/issues/8), [#10](https://github.com/gabriel-pineda/git-wrapped-api/pull/10), [#11](https://github.com/gabriel-pineda/git-wrapped-api/issues/11), [#12](https://github.com/gabriel-pineda/git-wrapped-api/issues/12), [#13](https://github.com/gabriel-pineda/git-wrapped-api/pull/13), [#14](https://github.com/gabriel-pineda/git-wrapped-api/issues/14)
- GitHub GraphQL Users reference: <https://docs.github.com/en/graphql/reference/users> (field descriptions also confirmed via live `__type` introspection of `User`, `ContributionsCollection`, `ContributionCalendar`, `ContributionCalendarDay`, `Repository`, 2026-12-05)
- GitHub GraphQL rate & query limits: <https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api>
- What counts as a contribution: <https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference>
- Contributions on your profile (UTC note): <https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile>
- OAuth scopes: <https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps>
- Octokit graphql.js @ `9a24048`: <https://github.com/octokit/graphql.js/tree/9a240488b843ac4ac87e9d1a2e285d7f2feebff0>; request-error.js @ `7302ac8`: <https://github.com/octokit/request-error.js/tree/7302ac8a07cbcdd85d004e7e195f03da62550d23>
- Next.js v13.5.7 `get-page-static-info.ts`: <https://github.com/vercel/next.js/blob/681d59f76004734c98d5e4e257b75870b50c2402/packages/next/src/build/analysis/get-page-static-info.ts>
- git-wrapped.com homepage and `/api/github/wrapped` (fetched 2026-12-05)

---

## Fact-check log

Independent fact-check, 2026-12-05. Method: fresh clone of the repo into a scratch dir (contents treated as data, nothing executed), raw-source fetches at the cited SHAs, live GraphQL introspection and queries via `gh api graphql`, `curl` against git-wrapped.com, and re-reading the cited GitHub docs. Only claims actually re-checked are listed.

| # | Claim | Result | Source |
|---|---|---|---|
| 1 | HEAD = `ca2b965…` (2026-12-01), 3 commits total, 17 tracked files | confirmed | `git log`, `git ls-files` on fresh clone |
| 2 | LICENSE is MIT, `Copyright (c) 2024 gabriel-pineda`, 21 lines; GitHub SPDX `MIT` | confirmed | [LICENSE](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/LICENSE); `gh api repos/gabriel-pineda/git-wrapped-api` |
| 3 | Repo metadata: created 2024-12-21, 1358 stars, 31 forks, 11 open issues | confirmed (stars 1359 at re-check; drift) | `gh api repos/gabriel-pineda/git-wrapped-api` |
| 4 | README documents classic PAT with `public_repo`, `read:user` (L12-L22); MIT statement L81-L83 | confirmed | [README.md](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md) |
| 5 | Repo is not what git-wrapped.com serves | confirmed, strengthened: site returns 404 for `/api/stats`; README L3 claims it "powers" the site (omission added) | curl 2026-12-05; [README.md#L3](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/README.md#L3) |
| 6 | Live `/api/github/wrapped?username=torvalds&year=2025` → 200, keys `username,name,avatarUrl,year,calendar(365),stars,languages(8)` | confirmed | curl 2026-12-05 |
| 7 | Site footer "© 2026 GitHub Wrapped", no repo/privacy/terms links; author's public repos list | confirmed | curl of https://git-wrapped.com/; `gh api users/gabriel-pineda/repos` |
| 8 | Single GraphQL query, `maxRepositories:100`, `languages(first:6)`, `repositories(first:100, STARGAZERS)`; line refs L4, L6-L13, L167-L214, L271-L274, L284, L297 | confirmed | [stats.ts @ ca2b965](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/src/pages/api/stats.ts) |
| 9 | Next.js 13.5.7, `@octokit/rest ^21.0.2`, `private: true`, no license field | confirmed | [package.json](https://github.com/gabriel-pineda/git-wrapped-api/blob/ca2b9650103f8383d21229f552cbfe3cfd09720c/package.json) |
| 10 | Next 13.5.7 honours top-level `runtime` export in `pages/` (`runtime \|\| config.runtime`); commit `681d59f` = tag v13.5.7 | confirmed (L569-L571) | [get-page-static-info.ts](https://github.com/vercel/next.js/blob/681d59f76004734c98d5e4e257b75870b50c2402/packages/next/src/build/analysis/get-page-static-info.ts#L563-L572); `gh api repos/vercel/next.js/commits/v13.5.7` |
| 11 | `public_repo` = read/write to public repos; "(no scope)" = read-only public info | confirmed | [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) |
| 12 | Schema text: `from`/`to` descriptions, `maxRepositories` default 25, `restrictedContributionsCount`, `totalCommitContributions`, `weekday` (1 = Monday), `ownerAffiliations` default `[OWNER, COLLABORATOR]` | confirmed | live `__type` introspection 2026-12-05 |
| 13 | 1-year span hard error (`VALIDATION`) for 2024-01-01..2025-06-01; leap-year 2024 accepted (366 days) | confirmed; still not in [rate/query limits doc](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) or the Users reference | live query 2026-12-05 |
| 14 | `maxRepositories:101` → `ARGUMENT_LIMIT` "Only up to 100 repositories is supported." | confirmed; not found in docs | live query 2026-12-05 |
| 15 | torvalds 2025: calendar 2925 = 2922 commits + 1 issue + 2 repos; PRs/reviews 0; 365 days Jan 1..Dec 31 | confirmed (restricted 0) | live query 2026-12-05 |
| 16 | `+11:00` 2-day window → `startedAt 2025-02-28T13:00Z`, `endedAt 2025-03-02T13:00Z`, 4 calendar days | confirmed (reproduced) | live query 2026-12-05 |
| 17 | GraphQL limits: 5,000 pts/h/user; `first`/`last` 1-100; 500,000 nodes; 10 s timeout; 100 concurrent; 2,000 pts/min | confirmed; omissions added (CPU-time limit, App installation limits, no documented span limit) | [GraphQL rate & query limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api) |
| 18 | Contribution rules: linked email, non-fork, default or `gh-pages` branch, + extra conditions; commit tz vs browser tz | confirmed; omissions added: discussions and forks count; concepts page says UTC (conflict) | [reference](https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference); [concepts](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile) |
| 19 | Octokit throws `GraphqlResponseError` on any `errors` | confirmed on `main` @ `9a24048` (L76-L84) and on resolved v8.2.2; "resolved version not checked" corrected | [graphql.ts @ 9a24048](https://github.com/octokit/graphql.js/blob/9a240488b843ac4ac87e9d1a2e285d7f2feebff0/src/graphql.ts#L75-L84); [v8.2.2](https://github.com/octokit/graphql.js/blob/v8.2.2/src/graphql.ts#L76-L84); npm registry |
| 20 | `RequestError` redacts `authorization` header | confirmed at cited SHA (L48-L65) and v6.1.8 | [request-error.js index.ts](https://github.com/octokit/request-error.js/blob/7302ac8a07cbcdd85d004e7e195f03da62550d23/src/index.ts#L48-L65) |
| 21 | Local-tz `getMonth()` shift (LA: Jan 1 → 12, Mar 1 → 2); tie → "October"/"Sunday"; `parseInt("2025abc")` → 2025 | confirmed (Node re-run) | local Node test |
| 22 | Pre-HEAD `695a295` queried default window and filtered from hard-coded `2024-01-01` | confirmed (`contributionsCollection` without args; L137 filter) | `git show 695a295:src/pages/api/stats.ts` |
| 23 | Issue/PR numbers and states (#1 open PR, #4 closed, #5/#8/#11/#12/#14 open issues, #10/#13 open PRs) and quoted claims (136 repos, "whenever the server token could see them", 171 → 1, 5000+ stars, `<style jsx>` tsc error) | confirmed as quotes (claims themselves stay **[Unverified]**) | `gh api repos/gabriel-pineda/git-wrapped-api/issues/N` |
| 24 | #6 described as an issue | corrected: #6 is a closed **PR** | [#6](https://github.com/gabriel-pineda/git-wrapped-api/pull/6) |
| 25 | Private/org visibility caveats | omission added: SAML SSO org activity hidden without active SSO session; anonymized for outside viewers | [concepts](https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile) |
| 26 | §2.1 file line counts (`_app` 6, `_document` 13, `globals.css` 27, `next.config.js` 9, `tsconfig` 22, `tailwind` 20, `postcss` 6, `.eslintrc` 3, `.gitignore` 35, `stats.ts` 303, `index.tsx` 230, README 95, package.json 29) | confirmed | `wc -l` on fresh clone |

No claim was downgraded: every re-checked [Verified] claim was reproduced. Not re-checked (left as authored): `Repository.languages` / `ContributionCalendar` introspection text, the `archiewood` affiliation test, the Xe/Xe README embed.
