# P0 live spike runbook (S1, S2, S3, S4, S6)

**Status: PENDING. The harnesses are written but none has been run with a real token.** They have only been
syntax-checked (`node --check`); none has been executed live against a provider. Every result below is therefore
unverified until the owner runs it.

Plan: `.omc/plans/multi-tenant-oauth.md` §11 P0 and §15.2. S5 and S7 are outside the scope of this runbook.
The harnesses live under `scripts/spikes/`, are not imported by application code, and are not in CI/test globs. All of them are read-only (GET or GraphQL query).

## Common rules

- Tokens are read only from env and never written anywhere (only the known prefix type, e.g. `ghp_`, is reported). If one is missing, the script exits with a clear message (exit 2).
- Target users come from arguments, from `--targets a,b`, or from a `targets.local.txt` file in the script folder (one login per line). Examples use only `octocat`.
- Output: JSON to stdout and `results.local.json` in the folder (both in `.gitignore`: `scripts/spikes/**/results.local.*`, `targets.local.*`). The result file is overwritten on every run.
- Real logins, emails, org names and server names are not written into this repo (this document included). Move only anonymised results into the table.
- Running: `node scripts/spikes/<spike>/run.mjs ...` (Node >= 24, global `fetch`; no tsx/pnpm/corepack needed).

## Harnesses

### S1 own private contributions
`ODW_SPIKE_GITHUB_TOKEN=... node scripts/spikes/s1-github-own-private/run.mjs --scenario a-personal-private [--show-names]`

