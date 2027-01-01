# Provider API limitations

Open Developer Wrapped never fills a gap with a guess. When a provider cannot supply a number, the dashboard says so
instead of showing a zero or an estimate. This page lists, per provider, what each API cannot report, how the sync
works around it, and what you see as a result.

## How gaps are shown

Every optional value carries an availability state (architecture report §8.1):

| State | Meaning | On the dashboard |
|---|---|---|
| `available` | The provider reported it; `0` is a real zero | The number |
| `unavailable` | The provider cannot report it, with a reason such as `provider_does_not_support` or `auth_type_limitation` | A muted tile naming the reason |
| `not_collected` | It was not fetched: disabled by you (`disabled_by_user`), not synced yet (`not_synced_yet`), an expensive opt-in (`expensive_opt_in`), outside the synced range (`out_of_range`), or outside what is collected for that item (`out_of_scope`, for example the commit count of a pull request you only reviewed) | A tile explaining why, with a way to turn it on where one exists |

Totals built from partly available inputs show their coverage ("at least", or "N of M commits"). Each provider
declares what it supports in its manifest (`staticCapabilities`, narrowed per connection by `resolveCapabilities`);
the connection's capability page in the web app shows that list with its caveats.

Where an observation is not confirmed by a live, authenticated test, this page says so and names the open question
(OQ-…) in the architecture report §17.4.

## GitHub

Kept short here; the setup side is in [github-setup.md](github-setup.md).

- **Rate limits.** 5,000 requests per hour for REST and 5,000 points per hour for GraphQL per user, read from the
  response headers; the secondary (per-minute) limits are counted by the client.
- **Contribution calendar.** Counts only default-branch commits with linked emails, may lag up to 24 hours, and is
  never added to commit totals. Under a GitHub App user token it is `unavailable` (`auth_type_limitation`).
- **Token coverage.** A fine-grained token covers one resource owner; other owners' repositories appear in the
  coverage report (`outside_token_owner`), not as zeros.

### Filtered mode for very large repositories

A repository with a very large history would cost thousands of requests per year of range if every commit were
listed. Above a volume threshold the sync switches such a GitHub repository to **filtered mode** (report §12.4,
"GitHub, large repos"): it lists only commits authored by your GitHub account, with the GraphQL history filter
`author: {id}`.

- **Threshold.** The volume is measured during the normal (unfiltered) walk: stored commits whose committer date (or
  the provider's date) falls in the last 365 days. Above `ODW_FILTERED_MODE_THRESHOLD` commits (default **20,000**
  per year, report [Assumption], OQ-PERF2) the repository switches. The default is not measured on real instances.
- **Eligibility.** Filtered mode is used only when **every confirmed alias is linked to the GitHub account**, so the
  `author: {id}` pass alone finds all of your commits. GitHub does not document whether its email filter matches an
  email that is not linked to any account (open question OQ-GH5, [spikes/OQ-GH5.md](spikes/OQ-GH5.md)), so the
  per-email passes are never sent. A repository is not walked in filtered mode while you have a confirmed email that
  is not linked to your GitHub account, and confirming such an email later switches it back to the normal walk.
- **Sticky.** Once switched, a repository stays in filtered mode until eligibility breaks; it does not flip back
  when its volume drops.
