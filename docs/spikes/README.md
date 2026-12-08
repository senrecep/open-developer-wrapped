# P1 spike reports

Spikes required by the P1 row of the roadmap (report §16) and marked **spike** in report §17.4. All desk research
and probes ran on 2026-12-05.

- No authenticated request was made, and no locally stored token or CLI login was used.
- Public probes were a small number of anonymous GETs to `api.github.com` and `api.bitbucket.org`.
- Probe outputs are summarised; raw responses are not committed.

| Spike | Question | Status | Result / next step | Fallback in force |
|---|---|---|---|---|
| [OQ-GH1](OQ-GH1.md) | Does `contributionsCollection` (incl. private/restricted) work under a GitHub App user token? | **NEEDS-AUTHENTICATED-RUN** | Docs state no token requirement for the calendar. An App user token "can only access resources in an account where it is installed". The owner runs the 3-token × 2-setting comparison. | ADR-006: App path offered "only for public and commit data". K1: wizard recommends fine-grained PAT for the calendar; calendar `unavailable` (`auth_type_limitation`) under an App token. |
| [OQ-GH5](OQ-GH5.md) | Does `history(author:{emails})` match unlinked, verified-secondary and `noreply` emails? | **NEEDS-AUTHENTICATED-RUN** | REST `author=<noreply email>` matches (public probe). No unlinked-email commit was available. GraphQL is untested. Author-filtered REST on a huge repo returned 500 unless bounded by `since`. | The default unfiltered walk is unaffected. Filtered repos show a coverage caveat (§12.4). K5 identity review. **Chosen [Recommendation]:** if the author filter cannot be shown to match all confirmed aliases, the repo uses the unfiltered all-branch walk and filters locally by confirmed alias (default §10.1 path); filtered mode only when every confirmed alias is a provider-linked identity. |
| [OQ-GH7](OQ-GH7.md) | Format of `noreply` emails; does `author:{id}` cover them? | **ANSWERED-FROM-DOCS** (format) | Both `ID+USERNAME@users.noreply.github.com` (current; survives username change) and legacy `USERNAME@users.noreply.github.com` (pre-2017-07-18 privacy opt-in) exist. Probe: 103/103 ID prefixes matched `author.id`. **The `author:{id}` coverage half is NOT answered**; it is in the OQ-GH5 run. | **Chosen [Recommendation]:** both `noreply` forms (ID-based and legacy login-only) are provider-verified aliases of the connected account, matched by the regexes in OQ-GH7, still confirmed by the user per §10.4. If `author:{id}` does not cover them, the OQ-GH5 fallback (unfiltered walk) applies. |
| [OQ-BB1](OQ-BB1.md) | Is Bitbucket commit `date` author or committer date? | **ANSWERED-BY-PUBLIC-PROBE** (narrow) | `date` is **not** the author date: 2/10 differed from the `/patch` author `Date:`, by +26 h and +4.2 h. It is always UTC, and the offset is lost. "Committer date" is an **inference**; a no-credential `git clone` comparison (not run) would confirm it. | Keep `commitDateKind:'unknown'` + `dateCaveat` (§8.1, §10.1, C4) until confirmed. Never label it as author date. |
| [OQ-BB2](OQ-BB2.md) | Status and headers of an authenticated 429; `/user`, `/workspaces` limits | **NEEDS-AUTHENTICATED-RUN** | Docs give no status code and no `Retry-After`. `X-RateLimit-*` only for access tokens and Forge `asApp`. The owner runs a controlled burst on a test account. | `RateLimited{scope:'unknown'}`, governor budget clock at 80 % of 1,000/h, exponential backoff on 429/503, resumable jobs (§9.3 row 10, K3). |

## P1 exit criterion

"Every spike answered or documented as unanswerable with a fallback chosen."

- OQ-GH7 (format) and OQ-BB1 (not author date) are answered.
- OQ-GH1, OQ-GH5, OQ-BB2 and the `author:{id}` half of OQ-GH7 need an authenticated run by the project owner. Each
  report has a read-only procedure and a fallback in force: the report's own fallback for OQ-GH1 and OQ-BB2, and a
  fallback chosen here, marked **[Recommendation]** pending the authenticated run, for OQ-GH5 (unfiltered walk
  unless every confirmed alias is provider-linked) and OQ-GH7 (both `noreply` forms are provider-verified aliases,
  still confirmed per §10.4).

## Open issues for the report owner

1. **OQ-GH5:** the report had no explicit fallback for filtered-mode repos if `author:{emails}` misses unlinked
   emails. The **[Recommendation]** above is chosen; the owner confirms or replaces it after the authenticated run.
2. **OQ-GH7:** the report had no identity rule for legacy `USERNAME@users.noreply.github.com` addresses. The
   **[Recommendation]** above is chosen; the owner confirms or replaces it after the authenticated run.
3. **OQ-BB1:** the report and research 04 still describe Bitbucket `date` as fully unknown. The probe shows it is not
   the author date and that the offset is normalised to UTC. Updating §8.1, §10.1 and C4 is outside this spike's
   owned paths.
4. **OQ-GH5, observed:** REST author-filtered listing on a very large repo returned HTTP 500 unless bounded with
   `since`. The cause is unknown. If filtered mode ever uses REST, the 5xx handling (page-halving or bounding) should
   cover it. GraphQL behaviour is untested.

## P0 spike reports (hosted plan §11 P0)

Run on 2026-12-08. S5 and S7 made no network call and used no token; the live spikes are only a runbook so far.

| Spike | Question | Status | Result / next step | Fallback in force |
|---|---|---|---|---|
| [S5](S5-better-auth.md) | Does Better Auth 1.7.29 support social + `genericOAuth` login with passkey/step-up, `encryptOAuthTokens` rotation, Turnstile captcha, no email auto-linking, and a non-`admin` default role? | **ANSWERED-FROM-SOURCE + OFFLINE-PROBE** | Login, account linking and roles: Go. Step-up for OAuth-only users, token-key rotation and Turnstile on the lookup route: Partial; each needs ODW-side work (listed in the note). | Sign-up stays closed until the hardcoded `'admin'` is replaced by `owner`/`user` (P1.5 gate). |
| [S7](S7-single-instance-sqlite.md) | Can `web` and `worker` share one SQLite file (WAL) without breaking fast-lane latency? | **GO (conditional, local only)** | Passes with one transaction per page (hold p95 ~16 ms); ~40 ms transactions exceeded 50 ms (9/525). Target hold ≤ ~20 ms. Linux/Docker, Litestream and restart/lease are not verified. | Latency failure: Postgres. Lock/`-shm` sharing failure: single container, two processes. |
| [P0 runbook](P0-live-spikes-runbook.md) | S1, S2, S3, S4, S6: live provider behaviour with real tokens | **PENDING** | Harnesses are syntax-checked only and have never run live. The owner runs them with real tokens. | Per spike, as in plan §11 P0. |