- Check: whether `viewer.contributionsCollection` returns `restrictedContributionsCount`, `hasAnyRestrictedContributions` and `isPrivate: true` entries in `commitContributionsByRepository`.
- Token: an OAuth App token with scope `read:user` (in the matrix, a GitHub App user token as well, for information). `x-oauth-scopes` and the token expiry header go into the report (to note whether it is non-expiring).
- Matrix (each row a separate run): a personal private repo, b unrestricted org private repo, c org with OAuth App access restriction, d SAML-SSO org (with / without an active session), e App user token without an installation.
- Pass: the plan says "S1 passes", and the result decides the GitHub app type (decision #2). Criterion: in a and b the private breakdown or `restrictedContributionsCount` > 0 is visible. Not seeing it in c and d may be an expected restriction; record the result as is.

#### Getting a `read:user`-only OAuth App user token for S1

A personal access token (classic or fine-grained) does **not** test S1's claim: the question is what an **OAuth App
user token** with only `read:user` returns, and a PAT has different grant and org-policy semantics (OAuth App access
restrictions and SAML-SSO authorisation apply differently). Use the OAuth device flow, which needs no callback server
and no client secret:

1. Create (or reuse) a test OAuth App in the GitHub developer settings and enable **Device Flow** on it. Copy only its
   client id. Keep the client id out of the repo; supply it through env, e.g. `export ODW_SPIKE_GITHUB_OAUTH_CLIENT_ID=...`.
2. Request a device code for exactly `read:user`:
   `curl -s -X POST -H 'Accept: application/json' -d "client_id=$ODW_SPIKE_GITHUB_OAUTH_CLIENT_ID" -d 'scope=read:user' https://github.com/login/device/code`
   The response has `device_code`, `user_code`, `verification_uri` and `interval`.
3. Open `verification_uri` in a browser signed in as the test account, enter `user_code`, and approve. For rows c and
   d, this is where the org's OAuth App restriction / SAML-SSO authorisation does or does not get granted; record
   which.
4. Poll for the token every `interval` seconds until it is issued:
   `curl -s -X POST -H 'Accept: application/json' -d "client_id=$ODW_SPIKE_GITHUB_OAUTH_CLIENT_ID" -d "device_code=<device_code>" -d 'grant_type=urn:ietf:params:oauth:grant-type:device_code' https://github.com/login/oauth/access_token`
   Use the returned `access_token` (prefix `gho_`) and check that its `scope` field is `read:user` only.
5. Run the harness with it in env only (not in shell history if avoidable, e.g. `read -s ODW_SPIKE_GITHUB_TOKEN; export ODW_SPIKE_GITHUB_TOKEN`).
   The harness reports the `x-oauth-scopes` header; if it shows anything beyond `read:user`, the run does not count.
6. Afterwards revoke the grant (GitHub settings, Applications, Authorized OAuth Apps) or delete the test OAuth App.

For row e (App user token, information only), use a GitHub App with device flow enabled the same way; its user
token has the prefix `ghu_` and no OAuth scopes. **[Unverified]**: these steps follow GitHub's device-flow docs and
have not been run for this spike.

### S2 tokenless 401 and public-only PAT
`ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s2-github-public-pat/run.mjs octocat <other-account>`

- Check: tokenless GraphQL status; another user's `contributionsCollection` data with a public-only fine-grained PAT; count of `isPrivate: true` entries.
- Token: fine-grained PAT, "Public repositories (read-only)", no org membership. At least one target must be an account with private contributions.
- Pass (plan): the tokenless call returns 401, the public PAT reads another user's public data, `privateEntries` = 0. The script produces `checks` and a `verdictHint`; the final verdict is the owner's.

### S3 GitLab events
`ODW_SPIKE_GITLAB_TOKEN=... node scripts/spikes/s3-gitlab-events/run.mjs octocat --max-pages 5`

- Check: `/users/:id/events` pagination, the empty page past the end (status, empty array, headers), tokenless vs tokened difference, `target_type`/`action_name` distribution (MergeRequest coverage).
- Token: a PAT with `read_user` scope (also with an OAuth app token if available). Defaults to gitlab.com.
- Manual: PKCE support and the OAuth token prefix are checked in the OAuth app flow (the script does not measure them).
- Pass: not go/no-go; it sets the P3 scope. Criterion: pagination ends reliably, and whether MR events cover the MR metrics (opened, merged, closed); if not, MR metrics are `unavailable` in P3.

### S4 Bitbucket
`ODW_SPIKE_BITBUCKET_TOKEN=... node scripts/spikes/s4-bitbucket/run.mjs --workspace example-org --repo example-repo`

- Check: `/2.0/user`, `/2.0/user/emails`, `/2.0/workspaces` and `/2.0/user/workspaces`, `/2.0/pullrequests/{account_id}` with all states, the repo commit endpoint (author fields).
- Token: an OAuth consumer token with scopes `account`, `email`, `pullrequest`, `repository` (read). For an API token (Basic) also provide `ODW_SPIKE_BITBUCKET_EMAIL`. The OAuth token prefix and API token status are noted from the OAuth flow.
- Pass: not go/no-go; it sets the P4 scope. Criterion: the email is readable (for login), a working workspace listing endpoint exists, the PR list returns all states, commit author mapping is possible.

### S6 cold report time and cost
`ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s6-github-cold-report/run.mjs octocat <account2> ... <account10>`

- Check: time and `rateLimit.cost` for one big query and for 3 split queries per account; whether the `maxRepositories: 100` limit was hit.
- Token: a public-only PAT is enough (or `ODW_SPIKE_GITHUB_TOKEN`).
- Accounts: at least 10, with different profiles (low activity, medium, very heavy, commits to 100+ repos).
- Pass (plan): no measurement, the very heavy account included, exceeds 10 s, and the cost per report is <= 20 points. If the cost is > ~10 points, the §15.2 capacity calculation is redone. A p95 cannot be derived from a single account.

## Query source

Field names were taken from the existing queries in `packages/provider-github/src/graphql.ts` (`restrictedContributionsCount`, `contributionCalendar`, `commitContributionsByRepository(maxRepositories: 100)`, `pullRequestContributionsByRepository`). `issueContributionsByRepository`, `pullRequestReviewContributionsByRepository` and `hasAnyRestrictedContributions` were not in the repo; they are known fields from the GitHub GraphQL schema (the `schema.docs.graphql` quoted in the OQ-GH1 note), but since the harness was never run they are **[Unverified]**. If the schema rejects a field, it appears in the `errors` field.
Bitbucket and GitLab endpoint paths are based on documentation and were not verified live **[Unverified]**.

## Result table

| Spike | Sub-check | Result | Note |
|---|---|---|---|
| S1 | a personal private repo | PENDING — needs owner-run with real tokens | |
| S1 | b unrestricted org private | PENDING — needs owner-run with real tokens | |
| S1 | c org with OAuth App access restriction | PENDING — needs owner-run with real tokens | |
| S1 | d SAML-SSO (with / without session) | PENDING — needs owner-run with real tokens | |
| S1 | e App user token (information) and token expiry | PENDING — needs owner-run with real tokens | |
| S2 | tokenless GraphQL 401 | PENDING — needs owner-run with real tokens | |
| S2 | public-only PAT reads another user's public data | PENDING — needs owner-run with real tokens | |
| S2 | private repo names do not leak | PENDING — needs owner-run with real tokens | |
| S3 | events pagination and empty page | PENDING — needs owner-run with real tokens | |
| S3 | tokenless vs `read_user` | PENDING — needs owner-run with real tokens | |
| S3 | MergeRequest event coverage | PENDING — needs owner-run with real tokens | |
| S3 | PKCE and OAuth token prefix | PENDING — needs owner-run with real tokens | manual |
| S4 | `/user` and `/user/emails` | PENDING — needs owner-run with real tokens | |
| S4 | workspace listing | PENDING — needs owner-run with real tokens | |
| S4 | `pullrequests/{selected_user}` all states | PENDING — needs owner-run with real tokens | |
| S4 | commit endpoint behaviour | PENDING — needs owner-run with real tokens | |
| S4 | API token status and OAuth prefix | PENDING — needs owner-run with real tokens | manual |
| S6 | >= 10 accounts, time <= 10 s | PENDING — needs owner-run with real tokens | |
| S6 | cost per report <= 20 points | PENDING — needs owner-run with real tokens | |
| S6 | single query vs split comparison | PENDING — needs owner-run with real tokens | |
| S6 | `maxRepositories: 100` verification | PENDING — needs owner-run with real tokens | |

After each spike, per plan §11 "Acceptance", a separate result note is written under `docs/spikes/` (in the `OQ-*.md` format).
