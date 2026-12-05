# Spike OQ-GH5: author email filter on GitHub commit history

**Status: NEEDS-AUTHENTICATED-RUN**

Date: 2026-12-05. Unauthenticated REST probes were made against public repos. The GraphQL `history` filter, which is
what the design uses, was not called (no token, GETs only).

## Question

Does GraphQL `Commit.history(author: {emails: [...]})` match commits whose author email:

- (1) is **not linked** to any GitHub account;
- (2) is a **verified secondary** email of the user;
- (3) is a GitHub **`noreply`** address?

Does `history(author: {id})` already cover (2) and (3)? That second part is research 03 open question 6, also tracked
under OQ-GH7. (Report §17.4 OQ-GH5.)

The brief calls this "commit search / list commits author email filter". The report's design uses GraphQL
`history(author:)`, not the commit search API, so REST list-commits results below are corroboration only.

## Why it matters

Report §12.4, "GitHub, large repos" (**filtered mode**): above a volume threshold a repo is walked with
"primary filter `author:{id}` (issue 55), plus one pass per confirmed email not linked to the account
(`author:{emails:[…]}`)". If the email pass does not match unlinked emails, filtered repos silently miss those
commits (risk K5). The default **unfiltered** walk sends no author filter and attributes client-side, so it does
not depend on this answer (§12.4 table, row "GitHub").

## What the official docs say (fetched 2026-12-05)

1. GraphQL schema, <https://docs.github.com/public/fpt/schema.docs.graphql>, `input CommitAuthor`:
   - `emails`: "Email addresses to filter by. Commits authored by any of the specified email addresses will be
     returned."
   - `id`: "ID of a User to filter by. If non-null, only commits authored by this user will be returned. This field
     takes precedence over emails."
2. REST List commits, <https://docs.github.com/en/rest/commits/commits#list-commits>, query parameter `author`:
   "GitHub username or email address to use to filter by commit author."
3. Profile contributions reference,
   <https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference>, a condition for
   commits to count: "The email address used to make  the commits is associated with your account on GitHub."
   (The double space is in the source.)

**Not found in docs:** whether `emails` compares against the raw commit author email or a resolved account. Also
not found: which of a user's emails (primary, verified secondary, `noreply`) `id` resolves to.

**[Inferred, not a result]:** The `emails` description ("authored by any of the specified email addresses")
reads like a match on the raw commit email, which would include unlinked addresses. The phrase "takes precedence"
means `id` and `emails` cannot be combined in one call. This matches the report's separate passes.

## Public probe (unauthenticated REST, 2026-12-05)

These probes test the **REST** `author` parameter, not GraphQL `history(author:)`. They are corroboration only.

| # | Request (anonymous GET) | Observed |
|---|---|---|
| P1 | `GET /repos/microsoft/vscode/commits?per_page=100` and `GET /repos/cli/cli/commits?per_page=100` | 200. Response header `x-ratelimit-limit: 60`. All 200 commits had a non-null `author` (linked account), so **no unlinked-email commit was available** to test case (1). |
| P2 | `…/microsoft/vscode/commits?author=<ID+login noreply email of a sampled commit>&per_page=100` | 200, 100 commits, all with exactly that author email, one distinct `author.id`. The sampled SHA was included. |
| P3 | `…/microsoft/vscode/commits?author=<login of the same user>&per_page=100` | 200, 100 commits, one distinct `author.id`, **two** distinct author emails. Filtering by login matched more than one email of that account. |
| P4 | `…/microsoft/vscode/commits?author=<legacy login-only noreply email>` with `per_page=100` and again with `per_page=30`; `author=<login>` with `per_page=30` | **HTTP 500** `{"message":"Server Error",…}` for both. The cause is unknown. **[Inferred]**: probably a server-side timeout on a sparse author in a very large repo. |
| P5 | P4 (`per_page=30`) with `since=<day of the sampled commit>T00:00:00Z` | 200. One commit (the sampled SHA) for both the email filter and the login filter. |

Observed results:

- REST `author=<noreply email>` matches commits that use that `noreply` address, in both formats (P2, P5).
- REST `author=<login>` covers several emails of one account (P3).
- Author filters on large repos can fail with 500 unless bounded (P4). This is relevant to the governor's handling
  of 5xx in filtered mode.

Not answered: case (1) unlinked email, case (2) verified secondary email, and all GraphQL behaviour.

## Manual test procedure (project owner, read-only)

Setup:

- A test repo `R` (private or public) where test account `U` pushes three commits on the default branch:
  - C1 with an email **not** added to any GitHub account (for example `unlinked@example.com`);
  - C2 with a **verified secondary** email of `U`;
  - C3 with `U`'s ID-based `noreply` address;
  - optionally C4 with a legacy `login@users.noreply.github.com` address, if a pre-2017 account is available.
- A fine-grained PAT for `U` with Contents: read on `R`. Put it in a header file outside the repo, one line:
  `Authorization: Bearer <token>`.

Queries (send each as `{"query": "..."}` via `curl -sS -H @token.header -H 'Content-Type: application/json'
--data @q.json https://api.github.com/graphql`; never use `-v` or `--trace`):

```graphql
query { viewer { id } }
query { repository(owner: "OWNER", name: "R") { defaultBranchRef { target { ... on Commit {
  byEmail: history(first: 20, author: {emails: ["unlinked@example.com"]}) { nodes { oid author { email user { login } } } }
} } } } }
```

Repeat `byEmail` for C2's and C3's email. Then run `history(first: 20, author: {id: "<viewer id>"})`.

What to look for:

- An `emails` query returns C1 → case (1) PASS.
- C2 and C3 → cases (2) and (3).
- The `id` query returns C2 and C3 (and C4) but not C1 → confirms the report's `author:{id}` primary filter covers
  linked and `noreply` emails. This also closes the second half of OQ-GH7.
- Note whether `author.user` is null for C1.

## Fallback if negative or unknown (from the report)

- The default unfiltered walk is unaffected (§12.4). Only repos switched to filtered mode depend on this.
- K5 mitigation (report §17.1): first-run identity review, suggested aliases need confirmation, and an
  "unattributed commits in your repos" count, which the report notes is for **unfiltered repos only**. Filtered
  repos carry "a coverage caveat … on the repo" (§12.4).
- **Fallback chosen.** **[Recommendation]** (chosen fallback, pending the authenticated run): if the author filter
  cannot be shown to match all confirmed aliases, the repo uses the unfiltered all-branch walk and filters locally by
  confirmed alias (the default §10.1 path). Filtered mode is used only when every confirmed alias is a
  provider-linked identity.
  This closes the gap that the report names no explicit fallback for an `author:{emails}` miss on unlinked
  emails: such a repo is simply not run in filtered mode.
