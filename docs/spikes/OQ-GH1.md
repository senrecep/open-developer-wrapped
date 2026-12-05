# Spike OQ-GH1: contribution calendar under a GitHub App user access token

**Status: NEEDS-AUTHENTICATED-RUN**

Date of desk research: 2026-12-05. No authenticated request was made. GitHub's GraphQL guide
(<https://docs.github.com/en/graphql/guides/forming-calls-with-graphql>) says "You can authenticate to the GraphQL API
using a personal access token, GitHub App, or OAuth app." It does not explicitly say anonymous calls are rejected.
That was not probed either (the brief allows only GETs), so treat it as **[Unverified]**.

## Question

Does `User.contributionsCollection` (calendar, totals, `restrictedContributionsCount`, private-repo contributions)
return complete data under:

- (a) a GitHub App **user access token**, including orgs where the app is **not** installed (03 OQ11);
- (b) a **fine-grained PAT**;
- (c) a minimal OAuth token (`read:user`)?

Which permission or scope does it need? (Report §17.4 OQ-GH1; research 03 open questions 1 and 11; 01 Q4 and Q8.)

## Why it matters

- **ADR-006 / §6.2 auth by account shape.** The "several orgs" path (GitHub App with user tokens) is offered for the
  calendar only if OQ-GH1 passes. Otherwise, per ADR-006: "the App path is offered only for public and commit data".
- **Risk K1** (report §17.1): "The GitHub App user token cannot see private or restricted contributions."
- "screen 10" (as referenced in report §17.4) and the manifest's `calendarLabel` / `calendarCaveat` (§8.1), plus the
  `UnavailableReason` value `'auth_type_limitation'` ("e.g. calendar under App token if OQ-GH1 fails", §8.1).

## What the official docs say (fetched 2026-12-05)

1. GraphQL schema, <https://docs.github.com/public/fpt/schema.docs.graphql> (raw file):
   - `restrictedContributionsCount`: "A count of contributions made by the user that the viewer cannot access. Only
     non-zero when the user has chosen to share their private contribution counts."
   - `hasAnyRestrictedContributions`: "Determine if the user made any contributions in this time frame whose details
     are not visible because they were made in a private repository. Can only be true if the user enabled private
     contribution counts."
   - `contributionsCollection(from:)`: "Only contributions made at this time or later will be counted. If omitted,
     defaults to a year ago."
   - The schema states **no** token type, scope or permission requirement for `contributionsCollection`.
2. Authenticating on behalf of a user,
   <https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user>:
   - "The app can only access resources that the user has access to. If a user does not have access to a repository,
     your app cannot access that repository on their behalf even if the app is installed on that repository."
   - "The app can only access resources that it has permission to access."
   - "The app can only access resources in an account where it is installed. If your app is only installed on a
     user's personal account, it cannot access resources in an organization that the user is a member of unless the
     app is also installed on that organization."
3. Contributions on your profile, <https://docs.github.com/en/account-and-profile/concepts/contributions-on-your-profile>:
   - "By default, your contribution graph and Achievements only show activity from public repositories. You can
     choose to show activity from both public and private repositories, with specific details of your activity in
     private repositories anonymized."
   - "If you are part of an organization that uses SAML single sign-on (SSO), you won't be able to see contribution
     activity from the organization on your profile if you do not have an active SSO session."
4. Profile contributions reference, <https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference>:
   - "When you publicize private contributions, people without access to those private repositories will see the
     number of contributions you made each day. They will not see specific details."

**Not found in docs:** whether the calendar counts private-repo contributions in an org where the app is not
installed, when the viewer is the user themselves but acting through an App token. Rule 2.3 above is about
"resources"; whether the calendar (a user-level object) is treated as such a resource is not stated.

**[Inferred, not a result]:** Rule 2.3 suggests per-repo details (`commitContributionsByRepository` entries) for
uninstalled orgs may be missing or counted as restricted, while the daily counts may still appear as restricted
counts if the user enabled private contribution counts. This must be measured.

## What can be tested without credentials

Nothing material. The question is about token types, and the public profile calendar is HTML, not the API. No probe
was made.

## Manual test procedure (project owner, read-only)

Setup:

- A test account `U` that is a member of org `A` (app **installed**) and org `B` (app **not installed**). `U` has
  at least one private-repo commit on the default branch in each of `A`, `B` and in a personal private repo during
  the test window. These commits use an email linked to `U`.
- Run the procedure twice: once with "Private contributions" **off** in `U`'s profile settings, once **on**.
- Three tokens for `U`, each kept in a file outside the repo and never pasted into a shell command line:
  - (a) GitHub App user access token (app permissions: Metadata, Contents, Pull requests, Email addresses, all read);
  - (b) fine-grained PAT, resource owner `U` (and separately one per org, as the quick-start path does);
  - (c) OAuth token with `read:user` only.

Each header file contains one line, `Authorization: Bearer <token>`. Delete the files after the run.

Request (read-only GraphQL query; run once per token file):

```sh
cat > ./odw-gh1-query.json <<'JSON'
{"query":"query { viewer { login contributionsCollection(from: \"2026-01-01T00:00:00Z\", to: \"2026-12-31T23:59:59Z\") { hasAnyContributions hasAnyRestrictedContributions restrictedContributionsCount totalCommitContributions totalPullRequestContributions totalPullRequestReviewContributions contributionCalendar { totalContributions } commitContributionsByRepository(maxRepositories: 100) { repository { nameWithOwner isPrivate } contributions { totalCount } } } } }"}
JSON
curl -sS -H @/path/outside/repo/token-a.header -H 'Content-Type: application/json' \
  --data @./odw-gh1-query.json https://api.github.com/graphql -o result-a.json
```

Never use `-v` or `--trace` (they print the `Authorization` header). Do not commit the result files. They contain
repo names; summarise them by hand instead.

What to look for:

1. Baseline: open `U`'s profile while signed in as `U` and note the year's total and the daily counts for the test
   days.
2. For each token, compare `contributionCalendar.totalContributions` and the test-day counts with the baseline.
3. Check whether the private repos in `A`, `B` and the personal account appear in `commitContributionsByRepository`,
   or only as `restrictedContributionsCount`.
4. Record any `errors[]` entries, and their `type` and `message`, verbatim (no token).
5. `maxRepositories` has no documented upper bound. If 100 errors, use 25 (the schema default).
6. PASS for the App path means token (a) matches the baseline for `A` and the personal repo. Record org `B`
   separately; it answers 03 OQ11.

## Fallback if negative or unknown (from the report)

- ADR-006: "if OQ-GH1 fails, the App path is offered only for public and commit data."
- K1 mitigation: "The wizard recommends fine-grained PATs (already the quick-start default, §6.2) for accounts that
  need the calendar. With an App token the calendar becomes `unavailable` with a reason. Commits are unaffected
  (repo history)." The reason is `UnavailableReason` `'auth_type_limitation'` (§8.1).
- Until the run is done, treat the answer as **unknown**. The fallback applies by default.
