> **DRAFT - requires legal review before publication.** This text describes what Open Developer Wrapped (ODW) does
> when the hosted features are on (`ODW_PUBLIC_LOOKUP=on`, optionally OAuth sign-in, `ODW_GITLAB_LOOKUP`,
> `ODW_BITBUCKET_LOOKUP`, `ODW_ANALYTICS_SINK=umami`). It is not legal advice. Replace every `<placeholder>`, delete
> the sections for features you do not turn on, have it reviewed under `<applicable law>`, then publish it
> yourself and set `ODW_PRIVACY_URL` to its address. ODW does not serve this file.
>
> **ODW serves a built-in privacy policy** at `/privacy` when `ODW_PUBLIC_LOOKUP=on` and `ODW_PRIVACY_FILE` is unset:
> it is filled in from `ODW_OPERATOR_NAME`, `ODW_OPERATOR_CONTACT` and `ODW_PUBLIC_URL` and lists only the features
> that are on. Use this draft when you need more (a postal address, a named legal basis, processors, response times):
> publish your version through `ODW_PRIVACY_FILE` or `ODW_PRIVACY_URL`.

# Privacy policy

Last updated: `<date>`

## Who is responsible

`<operator legal name>`, `<operator postal address>` ("we") runs this instance of Open Developer Wrapped at
`<instance address>`. Contact for privacy questions and requests: `<operator contact>`. `<Data protection officer or
representative, if required>`.

## What this service does

Anyone can type a developer's username and see a summary of that account's public activity in one year: a
contribution calendar, the provider's own counts of commits, pull requests, reviews and issues, and the public
repositories with the most commits. People who sign in with their provider account can claim their own summary,
refresh it with their own read-only access, generate a report of their own Bitbucket account, publish a page of it,
export their data and delete their account. The service never ranks, compares or scores anyone.

## What we process, why, and for how long

| Data | Whose | Purpose | Kept |
|---|---|---|---|
| Public profile activity read from GitHub (and gitlab.com when on): account id, login, profile link, contribution calendar, the provider's activity counts, names and commit counts of public repositories | Developers who are looked up | Show the summary that was asked for | Current year: 24 hours (served as fresh for 6). Past year: 30 days. An unknown login or an organization: 1 hour. A login-to-account mapping: 6 hours. Expired rows are deleted every 10 minutes. |
| Block list entry: provider, numeric account id or account UUID, reason, time | Developers who opted out or were removed | Keep the account out of the service | Until the block is lifted. It survives a data wipe on purpose. |
| Account of a signed-in user: provider account id, display name, a synthetic email (never the real one), encrypted access and refresh tokens, sessions, passkeys | Signed-in users | Sign-in, own reports | Until the user deletes the account. Tokens unused for 90 days are deleted. |
| Claimed and own reports: the same fields as above, plus for a Bitbucket own report the names and commit counts of the repositories read (which can be private) | Signed-in users | Show the user their own report; a published page if they choose | Until unclaimed, unpublished or the account is deleted. An own-token report is never published. |
| Audit records: time, action, outcome, account id, request id, a coarse client class, a keyed hash of the IP address | Visitors and users | Security and abuse prevention; for each lookup that asked a provider, the looked-up account's numeric id (never the login) | 12 months. Account ids are replaced by a non-reversible tombstone when the account is deleted. |
| Raw IP address (only if `<turned on: ODW_AUDIT_RAW_IP=on / not used>`) | Visitors and users | Abuse investigation | 30 days. |
| Rate-limit counters: a keyed hash of the IP address | Visitors | Limit lookups per address per day | One day window. Per-minute counts are kept in memory only. |
| Analytics events (only if `<turned on: ODW_ANALYTICS_SINK=umami / not used>`): an event name only (`landing_view`, `lookup_submit`, `report_view`, `share_click`, `login_start`, `login_done`, `outbound_click` with a coarse target), and `provider_quota`, sent by the server when a provider's lookup quota runs low | Visitors | Count how the service is used | `<Umami retention>`. No IP address, browser string, referrer, page URL or username is sent with an event. Browsers that send Do Not Track or Global Privacy Control send nothing. |
| Backups of the database | All of the above | Recovery | `<backup retention, at most 30 days>` (ODW keeps the last 7 backups by default, `ODW_BACKUP_RETENTION_DAYS`). Deleted data leaves the backups when the last copy made before the deletion is removed. |
| Server logs | Visitors | Operation | `<log retention>`. Logs never contain tokens or the usernames that were looked up. |

Legal basis: `<for example legitimate interests (Art. 6(1)(f) GDPR) for showing public activity, with a documented
balancing test; contract for signed-in users' own features; legitimate interests for security records and backups;
consent or legitimate interests for analytics, as reviewed>`.

## Where the data goes

The service reads from the code hosting providers (read-only requests; nothing is written to them) and uses the
processors listed in [subprocessors.md](subprocessors.md) (publish your own copy at `<subprocessor list address>`).
`<International transfer safeguards, as reviewed>`.

## Your choices and rights

- **Take your account out of the lookup.** Sign in and choose "Remove me from the public lookup", or ask us at
  `<operator contact>`. See `<instance address>/privacy/erasure` and [erasure.md](erasure.md).
- **Export and delete.** A signed-in user can export their data and delete their account in the account settings.
- **Other rights.** You can ask for access, rectification, erasure, restriction or objection, and complain to
  `<supervisory authority>`. We answer within `<response time, for example one month>`.

## Cookies

`<List of cookies, as reviewed: the session cookie of signed-in users and the short-lived cookies of the sign-in flow.>` Analytics sets no cookie. No advertising cookies.
With the bot check on, the lookup page loads a challenge from the bot-check provider (see the subprocessor list).

## Changes

We will post changes here and update the date above.