- **Weekly re-walk.** A filtered repository is re-walked from the start of the range **once a week** (keyed on the
  commit checkpoint's last reconciliation), instead of being walked on every sync. The report also places a filtered
  re-walk inside a **monthly full re-walk sweep**; that sweep does not exist in sync, so only the weekly re-walk runs
  (open question in the report's P8 amendments).
- **Coverage caveat.** Commits authored with an email GitHub has not linked to your account are not returned by
  `author: {id}`, so a filtered repository can miss them. The repository is shown with a filtered badge, and its
  coverage is reported as filtered rather than complete.
- **Co-authored commits are not visible** in a filtered repository: the filter returns only commits whose author is
  you, so commits where you appear only as a co-author are never listed. Filtered repositories count as uncovered
  for the co-authored metric (below).

### GitHub Enterprise Server

Applies when `ODW_GITHUB_BASE_URL` points at a GHES instance ([github-setup.md](github-setup.md), section 4).

| Area | Limitation | How Open Developer Wrapped handles it |
|---|---|---|
| Endpoints | REST is served under `/api/v3` and GraphQL at `/api/graphql` on the instance host | Both are derived from the instance root; the OAuth endpoints are pinned to the same origin |
| Versions | Older releases lack API features used here | Minimum GHES 3.9, read from `/api/v3/meta` (`installed_version`) or the `X-GitHub-Enterprise-Version` header; older instances are refused at connect time. Tested on 3.19 to 3.22 |
| Rate limits | Rate limiting is often disabled on GHES, and `/api/v3/rate_limit` then answers `404` | A `404` there means no limit; when limits are enabled, the response headers are followed as on github.com |
| Pull request size | GHES GraphQL has no `changedFilesIfAvailable` | GHES uses its own persisted documents with `changedFiles` |
| Noreply emails | The noreply domain belongs to the instance host | Noreply attribution uses the instance's own noreply domain |
| Several instances | github.com and GHES side by side | `ODW_GITHUB_BASE_URL` selects the primary instance (the one with the GitHub App); `ODW_GITHUB_EXTRA_BASE_URLS` adds up to 16 more, GHES roots or github.com next to a GHES primary. Extra instances take tokens only. A commit SHA seen on two instances is counted once |

## Bitbucket Cloud

Applies to the Bitbucket Cloud provider (`https://api.bitbucket.org`, API 2.0). Setup is in
[bitbucket-setup.md](bitbucket-setup.md).

### Rate limit: 1,000 requests per hour

- Bitbucket allows about **1,000 requests per hour per user** on `/2.0/repositories/*` (commits, branches, pull
  requests, activity, diffstat, file listing), in a rolling one-hour window. Every credential of the same user shares this
  budget. Endpoints outside that prefix (`/2.0/user`, `/2.0/user/workspaces`) have no documented limit.
- Bitbucket sends **no rate-limit headers** to API-token and OAuth clients, so the budget is **counted by the
  client**: the rate governor keeps a 1,000-per-hour bucket and paces it at **80 %** (`paceFraction 0.8`), about
  800 requests per hour, leaving headroom for anything else using the same account.
- When Bitbucket answers **429**, it does so as `text/plain` with **no `Retry-After` and no rate-limit headers**. The
  sync treats it as a rate limit of unknown scope and backs off for **at least 60 seconds**, then resumes the job
  from its last checkpoint without refetching what it already stored. This shape was observed on anonymous requests
  only; the authenticated 429 is still unconfirmed (OQ-BB2), and the fixtures mirror the anonymous shape.

### Commit dates: date kind unknown

- A Bitbucket commit has a single `date`. Bitbucket does not document whether it is the author date or the
  committer date. A public probe showed it is not reliably the author date (OQ-BB1, partly answered); a comparison
  against a clone has not been run.
- The provider therefore declares its date kind as `unknown`. Commits are placed on days and hours by that date,
  normalised to UTC, and the dashboard shows a **date caveat** naming how many commits in the period rely on a date
  of unknown kind and which providers they came from. Day, hour and streak figures that include those commits may
  be shifted where author and committer dates differ (for example after a rebase).

### No committer

The commit list returns `author` (`raw` and, when the email is linked to an account, `user`) but **no committer**:
the field exists in the API schema but was absent from every live response. Attribution uses the author only.
Commits whose email is not linked to a Bitbucket account carry only `author.raw` and are attributed through your
confirmed email aliases ([privacy.md](privacy.md)).

### No signatures: commit verification is unavailable

No Bitbucket commit field exposing signature status was found (OQ-BB6; treated as absent until shown otherwise).
**Signed-commit** metrics are `unavailable` (`provider_does_not_support`) for Bitbucket, never "0 signed".

### No archived flag

The repository schema has **no archived flag**. Whether a Bitbucket repository is archived is `unavailable`, never
"not archived".

### No date filter on commits

`/commits` has **no date parameters** and silently ignores the `q` filter, so the sync cannot ask for "commits since
X". It walks history instead:

- the default branch first, then **one walk per other branch with `exclude=<main branch>`**, so commits already
  reached through the default branch are not paged again;
- each walk stops at a boundary below the start of the range (the same frontier rules as GitHub's walk, report
  §12.4), because the list is in topological, not strictly date, order and old commits can appear late;
- incremental runs stop once they reach commits already stored.

The cost of the first sync therefore grows with the size of the history above the range, not only with your commits
in it.

### Commit walk cost cap

Because a Bitbucket walk cannot be bounded by date, it is bounded by cost: one sync run requests at most **300
commit-list pages per repository**, counted across all of that repository's branch walks (the Bitbucket manifest
declares `walkCostCap`, report §9.5 and §12.4). `ODW_COMMIT_WALK_MAX_PAGES` changes the number for the whole server
([env-reference.md](env-reference.md)). GitHub and GitLab declare no cap of their own; their walks run under the
engine default of **5000 pages per repository per run** (see "Engine default cap and halt" below).

When a repository reaches the cap during a run:

- the walk stops and the repository gets a `heuristic_stop` sync issue. The capped stream has not ended, so the run
  is incomplete for that repository and its coverage is **partial**: the dashboard shows "at least" totals and the
  connection's coverage report names the repository, instead of treating the missing history as zero;
- the checkpoint is kept, and the next run (scheduled or "Sync now") **resumes** from it with a fresh page budget,
  until the walk reaches its frontier boundary. Commits already stored are never fetched again;
- a capped run counts as an incomplete run for the convergence limits, so a history that needs more than five capped
  runs in a row also gets a `walk_not_converging` issue (after 3 restarts without completing, or 5 consecutive
  incomplete runs, report §12.4). Raising `ODW_COMMIT_WALK_MAX_PAGES` lets such a repository finish in fewer runs.

Apart from the cap, every branch walk follows the frontier rules of report §12.4: commits dated more than **30 days
before the start of the synced range** count as old, and a path closes after a run of old commits. On a fresh
connection the range starts on 1 January of the previous year, in your time zone. The walk is paced by the 80 % rate
budget above, and on a 429 or an interruption it resumes from its checkpoint. A repository with a very large history
above the range therefore takes several runs to complete once; incremental runs stop at commits already stored.

#### Engine default cap and halt (GitHub, GitLab)

A provider that declares no `walkCostCap` still walks under a page budget: **5000 commit-list pages per repository
per run** (or `ODW_COMMIT_WALK_MAX_PAGES`), counted across the branch walks and the observation pass. Branch listing
is bounded separately: after **200 branch-list pages** the listing stops and the repository gets a `partial_listing`
issue (reason `page_cap`). A capped run raises `heuristic_stop` and resumes from its checkpoint, as above.

The repository also keeps a count of **capped runs since its walk last completed**:

- a run that is capped, or that spends at least **90 %** of its page budget, adds one, so a stream kept just under the
  cap counts too. A run whose job fails for good (an error not retried within the run, such as `Forbidden`) adds one
  as well when it spent at least 90 % of the budget, or walked pages and left a branch cursor behind;
- the count goes back to zero only when a run genuinely completes the walk (the listing is complete, the walks paged
  and reached their end, no branch cursor is left over, and no unfinished stream was dropped with a branch that
  disappeared from the listing), or when a "Sync now" run is not capped;
- a run that walks nothing (an empty branch listing, every tip already stored) or stops short leaves it unchanged.

At **5** the repository gets a `walk_not_converging` issue (detail `halted: true`) and scheduled runs request no commit
page for it at all. This bounds the number of consecutive capped or near-cap runs a repository can have (at most 5
budgets of new pages before the halt); it does not stop every run from storing new commits, since runs that stay
below 90 % of the budget and complete are not counted. Each "Sync now" walks it for one more budget from its
checkpoint; the halt lifts when the count goes back to zero.

### Pull requests: the OPEN-only default

Bitbucket's pull request list returns **only `OPEN` pull requests unless states are named**. The sync always asks
explicitly for `OPEN`, `MERGED`, `DECLINED` and `SUPERSEDED`, so merged and declined pull requests are never
silently missing.

There is no "pull requests I authored or reviewed" listing across workspaces, so pull requests are listed **per
repository** (`semantics.prListing: 'per_repo'`), newest update first, with an `updated_on` watermark for
incremental runs. The sync keeps only pull requests you authored (full details) or took part in as a reviewer or
participant (review details only) and drops the rest of the team's pull requests without storing them.

### No merge date

Bitbucket pull requests have **no `merged_on`** (and no `closed_on`). For each merged pull request you kept, the
merge time is derived, in this order:

1. from the pull request's activity log (the update entry that changed its state to merged): method
   `activity_log`;
2. otherwise from the date of its merge commit: method `merge_commit_date`;
3. otherwise the merge time stays unknown (`unavailable`).

`updated_on` is **never** used: it changes whenever anyone touches the pull request, sometimes years after the merge.
A merge time once known is never replaced by a weaker or missing one on a later run.

### Reviews come from the activity log

Bitbucket has no review objects. Reviews are derived from the pull request's activity log:

- an **approval** entry counts as an approving review at its date;
- a **changes-requested** entry counts as a changes-requested review at its date. Its exact shape is not documented
  (OQ-BB7) and is parsed defensively; an entry that cannot be read is skipped, not guessed;
- an approval shown on the pull request's participant list with **no matching activity entry** still counts as a
  review, with its **date unknown**: it is included in totals but not placed on a day.

`participants[].participated_on` is never used as a review date: for non-approvers it is the time of the last
comment, not of a review.

### No contribution calendar

Bitbucket has **no contribution calendar** or user activity feed. The provider calendar capability is `unavailable`
(`provider_does_not_support`) for Bitbucket connections; active days and streaks are computed from the synced
commits (with the date caveat above), as for every provider.

### Language is a single label, or an estimate

A Bitbucket repository has one optional `language` string, set by the repository owner, with **no byte
breakdown** (often it is empty). The provider declares its language measure as `label`. Language shares are
computed per repository and weighted by your activity in it (report §10.6): a labelled Bitbucket repository
contributes its whole weight to that one language. For a repository without a label, the sync lists the files of the
default branch and adds up their sizes by file extension:

- Only the 1,000 largest files are read (at most 10 extra requests per repository and sync), down to 20 folder levels.
  Images, fonts, media and JSON are excluded from the listing.
- Data and prose formats (JSON, YAML, Markdown, SQL), committed dependencies, `dist/` folders and minified files are
  left out; other committed build output is counted. It is an estimate: GitHub's own detection also looks at file
  contents.
- File contents are never requested, and file paths are dropped once the language is known
  ([privacy.md](privacy.md)).
- A repository with no commits or no recognised file counts as "Other/none". So does one whose tree Bitbucket cannot
  list in time (`555`) if it has no earlier data, and the sync reports it as an issue.

When labelled
repositories carry more than 30 % of the weight, the language chart is captioned as approximate ("some repos report
only a primary language").

### Cross-workspace endpoints are gone

Bitbucket removed the endpoints that listed every repository or workspace a user can see (`/2.0/repositories`,
`/2.0/workspaces` and the `/2.0/user/permissions/*` lists, sunset on 2026-04-14). Discovery now goes workspace by
workspace:

1. `GET /2.0/user/workspaces` lists the workspaces you belong to;
2. `GET /2.0/repositories/{workspace}` lists each workspace's repositories you can read.

Consequences:

- Repositories in workspaces you are **not a member of** (for example a public repository you contributed to in
  someone else's workspace) cannot be discovered.
- A workspace whose listing is refused (`403` or `404`), typically because the API token is limited to another
  workspace, is recorded as a `workspace_scope` sync issue for that workspace instead of being reported as empty.
  The issue resolves on the next sync that lists the workspace ([bitbucket-setup.md](bitbucket-setup.md)).
- Repositories are listed without Bitbucket's `role` filter, so repositories you can read only through project-
  or workspace-level access are included. The workspace list itself is used without your role in each workspace.

### Line stats are an opt-in

Bitbucket's commit list carries no line counts. Lines added and deleted need one diffstat request per commit, so
they are `not_collected` (`expensive_opt_in`) until you enable line stats for the connection. The toggle shows the
estimated cost, merge commits are skipped, and the work is paced within the 80 % budget and resumes after
interruptions ([bitbucket-setup.md](bitbucket-setup.md), section 3).

- **Turning it off takes effect within one page.** The opt-in is read again from the connection's settings before
  every diffstat page or batch. When it is off, the job stops and nothing further is stored.
- **A commit the diffstat endpoint does not find (404).** Bitbucket can answer 404 for one commit's diffstat while
  the repository is still readable. That commit's line stats are recorded as `unavailable` with the reason
  `commit_not_found`, and the commit is not requested again. Earlier versions recorded this case as `access_lost`;
  such rows are corrected on the next line-stats batch. The repository's other commits are unaffected.

## GitLab

Applies to GitLab.com and GitLab Self-Managed 16.0 or later, CE and EE (REST API v4). Setup is in
[gitlab-setup.md](gitlab-setup.md).

| Area | Limitation | How Open Developer Wrapped handles it |
|---|---|---|
| Commit history | The commit list can be filtered by date, but a date filter would drop commits from the parent chain | Commits are listed **per branch** with `ref_name` only, never with `since` or `until`. The walk stops at commits already stored, so later syncs read only new commits |
| Commit authors | A commit carries the author's name and email, not a GitLab user id | Attribution relies on your emails: confirmed `/user/emails` entries, your primary and commit emails, and the generated noreply address `<id>-<username>@users.noreply.<host>` ([gitlab-setup.md](gitlab-setup.md), section 5) |
| Commit dates | A commit carries both an author date and a committer date | The author date is used (date kind `author`) |
| Commit line stats | The commit list has no line counts | `not_collected` (`expensive_opt_in`) until enabled: one extra request per commit |
| Commit verification | Not read in P7 | `unavailable` |
| Merge requests | There is no cross-project listing of merge requests a user reviewed with their review details | Your merge requests come from `/merge_requests?scope=created_by_me`; reviewed and approved ones from `/merge_requests?scope=all` with `reviewer_id` and `approved_by_ids[]`, merged and deduplicated. Review details come from the per-project approvals and reviewers endpoints |
| Merge request size | The REST merge request object carries no additions or deletions, and its change count is a string capped at `"1000+"` | Merge request line stats are `unavailable` |
| Approvals | `approved_at` can be missing; on CE the approvals endpoint can answer `404` | An approval is dated by `approved_at`, else by the approver's system note (read transiently, never stored), else its date is unavailable. A CE `404` means no approvals |
| Reviewer states | REST exposes per-reviewer state coarsely | `requested_changes` becomes **changes requested** and `reviewed` becomes **reviewed**; other states (for example `unreviewed`) are not reviews |
| Review comments | No endpoint searches one user's comments across projects | P7 runs no cross-project comment search |
| Activity events | GitLab deletes user activity events after **3 years** | Projects found only through push events older than that are not discovered; projects of your merge requests are still found |
| Pagination | `x-total` and `x-total-pages` are not returned by every endpoint (the commit list omits them) | Totals are never read. `/projects` uses keyset pagination (`id_after`); every other list uses offset pages through `x-next-page` or the `Link` header. A pagination URL from GitLab is never followed as is: the next request is rebuilt from the page number or the last id |
| Unreadable projects | A project you pushed to can become unreadable | It is skipped and the page is marked partial, so the sync records a `partial_listing` issue (reason `access_lost`) instead of counting the project as empty. A listed member project that answers `404` becomes an unreachable coverage row; a project known only from push events or merge requests gets no coverage row of its own in P7 (open item in the report's P7 amendments) |
| Contribution calendar | GitLab's calendar endpoint is internal and unsupported | `unavailable` (`provider_does_not_support`); active days and streaks come from the synced commits |
| Languages | Each project reports languages as **percentages**, not bytes | The language measure is `percentage`; shares are weighted by your activity and the chart shows the basis note |
| Rate limits | GitLab.com Free: about 5,000 requests per hour and 100 per minute per user. Self-managed limits vary and are often off | The client paces itself at GitLab.com values; self-managed instances are paced by their `RateLimit-*` headers. A `429` waits for `Retry-After` and resumes from the last checkpoint |
| Scopes | A token can carry write scopes | Only `read_api`, `read_user`, `read_repository`, `read_registry`, `openid`, `profile` and `email` are accepted; anything else is refused with `forbidden_scope_present` |
| Old instances | Instances older than 16.0 | Refused at connect time with its own error code, `422 {"error":"instance_version_too_old"}`, which the web app explains |

## Co-authored commits (all providers)

A commit can credit more people than its author through `Co-authored-by:` trailers. Co-authored commits are a
separate metric (report §10, "Co-authored commits"): commits **not** attributed to you whose co-author list contains
one of your confirmed aliases (an email, or an account id of the same provider and instance). They are never added to
commit totals, and merge commits are excluded.

| Provider | How co-authors are found | Limitation |
|---|---|---|
| GitHub (github.com and GHES) | `Commit.authors(first: 5)` in the same GraphQL query that lists commits, at no extra rate cost | The first entry is the commit author, so **at most 4 co-authors per commit** are detected; a fifth or later co-author is not seen |
| GitLab | The `Co-authored-by:` trailers of the commit message the commit list already returns | Only `Co-authored-by:` trailer lines are read; a co-author named only in free text is not seen |
| Bitbucket Cloud | The same trailer parsing on the already-fetched message | Same as GitLab |

The message text itself is never stored: the adapter extracts the co-author's email and, on GitHub, the account id,
and discards the message and the co-author's display name ([privacy.md](privacy.md)).

Availability and coverage:

- **`not_collected`** when no commit in scope has had its co-authors parsed yet (for example data synced before
  this version, until those commits are streamed again);
- otherwise the value is measured, with **repository-level coverage**: a repository whose commits were stored before
  co-authors were parsed, or that is walked in filtered mode, counts as uncovered, and the tile shows that coverage
  instead of presenting the value as complete.
