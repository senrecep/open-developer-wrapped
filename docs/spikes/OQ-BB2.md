# Spike OQ-BB2: shape of an authenticated Bitbucket 429

**Status: NEEDS-AUTHENTICATED-RUN**

Date: 2026-12-05. Only one ordinary anonymous request was made. The anonymous budget was **not** deliberately
exhausted. Research 04 already recorded an anonymous 429.

## Question

When an **authenticated** request (API token or OAuth consumer) exceeds the Bitbucket Cloud limit, what are:

- the status code, content-type and body;
- the headers (`Retry-After`? `X-RateLimit-*`? `x-credential-type`?);
- the limits for `/2.0/user*` and `/2.0/workspaces*`, which are outside `/2.0/repositories/*`?

(Report §17.4 OQ-BB2; research 04 open question 2; risk K3.)

## Why it matters

- §9.3 error classification, row 10: "Bitbucket `429` (text/plain, no `Retry-After`, no headers)" →
  `RateLimited{scope:'unknown'}`, "so the governor uses its own budget clock". That row is verified only for
  anonymous calls.
- K3 (§17.1): "Bitbucket budget. 1,000/h, with no headers on authenticated calls … Client-side budget clock at 80 %,
  resumable jobs, opt-in diffstat, cost preview."
- P4 test plan: "MSW: 429 text/plain without headers (governor budget clock)". The fixture must match the real
  authenticated shape.

## What the official docs say (fetched 2026-12-05)

API request limits, <https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/> (raw HTML, text
extracted):

- "Unauthenticated calls: measured against a specific IP address." / "Authenticated calls: measured against the
  user ID."
- "Rate limits are divided into a one-hour rolling window for both authenticated and unauthenticated requests …"
- "Anonymous requests are subject to a strict rate limit of 60 requests per hour across all API resources."
- "Additional response headers will be returned from endpoints that are applicable to the scaled rate limits for
  requests made by access tokens and Forge asApp requests." The headers listed are `X-RateLimit-Limit` ("the total
  number of requests permitted per hour. Note, this is not the number of remaining possible requests"),
  `X-RateLimit-Resource` and `X-RateLimit-NearLimit` ("whether less than 20% of the requests remain").
- "Resource and rate limits, and the default and maximum sizes of paged data are not considered part of the API and
  are subject to change (possibly dynamically)."
- The limits table lists `1,000 - 10,000 per hour` for `/2.0/repositories/*`.

**Not found in docs:**

- the status code when a limit is exceeded;
- whether `Retry-After` is sent;
- any limit for `/2.0/user*` or `/2.0/workspaces*`.

## Public probe (unauthenticated, 2026-12-05)

`GET https://api.bitbucket.org/2.0/repositories/atlassian/atlaskit-mk-2/commits?pagelen=50` returned 200.

- Headers seen: `x-credential-type: unauthenticated_identity`, `x-accepted-oauth-scopes: repository`,
  `cache-control: max-age=900`, `x-request-count`, `x-render-time`.
- **No** `X-RateLimit-*` and no `Retry-After` on this 200.

This says nothing about the authenticated 429. The prior anonymous 429 (research 04 §13, 2026-12-05) was HTTP 429,
`content-type: text/plain`, body `Rate limit for this resource has been exceeded`,
`x-credential-type: unauthenticated_identity`, no `Retry-After`, no `X-RateLimit-*`.

## Manual test procedure (project owner, controlled burst)

Warnings:

- Limits are counted **per user ID**, so every token of the test user shares the budget.
- Use a dedicated **test account** that no real sync uses. Expect that account to be locked out of repository
  endpoints for up to an hour.
- Use only read-only GETs.

Setup:

- A test account with an Atlassian API token that has the granular scopes `read:user:bitbucket`,
  `read:workspace:bitbucket` and `read:repository:bitbucket` (research 04 §4), or an OAuth consumer with `account`,
  `email` and `repository`. Without these, step 4 returns 403 for scope reasons, which says nothing about limits.
  Also a small public or private test repo.
- Credentials go in a `~/.netrc`-style file passed with `--netrc-file`, never on the command line. For an OAuth
  consumer, use a header file passed with `-H @file`. Remove the file afterwards.

Steps:

1. Baseline:

   ```sh
   curl -sS --netrc-file ./bb.netrc -D base.h -o /dev/null https://api.bitbucket.org/2.0/repositories/WS/REPO/commits?pagelen=1
   ```

   Record the status and all headers, especially `x-credential-type`.
2. Burst, sequential, with no parallelism:

   ```sh
   for i in $(seq 1 1100); do
     code=$(curl -sS --netrc-file ./bb.netrc -D "h_$i.txt" -o "b_$i.txt" -w '%{http_code}' \
       'https://api.bitbucket.org/2.0/repositories/WS/REPO/commits?pagelen=1')
     case "$code" in 2*) ;; *) echo "first non-2xx: $code at request $i at $(date -u +%FT%TZ)"; break ;; esac
   done
   ```
3. For the first 429 (or other limit status), record:
   - status, `content-type` and body;
   - every header, including `Retry-After`, `X-RateLimit-*` and `x-credential-type`;
   - the request index and the elapsed time.
   `-D` output from `curl` does not include request headers, so the token is not written. Never use `-v` or
   `--trace`.
4. While exhausted, call `GET /2.0/user`, `GET /2.0/user/emails` and `GET /2.0/user/workspaces?pagelen=1` (the
   workspace listing research 04 §4 uses). Record whether they are
   limited, which answers the `/user` and `/workspaces` part.
5. Every 10 minutes, send one `/commits?pagelen=1` request until it returns 200. This records the recovery time
   under the rolling window.
6. Delete `h_*.txt` and `b_*.txt` after summarising. Only the summary (status, header names and values, body text)
   goes into a sanitised fixture.

## Fallback if negative or unknown (from the report)

- Treat any Bitbucket 429 as `RateLimited{scope:'unknown'}`. The governor relies on its client-side
  budget clock at 80 % of 1,000/h and does not expect `Retry-After` or `X-RateLimit-*` (§9.3 row 10, K3).
- Back off exponentially on 429 and 503 (research 04 §13, tagged [Inferred] there).
- Jobs are resumable, diffstat is opt-in, and a cost preview is shown (K3).
- If the run shows `Retry-After` or `X-RateLimit-*` on authenticated 429s, the governor can honour them in addition.
  This is a refinement, not a requirement.
