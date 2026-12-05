# Spike OQ-GH7: GitHub `noreply` commit email format

**Status: ANSWERED-FROM-DOCS** for the format, corroborated by a public probe. The second half of the question,
whether GraphQL `author:{id}` already covers `noreply` commits, is **not** answered. It is part of the OQ-GH5
authenticated run.

Date: 2026-12-05.

## Question

What is the exact format of GitHub `noreply` commit emails: `ID+login@users.noreply.github.com`, the older
`login@users.noreply.github.com`, or both? Does `history(author: {id})` already cover them? (Report §17.4 OQ-GH7.)

## Why it matters

Report §10.4, identity matching, row "`noreply` addresses": "GitHub `ID+login@users.noreply.github.com` is suggested
when the ID matches the account". The row is tagged "[Assumption]: format not in 03; OQ-GH7". The suggestion feeds
the first-run identity review and therefore commit attribution in unfiltered walks. Review issue 55 (research 07,
"Review resolution" table: "Email filter misses `noreply` commits") was answered with "`author:{id}` primary, email pass only for
unlinked aliases".

## What the official docs say (fetched 2026-12-05)

Email addresses reference, <https://docs.github.com/en/account-and-profile/reference/email-addresses-reference>
(raw article body), section "Your `noreply` email address":

- "If you created your account *after* July 18, 2017, your `noreply` email address is an ID number and your username
  in the form of `ID+USERNAME@users.noreply.github.com`."
- "If you created your account *prior to* July 18, 2017, and enabled **Keep my email address private** before that
  date, your `noreply` email address is `USERNAME@users.noreply.github.com`."
- "To get an ID-based `noreply` email address, select (or deselect and reselect) **Keep my email address private** in
  your email settings."
- "If you use your `noreply` email address for GitHub to make commits and then change your username, those commits
  will not be associated with your account. This does not apply if you're using the ID-based `noreply` address from
  GitHub."

**Result (from docs):** both formats exist.

- `ID+USERNAME@users.noreply.github.com` is the current format. It stays associated with the account after a
  username change.
- `USERNAME@users.noreply.github.com` is the legacy format, only for accounts that enabled privacy before
  2017-07-18. Commits that use it lose their association with the account after a username change.

## Public probe (unauthenticated REST, 2026-12-05)

`GET https://api.github.com/repos/cli/cli/commits?per_page=100` and the same for `microsoft/vscode`. The commit
author email was matched against `^(\d+)\+([^@]+)@users\.noreply\.github\.com$` (ID-based) and
`^([^+@]+)@users\.noreply\.github\.com$` (legacy).

| Repo (100 newest commits) | ID-based | ID prefix = `author.id` and login part = `author.login` (case-insensitive) | Legacy | Legacy with a linked `author` |
|---|---|---|---|---|
| cli/cli | 57 | 57 of 57 | 0 | n/a |
| microsoft/vscode | 46 | 46 of 46 | 1 | 1 of 1 |

Observed:

- Both formats occur in real commits.
- In all 103 ID-based samples, the numeric prefix equalled the REST `author.id` of the linked account, and the
  login part equalled its login.
- The one legacy sample was linked to an account at probe time.
- REST `author=<email>` matched commits for both formats (see OQ-GH5 P2 and P5).

Not observed: a GraphQL `author:{id}` match. No GraphQL call was made (GETs only, no token).

## Remaining sub-question (needs an authenticated run)

Whether GraphQL `history(author: {id})` returns commits made with the user's ID-based and legacy `noreply`
addresses is tested by OQ-GH5 commits C3 and C4 ([OQ-GH5.md](OQ-GH5.md), "Manual test procedure").

## Design consequences and fallback (from the report)

- The report's suggestion rule (§10.4) matches the documented current format. Matching on the numeric ID rather than
  the login is consistent with the docs: the ID-based address survives a username change.
- In filtered mode the report uses `author:{id}` as the primary filter and adds an email pass only for unlinked
  aliases (§12.4, issue 55). If the OQ-GH5 run shows `id` does not cover `noreply` commits, `noreply` addresses
  would need their own email pass. Under the OQ-GH5 fallback such repos use the unfiltered walk instead.
- **Fallback chosen.** **[Recommendation]** (chosen fallback, pending the authenticated run): treat both `noreply`
  forms, `ID+USERNAME@users.noreply.github.com` and legacy `USERNAME@users.noreply.github.com`, as provider-verified
  aliases of the connected account, matched by the probe regexes above (case-insensitive):
  ID-based `^(\d+)\+([^@]+)@users\.noreply\.github\.com$` when the ID equals the account's numeric ID, and legacy
  `^([^+@]+)@users\.noreply\.github\.com$` when the username equals the account's current login. Both still require
  user confirmation per §10.4.
  The report itself only suggests the ID-based format. A legacy address can only be matched to the account's
  current login, so commits made under an earlier username are not detected.
