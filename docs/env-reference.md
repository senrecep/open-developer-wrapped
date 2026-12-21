# Environment reference

All configuration is by environment variable. Values are never committed; `.env.example` lists the names.
`docker/compose.yaml` passes the server variables below from `docker/.env` or the shell, except the encryption key
(`APP_ENCRYPTION_KEY*`), the paths the image fixes, and the backup settings and process role its overlays set; one
left unset reaches the server as an empty value, which means the same as unset.

| Variable | Default | Meaning |
|---|---|---|
| `ODW_PUBLIC_URL` | `http://localhost:$PORT` (compose: `http://localhost:3000`) | External origin. Better Auth `baseURL`, trusted origin and CSRF origin check. Use the real `https://` URL behind a proxy (cookies become `Secure`). |
| `ODW_ALLOWED_HOSTS` | host of `ODW_PUBLIC_URL` | Comma-separated Host header allow-list. |
| `ODW_TRUSTED_PROXIES` | empty | Comma-separated IPs or CIDR ranges (IPv4 and IPv6, e.g. `192.0.2.10, 2001:db8::10`) of reverse proxies allowed to report the client address in `X-Forwarded-For`. Empty means only the TCP peer address counts. An invalid entry stops startup with a `ConfigError` naming the variable and the entry's position. See "Client address and login lockout" below. |
| `PORT` | `3000` | Listen port. |
| `ODW_DATA_DIR` | `./data` (container `/data`) | Holds the SQLite file `odw.db` and the one-time `setup-token`. |
| `ODW_DATABASE_PATH` | `$ODW_DATA_DIR/odw.db` | Override the database path. |
| `APP_ENCRYPTION_KEY_FILE` | `./secrets/odw.key` (container `/secrets/odw.key`) | Master key file. Generated (mode 0600, directory 0700) on first start only when no key of any kind is loaded (no key file, no rotation file, no `APP_ENCRYPTION_KEY`) and the database holds no ciphertexts. Keep it on a separate volume from the data and back it up: losing it makes stored credentials unrecoverable. |
| `APP_ENCRYPTION_KEY` | unset | Base64-encoded 32-byte key through the environment. It encrypts only when there is no key file and no rotation file; otherwise it only decrypts, and a warning is logged if it differs from the encrypting file key. See "Key precedence" below. |
| `SESSION_SECRET` | unset | Better Auth secret. When unset it is derived from the master key with HKDF using info `odw/v1/session`, so rotating the master key also invalidates sessions. |
| `ODW_WEB_DIST` | `apps/web/dist` (container `/app/web`) | Directory of the built SPA served by Hono. |
| `ODW_BIND`, `ODW_HOST_PORT` | `127.0.0.1`, `3000` | Compose only: host address and port the container port is published on. Keep `127.0.0.1` and put a reverse proxy in front (README, "Exposing the instance"). |
| `ODW_IMAGE` | `odw:local` | Compose only: image tag to run. |
| `ODW_LOG_LEVEL` | `info` | pino level. Tokens and keys are never logged. |
| `BETTER_AUTH_TELEMETRY` | `0` | Leave at `0`. |
| `ODW_PROVIDERS` | `github,bitbucket,gitlab` | Comma-separated provider adapters to load (known ids: `github`, `bitbucket`, `gitlab`). An unknown id stops startup; duplicates are ignored, and an empty value means the default. List only the providers you want to offer, e.g. `ODW_PROVIDERS=github,gitlab` hides Bitbucket. |
| `ODW_SYNC_CRON` | `0 3 * * *` | Schedule of the daily sync, in cron syntax and the server's timezone (default 03:00). Each run requests a scheduled sync for every active connection; "Sync now" works at any time. |
| `ODW_BACKUP_DIR` | unset (scheduled backups off); `/backups` with the `docker/compose.backup.yaml` overlay | Directory for the daily `VACUUM INTO` backups `odw-YYYY-MM-DD.db`. Unset means no scheduled backups; `odw backup now` still works with `--dir`. See "Backups and maintenance" below. |
| `ODW_BACKUP_RETENTION_DAYS` | `7` | Number of most recent backup dates to keep in `ODW_BACKUP_DIR` (integer, `1` to `365`). Older `odw-*.db` files there are deleted after each scheduled backup. |
| `ODW_MAINTENANCE_CRON` | `30 3 * * *` | Schedule of the daily maintenance job, in cron syntax and the server's timezone (default 03:30). It writes the backup when `ODW_BACKUP_DIR` is set, prunes finished sync history older than 14 days, deletes expired WebAuthn challenge rows (`verification` table) and expired passkey step-up tokens (`step_up_token` table), deletes audit log rows (`ODW_AUDIT`) older than 12 months and raw audit addresses (`ODW_AUDIT_RAW_IP`) older than 30 days, and checks the database size. |
| `ODW_DB_SIZE_WARN_MB` | `2048` | Database size in MB above which the maintenance job logs a `db.size_warning` event. `0` disables the check. |
| `ODW_FILTERED_MODE_THRESHOLD` | `20000` | Commits per year (integer, `1000` to `10000000`) above which an eligible GitHub repository is walked in **filtered mode**: only commits authored by the connected account are listed, and the repository is re-walked weekly instead of on every sync. Lower it to keep very busy repositories cheap, raise it to keep full coverage longer. See [api-limitations.md](api-limitations.md), "Filtered mode". A value outside the range stops startup with a `ConfigError` naming the variable. |
| `ODW_COMMIT_WALK_MAX_PAGES` | unset (the provider's own cap: 300 pages for Bitbucket Cloud; 5000 pages for GitHub and GitLab) | The most commit-list pages one sync run requests per repository, counted across its branch walks and the observation pass (integer, `1` to `100000`). Unset, Bitbucket Cloud (whose commit list has no date filter) uses its own cap of 300 and every other provider the engine default of 5000 pages (about 250 000 commits per run on GitHub, 500 000 on GitLab); the value replaces both. A repository that hits the cap gets a `heuristic_stop` sync issue, keeps partial coverage and resumes from its checkpoint on the next run. On GitHub and GitLab, a repository with 5 capped runs (a run that spends at least 90 % of the budget counts as capped, as does a run that fails for good after spending that much or leaving a branch cursor behind) since its walk last genuinely completed gets a `walk_not_converging` issue and scheduled syncs stop resuming it (no further pages are requested), so the number of consecutive capped or near-cap runs is bounded; runs that walk nothing do not reset the count. Each "Sync now" walks it for one more run, and the halt lifts once a run completes the walk or a "Sync now" run is not capped. A lower value makes capped runs, and so the halt, come sooner. See [api-limitations.md](api-limitations.md), "Commit walk cost cap". A value outside the range stops startup with a `ConfigError` naming the variable. |
| `ODW_PUBLIC_LOOKUP` | `off` | `on` or `off`. `off` (the self-host default) registers no lookup route, adds nothing to the web app and reads none of the lookup variables below. `on` serves a public username lookup: `/lookup` in the web app (and a landing page on `/` for signed-out visitors) and `GET /api/lookup/github/<login>?year=` (no sign-in) build a fast report of one account's year from the totals GitHub publishes for it, see "Public username lookup" below. `on` turns the audit log on (`ODW_AUDIT`) and needs `ODW_GITHUB_LOOKUP_TOKEN` and the Turnstile keys; a missing or malformed one stops startup with a `ConfigError` naming the variable (never its value). Any other value stops startup with a `ConfigError`. Ignored by a process with `ODW_PROCESS_ROLE=worker`. |
| `ODW_GITHUB_LOOKUP_TOKEN` | unset | With `ODW_PUBLIC_LOOKUP=on` only (required there): an instance-level GitHub token used for the lookup's read-only GraphQL request. Use a classic token **without any scope** or a fine-grained token limited to **public repositories** with no permissions: the lookup reads public data only. A token with scopes could add private contributions it can see to the public counts, so the server refuses one: when GitHub reports any scope for the token (the `x-oauth-scopes` response header), the answer is discarded unread, lookups that have to ask GitHub pause for 5 minutes (`503`) and the log says `lookup.token_scoped`. Fine-grained tokens report no scopes, so this check cannot see their repository access; limiting them to public repositories is up to you. Create the token under a dedicated GitHub account with no organization memberships and no private repositories, so it can see nothing private even if its access is widened later. It stays on the server: it is never logged, never written to the database and never sent to the browser. Printable ASCII without spaces. Keep it empty in CI. |
| `ODW_TURNSTILE` | `on` | With `ODW_PUBLIC_LOOKUP=on` only: `on` or `off`. `on` requires a Cloudflare Turnstile check before every lookup that has to ask GitHub (cached answers need none) and fails closed: when the check cannot be verified the lookup is refused. A check is accepted only when it was made by the lookup page (action `lookup`) on one of this instance's host names (`ODW_ALLOWED_HOSTS`, or the host of `ODW_PUBLIC_URL`); Cloudflare's testing secret keys skip the host-name check, because their answers always name `example.com`. `off` is accepted only when `ODW_PUBLIC_URL` is `http://` (local testing); with an `https://` URL it stops startup with a `ConfigError`. |
| `ODW_TURNSTILE_SITE_KEY` | unset | With `ODW_PUBLIC_LOOKUP=on` and `ODW_TURNSTILE=on` (required there): the Turnstile widget's site key. It is public: the server puts it in the page so the browser can render the widget, and the page's Content-Security-Policy then allows `https://challenges.cloudflare.com` for scripts and frames. |
| `ODW_TURNSTILE_SECRET_KEY` | unset | With `ODW_PUBLIC_LOOKUP=on` and `ODW_TURNSTILE=on` (required there): the Turnstile secret key. Used only for the server's verification request; never logged or sent to the browser. |
| `ODW_GITLAB_LOOKUP` | `off` | With `ODW_PUBLIC_LOOKUP=on` only: `on` or `off`. `off` (the default) keeps the lookup GitHub-only, exactly as before. `on` adds a second lane for gitlab.com usernames: `/lookup` offers a choice of code host and `GET /api/lookup/gitlab/<login>?year=` answers from GitLab's public event feed, read **without any token** (no new secret). Such a report is counted from public events, so every figure is labelled approximate; see "GitLab lookup lane" below. The GitHub lookup token and the Turnstile keys are still required, and the daily limit, the bot check and the per-address limits are shared by both lanes. Any other value stops startup with a `ConfigError`. |
| `ODW_BITBUCKET_LOOKUP` | `off` | With `ODW_PUBLIC_LOOKUP=on` only: `on` or `off`. `off` (the default) changes nothing. `on` adds Bitbucket Cloud sign-in and lets a user signed in with Bitbucket generate a private report of their own year on `/me`, read with **their own** read-only sign-in token. There is **no lookup by username** for Bitbucket: no `/lookup` choice, no `/api/lookup/bitbucket/...` route and no lookup by login on the command line (an operator blocks an account by its UUID: `odw lookup block bitbucket:{uuid}`). Needs `ODW_BITBUCKET_LOGIN_CLIENT_ID` and `ODW_BITBUCKET_LOGIN_CLIENT_SECRET`; see "Bitbucket own-token lane" below. Any other value, or `on` without both consumer values, stops startup with a `ConfigError`. |
| `ODW_LOOKUP_QUOTA_ALARM` | `30%` | With `ODW_PUBLIC_LOOKUP=on` only: the low-quota alarm of each lookup lane. When the remaining rate limit a lane's provider reports drops below this value (GitHub for `ODW_GITHUB_LOOKUP_TOKEN`; with `ODW_GITLAB_LOOKUP=on`, gitlab.com for the server's address), the server logs one warning `lookup.quota_low` with `provider`, `remaining`, `limit` and `resetAt` (never the token), and with `ODW_ANALYTICS_SINK=umami` also sends the server event `provider_quota` with the provider and the remaining count. It warns once per reset window: again only after `resetAt` has passed (without a reset time, once the budget is back above the value), and never twice within 15 minutes for the same lane, so a short window (gitlab.com resets every minute) cannot repeat the warning every minute. A count at or above the limit the provider reports (for example `5000` with GitHub's 5,000 an hour) is always reached, so it warns on every lookup window, at most once per 15 minutes. `off`, a percentage from `1%` to `99%` of the limit, or a count of remaining requests from `1` to `1000000`. The default warns before the 20 % floor that pauses uncached lookups. Refreshes with a user's own token never feed the alarm. Any other value stops startup with a `ConfigError`. |
| `ODW_OPERATOR_CONTACT` | unset | With `ODW_PUBLIC_LOOKUP=on` only: where people can ask you, the operator, to remove their data, shown on the erasure page `/privacy/erasure` and in the built-in privacy policy (public). An email address (shown as a `mailto:` link) or an absolute `https` URL without credentials (`http` only when `ODW_PUBLIC_URL` is http). Unset: the page says to contact the operator of the instance, without an address. Any other value stops startup with a `ConfigError`. |
| `ODW_OPERATOR_NAME` | unset | With `ODW_PUBLIC_LOOKUP=on` only: who runs this instance, named (HTML-escaped) in the built-in privacy policy at `/privacy` (public). Printable text without control or format characters, at most 120 characters. Unset: the policy says "the operator of this instance". Any other value stops startup with a `ConfigError`. |
| `ODW_PRIVACY_URL` | unset | With `ODW_PUBLIC_LOOKUP=on` only: the address of your published privacy policy, linked from `/privacy/erasure`. An absolute `https` URL without credentials (`http` only when `ODW_PUBLIC_URL` is http). Unset: the built-in policy `<ODW_PUBLIC_URL>/privacy` when ODW serves it (see `ODW_PRIVACY_FILE`), otherwise no link. Any other value stops startup with a `ConfigError`. |
| `ODW_PRIVACY_FILE` | unset | Absolute path of an HTML file (at most 256 KiB, UTF-8; e.g. inside the data volume), read once at startup and served at `GET /privacy` under a policy that allows no scripts (inline styles and `data:` images only). Works with or without `ODW_PUBLIC_LOOKUP`. To link it from `/privacy/erasure`, set `ODW_PRIVACY_URL` to `<ODW_PUBLIC_URL>/privacy`. It replaces the built-in policy. Unset: with `ODW_PUBLIC_LOOKUP=on`, `/privacy` serves a built-in policy rendered once at startup from `ODW_OPERATOR_NAME`, `ODW_OPERATOR_CONTACT`, `ODW_PUBLIC_URL` and the features that are on (sign-in, GitLab and Bitbucket lanes, Turnstile, analytics, raw audit IP, backups), under the same headers; with the lookup off, `/privacy` is not served. A relative path, an unreadable file or one over 256 KiB stops startup with a `ConfigError`. |
| `ODW_LOOKUP_DAILY_LIMIT` | `1000` | With `ODW_PUBLIC_LOOKUP=on` only: lookups that may ask GitHub per day across all visitors (a 24-hour window that starts with the first counted lookup) (integer, `1` to `100000`). Cached answers do not count. When the limit is reached, uncached lookups answer `503 {"error":"unavailable"}` with `Retry-After` until the window ends. A value outside the range stops startup with a `ConfigError`. |
| `ODW_PUBLIC_SIGNUP` | `off` | `on` or `off`. `on` turns the audit log on (`ODW_AUDIT`) and lets a first OAuth sign-in (`ODW_GITHUB_LOGIN_CLIENT_ID` / `ODW_GITLAB_LOGIN_CLIENT_ID`) create a new account with the role `user`. `off`: an OAuth sign-in from an unknown identity is refused (redirect to `/login?error=signup_disabled`); identities that already have an account can still sign in. Password sign-up stays disabled either way; the owner is created at setup or with `odw admin create`. |
| `ODW_PROCESS_ROLE` | `all` | `all`, `web` or `worker`. `all` runs the web app, the sync jobs, the sync schedule and the daily maintenance in one process, as before. **Experimental:** `web` serves HTTP only and migrates the database at startup; "Sync now" queues a job in the database for the worker to run. `worker` runs the job queue, the sync schedule and the daily maintenance, serves no public HTTP and never migrates: it waits up to 5 minutes for the web process to bring the schema up to date and then stops with an error. Both processes must share one data volume and run the same image; see [docker.md](docker.md), "Separate web and worker processes". Any other value stops startup with a `ConfigError` naming the variable. |
| `ODW_DB_BUSY_TIMEOUT_MS` | `5000` (`250` with `ODW_PROCESS_ROLE=web`) | Roles `web` and `worker` only: how long a database write waits for another process's write before failing, in milliseconds (integer, `0` to `60000`). With role `all` (the default) a valid value is ignored and the wait stays 5000 ms. With role `web` or `worker`, a request whose write still finds the database busy answers `503 {"error":"busy"}` with a `Retry-After` header instead of an internal error. A value outside the range stops startup with a `ConfigError` naming the variable. |
| `ODW_WORKER_HEALTH_PORT` | unset (off) | Role `worker` only: a port for an internal health endpoint (`GET /health/live`, `GET /health/ready`; nothing else is served), bound to `127.0.0.1` inside the container. Set with any other role, it stops startup with a `ConfigError`. |
| `ODW_RENDER_WORKERS` | `0` | Integer 0-8. Above 0, card PNGs (share download, embeds) are rendered in that many worker threads: at most four waiting renders per worker (beyond that `503 {"error": "busy"}` with `Retry-After: 1`), a 10 s deadline per render (the stuck worker is stopped and replaced) and a crashed worker fails only its own render. A worker that keeps failing is restarted with a growing delay (100 ms doubling up to 30 s); after five failures in a row without a finished render, card renders answer `503 busy`, the server logs `render.pool_circuit_open` once and retries one worker every 30 s until a render succeeds. `0` renders in the server process, as before. Out of range or not an integer stops startup with a `ConfigError`. |
| `ODW_OWNER_PROFILE_SLUG` | unset | Reserved for a later hosted mode: 1 to 64 lowercase letters, digits or inner hyphens. Validated at startup but not used yet. |
| `ODW_ANALYTICS_SINK` | `off` | `off` or `umami`. `off` (the default) makes no analytics request at all: the page carries no analytics marker, the browser sends nothing, and `POST /_e` does not exist (404). `umami` turns on a first-party beacon: the browser posts a few fixed event names (report views, share clicks, sign-in start and finish; with `ODW_PUBLIC_LOOKUP=on` also landing views, lookups and outbound-link clicks with only a coarse target; no URLs, user data or identifiers) to `POST /_e` on this server, and the server forwards each one to your Umami instance without the visitor's address or browser string. Browsers that send `DNT: 1` or `Sec-GPC: 1` send nothing. With the public lookup on, the server also sends `provider_quota` itself (provider and remaining request count only) when a lookup lane's quota alarm fires (`ODW_LOOKUP_QUOTA_ALARM`). Needs `ODW_UMAMI_URL` and `ODW_UMAMI_WEBSITE_ID`. See [privacy.md](privacy.md), "Analytics". |
| `ODW_UMAMI_URL` | unset | With `ODW_ANALYTICS_SINK=umami` only (required there; set without it, startup stops with a `ConfigError`): the root URL of your own Umami instance, e.g. `https://umami.example.com`. Events are posted to `<url>/api/send`. Must be `https://`, without credentials, query or fragment. Umami sees every event as coming from this server, so it counts one visitor. Umami's bot check treats these server-sent requests as a bot and drops them, so set `DISABLE_BOT_CHECK=1` on the Umami instance; the server logs a reminder at startup. |
| `ODW_UMAMI_WEBSITE_ID` | unset | With `ODW_ANALYTICS_SINK=umami` only (required there): the website ID Umami shows for the site, a UUID. |
| `ODW_AUDIT` | `off` (`on` when `ODW_PUBLIC_LOOKUP` or `ODW_PUBLIC_SIGNUP` is `on`) | `on` or `off`. `on` keeps an append-only audit log of security-relevant actions (sign-in, sign-out, admin account creation, connections, export, "Delete everything", sharing, settings) and serves it to the owner at `GET /api/owner/audit`. Each audited action writes its row first and is refused with `503 {"error": "audit_unavailable"}` when the row cannot be written. `off` (the self-host default) writes nothing, refuses nothing and does not serve `GET /api/owner/audit` (`404`). `off` together with `ODW_PUBLIC_LOOKUP=on` or `ODW_PUBLIC_SIGNUP=on` stops startup with a `ConfigError`, because the public features need the audit log; any other value does too. See [privacy.md](privacy.md), "Audit log". |
| `ODW_AUDIT_RAW_IP` | `off` | `on` or `off`, and `on` only together with the audit log (`ODW_AUDIT=on`; otherwise startup stops with a `ConfigError`). The audit log stores a keyed hash of the client address, never the address itself. `on` also stores the raw address of each audited request in a separate table that the daily maintenance job empties of rows older than 30 days; backups keep those rows for as long as the backups themselves are kept. Any other value stops startup with a `ConfigError` naming the variable. See [privacy.md](privacy.md), "Audit log". |
| `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS` | `0` | `1` allows provider base URLs that resolve to private addresses (RFC 1918, `100.64/10`, `fc00::/7`), for self-managed provider instances on your own network. Loopback, link-local, cloud metadata, multicast and reserved addresses stay blocked either way, and base URLs must be `https://`. |
| `ODW_GITHUB_CLIENT_ID` | unset | Client ID of **your own** GitHub App (docs/github-setup.md). Enables the "GitHub App" sign-in method with the device flow. Without it only token methods are offered. |
| `ODW_GITHUB_CLIENT_SECRET` | unset | Client secret of the same App. Also enables the browser (web) flow, whose callback is `/api/connections/oauth/callback`, and provider-side revocation on disconnect. Never written to the database or logged. |
| `ODW_BITBUCKET_CLIENT_ID` | unset | Key of **your own** Bitbucket Cloud OAuth consumer ([bitbucket-setup.md](bitbucket-setup.md)). Optional: it only enables the Bitbucket OAuth (browser) method, together with the secret below. The Atlassian API token method needs no server configuration. |
| `ODW_BITBUCKET_CLIENT_SECRET` | unset | Secret of the same consumer. Bitbucket's token endpoint needs both values, so the OAuth method is offered only when both are set; with either one missing it is shown as unavailable. Its callback is `/api/connections/oauth/callback`. Bitbucket has no revoke endpoint, so disconnect gives manual revocation guidance. Never written to the database or logged. |
| `ODW_GITLAB_CLIENT_ID` | unset | Application ID of **your own** GitLab OAuth application ([gitlab-setup.md](gitlab-setup.md)), registered on the instance you connect to (GitLab.com, or the instance in `ODW_GITLAB_BASE_URL`) with the scopes `read_api` and `read_user`. Optional: it only enables the GitLab OAuth (browser) method, together with the secret below. The personal access token method needs no server configuration. |
| `ODW_GITLAB_CLIENT_SECRET` | unset | Secret of the same application. The OAuth method is offered only when both values are set; with either one missing it is shown as unavailable. Its callback is `/api/connections/oauth/callback`. Never written to the database or logged. |
| `ODW_GITLAB_BASE_URL` | unset (GitLab.com) | Root URL of a **self-managed GitLab** instance, e.g. `https://gitlab.example.com`, or `https://example.com/gitlab` for an instance under a relative URL. Must be `https://`, without credentials, query or fragment; anything else stops startup with a `ConfigError` naming the variable. An API or OAuth path (`/api/v4`, `/oauth`, `/-`) is refused at startup too, before the database is opened: `odw: ODW_GITLAB_BASE_URL is not accepted by the gitlab provider: …` on stderr and exit code 1 (the value itself is not echoed). This is the primary GitLab instance: the OAuth application belongs to it, and new GitLab connections use it unless the user picks an instance from `ODW_GITLAB_EXTRA_BASE_URLS`. A connection made before a change keeps its old instance; when that instance is no longer configured (primary or extra), disconnect and reconnect it. A host that resolves to a private address also needs `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1`; the address is checked when a connection is used, not at startup, and checked again once the last check is older than 60 seconds. |
| `ODW_GITHUB_BASE_URL` | unset (github.com) | Root URL of a **GitHub Enterprise Server** instance, e.g. `https://ghe.example.com`: the web root (REST is reached at `/api/v3`, GraphQL at `/api/graphql`; a value ending in `/api/v3` or `/api/graphql` is accepted and reduced to the root). Must be `https://`, without credentials, query or fragment; anything else stops startup with a `ConfigError` naming the variable. Any other path is refused at startup by the provider: `odw: ODW_GITHUB_BASE_URL is not accepted by the github provider: …` on stderr and exit code 1. This is the primary GitHub instance (the one the GitHub App belongs to); to connect github.com and a GHES instance side by side, list the other one in `ODW_GITHUB_EXTRA_BASE_URLS`. A connection whose instance is no longer configured (primary or extra) needs a disconnect and reconnect. A host that resolves to a private address also needs `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1`. Bitbucket has no self-managed edition here: `ODW_BITBUCKET_BASE_URL` is not read. |
| `ODW_GITLAB_EXTRA_BASE_URLS` | unset (one instance) | Further GitLab instances this server connects to besides the primary one (`ODW_GITLAB_BASE_URL`, or GitLab.com), comma separated, at most 16, e.g. `https://gitlab.com,https://gitlab.example.com`. Each entry follows the `ODW_GITLAB_BASE_URL` rules; an invalid entry, an entry naming the primary instance or one listed twice stops startup with an error naming the variable (the value is not echoed). The connect screen then offers an instance choice. An extra instance offers the personal access token method only: the OAuth application in `ODW_GITLAB_CLIENT_ID` is registered on the primary instance. Each instance has its own rate budget, and its connections are only ever sent to its own host. Removing an entry leaves its connections in place; they report expired credentials until it is listed again or they are disconnected. |
| `ODW_GITHUB_EXTRA_BASE_URLS` | unset (one instance) | Further GitHub instances besides the primary one (`ODW_GITHUB_BASE_URL`, or github.com), comma separated, at most 16: GHES roots such as `https://ghe.example.com`, or `https://github.com` next to a GHES primary. Each entry follows the `ODW_GITHUB_BASE_URL` rules; an invalid entry, `https://github.com` when github.com is already the primary, or a duplicate stops startup with an error naming the variable (the value is not echoed). Extra instances offer the token methods only (fine-grained and classic tokens): the GitHub App in `ODW_GITHUB_CLIENT_ID` belongs to the primary instance. Each instance has its own rate budget, and its connections are only ever sent to its own host. Removing an entry leaves its connections in place; they report expired credentials until it is listed again or they are disconnected. |
| `ODW_GITHUB_LOGIN_CLIENT_ID` / `ODW_GITHUB_LOGIN_CLIENT_SECRET` | unset | A GitHub OAuth app for **signing in to ODW** (not for connecting data; that is `ODW_GITHUB_CLIENT_ID`). Both set: "Sign in with GitHub" is offered at `/api/auth/sign-in/social`, asking only for `read:user`. One without the other is ignored with a startup warning. See "OAuth sign-in" below. |
| `ODW_GITLAB_LOGIN_CLIENT_ID` / `ODW_GITLAB_LOGIN_CLIENT_SECRET` | unset | A gitlab.com OAuth application for signing in to ODW, asking for `read_user openid profile`. Same rules as the GitHub pair. |
| `ODW_BITBUCKET_LOGIN_CLIENT_ID` / `ODW_BITBUCKET_LOGIN_CLIENT_SECRET` | unset | Read only with `ODW_PUBLIC_LOOKUP=on` and `ODW_BITBUCKET_LOOKUP=on`, and then both required: the key and secret of a Bitbucket Cloud OAuth consumer for **signing in to ODW** (separate from the data-connection consumer `ODW_BITBUCKET_CLIENT_ID`). Give the consumer the **Account: Read, Repositories: Read and Pull requests: Read** permissions and nothing else, and the callback URL `<ODW_PUBLIC_URL>/api/auth/callback/bitbucket`. A sign-in whose token reports any other permission, or none, is refused. Printable ASCII without spaces; never logged and never sent to the browser. Keep both empty in CI. |

Provider app credentials and base URLs come from the environment only; app credentials are never stored in the
database. CI fails if any `ODW_<PROVIDER>_*` variable listed in `.env.example` is non-empty (`scripts/ci-credential-guard.mjs`): tests
use synthetic fixtures, never real credentials.

See also: [auth-setup.md](auth-setup.md) (which credential to use), [github-setup.md](github-setup.md) (registering
the App and creating tokens), [bitbucket-setup.md](bitbucket-setup.md) (Atlassian API token and OAuth consumer),
[gitlab-setup.md](gitlab-setup.md) (personal access token, OAuth application and self-managed instances),
[api-limitations.md](api-limitations.md) (what each provider cannot report) and [privacy.md](privacy.md) (what is
collected).

## OAuth sign-in

With a `*_LOGIN_CLIENT_ID` / `*_LOGIN_CLIENT_SECRET` pair set, people can sign in with that provider. The callback
URL to register with the provider is `<ODW_PUBLIC_URL>/api/auth/callback/github` or `.../callback/gitlab`.

- An OAuth sign-in always creates or reuses an account with the role `user`. It never becomes the owner and never
  attaches to the owner's account, even when the email addresses match: accounts are never linked by email. The
  account's email is a synthetic, unverified `<provider>-<id>@oauth.odw.invalid`; the provider's email address and
  avatar are not stored.
- New accounts are created only with `ODW_PUBLIC_SIGNUP=on`, and only once the owner exists and has completed setup:
  until then (owner created by setup or `odw admin create`, then setup finished), `POST /api/auth/sign-in/social`
  answers `403` and no account is created.
- The sign-in request accepts only `provider`, `callbackURL`, `errorCallbackURL`, `newUserCallbackURL` and
  `disableRedirect`; anything else (such as extra `scopes` or an `idToken`) is refused with `400`, so the provider is
  always asked for exactly `read:user` (GitHub) or `read_user openid profile` (GitLab).
- The provider's access and refresh tokens are stored encrypted with the master key (see [security.md](security.md));
  ID tokens are not stored. Tokens of a `user` account that have not been used for 90 days are deleted by the nightly
  maintenance run (audit action `connection.token_revoked`); the next sign-in stores new ones.
- Signed-in `user` accounts can export their own account data (`POST /api/me/export`), sign out their other sessions
  (`POST /api/me/sessions/revoke-others`) and delete their own account (`POST /api/me/delete` with
  `{"confirm": "DELETE MY ACCOUNT"}`). An account without a password confirms these with a session started in the
  last 10 minutes (sign in again, with the provider or a passkey); otherwise `401 {"error": "fresh_sign_in_required"}`.
  These routes exist only while OAuth sign-in is configured.

## Claimed reports of public users

No new variable. The sign-in page marker (`<meta name="odw-sign-in">`, listing the configured providers by label)
appears only when an OAuth sign-in client is configured (`ODW_GITHUB_LOGIN_CLIENT_ID` / `ODW_GITLAB_LOGIN_CLIENT_ID`);
the claim routes and `/u/<slug>` exist only when, in addition, `ODW_PUBLIC_LOOKUP=on`. New accounts still need
`ODW_PUBLIC_SIGNUP=on`. All routes below need a signed-in session (any role, `401` without), take an empty JSON body
`{}` on writes, and act on the session's own account only.

| Route | Answer |
| --- | --- |
| `GET /api/me/claim` | `{linked, claim, reports, lookupBlock, years}`; with `ODW_BITBUCKET_LOOKUP=on` also `ownLane` (`{generate: true}` for a Bitbucket sign-in, else `null`) |
| `GET /api/me/report/<year>` | The own stored report, or `404` |
| `POST /api/me/claim` | `{claimed, copied}`; `404 no_report` (look the own login up first), `409 no_linked_account`, `409 claim_conflict` |
| `POST /api/me/unclaim` | Removes the claim, its copies and pages |
| `POST /api/me/report/<year>/refresh` | Refreshes with the own token; `409 sign_in_again`, `409 account_changed`, `429`, `503` (`busy` with `Retry-After: 5` while the lane's own-token reads are all in use) |
| `POST /api/me/report/<year>/publish` / `unpublish` | `{slug, path}` / `{unpublished}` |
| `POST /api/me/report/<year>/generate` | Only with `ODW_BITBUCKET_LOOKUP=on`. `202 {jobId}`: starts (or joins) the background report of the own Bitbucket account; `404 not_claimed` without a Bitbucket sign-in, `409 claim_conflict`, `409 sign_in_again`, `403 operator_block`, `429 rate_limited` + `Retry-After` while another year of the same account runs or after 6 starts by the same user within a minute (that refusal writes no audit row and starts no job), `503` when too many jobs are kept (one per account) |
| `GET /api/me/report-jobs/<jobId>` | Only with `ODW_BITBUCKET_LOOKUP=on`. `{status: "running", year}`, `{status: "failed", year, error, retryAfterSeconds?}` (`retryAfterSeconds` with `rate_limited` and `busy` only; `error` is one of `account_changed`, `rate_limited`, `busy`, `sign_in_again`, `claim_conflict`, `operator_block`, `unclaimed`, `unavailable`) or `{status: "done", ...the stored report}`; another user's, an expired or an unknown job is the same `404` |
| `POST /api/me/lookup-block` / `lookup-unblock` | `{lookupBlock}`; `403 operator_block` for a block the user did not set |
| `GET /api/u/<slug>` | No session. The published report (`Cache-Control: public, no-cache`, ETag, `noindex`), else `404` |
| `GET /u/<slug>` | No session. The page HTML with link-preview meta and `og:image` (`no-store`, `noindex`), else `404` with generic meta and no image |
| `GET /embed/u/<slug>/card.png` / `card.svg` | No session. The page's share card (`?size=`, `?theme=`; `Cache-Control: public, no-cache`, ETag, `noindex`), else the same `404` as an unknown slug |

## Public username lookup

Only with `ODW_PUBLIC_LOOKUP=on`. `GET /api/lookup/github/<login>?year=<year>` needs no session. `year` is optional (default: the current UTC year) and must be between 2008 and the current year. The login is
case-insensitive; a request for a non-canonical spelling redirects (`301`) to the lower-case one. Every answer carries
`X-Robots-Tag: noindex`, and so do the `/lookup` pages.

| Status | Body | When |
|---|---|---|
| `200` | `{"stale": false, "report": {...}}` | A report. `report` holds only the listed fields of the fast report (account login and profile URL, the contribution calendar, GitHub's own counts of commits, pull requests, reviews and issues, a private-contribution count, the top public repositories, and the metrics a fast report cannot show). Fresh answers carry `Cache-Control: public, max-age=0, s-maxage=600` and an `ETag` (`If-None-Match` gives `304`). |
| `200` | `{"stale": true, ...}` | A saved copy, served with `Cache-Control: no-store` when a fresh read is not possible (limits, GitHub unreachable). The page says so. |
| `400` | `{"error":"invalid_login"}` / `{"error":"invalid_year"}` | Malformed login or year. |
| `403` | `{"error":"challenge_required"}` / `{"error":"challenge_failed"}` | The lookup has to ask GitHub and the `x-turnstile-token` header is missing or did not verify. |
| `404` | `{"error":"not_found"}` | No such account, or the account opted out (the two answers are identical). |
| `422` | `{"error":"organization"}` | The login is an organization; lookups cover personal accounts only. |
| `429` | `{"error":"too_many_requests"}` + `Retry-After` | More than 10 requests per minute from one client address, more than 50 uncached lookups per day from one address, or the same login and year was asked of GitHub less than a minute ago. |
| `503` | `{"error":"unavailable"}` + `Retry-After` | The daily limit (`ODW_LOOKUP_DAILY_LIMIT`) is reached, GitHub keeps failing (after 5 failures in a row lookups pause for a minute), the token was refused or less than 20 % of its GitHub rate limit is left, the request queue is full, or Turnstile could not be reached; with no saved copy to serve. |

Reports are cached: the current year is served fresh for 6 hours and as a saved copy for up to 24 hours, a past year
for 30 days. A login-to-account mapping lasts 6 hours: after that the login is looked up again (a login can be renamed
or reused), so a report is served from the cache only while its mapping is valid. The saved copy of an earlier
resolution is not served under a login that has to be resolved again. Concurrent requests for the same login and year share one GitHub request, and at most 8 run at once.

To take an account out of the lookup (for example on the account holder's request), run
`docker compose exec odw odw lookup block <login> --reason subject_request` (or `--id <numeric GitHub account id>`
when the server has not resolved that login in the last 10 minutes, in which case it prints the resolved id to
check and pass; the ids of claims last seen under that login are printed as
hints, never used on their own). It deletes the account's
stored reports, and from then on lookups of it answer the same `404` as an unknown login. With claimed reports on, it
also takes the account's published `/u` pages down while the block stands, and replaces the account holder's own
`self` opt-out so they cannot lift it. `odw lookup unblock <login>` (or `--id`) lifts the block. Both take
`--provider <id>` (default `github`): `--provider gitlab` blocks or unblocks a gitlab.com account (by login, or `--id`
with its numeric GitLab user id), and a block of one provider's account never affects another provider's account with
the same number. `<provider>:<id>` names the lane and the id in one argument (`github:583231`), and is the only form
for a Bitbucket account (`bitbucket:{uuid}`, the account UUID with or without braces): that block stops the account's
own-token report generation (`403 operator_block`). `odw lookup list [--provider <id>]` prints the block list.
Both are audited (`lookup.block`, `lookup.unblock`). The block list survives "Delete everything". A block takes
effect on this server at once, but a fresh report carries `s-maxage=600`: a CDN in front of the instance may keep
serving its copy for up to 10 minutes unless you purge the account's `/api/lookup/github/<login>` URLs there.

### GitLab lookup lane

Only with `ODW_PUBLIC_LOOKUP=on` and `ODW_GITLAB_LOOKUP=on`. `GET /api/lookup/gitlab/<login>?year=<year>` answers like
the GitHub route above (same statuses, headers, caches, limits and bot check), with these differences:

- **Source.** gitlab.com only. The server sends `GET /api/v4/users?username=<login>` and then
  `GET /api/v4/users/<id>/events` (oldest first, 100 per page) with no token and no cookie: only public events are
  read. Accounts are keyed by their numeric GitLab user id, so a renamed account keeps its block and its claim.
- **Logins.** Letters, digits, `_`, `.` and `-` (no `..`, no `.git` or `.atom` ending), at most 39 characters; longer
  GitLab usernames are refused (`400 invalid_login`). Years from 2012.
- **Approximate figures.** The report carries `report.basis` (`kind: "events"`, `approximate: true`): the totals are
  counted from events (pushed commits, merge requests opened, approvals, issues opened), not GitLab's own totals.
  There is no private-contribution count (`privateContributions` is `null`) and no repository list; both are listed
  in `unavailable`, never shown as 0.
  Nothing is ranked.
- **Budget.** One lookup reads at most 20 pages of events, and all of its GitLab requests (the account lookup
  included) share 12 seconds: a request still loading when the 12 seconds run out is abandoned. A feed cut short by
  either limit is stored with `basis.partial: true` (every figure is a lower bound, labelled "at least") and kept
  fresh for 1 hour only. When the time runs out before any page of events is read, nothing is stored: a saved copy
  is served if there is one, else `503 {"error":"unavailable"}`. An empty page does not end the read; an empty `x-next-page` (or no next
  `Link`) does. A next page that cannot be read (not a page number, or a link elsewhere) ends the read as partial.
- **Retention.** GitLab keeps events for about three years. A period that starts earlier carries
  `basis.coverageStart` (the first day still kept); a year entirely older says "No data (GitLab event retention)"
  (`basis.noData: true`), never zero, and asks GitLab for nothing but the account.
- **Rate limits.** A `429` from GitLab (with or without `Retry-After`; when absent, until `RateLimit-Reset`, else 60 seconds) answers
  `503 {"error":"unavailable"}` with `Retry-After` and pauses the GitLab lane for that long; the GitHub lane is not
  affected.

### Bitbucket own-token lane

Only with `ODW_PUBLIC_LOOKUP=on` and `ODW_BITBUCKET_LOOKUP=on`. Bitbucket Cloud has no contribution calendar, no public
event feed and no per-user activity search, so this lane has **no lookup by username**: a report is made only for the
signed-in user's own Bitbucket account, with their own sign-in token, and only on `/me`.

- **Sign-in.** "Sign in with Bitbucket" uses the consumer in `ODW_BITBUCKET_LOGIN_CLIENT_ID` / `_SECRET` (authorization
  code with PKCE S256, the client authenticated with HTTP Basic at the token endpoint, no `scope` parameter: a
  Bitbucket consumer's permissions are fixed on the consumer). Before anything else is read, the permissions Bitbucket
  reports for the token (the `x-oauth-scopes` response header of `GET /2.0/user`) must be a subset of `account`,
  `repository` and `pullrequest` and must not be empty; otherwise the sign-in is refused and nothing is stored. The
  same rules as the other sign-ins apply: role `user`, never linked to an existing account by email, refused for the
  owner (`OWNER_OAUTH_REFUSED`), refused before setup, new accounts only with `ODW_PUBLIC_SIGNUP=on`, the token
  stored sealed. Accounts are keyed by the Bitbucket account UUID, so a renamed account stays the same account.
- **Generation.** `POST /api/me/report/<year>/generate` answers `202 {jobId}` at once; the page polls
  `GET /api/me/report-jobs/<jobId>` until the job is `done` or `failed`. One job runs per Bitbucket account at a time (a
  second start for the same year joins it, another year answers `429`), and a user may start at most 6 generations a
  minute (beyond that `429` with `Retry-After`, without a job or an audit row). The Bitbucket lane has its own
  concurrency gate, separate from the GitHub and GitLab lanes: at most 2 own-token reads run at once (a quarter of the
  lane's 8 slots). The first successful report creates the claim. The report is stored only if, when the read ends,
  the account is not under an operator block and the user has not removed their claim meanwhile (the job then ends
  `operator_block` or `unclaimed`). One finished job is kept per account, for 10 minutes and in memory only: a new
  start replaces it, and a restart forgets it, not the stored report. Bitbucket sign-in tokens are short-lived: one that
  expires within a job's time budget is renewed with the stored refresh token before the job starts. When Bitbucket
  refuses the renewal the request answers `409 sign_in_again`; when its token endpoint cannot be reached, `503
  unavailable` and the stored tokens are kept.
- **Bounds.** One report reads at most 20 repositories (most recently updated first) of the repositories the user is a
  member of, at most 200 Bitbucket requests in all, and at most 60 seconds. A report cut short by any of these limits is
  stored with `repoCoverage.partial: true` and every figure on the page carries "partial: N/M repos". Pull requests
  are asked for in all four states (`OPEN`, `MERGED`, `DECLINED`, `SUPERSEDED`), as repeated `state` parameters next to
  the `q` filter; that Bitbucket applies both together is not yet checked against the live API (open question of the
  S4 spike). Commits are always a lower bound
  ("at least"): Bitbucket's commit `date` may not be the author date (open question OQ-BB1), so commits are read from
  30 days before the year. There is no contribution calendar, no review or issue count (listed as not counted, never
  0) and nothing is ranked.
- **Errors.** A `401` from Bitbucket ends the job `sign_in_again` (sign out and sign in again: Bitbucket access tokens
  expire after a short time and the lane does not refresh them). A token now naming another account ends it
  `account_changed`. A `429` (with `Retry-After`, or without it: then 60 seconds, open question OQ-BB2) ends it
  `rate_limited` with that wait. Each generation starts the same one-minute per-account cooldown as a refresh (10
  seconds after a provider failure): a new job for the account within it ends `rate_limited` without asking
  Bitbucket. A `Retry-After` longer than that minute is shown to the user but not enforced by the server (known
  limitation). Other failures end it `unavailable`.
- **Never published.** A Bitbucket report is read with the user's own token, which can see private repositories, so
  it is an own-token copy: `publish` answers `409 own_token_report`, and `/u/<slug>`, `/api/u/<slug>` and the cards
  never serve it. The opt-out from the public lookup (`lookup-block`) does not apply (there is no public lookup of
  Bitbucket accounts) and answers `409 no_linked_account` for a Bitbucket-only account.

## Owner health API

`GET /api/owner/health` (owner only, `Cache-Control: no-store`) answers
`{ db: {ok}, migrations: {applied, bundled, current}, worker: {heartbeatAgeSeconds}, queue: {queued, running},
maintenance: {lastRunAt, lastRunAgeSeconds}, flags: {audit, analytics} }`. `heartbeatAgeSeconds` is the age of the
freshest heartbeat of a running sync job (`null` when none runs). `null` therefore means either an idle worker or a
dead one: compare it with `queue.queued` (jobs waiting while nothing runs point to a worker that is not running).
`lastRunAt` is the last finished maintenance run (`null` before the first one or after "Delete everything"). When the
session can be read but the health queries fail, the answer is still `200`, degraded: `db.ok` is `false` and every value read from the
database (`migrations.applied`, `queue.*`, the heartbeat and the maintenance run) is `null`. If the database is fully down, the auth guard cannot read the session and answers `500`. It reports no key id,
path, address, token or account data.

With `ODW_PUBLIC_LOOKUP=on` the answer has one more key, `lookup`: one entry per lookup lane,
`{ provider, instance, quota, breaker, ownBreaker }`. `quota` is the last rate limit the provider reported for the
instance token (GitHub) or the server's address (gitlab.com), `{ remaining, limit, resetAt, observedAt, low }` (`low` is `true` below
`ODW_LOOKUP_QUOTA_ALARM` and `false` again once the reported `resetAt` has passed, when the provider has refilled the budget), or `null` before the first uncached lookup and on lanes that only use a user's own token.
`breaker` (lookups) and `ownBreaker` (refreshes with a user's own token) are `{ state: "open", openUntil }` or
`{ state: "closed", openUntil: null }`. With the public lookup off the key is absent. The server also logs each
breaker transition once: `lookup.breaker_open` (warning, with `reason` `rate_limited`, `unauthorized` or `failures`
and `openUntil`) and `lookup.breaker_closed` (info, with `closedAt`, written at the first request or health read after
the pause), and `lookup.own_breaker_open` / `lookup.own_breaker_closed` for the own-token breaker.

## Backups and maintenance

One daily job, scheduled by `ODW_MAINTENANCE_CRON` (default `30 3 * * *`, the server's timezone), does four things:

1. **Backup**, only when `ODW_BACKUP_DIR` is set: `VACUUM INTO` a consistent copy named `odw-YYYY-MM-DD.db` (the UTC
   date of the run), file mode 0600. A second run on the same date replaces that date's file. Then only the newest
   `ODW_BACKUP_RETENTION_DAYS` dates (default 7) are kept.
2. **Pruning**: finished sync history older than 14 days is deleted. Collected activity data is not
   touched.
3. **Challenge pruning**: expired verification rows (unused WebAuthn challenges) and expired step-up tokens (passkey
   enrollments started but not finished) are deleted.
4. **Size check**: when the database file is larger than `ODW_DB_SIZE_WARN_MB` (default 2048), a `db.size_warning`
   event is logged. `0` turns the check off.

| Variable | Default | Valid values |
|---|---|---|
| `ODW_BACKUP_DIR` | unset: no scheduled backups | A directory writable by the server (created with mode 0700 if missing). The `docker/compose.backup.yaml` overlay sets `/backups` (volume `odw-backups`) |
| `ODW_BACKUP_RETENTION_DAYS` | `7` | Integer from `1` to `365` |
| `ODW_MAINTENANCE_CRON` | `30 3 * * *` | A five-field cron expression |
| `ODW_DB_SIZE_WARN_MB` | `2048` | Non-negative integer; `0` disables |

A backup holds **plaintext activity metadata** and the **encrypted** provider credentials. It does not hold the
master key: back up the `odw-secrets` volume separately, or a restored database cannot decrypt its credentials and
startup fails with `ODW_KEY_MISSING`. Restore, verification and the manual `odw backup now` command are described in
[backup-restore.md](backup-restore.md).

### Litestream overlay only

These variables are read only by the opt-in `docker/compose.litestream.yaml` overlay, never by the ODW server. Put
them in the `.env` file next to the compose files (Docker Compose reads it for variable substitution); they are not
listed in `.env.example`.

- `LITESTREAM_REPLICA_URL`: replica destination, for example `s3://odw-replica.example.com/odw`.
- `LITESTREAM_ACCESS_KEY_ID`: access key id for the replica storage.
- `LITESTREAM_SECRET_ACCESS_KEY`: secret key for the replica storage. Never commit it.

Replicas hold **plaintext** private metadata and keep deleted data until their own retention expires. Encrypt the
target storage. The master key is never replicated. See [backup-restore.md](backup-restore.md), "Litestream".

## Key handling

A fresh instance prints no secrets. The setup wizard asks you to confirm that the key file is backed up before it
completes. Back up the `odw-secrets` volume separately from `odw-data`.

## Key precedence

Matches `apps/server/src/secrets/key-bootstrap.ts` (report §11.3 step 4, "the newest encrypts, all decrypt"):

1. Loaded keys: the key file (`APP_ENCRYPTION_KEY_FILE`), rotation files next to it named `<stem>.<label>.key`
   (`odw.key` -> `odw.<label>.key`, for example `odw.2027.key`), and `APP_ENCRYPTION_KEY`. A missing key file is
   fine; an unreadable, empty or malformed one stops startup.
2. Every keyId referenced by stored ciphertexts must match a loaded key, otherwise startup fails with
   `ODW_KEY_MISSING` and nothing is written. A lost key is never silently replaced.
3. The newest file key (key file or rotation file, by modification time; ties go to the key file) encrypts. The
   environment key encrypts only when there is no file key at all. Every other loaded key, the environment key
   included, decrypts.
4. Only when no key of any kind exists and the database holds no ciphertexts is a new key file generated.

Warnings name key paths and keyIds only, never key material.

## Session cookies

Cookie names depend on the scheme of `ODW_PUBLIC_URL`:

- `https://`: `__Host-odw.<name>` (for example `__Host-odw.session_token`), with `Secure`, `Path=/` and no
  `Domain`, so a sibling subdomain cannot set or overwrite them.
- `http://` (local development): `odw.<name>`, without `Secure`. Browsers refuse `__Host-` cookies over plain http.

All of them are `HttpOnly` and `SameSite=Lax`. Changing the scheme of `ODW_PUBLIC_URL` changes the cookie names, so
existing session cookies are no longer read and users sign in again.

## Client address and login lockout

Sign-in (`/api/auth/sign-in/email` and the passkey `/api/auth/passkey/verify-authentication`) is limited per client
address: after **5 failed credential checks within 15 minutes** the address gets `429 {"error":"too_many_attempts"}`
with a `Retry-After` header until the oldest of those failures is 15 minutes old. There is no escalation. A successful
sign-in clears the count. Only real credential failures count (a wrong password or an unknown or failed passkey).
Every password check behind a signed-in session uses the same counter and lockout: "Export my data", "Delete
everything", and on `/settings/security` changing the password, signing out other sessions, and adding or removing
a passkey. A wrong password there answers `401 {"error":"reauth_failed"}` and counts as a failure; once the address is
locked out, those routes answer the same `429` with `Retry-After` as sign-in.
Malformed requests (400), non-JSON requests (415) and other errors do not count toward the lockout. Note that
clients sharing one address share one lockout: with the default (empty `ODW_TRUSTED_PROXIES`) behind a proxy, five
wrong passwords from anyone lock out everyone, the admin included, for 15 minutes. The state is in memory, normally
covers about 10,000 addresses (locked and in-flight entries are never evicted, so it can briefly exceed that), and
resets when the server restarts. IPv6 clients are grouped by `/64`. Better Auth's own request rate limit (10 sign-in
requests per minute) uses the same client address and counts every request, malformed ones included, so a shared
address can also be blocked for up to one minute.

The client address is the TCP peer address unless the peer matches `ODW_TRUSTED_PROXIES`. In that case the server
reads `X-Forwarded-For` from the right, skips entries that are themselves trusted proxies, and uses the first
untrusted one. A header from an untrusted peer is ignored, and entries left of the client (written by the client)
are never used. The same address is stored as the session IP.

When to set it:

- Directly published port (`docker/compose.yaml`, no proxy): leave it empty. Depending on the Docker setup,
  clients of a published port can all arrive from the Docker network gateway and then share one address (observed
  with Docker on macOS).
- Behind a reverse proxy (`docker/compose.caddy.yaml` presets this to its pinned Caddy address, so nothing to set there): every request arrives from the proxy, so without this setting
  all clients share one lockout. Set it to the proxy's exact container address (pin it with a fixed `ipv4_address`
  in compose; `docker network inspect <network>` shows it). Avoid listing the whole network range: it contains the
  Docker gateway (`x.x.x.1`), and clients of a published port can arrive from the gateway, which would let them choose
  their own address via `X-Forwarded-For`. If you do use a range, remove the odw `ports:` mapping so only the proxy
  can reach odw.
- Do not use `0.0.0.0/0` or `::/0` (a warning is logged): any client could then pick its own address.

## Non-JSON API writes (415)

State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) to `/api/*`, Better Auth routes included, must use
`Content-Type: application/json`. A write that names any other content type is refused with
`415 {"error":"unsupported_media_type"}`, even with an empty body, and so is a body without a JSON content type. A
write with neither a body nor a `Content-Type` header carries no data and is allowed.

## Disconnect API response

`DELETE /api/connections/:id?data=keep|delete` (admin, same-origin) stops the connection's sync jobs, deletes its
stored credentials and either keeps its synced data (`keep`, the connection is disabled) or deletes it (`delete`).
It answers `200` with:

```json
{"revoke": "revoked", "dataDeleted": false, "instanceBaseUrl": "https://gitlab.example.com"}
```

| Field | Values |
|---|---|
| `revoke` | `revoked`: the provider confirmed the revocation. `not_supported`: the provider or method has no revoke endpoint (or no client secret is configured for it), so revoke the grant yourself. `failed`: the request failed or the stored credentials could not be decrypted; the local credentials are deleted anyway. `skipped_instance_changed`: the connection was created against an instance that is no longer configured (neither `ODW_<ID>_BASE_URL` nor an entry of `ODW_<ID>_EXTRA_BASE_URLS`), so no revoke request was sent (the configured host never issued those credentials); revoke the grant on the old instance yourself. `no_credentials`: no credential was stored any more (a refused refresh or `odw credentials purge` deleted it), so there was nothing to revoke with; check the grant at the provider and revoke it there if it is still listed. |
| `dataDeleted` | `true` with `data=delete` |
| `instanceBaseUrl` | The instance the connection was created against, as stored (for github.com connections this is the API host `https://api.github.com`), so the UI can say where to revoke manually |
| `walCheckpoint` | Only present, as `"pending"`, when another database reader kept the WAL checkpoint after the delete from finishing: the deleted rows are gone, but their old pages stay on disk until the next checkpoint (the end of a data export, next delete, daily maintenance or a restart; [privacy.md](privacy.md), "Secure delete") |

## Host allow-list and `/healthz`

Requests whose `Host` header is not in `ODW_ALLOWED_HOSTS` get `400 {"error":"invalid_host"}` (DNS rebinding
defence). `/healthz` is exempt so container health checks against `127.0.0.1` work. It returns only `{status}`,
needs no authentication and exposes nothing else.

## Wrapped and report API (owner-only)

The Wrapped and monthly report routes need no configuration. Like every data route they are **owner-only**: without
a session they answer `401 {"error":"unauthorized"}`, and a signed-in user who is not the owner gets
`403 {"error":"forbidden"}`. Requests and responses are JSON, and `POST` follows the 415 rule above. Every route
reads the database only; none of them calls a provider. What a snapshot stores is described in
[privacy.md](privacy.md), "Wrapped and reports".

| Method and path | Request | Success response |
|---|---|---|
| `POST /api/wrapped` | Report request body (below) | `201 {"id": "<uuid>"}`: a new frozen snapshot |
| `GET /api/wrapped` | — | `200 {"reports": [{"id", "kind": "wrapped", "periodLabel", "periodStart", "periodEnd", "createdAt"}], "availableYears": [number], "defaultYear": number \| null}` |
| `GET /api/wrapped/:id` | — | `200 {"meta": {"id", "kind", "createdAt", "config"}, "view": WrappedViewModel, "stale": {"stale": boolean, "reason": "data_changed" \| "schema_changed" \| null}}`; an unknown id is `404 {"error":"not_found"}` |
| `DELETE /api/wrapped/:id` | No body needed | `204` (no content); `200 {"walCheckpoint": "pending"}` when the snapshot was deleted but another database reader kept the WAL checkpoint from finishing, so its bytes stay on disk until the next checkpoint ([privacy.md](privacy.md), "Secure delete") |
| `GET /api/reports/monthly/:yyyy-mm` | Month in the path, for example `2026-03` | `200 {"view": WrappedViewModel}` with `kind: "monthly"`, computed live and not stored. A malformed month is `400`; a month after the current month is `400 {"error":"future_period"}` |

`availableYears` lists the years the Wrapped picker offers and `defaultYear` the one it preselects (`null` when there
is none). `WrappedViewModel` is defined in `packages/reports/src/wrapped-types.ts` and summarized in the architecture
report, "P5 amendments" (P5-A1 to P5-A3).

### Report request body

`POST /api/wrapped` takes the same keys, with the same meaning, as the `GET /api/dashboard` query. Every key is
optional; an invalid value makes the request a `400` instead of falling back to a default.

| Key | Values | When absent |
|---|---|---|
| `year` | A calendar year as a number, for example `2026` | See below |
| `from`, `to` | Civil dates `YYYY-MM-DD`, both together; `to` is inclusive; at most 3660 days. Not combined with `year` | The period is `year`, or, with neither, the current calendar year in your time zone |
| `scope` | `all_branches`, `default_branch` or `per_repo` | Your stored default scope plus per-repository overrides (the same as `per_repo`) |
| `connections` | An array of connection ids (at most 50; duplicates are ignored). In the `GET /api/dashboard` query the same list is comma-separated | Every connection |
| `basis` | `author` or `committer` (which commit date places activity on days and hours) | `author` |
| `activity` | `all` or `commits` | `all` |

Example (synthetic):

```http
POST /api/wrapped
Content-Type: application/json

{"year": 2026, "scope": "default_branch", "basis": "author"}
```

```json
{"id": "3f2b8c1e-5d4a-4f6b-9c7e-0a1b2c3d4e5f"}
```

### Snapshots and staleness

A snapshot is frozen when it is created: the stored view model never changes. `GET /api/wrapped/:id` returns it as
stored and, alongside, rebuilds the view model from today's data with the stored request (`meta.config`) and
compares digests:

- `stale.reason: "data_changed"`: the data behind the report has changed since it was created (a new sync, a
  confirmed alias, a deleted connection);
- `stale.reason: "schema_changed"`: the snapshot was made by an older view-model schema version;
- `stale.stale: false`, `reason: null`: today's data gives the same report.

The read never rewrites the snapshot. To get current numbers, create a new Wrapped with `POST /api/wrapped`, and
delete the old one if you no longer want it.

## Audit log API (owner-only)

With `ODW_AUDIT=on`, `GET /api/owner/audit` lists the audit log ([privacy.md](privacy.md), "Audit log"), newest
first; with the audit log off it does not exist (`404`). Like every data route it is owner-only (`401` without a
session, `403` for a signed-in user who is not the owner). Query parameters, all optional:

| Parameter | Meaning |
|---|---|
| `limit` | Rows per page, 1-200 (default 50) |
| `action` | One action, for example `auth.login`, `connection.add`, `settings.change` |
| `outcome` | `started`, `ok`, `denied` or `error` |
| `from`, `to` | UTC instants such as `2026-12-01T00:00:00Z`; `from` is inclusive, `to` exclusive |
| `cursor` | The `nextCursor` of the previous page |

The answer is `200 {"events": [...], "nextCursor": string | null}`. Each event has `id`, `ts`,
`actor` (`{"kind": "owner" | "user" | "anonymous" | "system", "id": string | null, "tombstone": string | null}`), `action`,
`target` (`{"kind", "id", "tombstone"}` or `null`), `outcome`, `finishedAt`, `requestId`, `ipHash`,
`userAgentClass` and `detail`. A malformed parameter is `400 {"error": "validation", "fields": [...]}`. The raw
client address (`ODW_AUDIT_RAW_IP=on`) is never returned.

With the audit log on, an audited action whose audit row cannot be written is not carried out: the API answers
`503 {"error": "audit_unavailable"}` with `Retry-After`. A role `web` process whose database is busy keeps
answering `503 {"error": "busy"}`.
