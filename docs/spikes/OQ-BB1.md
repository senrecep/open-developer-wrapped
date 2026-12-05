# Spike OQ-BB1: Bitbucket commit `date` semantics (author or committer)

**Status: ANSWERED-BY-PUBLIC-PROBE**, with a narrow answer: `date` is **not** reliably the author date. That it is
the committer date is an **inference**; a no-credential confirmation step is given below.

Date: 2026-12-05.

## Question

Is the `date` field of Bitbucket Cloud commits (`/2.0/repositories/{ws}/{repo}/commits`, `/commit/{sha}`) the author
date or the committer date? (Report §17.4 OQ-BB1; research 04 open question 1; conflict C4.)

## Why it matters

- §10.1 buckets every commit by `authorDateRaw` → instant → developer timezone. Bitbucket's `date` "is undocumented
  (**[Verified]** 04 OQ1), so screens show the manifest's `dateCaveat` until OQ-BB1 resolves".
- §8.1 provider manifest: `commitDateKind: DateKind; // Bitbucket 'unknown' (04 OQ1)`.
- Metrics that need a real author time: busiest weekday and hour (§10.2), the Night Owl badge (skipped "when most
  commits have `dateKind:'unknown'`"), and the punch-card, which flags the `'unknown'` share (§13).
- §12.4 step 3 walk termination: a row is old if `committer_date < rangeStart − 30 d`, applied client-side (C4).
  Bitbucket exposes only `date`, so that boundary (and `dateBasis='committer'`, §10.1) depends on what `date` is.
  **[Inferred]**: if `date` is the committer date, the Bitbucket boundary works as designed.

## What the official docs say (fetched 2026-12-05)

- OpenAPI spec, <https://api.bitbucket.org/swagger.json> (raw), `definitions.base_commit.properties`: `date` is
  `{"type": "string", "format": "date-time"}` with **no description**. `committer` references
  `#/definitions/committer`. No text says which date `date` is.
- Git `git format-patch` docs, <https://git-scm.com/docs/git-format-patch>: a generated message has "A brief
  metadata header that begins with `From <commit>` with a fixed `Mon Sep 17 00:00:00 2001` datestamp … fields that
  record the author identity, the author date, and the title of the change".

## Public probe (unauthenticated GETs, 2026-12-05)

Repo: `atlassian/atlaskit-mk-2` (public, also used in research 04).

1. `GET /2.0/repositories/atlassian/atlaskit-mk-2/commits?pagelen=50`:
   - 200, 50 commits, keys `author, date, hash, links, message, parents, rendered, repository, summary, type`.
   - **No `committer`** key.
   - Every `date` was rendered with offset `+00:00`.
2. For the first 10 single-parent commits: `GET /2.0/repositories/atlassian/atlaskit-mk-2/patch/{sha}`. The body
   starts `From <sha> Mon Sep 17 00:00:00 2001`, which is the git format-patch header. Its `Date:` line was compared
   as an instant with the API `date`.

   | Short SHA | API `date` | Patch `Date:` | Equal instant | API minus patch |
   |---|---|---|---|---|
   | be4cdd0b | 2020-02-26T00:21:29+00:00 | 2020-02-26T11:21:29+11:00 | yes | 0 s |
   | be243aff | 2020-02-25T22:14:35+00:00 | 2020-02-26T09:14:35+11:00 | yes | 0 s |
   | afbbcff4 | 2020-02-05T23:14:29+00:00 | 2020-02-05T23:14:29+00:00 | yes | 0 s |
   | 3e90177a | 2020-01-06T05:56:40+00:00 | 2020-01-06T16:56:40+11:00 | yes | 0 s |
   | c3ccbe7d | 2020-01-03T22:07:59+00:00 | 2020-01-03T15:07:59-07:00 | yes | 0 s |
   | eb1ecc21 | 2020-01-03T18:48:52+00:00 | 2020-01-03T11:48:52-07:00 | yes | 0 s |
   | eae35dca | 2020-01-03T18:41:54+00:00 | 2020-01-03T11:41:54-07:00 | yes | 0 s |
   | **edc4a4a7** | 2020-01-03T06:32:53+00:00 | 2020-01-02T15:31:40+11:00 | **no** | +93,673 s |
   | **5414ed7e** | 2020-01-03T06:23:59+00:00 | 2020-01-03T13:11:30+11:00 | **no** | +15,149 s |
   | 04c50e0d | 2020-01-03T06:14:23+00:00 | 2020-01-03T06:14:23+00:00 | yes | 0 s |

3. `GET /2.0/repositories/atlassian/atlaskit-mk-2/commit/<edc4a4a7…>?fields=%2Bcommitter` (and `fields=*`): the
   response now has a `committer` key, but its value is `{}` (empty). The committer date is not exposed.
4. Cross-check for a public mirror: `GET https://api.github.com/search/commits?q=hash:<sha>` for both differing SHAs
   returned `total_count: 0`. No mirror was found, so the committer date could not be read from another source.

**Premise [labelled]:** the `/patch` `Date:` line is the author date. This rests on the body having git
format-patch structure and on the git docs quoted above. Bitbucket does not document its `/patch` output.

**Observed results:**

- R1. The API `date` differs from the author date on 2 of 10 sampled commits. In both cases it is later, by
  about 26 h and 4.2 h. So `date` is **not** the author date.
- R2. The API `date` is always rendered in UTC (`+00:00`). The original timezone offset is not preserved in the
  commits list, while the patch kept offsets such as `+11:00` and `-07:00`.
- R3. Commit listing responses expose no committer date. `committer` is absent, and `{}` when requested.

**[Inferred, not a result]:** `date` is the committer date. Two things support this: the later-than-author pattern
is typical of rebase or `git am` (report §10.1: rebase keeps the author date and sets the committer date to the current time, citing the git-rebase docs), and the three commits adjacent in the topological listing,
04c50e0d, 5414ed7e and edc4a4a7, have API dates rising about 9 min apart while their author dates fall. The push time
cannot be ruled out from these data.

## Confirmation without credentials (optional, for the owner)

```sh
git clone --bare --filter=blob:none https://bitbucket.org/<public-ws>/<small-public-repo>.git probe.git
git -C probe.git log --all --format='%H %aI %cI' > local-dates.txt
curl -sS 'https://api.bitbucket.org/2.0/repositories/<public-ws>/<small-public-repo>/commits?pagelen=100&fields=values.hash,values.date' > api-dates.json
```

Pick a repo that has at least one commit where `%aI` ≠ `%cI` (any rebased commit). If the API `date` equals `%cI`
as an instant for every such commit, `date` = committer date. This needs no token. It was not run here because the
brief limited probes to API GETs. For a test account, a rebased commit pushed with an API token gives the same
evidence (report: "spike P1 with a rebased commit").

## Fallback and design consequences (from the report, plus observed facts)

- The report's fallback stays in force: `commitDateKind: 'unknown'` for Bitbucket and the manifest's `dateCaveat`
  on screens (§8.1, §10.1, C4). Time-of-day metrics flag or hide the `'unknown'` share (§10.2, §13).
- R1 rules out labelling Bitbucket dates as author dates. **[Inferred]**: `commitDateKind` should become
  `'committer'` only after the confirmation above. Until then `'unknown'` is the correct value.
- R2 means even the instant cannot give a local hour in the author's own zone. Bucketing in the developer's
  configured timezone (§10.1) still works on the instant.
- The `/patch` endpoint does carry the author date and offset, but it returns diff content and costs one request per
  commit. That conflicts with the HTTP client's route allow-list (no content routes, P2 exit criteria) and with the
  1,000/h budget (K3). It is **not** proposed as a design fix.
