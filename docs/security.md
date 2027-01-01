# Security

This page describes what Open Developer Wrapped (ODW) protects, what it does not protect, and how each control of the
architecture report's security model (§11) is enforced in 1.0. To report a vulnerability, see
[SECURITY.md](../SECURITY.md).

## Threat statement

ODW is a single-user, self-hosted application. Its assets, most valuable first:

1. **Provider tokens.** They give read access to private code. A classic GitHub token or a Bitbucket credential can
   also write or comment. A GitLab credential is accepted only when every scope it carries is read-only (P7-A6).
2. **Private repository metadata**: repository names, pull request titles (stored by default), commit messages (only
   if you opt in) and email addresses.
3. **The admin session.**
4. **Exported share files** (PNG, static HTML page, PDF).

Provider tokens are encrypted at rest (AES-256-GCM) with a master key kept in a separate file on a separate volume.
This protects tokens when **only the database file or only a backup** leaks. It does **not** protect against
compromise of the host or the container: there the key file is readable and every token can be decrypted. Activity
metadata (repository names, dates, counts, titles you chose to store) is **plaintext** in the database, in backups and
in Litestream replicas. Protect the host, the volumes and every backup location accordingly.

Out of scope by design:

- Anyone who can write the data volume owns the instance (a modified database or backup can inject data).
- A malicious operator of the same instance.
- Multi-user isolation: there is exactly one admin, and sign-up is disabled.

## Reading the checklist

Each row below is one control from the architecture report, §11.1 (STRIDE), §11.2 (retention), §11.3 (key
management), §11.4 (sensitive-field toggles), §11.5 (share redaction), §11.6 (deletion and backups) and §11.7
(hardening). **Status** is one of:

- **Done**: the Evidence column names the code or test that enforces it.
- **Deferred (P6-Ann)**: not in 1.0. The amendment with that id, in the architecture report's
  [P6 amendments](RESEARCH_AND_ARCHITECTURE_REPORT.md#p6-amendments-2026-12-06), says why and what applies instead.

Where 1.0 differs from the report's original wording, the row names the amendment (P1-Ann to P6-Ann) that records the
change. Entries P6-A30 to P6-A33 are controls that the P6 survey found unimplemented (P6-A30 has since been implemented); their deferral is proposed and
waits for the owner's confirmation. P6-A31 (filtered mode and per-sync caps) is superseded by the P8 amendments
below.

Rows marked **P7** cover the GitLab provider and GitHub Enterprise Server (GHES) mode added after 1.0. They cite the
[P7 amendments](RESEARCH_AND_ARCHITECTURE_REPORT.md#p7-amendments-2026-12-06), which record the P7 plan and wait for
the owner's confirmation; GitLab evidence names the `packages/provider-gitlab` package as a whole.

Rows marked **P8** cover the hardening pass after P7. They cite the
[P8 hardening amendments](RESEARCH_AND_ARCHITECTURE_REPORT.md#p8-hardening-amendments), which also wait for the
owner's confirmation. Where a P8 row replaces a P7 row (P7-A25, P7-A26) or a deferral (P6-A31), the old amendment
stays in the report unchanged and the P8 section records the supersession.

Rows marked **1.0** with P8-A31 cover several connections of one provider: several instances of GitHub or GitLab on
one server and connection names. P8-A31, and P8-A33 (startup checks for extra instances), are recorded with the P8
amendments and also wait for the owner's confirmation.

## §11.1 Threats (STRIDE)

| Control | Status | Evidence |
|---|---|---|
| S: authentication is always on (no "auth off" mode); Better Auth with password or passkey; sign-up disabled | Done | `apps/server/src/auth.ts` (`disableSignUp`), `apps/server/src/admin.ts`, `apps/web/e2e/02-auth.spec.ts` |
| E: route access is default deny. Every API route is owner-only (`401` without a session, `403` for a session whose role is not `owner`) unless it is in the allow-list in `apps/server/src/http/access.ts`: setup status and setup-token account creation, the Better Auth sign-in, session and sign-out endpoints, and the published public share. The account roles are `owner` (created only by the setup wizard and `odw admin create`) and `user` (the database default); a test walks every registered route as anonymous and as a `user` session | Done (P1.5) | `apps/server/src/http/access.ts`, `apps/server/src/http/access.test.ts`, `apps/server/src/http/api.ts`, `packages/db/migrations/0011_owner_user_roles.sql`, `packages/db/src/role-migration.test.ts` |
| S: the port is published on `127.0.0.1` only; public exposure goes through a TLS reverse proxy | Done (P1-A10) | `docker/compose.yaml`, `scripts/check-image.sh`, [reverse-proxy.md](reverse-proxy.md) |
| S: the `Host` header is checked on every request against `ODW_PUBLIC_URL` / `ODW_ALLOWED_HOSTS` (DNS rebinding); `/healthz` is exempt and returns only `{status}` | Done (P1-A2) | `apps/server/src/http/security.ts` (`hostGuard`), `apps/server/src/app.test.ts` |
| S: OAuth `state` is random, single-use, expires after 10 minutes and is bound to the signed-in admin; PKCE S256 where the provider supports it; exact redirect URI | Done (P4-A9: Bitbucket has no PKCE; P7-A5: GitLab OAuth always uses PKCE S256) | `apps/server/src/connections/service.ts` (`WEB_FLOW_TTL_MS`), `apps/server/src/connections/connections.test.ts`, `packages/provider-github/src/auth.ts`, `packages/provider-bitbucket/src/auth.ts`, `packages/provider-gitlab` |
| T: a ciphertext copied to another row fails to decrypt (AAD binding) | Done | `apps/server/src/secrets/aead.ts`, `apps/server/src/secrets/secrets.test.ts` |
| T: a backup is checked before it replaces the live database (integrity, schema, key ids) | Done (P6-A17) | `apps/server/src/cli/lifecycle.ts`, `packages/db/src/backup.ts`, `packages/db/src/lifecycle.test.ts`, `scripts/restore-drill.sh` |
| T: every provider response is validated with zod before use | Done | `packages/provider-github/src/schemas.ts`, `packages/provider-bitbucket/src/schemas.ts`, `packages/provider-gitlab/src/schemas.ts` |
| T: the HTTP client pins hosts, follows no redirects by itself and checks base URLs (no private, loopback or metadata addresses unless allowed) | Done | `packages/provider-sdk/src/http/guard.ts`, `packages/provider-sdk/src/http/guard.test.ts`, `packages/provider-sdk/src/http/fetch-client.ts`, `packages/provider-sdk/src/http/base-url.ts`, `packages/provider-sdk/src/http/base-url.test.ts` |
| T (P7): self-managed base URLs (`ODW_GITHUB_BASE_URL` for GHES, `ODW_GITLAB_BASE_URL`) are the instance root, `https://` only, with no user name, password, query or fragment; startup refuses anything else | P7 (P7-A1, P7-A3) | `apps/server/src/config.ts`, `apps/server/src/providers.ts` |
| T (P8): a base URL that the provider itself rejects (for example `ODW_GITLAB_BASE_URL` ending in `/api/v4`) stops startup before the database is opened and before the server listens; the message names the variable and replaces its value with `<value>`. A GHES URL ending in `/api/v3` is accepted and reduced to the instance root | P8 (P8 amendments, P7-CFG-1) | `apps/server/src/providers.ts` (`ProviderConfigError`, `buildProvider`), `apps/server/src/providers.test.ts`, `apps/server/src/bootstrap.ts`, `apps/server/src/bootstrap.test.ts`, `apps/server/src/main.ts` |
| T (P8): the self-managed host is resolved and every address it resolves to is classified by the provider SDK's `classifyAddress`; the worst address decides. **Always refused:** loopback, unspecified, link-local and metadata (`169.254.0.0/16`, `fd00:ec2::254`), multicast, reserved, `192.0.0.0/24`, `192.88.99.0/24`, `100::/64`, Teredo `2001::/32` and ORCHID (`2001:10::/28`, `2001:20::/28`). **Private, allowed only with `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1`:** RFC 1918, CGNAT `100.64.0.0/10`, benchmarking `198.18.0.0/15` and `2001:2::/48`, unique local `fc00::/7`, site-local `fec0::/10`, and the local-use NAT64 prefix `64:ff9b:1::/48`. **Judged by the IPv4 address they carry:** IPv4-mapped, IPv4-compatible and SIIT forms, well-known NAT64 `64:ff9b::/96`, 6to4 `2002::/16` and ISATAP interface ids. A local-use NAT64 address is decoded under every RFC 6052 layout that fits its /48 (/48, /56, /64, /96) and takes the worst result, never better than private. **Public:** the IPv4 TEST-NETs (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) and the IPv6 documentation prefix `2001:db8::/32`, which are not routable on the Internet. A network-specific NAT64 prefix chosen by an operator cannot be recognised and is judged as the IPv6 address it is | P8 (P8 amendments; supersedes P7-A25) | `packages/provider-sdk/src/http/base-url.ts` (`classifyAddress`, `validateBaseUrl`), `packages/provider-sdk/src/http/base-url.test.ts`, `apps/server/src/connections/deps-factory.ts`, `apps/server/src/bootstrap.test.ts` (`192.0.0.8` wiring test), `apps/server/src/config.ts` |
| T (P8): a successful host check is reused for at most 60 seconds per base URL; after that the host is resolved and checked again before the next request, and a host that now resolves to a refused address is refused. A failed check is never cached | P8 (P8 amendments, P7-SEC-3; supersedes P7-A26) | `apps/server/src/connections/deps-factory.ts` (`BASE_URL_REVALIDATE_TTL_MS`), `apps/server/src/connections/deps-factory.test.ts` |
| T (P8, accepted risk): the check resolves the host separately from the connection that later sends the request, so a DNS answer that changes between the two (DNS rebinding within the 60-second window included) is not caught | Accepted (P8 amendments) | `apps/server/src/connections/deps-factory.ts` |
| S/I (P7): a connection whose stored instance root differs from the configured `ODW_<ID>_BASE_URL` gets no adapter and no auth strategy: it is set to needs_reauth, its refresh token, the client secret and a revoke request are never sent to the new host, and disconnect deletes its credentials without a revoke | P7 (P7-A27) | `apps/server/src/providers.ts` (`pinConfiguredInstance`), `apps/server/src/providers.test.ts`, `apps/server/src/connections/gitlab-oauth.test.ts` |
| S/I (P8): disconnecting such a connection reads no credential, builds no auth strategy and sends no revoke; it answers `revoke: "skipped_instance_changed"` with the stored `instanceBaseUrl`, so the web app can tell the admin to revoke the token on the old instance by hand | P8 (P8 amendments, P7-SEC-1, P7-R2-SEC-2) | `apps/server/src/providers.ts` (`connectionInstanceChanged`), `apps/server/src/connections/service.ts`, `apps/server/src/connections/service.test.ts`, [env-reference.md](env-reference.md#disconnect-api-response) |
| T/I (1.0): several instances of one provider (`ODW_GITHUB_EXTRA_BASE_URLS`, `ODW_GITLAB_EXTRA_BASE_URLS`, at most 16) follow the base URL rules and host checks above. A connect request picks an instance with `instanceBaseUrl`, which must match a configured instance root exactly; anything else answers `400 unknown_instance` before any provider request, so the admin can never make the server contact an unlisted host. Each connection is built by the factory of the instance it was created against, so its token, refresh and revoke requests go only to that host; a connection of an instance no longer configured gets no adapter (non-refreshable `AuthExpired`) and disconnect skips its revoke. Extra instances offer no OAuth, so the OAuth client secret is only ever sent to the primary instance. Rate budgets are kept per instance. Every instance factory, extra ones included, passes the provider registry checks at startup (`validateProviderFactory`: plain https `authOrigin`, persisted GraphQL documents present and read-only, no duplicate rate bucket); a failure stops the server | 1.0 (P8-A31, P8-A33) | `apps/server/src/providers.ts` (`buildInstances`, `routeInstances`, `connectionInstanceChanged`), `packages/provider-sdk/src/registry.ts` (`validateProviderFactory`), `apps/server/src/connections/instances.ts` (`findInstance`, `factoryForInstance`), `apps/server/src/connections/service.ts`, `apps/server/src/connections/connections.test.ts`, `apps/server/src/providers.test.ts`, `apps/server/src/connections/deps-factory.test.ts` |
| T/I (1.0): a connection name (`PATCH /api/connections/:id`, admin-only with the usual origin and CSRF checks) is trimmed, 1 to 64 characters, without control characters or line separators, and rendered as text. It is never logged (the `connection.renamed` event carries the connection id and whether a name is set) and never sent to a provider | 1.0 (P8-A31) | `apps/server/src/connections/service.ts` (`labelSchema`, `rename`), `apps/server/src/http/routes/connections.ts`, `apps/server/src/connections/connections.test.ts` |
| T (P7): OAuth authorize and token endpoints are pinned to the same origin as the API (`authOrigin`), so a credential is never sent to another host | P7 (P7-A2) | `apps/server/src/providers.ts`, `packages/provider-github/src/auth.ts`, `packages/provider-gitlab` |
| T: response size caps on provider responses | Done (P6-A30 follow-up) | Requests have a timeout, and the body is read as a stream: once more than `maxResponseBytes` (default 32 MiB, counted after decompression) arrive, or `Content-Length` declares more, the response is cancelled and the request fails with a non-retryable `InvalidResponse` (`packages/provider-sdk/src/http/fetch-client.ts`, `packages/provider-sdk/src/http/fetch-client.test.ts`) |
| T: provider strings are never rendered as HTML | Done | The web app renders text through React only (no `dangerouslySetInnerHTML` in `apps/web/src`); the CSP allows scripts from the instance only (`apps/server/src/http/security.ts`) |
| R: route allow-list: each provider manifest lists every allowed `{category, method, pathPattern, query}`; anything else is refused before it leaves the server | Done | `packages/provider-sdk/src/http/guard.ts`, `packages/provider-sdk/src/http/guard.test.ts`, `packages/provider-github/src/manifest.ts`, `packages/provider-bitbucket/src/manifest.ts`, `packages/provider-gitlab` |
| R: route categories: sync uses only `read` and `graphql_read`; the connections module uses `token` and `revoke` | Done | `packages/provider-sdk/src/http/guard.ts`, `packages/provider-sdk/src/contract.ts`, `apps/server/src/connections/service.ts` |
| R: outbound audit log: an info-level `provider.request` event with method, host, route pattern, category, status and duration; never tokens, query values or path values | Done (P6-A20) | Optional `audit` hook of the provider-sdk HTTP client (`packages/provider-sdk/src/http/guard.ts`), wired by the server (`apps/server/src/bootstrap.ts`, `apps/server/src/connections/deps-factory.ts`) |
| R (P8): the audit log has one `provider.request` event per transport attempt, so a request retried after a network error or a 502/503/504 shows every attempt with its number (`attempt`), status and duration; each followed redirect is its own request | P8 (P8 amendments) | `TransportObserver` in `packages/provider-sdk/src/infra.ts`, `packages/provider-sdk/src/http/fetch-client.ts`, `packages/provider-sdk/src/http/guard.ts`, `packages/provider-sdk/src/http/audit.test.ts`; the server passes the field through (`apps/server/src/bootstrap.ts`) |
| R: revocation on disconnect where the provider documents it; otherwise the UI links to manual revocation; the local credential is deleted even if revocation fails | Done (OQ-SEC1: Bitbucket has no revoke endpoint) | `apps/server/src/connections/service.ts`, `apps/server/src/connections/connections.test.ts`, `apps/web/src/connections/DisconnectDialog.tsx` |
| I: tokens never reach logs, errors or API responses (typed serializers; pino `redact` as a backstop) | Done | `apps/server/src/logger.ts`, `apps/server/src/logger.test.ts`, `apps/server/src/connections/leak.test.ts` |
| I (P7): GitLab tokens and refresh tokens are stored like every credential (AES-256-GCM, §11.3), never logged and never sent to the web app; the OAuth client secret lives only in the environment | P7 (P7-A5) | `apps/server/src/secrets/aead.ts`, `apps/server/src/connections/leak.test.ts`, `packages/provider-gitlab` |
| E (P7): GitLab scope allow-list: a credential is accepted only if every scope is in `read_api`, `read_user`, `read_repository`, `read_registry`, `openid`, `profile`, `email`; anything else (`api`, `write_*`, `sudo`, `admin_mode`) is refused with `forbidden_scope_present` and nothing is stored | P7 (P7-A6) | `packages/provider-gitlab` |
| I: no telemetry | Done | `apps/server/src/auth.ts` (Better Auth telemetry forced off), `scripts/check-no-fetch.mjs` |
| I: share output never leaks a private repository name, email, commit message or PR title (`ShareViewModel` built by allow-list) | Done (P6-A3) | `packages/reports/src/share/types.ts`, `apps/server/src/read-model/share.ts`, `apps/server/src/read-e2e/share-allow-list.test.ts` |
| I: a database-only or backup-only leak does not expose tokens: the key lives in a separate file on a separate volume | Done | `docker/compose.yaml` (`odw-secrets` volume), `apps/server/src/secrets/key-bootstrap.ts`, `apps/server/src/secrets/secrets.test.ts` |
| I: plaintext metadata in the database, backups and replicas is documented | Done | [privacy.md](privacy.md), [backup-restore.md](backup-restore.md) |
| I: no source code is fetched: no contents, blob, tree, archive or diff routes; GraphQL accepts only registered persisted queries, and a test asserts that none selects file contents | Done | `packages/provider-github/src/manifest.ts`, `packages/provider-github/src/graphql.ts`, `packages/provider-github/src/manifest.test.ts`, `packages/provider-bitbucket/src/manifest.ts`, `packages/provider-gitlab` (no repository file, raw blob, archive, compare or diff route). Bitbucket's `src/HEAD/` route lists file paths and sizes only and cannot name a file (`packages/provider-bitbucket/src/adapter.test.ts`) |
| I: the sign-in page offers "Sign in with a passkey" only when a passkey is enrolled. `GET /api/setup/status` (no session needed) returns `passkeyAvailable`, one bit saying whether any passkey exists; it names no user, credential or count. Accepted disclosure: it tells an anonymous visitor whether passkey sign-in is worth trying, which the button's presence would show anyway | Done (ACC-A5) | `apps/server/src/http/api.ts` (`/setup/status`), `packages/db/src/auth-records.ts` (`anyPasskeyEnrolled`), `apps/server/src/http/routes/account-security.test.ts`, `apps/web/src/screens/LoginScreen.tsx`, `apps/web/e2e/24-account-security.spec.ts` |
| I (public pages): slug enumeration. A slug is 22 characters of URL-safe base64 from 16 random bytes (128 bits) and is never reused after a revoke. A slug that never existed, a revoked page and a page whose Wrapped is stale or deleted all answer the same `404 {error:"not_found"}` on `/api/public/:slug` and `/embed/:slug/*`, and `/p/:slug` gets the same page with generic meta, so a probe learns nothing. Slugs are masked in logs (`/p/:slug`) | Done (§11.7 public pages) | `packages/db/src/publications.ts`, `apps/server/src/http/routes/public.ts`, `apps/server/src/http/routes/embed.ts`, `apps/server/src/http/spa.ts`, `apps/server/src/logger.ts`, `apps/server/src/read-e2e/public-allow-list.test.ts`, `apps/web/e2e/27-public-page.spec.ts` |
| I (public pages): a page shows only the share allow-list projection for the stored options (the same projection as the card), never the Wrapped; the JSON, SVG, PNG and link-preview meta are checked against private names, owners, emails and the full report | Done | `apps/server/src/read-model/public.ts`, `apps/server/src/read-e2e/public-allow-list.test.ts`, `apps/server/src/http/routes/public.test.ts` |
| D (public pages): scraping and render DoS. Unauthenticated public surfaces are rate limited per client address (`/api/public/*` and `/p/:slug` 60 per minute, `/embed/*` 120 per minute; `429` with `Retry-After`); the limiter's client table is bounded. PNG rendering goes through a gate of 2 concurrent renders and 16 waiting (`503` beyond it), and rendered bytes are cached by ETag | Done (accepted limit below) | `apps/server/src/http/public-rate-limit.ts`, `apps/server/src/http/public-rate-limit.test.ts`, `apps/server/src/http/routes/embed.ts` |
| D (public pages, accepted risk): the PNG renderer is synchronous, so a render blocks the event loop while it runs; the gate limits how many requests wait, not how long one render holds the process. Moving rendering to a worker thread is follow-up work | Accepted | `apps/server/src/http/public-rate-limit.ts` (`RenderGate`) |
| I/T (public pages): stale caches. Card images are `Cache-Control: public, max-age=300` with no `stale-while-revalidate`, so a revoked or updated card leaves shared caches within 5 minutes; the JSON and every error are `no-store`. The revoke dialog says so | Done | `apps/server/src/http/routes/embed.ts` (`EMBED_CACHE_CONTROL`), `apps/server/src/http/routes/public.ts`, `apps/web/src/public/PublishControl.tsx` |
| T/E (public pages): XSS through link-preview meta or embed snippets. The `<title>`, `og:*` and `twitter:*` values are HTML-escaped plain text built from the projection; the page renders text through React only; snippet URLs are http(s) only and attribute-escaped; `/embed/*` answers with `default-src 'none'` and `nosniff`, and SVG cards contain no script | Done | `apps/server/src/http/spa.ts` (`escapeHtml`), `apps/server/src/http/spa.test.ts`, `apps/web/src/public/snippets.ts`, `apps/web/src/public/snippets.test.ts`, `apps/server/src/http/security.ts` |
| D: provider lists are read in streamed pages | Done | `packages/provider-sdk/src/pagination.ts` |
| D: per-sync caps with a UI warning; large-repository filtered mode (§12.4) | Done (P8 amendments; supersedes P6-A31 and P5-A25 for Bitbucket) | Bitbucket commit walks stop after 300 pages per repository per run (`ODW_COMMIT_WALK_MAX_PAGES`), and a capped run is marked incomplete; an eligible repository with more than 20,000 stored commits in the last 365 days (`ODW_FILTERED_MODE_THRESHOLD`) is walked filtered by author. `packages/sync` (commit handlers `src/handlers/commits.ts` and `src/handlers/commits-filtered.ts`, checkpoint `authorFilterHash` in `src/store.ts`, `src/handlers/commits-cost-cap.test.ts`), `apps/server/src/config.ts`, `apps/server/src/bootstrap.ts` (`commitWalk`), [api-limitations.md](api-limitations.md#commit-walk-cost-cap) |
| D: database size alert (`db.size_warning` when the file exceeds `ODW_DB_SIZE_WARN_MB`) | Done (P6-A16) | `apps/server/src/config.ts`, daily maintenance job (`apps/server/src/jobs/maintenance.ts`) |
| D: CPU-heavy analytics in `worker_threads` | Deferred (P6-A21) | Analytics run at read time for a single admin; no measured need |
| D: rate governor with backoff and at most 4 concurrent requests per bucket | Done | `packages/provider-sdk/src/governor.ts`, `packages/provider-sdk/src/governor.test.ts`, `packages/provider-github/src/manifest.ts`, `packages/provider-bitbucket/src/manifest.ts` |
| E: strict Content Security Policy | Done (P5-A8: `style-src 'self'`) | `apps/server/src/http/security.ts`, `apps/server/src/http/security.test.ts`, `apps/server/src/app.test.ts` |
| E: the API never returns tokens | Done | `apps/server/src/connections/leak.test.ts` |
| E: re-authentication (password re-entry) for "Export my data" and "Delete everything"; failures count toward the login lockout | Done (P6-A13) | `apps/server/src/http/reauth.ts`, `apps/server/src/http/reauth.test.ts`, `apps/server/src/http/routes/account.ts`, `apps/server/src/http/routes/account.test.ts` |
| E: no session-only password oracle and no session-only credential enrollment: `/api/auth/*` is an allow-list enforced in the HTTP layer before Better Auth runs. Only `GET /get-session`, `POST /sign-in/email`, `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication` and `POST /sign-out` are served; the path must equal the parsed URL pathname exactly, so case, trailing-slash, `//`, `;` and percent-encoded spellings answer 404 like the API catch-all, and dot-segment spellings resolve to the same path and stay throttled. Every other Better Auth endpoint answers 404 `not_found`, including the password checks (`/change-password`, `/verify-password`, `/delete-user`) and passkey registration and management. Account changes go through the app's own `/api/account/*` routes instead (next row), which call Better Auth server-side only after a password check, so a stolen session cannot add a credential that survives session revocation. `DISABLED_AUTH_PATHS` keeps the password and passkey-registration endpoints off in Better Auth's router as defense in depth | Done (P6-A13, P8, ACC-A1) | `apps/server/src/auth.ts` (`AUTH_ALLOWED_ROUTES`, `DISABLED_AUTH_PATHS`), `apps/server/src/http/api.ts`, `apps/server/src/http/auth-allow-list.test.ts`, `apps/server/src/http/reauth.test.ts` |
| E: password-confirmed account security on `/settings/security`: change password (12 to 128 characters; signs out every other session), sign out other sessions, add, list and remove passkeys. Every change carries the current password in its POST body and checks it through the sign-in throttle: same counters, same lockout, same `429 too_many_attempts` with `Retry-After` (a wrong password answers `401 reauth_failed`). Adding a passkey is two requests: the password check returns a single-use step-up token (32 random bytes, stored in the database table `step_up_token` as a SHA-256 hash only, five-minute lifetime, bound to the session id and to passkey enrollment; a token presented by another session, reused or expired is refused with `403 step_up_required` and burned; redemption is a single `DELETE … RETURNING`, so two requests cannot both redeem it). A pending enrollment survives a server restart. Deleting a session deletes its tokens, and the daily maintenance job deletes expired ones. The stored challenge value cannot complete an enrollment without the unhashed token, which only the browser holds. The signed registration challenge stays on the server inside that record, so the browser cannot substitute another one; a challenge minted for authentication is refused. Session age authorizes nothing (Better Auth `freshAge` is 0): a just-created session still needs the password. A password change or "sign out other sessions" also drops every outstanding step-up token. When Better Auth verifies the registration, the server-held challenge cookie replaces any the browser sent: client cookies whose name mentions `better-auth-passkey` are dropped and the server's pair is placed first. All routes require a session, sit behind the `Origin` check and the JSON content-type rule, and log outcomes only, never a password, token or session id | Done (ACC-A1 to ACC-A8) | `apps/server/src/http/routes/account-security.ts`, `apps/server/src/http/step-up.ts`, `packages/db/src/auth-records.ts`, `packages/db/migrations/0007_acc_step_up_token.sql`, `apps/server/src/auth.ts` (`OdwAccountApi`, `withChallengeCookie`), `apps/server/src/http/routes/account-security.test.ts`, `apps/server/src/http/step-up.test.ts`, `packages/db/src/step-up-token.test.ts`, `apps/server/src/auth-challenge-cookie.test.ts`, `apps/web/src/screens/SecuritySettingsScreen.tsx`, `apps/web/e2e/24-account-security.spec.ts` |
| E: re-authentication for "rotate keys" | Done (P6-A13: no HTTP route exists) | Key rotation is file-based on the host (`apps/server/src/secrets/key-bootstrap.ts`); nothing in the web app or API can rotate keys |
| E: supply chain: pinned lockfile, `pnpm audit` in CI, no runtime plugin loading, no Octokit | Done (P1-A12: audit blocks on high and critical) | `pnpm-lock.yaml`, `.github/workflows/ci.yml` (`pnpm audit --prod --audit-level high`); no Octokit dependency in any `package.json` |
| E: production licence allow-list and generated notices | Done (P6-A22, P6-A23) | `scripts/check-licenses.mjs`, `scripts/generate-notices.mjs`, `THIRD_PARTY_NOTICES` |
| E: minimal image, non-root `USER node`, read-only root filesystem, all capabilities dropped, `no-new-privileges` | Done | `docker/Dockerfile`, `docker/compose.yaml`, `scripts/check-image.sh`, `scripts/check-prod-tree.mjs`, [ADR 0001](adr/0001-container-hardening-and-toolchain-pins.md) |

## §11.2 Retention

| Control | Status | Evidence |
|---|---|---|
| Raw API responses are never stored | Done | `packages/db/src/schema.ts` (no raw cache table), `packages/sync/src/store.ts` |
| Bitbucket diffstat file paths are reduced to sums inside the adapter | Done | `packages/provider-bitbucket/src/adapter.ts`, `apps/server/src/sync-e2e/bitbucket-diffstat.test.ts` |
| Bitbucket file paths from the language listing are reduced to bytes per language inside the adapter | Done | `packages/provider-bitbucket/src/adapter.ts`, `packages/provider-bitbucket/src/adapter.test.ts` |
| Finished sync history older than 14 days is pruned | Done (P6-A16) | Daily maintenance job (`apps/server/src/jobs/maintenance.ts`), schedule `ODW_MAINTENANCE_CRON` (`apps/server/src/config.ts`) |
| Expired WebAuthn challenge rows (`verification` table) and expired step-up tokens (`step_up_token` table) are pruned | Done (ACC-A6, ACC-A8) | Daily maintenance job (`apps/server/src/jobs/maintenance.ts`, `pruneExpiredVerifications` and `pruneExpiredStepUpTokens` in `packages/db/src/auth-records.ts`), `apps/server/src/jobs/maintenance.test.ts` |
| Container logs rotate (`json-file`, 10 MB × 5 files) | Done (P6-A16) | `docker/compose.yaml` |
| Public lookup reports (`ODW_PUBLIC_LOOKUP`) expire after 24 h (current year) or 30 days (past year), login mappings of users after 6 h and of unknown accounts and organizations after 1 h, daily counters after their day; expired rows are pruned every 10 minutes and every table is capped | Done (P1) | `packages/db/src/lookup.ts`, `apps/server/src/lookup/service.ts`, `packages/db/src/lookup.test.ts`, `apps/server/src/lookup/service.test.ts` |

## §11.3 Encryption at rest and key management

| Control | Status | Evidence |
|---|---|---|
| Cipher: AES-256-GCM, 12-byte random IV, 16-byte tag | Done | `apps/server/src/secrets/aead.ts`, `apps/server/src/secrets/secrets.test.ts` |
| Key derivation: HKDF-SHA256, constant salt `odw/v1`, info `odw/provider-token/v1` | Done | `apps/server/src/secrets/master-key.ts` |
| AAD: `connection_id ‖ provider ‖ field ‖ keyId` | Done | `apps/server/src/secrets/aead.ts`, `apps/server/src/secrets/secrets.test.ts` |
| Format `v1.<keyId>.<iv>.<ct>.<tag>` (base64url) | Done | `apps/server/src/secrets/aead.ts` |
| keyId is a fingerprint of the key material (HKDF info `odw/key-id/v1`), computed for every loaded key | Done | `apps/server/src/secrets/master-key.ts`, `apps/server/src/secrets/key-bootstrap.ts` |
| The key file defaults to `/secrets/odw.key` on a separate volume, never under `/data` | Done | `apps/server/src/config.ts`, `docker/compose.yaml`, `docker/Dockerfile` |
| Boot order: every stored keyId must match a loaded key before any key is generated; otherwise exit with `ODW_KEY_MISSING` and write nothing | Done | `apps/server/src/secrets/key-bootstrap.ts`, `apps/server/src/bootstrap.test.ts`, `apps/server/src/secrets/secrets.test.ts` |
| `odw credentials purge` deletes every stored credential and marks connections `needs_reauth` | Done | `apps/server/src/cli/run.ts`, `apps/server/src/cli/cli.test.ts` |
| A key is generated only when no key and no ciphertext exist (mode 0600, path logged, never the key); setup asks you to confirm the key backup | Done | `apps/server/src/secrets/key-bootstrap.ts`, `apps/web/src/screens/SetupScreen.tsx`, `apps/web/e2e/01-setup.spec.ts` |
| `APP_ENCRYPTION_KEY` environment fallback; `odw keygen` prints a key | Done | `apps/server/src/secrets/key-bootstrap.ts`, `apps/server/src/secrets/master-key.ts`, `apps/server/src/cli/run.ts` |
| Rotation files: the newest encrypts, all decrypt | Done (P1-A9: files are `odw.<label>.key`, newest by modification time) | `apps/server/src/secrets/key-bootstrap.ts`, `apps/server/src/secrets/secrets.test.ts` |
| Restoring a database needs the matching key file; restore refuses a backup whose key ids are not loaded | Done (P6-A17) | `apps/server/src/cli/lifecycle.ts`, `packages/db/src/backup.ts`, `scripts/restore-drill.sh`, [backup-restore.md](backup-restore.md) |
| OAuth sign-in tokens (access and refresh) are sealed as `odw$v1$<keyId>$<nonce>$<ct>` with AES-256-GCM under the newest key, AAD = a fixed OAuth-sign-in context ‖ column (access or refresh token) ‖ keyId; ID tokens are not stored. A value that cannot be opened (unknown key, tampered, wrong column) is an error that stops the read, never returned | Done | `apps/server/src/secrets/oauth-token.ts`, `apps/server/src/connections/oauth-sign-in.test.ts` |
| Expiring GitLab and Bitbucket sign-in access tokens are refreshed server-side before an own-token read (60 seconds before expiry; a Bitbucket job's full time budget before it). One refresh per account at a time: callers in a process share one exchange and a lock row (`maintenance_lock`, `oauth_token_refresh:<account row>`) serializes the web and worker processes; under the lock the row is read again, so a refresh token is never spent twice. The request is built with Better Auth's `refreshAccessTokenRequest` (GitLab: client in the form body; Bitbucket: HTTP Basic) and sent through the provider HTTP client (no retries, bounded response), never the global `fetch`. The new pair is sealed and stored only while the row still holds the refresh token that was spent (compared opened, so a key rotation's re-seal is not a conflict, a new sign-in is). Only `invalid_grant` (or an expired refresh token) deletes the stored tokens and answers `sign_in_again`; a network error, `5xx`, `429` or `invalid_client` answers `unavailable` and keeps them. A refreshed token reporting a scope beyond the sign-in's is refused and never stored. Logs carry the provider and outcome only, never a token, the client secret or the endpoint's body | Done | `apps/server/src/connections/login-tokens.ts` (`createLoginTokenSource`), `apps/server/src/connections/login-token-refresh.test.ts`, `apps/server/src/connections/claims-gitlab.test.ts`, `apps/server/src/connections/claims-bitbucket.test.ts` |
| The nightly maintenance run re-encrypts OAuth sign-in tokens that use an older key (the row's `updated_at` is not changed). That run is the only re-seal trigger: a token read, adding a key file or a restart re-seals nothing (only a new sign-in of the same account writes fresh tokens, sealed under the newest key), so after adding a key keep the older one until a maintenance run has finished (`GET /api/owner/health`, `maintenance.lastRunAt`) | Done | `apps/server/src/connections/login-tokens.ts`, `apps/server/src/connections/token-upkeep.test.ts` |
| A `secrets.rotate` job re-encrypts every row with the newest key and reports when an old key can be removed | Deferred (P6-A32) | Manual rotation: a credential moves to the newest key when it is written again; keep old rotation files until then |

## §11.4 Sensitive-field toggles

| Control | Status | Evidence |
|---|---|---|
| Commit message defaults to `not_collected`: the text is dropped after parsing length, conventional type and co-authors | Done | `packages/sync/src/commit-detail.ts`, `packages/sync/src/message.ts`, `packages/sync/src/message.test.ts`, `packages/sync/src/commit-detail.test.ts` |
| PR title defaults to `store` (local lists only, never shared) | Done | `packages/sync/src/handlers/prs.ts`, `packages/sync/src/store.ts` |
| Commit author email is always stored for attribution and never exported to shares | Done | `packages/reports/src/share/types.ts`, `apps/server/src/read-e2e/share-allow-list.test.ts` |
| Repository description defaults to `store` | Done | `packages/sync/src/handlers/discover.ts` |
| Changing a toggle; a `store` → `not_collected` downgrade clears stored text and runs the secure-delete steps | Deferred (P6-A33) | No UI, API or CLI changes the settings in 1.0, so the defaults above always apply |

## §11.5 Share redaction

Details and the full redaction table: [sharing.md](sharing.md).

| Control | Status | Evidence |
|---|---|---|
| `ShareViewModel` has no free string field; text comes from templates; names appear only when you reveal them | Done (P6-A3) | `packages/reports/src/share/types.ts`, `apps/server/src/read-e2e/share-allow-list.test.ts` |
| Private repositories appear as "Private repo #n", numbered by rank; "private" means not provably public | Done (P6-A4) | `apps/server/src/read-model/share.ts`, `apps/server/src/read-e2e/share-allow-list.test.ts` |
| Emails, commit messages and PR titles are never included (no toggle) | Done | `packages/reports/src/share/types.ts` |
| The heatmap and hour-of-day panel are hidden when any private repository contributed | Done (P6-A5) | `apps/server/src/read-model/share.ts` |
| No avatar image; an initials monogram in every mode | Done (P6-A6) | `packages/reports/src/share/types.ts`, `apps/web/src/share/card-layout.ts` |
| A stale Wrapped cannot be shared (`409 {"error":"snapshot_stale"}`) | Done (P6-A2) | `apps/server/src/http/routes/share.ts` |
| PNG rendered in the browser; static HTML page with its own CSP and no scripts; no public links; no third-party services | Done (P6-A9, P6-A10) | `apps/web/src/share/` |

## §11.6 Deletion and backups

| Control | Status | Evidence |
|---|---|---|
| Disconnect: revoke where available, delete every stored credential of the connection, ask whether to keep or delete the data | Done | `apps/server/src/connections/service.ts`, `apps/server/src/connections/connections.test.ts`, `apps/web/src/connections/DisconnectDialog.tsx`, `apps/web/e2e/04-connections.spec.ts` |
| Delete a connection's data: cascade delete of everything the connection owns and rebuild of shared rows; snapshots built from it read as stale | Done (P5-A16: staleness is computed when a snapshot is read) | `packages/db/src/connections.ts`, `apps/server/src/sync-e2e/mirror-delete-isolation.test.ts`, `packages/db/src/p5.test.ts` |
| Delete everything: every row cleared, WAL checkpointed, `VACUUM`; refused while an export is streaming; a blocked final checkpoint is reported as `wipe_incomplete`, never as success; the key file is kept; first-run setup returns with a new setup token; the user is reminded to delete backups | Done (P6-A14: rows are cleared, tables are not dropped) | `packages/db/src/wipe.ts`, `apps/server/src/http/routes/account.ts`, `apps/server/src/http/routes/account.test.ts`, `packages/db/src/lifecycle.test.ts` |
| Export my data: JSON of domain rows, no secrets, behind re-authentication | Done (P6-A15) | `packages/db/src/export.ts`, `apps/server/src/http/routes/account.ts`, `apps/server/src/http/routes/account.test.ts` |
| `PRAGMA secure_delete=ON` at connection open; `wal_checkpoint(TRUNCATE)` after disconnect and deletes, retried while busy and reported as `walCheckpoint: "pending"` when a reader blocks it (finished when a data export closes, by the next delete, daily maintenance or a restart; request paths retry on a timer, not blocking the event loop) | Done | `packages/db/src/database.ts`, `packages/db/src/db.test.ts`, `packages/db/src/wal-checkpoint.ts`, `packages/db/src/wal-checkpoint.test.ts`, `packages/db/src/connections.ts`, `packages/db/src/report-snapshots.ts`, `packages/db/src/p2.test.ts`, `apps/server/src/jobs/maintenance.ts`, `apps/server/src/bootstrap.ts` |
| Scheduled local `VACUUM INTO` backups with 7-day rotation (opt-in through `ODW_BACKUP_DIR`) | Done (P6-A16, P6-A18) | `packages/db/src/backup.ts`, daily maintenance job (`apps/server/src/jobs/maintenance.ts`), `docker/compose.backup.yaml` |
| Litestream is opt-in only, with the plaintext-replica warning | Done (P6-A19) | `docker/compose.litestream.yaml`, [backup-restore.md](backup-restore.md) |
| Litestream's own replica encryption (OQ-SEC3) | Deferred (P6-A19) | Documented warning instead: encrypt the target storage |
| The key file is backed up separately; it is never replicated | Done | [backup-restore.md](backup-restore.md), `docker/compose.yaml` (`odw-secrets` volume) |

## §11.7 Hardening defaults

| Control | Status | Evidence |
|---|---|---|
| Auth: always on, single user; `disableSignUp: true` | Done | `apps/server/src/auth.ts`, `apps/server/src/admin.ts` |
| First admin: `odw admin create` through `docker compose exec`; fallback setup token at `/data/setup-token`, mode 0600, single-use, expires after 30 minutes, never logged | Done | `apps/server/src/cli/run.ts`, `apps/server/src/setup-token.ts`, `apps/web/e2e/01-setup.spec.ts` |
| Session cookie: `__Host-` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, 7-day sliding expiry, new session on sign-in | Done (P1-A3: `__Host-` and `Secure` only when `ODW_PUBLIC_URL` is https) | `apps/server/src/auth.ts`, `apps/server/src/app.test.ts` |
| CSRF: `SameSite=Lax`, exact `Origin` check on every non-GET request, JSON content type required on API writes | Done (P1-A4: the 415 rule) | `apps/server/src/http/security.ts` (`csrfGuard`), `apps/server/src/http/body.ts`, `apps/server/src/app.test.ts`, `apps/web/e2e/03-csrf.spec.ts` |
| OAuth start (a state-minting GET): accepted only as a same-origin navigation (`Sec-Fetch-Site` `same-origin`/`none`, else `Origin`/`Referer` naming the public URL). A request carrying none of the three is accepted only when `ODW_PUBLIC_URL` is https or loopback; on plain-http non-loopback URLs it is refused with `?error=csrf`, so OAuth connect needs an https (or loopback) public URL ([reverse-proxy.md](reverse-proxy.md)) | Done | `apps/server/src/http/security.ts` (`isSameOriginNavigation`), `apps/server/src/http/routes/connections.ts`, `apps/server/src/http/routes/connections.test.ts` |
| Host validation on every request, GET included | Done (P1-A2) | `apps/server/src/http/security.ts`, `apps/server/src/app.test.ts` |
| CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'sha256-…'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`. The one hash is NumberFlow's shadow-root stylesheet (recomputed from the installed package by the test; never `'unsafe-inline'`). Paths under `/embed/` get `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` and `Cross-Origin-Resource-Policy: cross-origin` | Done (P5-A8, Climate Record foundation) | `apps/server/src/http/security.ts`, `apps/server/src/http/security.test.ts` |
| CSP `form-action` lists provider authorize hosts | Deferred (P6-A29) | Not needed: the OAuth web flow reaches the provider by a server redirect, not by a form post |
| Other headers: HSTS when the public URL is https, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, minimal `Permissions-Policy` | Done | `apps/server/src/http/security.ts`, `apps/server/src/http/security.test.ts` |
| TLS terminated at a reverse proxy; `X-Forwarded-For` trusted only from `ODW_TRUSTED_PROXIES` | Done (P1-A7, P1-A15) | `apps/server/src/client-ip.ts`, `apps/server/src/client-ip.test.ts`, `docker/compose.caddy.yaml`, `docker/Caddyfile` |
| Bind `127.0.0.1:3000` by default in compose | Done (P1-A10) | `docker/compose.yaml`, `scripts/check-image.sh` |
| Login throttling: 5 failed attempts per 15 minutes per client address | Done (P1-A5: fixed window, no escalating backoff) | `apps/server/src/http/login-throttle.ts`, `apps/server/src/http/login-throttle.test.ts` |
| Telemetry: none; no outbound calls except to configured providers | Done (P1-A11: no global `fetch` outside the provider HTTP client) | `scripts/check-no-fetch.mjs`, `apps/server/src/read-e2e/zero-outbound.test.ts`, `apps/server/src/read-e2e/wrapped-zero-outbound.test.ts`, `apps/web/e2e/15-wrapped-no-external.spec.ts` |
| Public pages: off until the admin publishes one; publishing and revoking need a session, the owner role and the `Origin` check; one live page per Wrapped; `robots: noindex`; no cookie, session or third-party request on `/p/:slug`; slugs masked in logs; uniform 404 for missing, revoked and stale pages | Done (§11.7 public pages) | `apps/server/src/http/routes/publications.ts`, `apps/server/src/http/routes/publications.test.ts`, `apps/server/src/http/spa.ts`, `apps/server/src/logger.ts`, `apps/web/e2e/03-csrf.spec.ts`, `apps/web/e2e/26-public-publish.spec.ts`, `apps/web/e2e/27-public-page.spec.ts` |
| Public-page abuse limits: per-address rate limits, PNG render gate, 5-minute image cache, ETag revalidation | Done | `apps/server/src/http/public-rate-limit.ts`, `apps/server/src/http/routes/embed.ts` |
| Logs: typed serializers (`serializeProviderError`, `serializeJob`, `serializeRequest`); deep `redact` paths as a backstop; a test seeds tokens at depth 3 or more | Done | `apps/server/src/logger.ts`, `apps/server/src/logger.test.ts`, `apps/server/src/connections/leak.test.ts` |

## OAuth sign-in

Only with `ODW_GITHUB_LOGIN_*` or `ODW_GITLAB_LOGIN_*` set, or `ODW_BITBUCKET_LOGIN_*` with `ODW_BITBUCKET_LOOKUP=on`
([env-reference.md](env-reference.md), "OAuth sign-in").

- The OAuth state and PKCE verifier are kept in a short-lived `verification` row in the database (Better Auth's
  database state strategy); the browser holds only the state, in a `__Host-` cookie (Secure, path `/`, no Domain) over
  HTTPS, like the session cookie.
- Scopes are minimal: GitHub `read:user` (the default scopes are not requested), GitLab `read_user openid profile`.
  Bitbucket Cloud fixes the permissions on the consumer, so no `scope` is sent; the operator gives the consumer
  Account, Repositories and Pull requests read only, and every Bitbucket sign-in checks the permissions Bitbucket
  reports for the token (`x-oauth-scopes` on `GET /2.0/user`) before anything else: a token with any other
  permission, or none reported, is refused and nothing is stored. Bitbucket does not document that header or PKCE
  support; ODW sends a PKCE S256 challenge anyway, and the `__Host-` state cookie and the state row protect the flow
  either way. The Bitbucket client authenticates with HTTP Basic at the token endpoint.
- No implicit account linking: an OAuth identity is never attached to an existing account by email. An OAuth sign-in
  never yields the owner role; new accounts get the role `user` and exist only with `ODW_PUBLIC_SIGNUP=on`.
- Until the owner exists and has completed setup (`POST /api/setup/complete`), the sign-in start
  (`POST /api/auth/sign-in/social`) answers 403 `OWNER_SETUP_PENDING` without a state row or cookie, and no OAuth
  user or account is created, even from a state minted earlier (the database create hooks refuse it).
- Audit (`auth.login`, method `oauth`): only a provider callback whose `state` parameter names an unexpired
  `auth-state:<state>` row in `verification` writes a row up front, so audit rows from unauthenticated callbacks are
  bounded by the sign-in start rate limit (one denied row per started sign-in); the Cookie header plays no part in that decision (a parser that reads it differently from
  Better Auth could otherwise hide a real sign-in). Other callbacks reach Better Auth unaudited (same redirect) and are
  summed in a warning at most once a minute, without the state or the address; should one of them still set a session
  cookie, it gets an `ok` row after the fact, or `503 audit_unavailable` without the cookie when that row cannot be
  written. The state row is deleted after the audited callback whatever
  its outcome (Better Auth keeps it when the state cookie fails its signature check), and a second callback for a
  state still in progress is refused, so each started sign-in yields at most one row. Someone who learns an in-flight state can end that sign-in (accepted by design). A state lookup that fails answers
  `503 audit_unavailable`. A client under the login lockout gets `429` on the callback.
  `UNIQUE(provider_id, account_id)` on the account table stops one provider identity from mapping to two accounts.
- Step-up: the owner confirms sensitive actions with the password as before. An account without a password confirms
  them with a session started in the last 10 minutes (a new provider or passkey sign-in).
- `user` accounts reach only `/api/me/*` (export, sign out other sessions, delete own account); every other route stays
  owner-only.

## Claimed reports (public users)

Only with OAuth sign-in and `ODW_PUBLIC_LOOKUP=on`.

- **No claim by identifier.** Every claim route takes an empty body (`{}`; any key is a `400`). The claimed subject
  is the provider's numeric account id read on the server from the session user's own sealed sign-in row
  (`account.account_id`), so no request can name another account. One provider account can be claimed by one user
  (`UNIQUE(provider, instance, external_id)`); a claim never moves to another user. The subject is always the pair
  (provider, numeric id): a GitLab sign-in only ever claims or refreshes a GitLab report, and a claim row of another
  provider is never refreshed with this sign-in's token, even when the numbers match
  (`apps/server/src/connections/claims-gitlab.test.ts`).
- **Isolation.** Every handler reads and writes only rows keyed by the session's user id. Tests sign in two users and
  the owner and call every claim route as each: no answer contains another account's data and no row changes. Owner
  routes stay `403` for `user` accounts.
- **Own-token refresh.** The token is opened on the server only for the refresh request and is never logged, returned
  or written elsewhere. The provider answer is accepted only if the token's granted scopes are within `read:user`
  and the answer's account id equals the claimed one; otherwise nothing is stored. Refreshed data goes to the claim,
  never to the shared lookup cache. When the stored login no longer answers for the claimed account (a provider
  rename), the current login is resolved once by the numeric account id (`GET /user/{id}`, same token and scope
  check) and the answer's account id is checked again. A served refresh starts the same one-minute per-account
  cooldown as a cold lookup; a provider failure (`unavailable`) leaves a 10-second backoff instead
  (`OWN_UNAVAILABLE_BACKOFF_MS`, capped by the cooldown). Refreshes have their own circuit breaker, separate from
  the cold path's so a failure a user can provoke never pauses anonymous lookups: it counts only provider failures
  (5xx, network errors; not timeouts or answers that do not parse), each account at most once per one-minute window, so
  it opens only when five different accounts fail within one window; no refresh starts while it is open. A successful refresh clears the counted accounts; the window restarts with the first failure seen after the previous window expired. They share the cold path's bounded concurrency gate (a full gate answers 503 `busy` with Retry-After: 5 and sets no cooldown),
  so many accounts cannot fan out unbounded provider requests; refreshes may use at most a quarter of the lookup concurrency (at least one slot, no queue), so public lookups always keep room. They do not use the per-client or global
  daily quotas: each refresh spends the holder's own token budget, not the instance token's. A refreshed copy is never published
  (the store refuses it and the public read requires `source = 'lookup'`), and a refresh of a published year
  unpublishes it in the same transaction: what the provider counts for the holder's own token is not measured.
- **Published pages.** `/api/u/<slug>`: a 128-bit random slug, the stored allow-listed view model only, rate limited
  per client like other public routes, one `404` for every slug that is not live, `X-Robots-Tag: noindex`,
  `Cache-Control: public, no-cache` with an ETag (no shared cache may serve it without asking), so unpublish and
  account deletion take effect on the next request. The `/u/:slug` HTML carries link-preview meta (login, year and
  public contribution total of the stored copy, HTML-escaped, and `og:image` pointing at the share card while the page
  is live), is `no-store` and rate limited like `/api/u/*`, and gets the generic meta (no image) with `404` for every
  slug that is not live. The share card (`/embed/u/<slug>/card.png|svg`) reads the slug through the same published
  read, so an unpublished, taken-down or own-token slug answers the same `404` body as an unknown one; it is drawn from
  allow-listed view-model fields only (no private or restricted count, rank or percentile), shares the embed rate
  limit, render gate and PNG cache (keyed by slug and content ETag, so one slug never serves another's bytes), and
  keeps the `/embed/` image CSP and cross-origin CORP unchanged. Both `/api/u/*` and the card use
  `Cache-Control: public, no-cache` with an ETag rather than the plan's `max-age=300`: deliberately stricter, so
  unpublish and takedown are not left in shared caches for minutes (304 keeps revalidation cheap).
- **Operator takedown.** While the claimed account has an `operator` or `subject_request` block, its pages answer
  `404` and publish and refresh answer `403 operator_block`. Such a block replaces a `self` block (never the other
  way round), so the holder cannot opt out first and then lift the operator's block.
- **Opt-out.** A `self` block can be lifted only by the same provider account; an `operator` or `subject_request`
  block answers `403 operator_block`. Account deletion keeps a `self` block.
- **Audit.** Every claim route that changes state writes its audit row first and refuses with `503` when it cannot.
- **Not revoked at the provider.** Delete removes the stored tokens but does not call the provider to revoke the grant
  (ODW only reads from providers).
- **Bitbucket own-token lane (`ODW_BITBUCKET_LOOKUP=on`).** No route takes a Bitbucket username: the subject is the
  pair (provider `bitbucket`, account UUID) from the session user's own sealed sign-in row, so a renamed account is
  the same subject and a GitHub or GitLab claim is never touched by a Bitbucket sign-in, nor the other way round
  (`apps/server/src/connections/claims-bitbucket.test.ts`). Generation runs as a background job: the token is opened
  on the server for that job only, held in its closure while it runs, sent only as `Authorization: Bearer` to
  `api.bitbucket.org` with `GET` requests, and never logged, stored elsewhere or returned. Jobs are keyed by the
  session user: another user's job id, an expired one and an unknown one answer the same `404`. One job per account
  at a time and one job record per account (a new start replaces the finished one, so one user cannot fill the table),
  at most 1,000 records kept (10 minutes after they finish, in memory), at most 6 starts per user a minute (refused
  before the audit row and the job), the Bitbucket lane's own gate (separate from the GitHub and GitLab lanes) with
  at most a quarter of its slots and the own-token breaker as for refreshes, the per-account cooldown, and per read at most 20
  repositories, 200 requests and 60 seconds (a cut-short read is stored as partial). A `429` with or without
  `Retry-After` ends the job `rate_limited` (60 seconds when the header is missing). The result is an own-token copy:
  the store refuses to publish it, so `/api/u/*`, `/u/*` and the cards never serve it. It is stored in one
  transaction that checks again for an operator block and for an unclaim or a deleted user during the read; any of
  these wins and nothing is stored. The `generate` route writes its audit row (`lookup.generate`) first and refuses
  with `503` when it cannot.

## Public username lookup

Off unless `ODW_PUBLIC_LOOKUP=on`; with it off no route is registered and no lookup variable is read
(`apps/server/src/http/access-lookup.test.ts`, `apps/server/src/lookup/bootstrap-lookup.test.ts`).

- **Read-only, server-side token.** One GraphQL query, no mutation, with `ODW_GITHUB_LOOKUP_TOKEN` in the
  `Authorization` header. The token is never logged, stored or sent to the browser; use one without scopes. When
  GitHub reports any scope for it (`x-oauth-scopes`), the answer is discarded unread and lookups pause. A
  fine-grained token reports no scopes, so this check cannot catch it: use a dedicated token owner account with no
  organization memberships and no private repositories
  (`packages/provider-github/src/lookup.test.ts`, `apps/server/src/lookup/service.test.ts`).
- **Bot check fails closed.** A lookup that has to ask GitHub needs a Turnstile token in the `x-turnstile-token`
  header (never in the URL). A missing or rejected token is refused (`403`); when Cloudflare cannot be reached the
  lookup is refused too (`503`). `ODW_TURNSTILE=off` is refused at startup on an `https` instance. The CSP allows
  `https://challenges.cloudflare.com` only on the `/lookup` pages and only when a site key is configured; Cloudflare's testing secret keys are refused at startup on an `https` instance. A success for another action or for a page
  on a host this instance does not serve is refused as well (`apps/server/src/lookup/turnstile.test.ts`).
- **Abuse limits.** 10 requests per minute per client address (memory), 50 uncached lookups per day per keyed address
  hash and `ODW_LOOKUP_DAILY_LIMIT` per day for the instance (database, survive restarts), one uncached lookup per
  login and year per minute, one shared request for concurrent identical lookups, at most 8 GitHub requests at once
  with a bounded queue, a circuit breaker after 5 failures in a row, and no uncached lookup while less than 20 % of
  the token's GitHub rate limit is left. When a limit applies, a saved copy is served if there is one, else `429` or
  `503` with `Retry-After`. Below `ODW_LOOKUP_QUOTA_ALARM` (default 30 %) the server logs `lookup.quota_low` once per
  reset window, and it logs each breaker opening and closing once; neither log carries the token. The owner sees each
  lane's last quota and breaker state in `GET /api/owner/health` (`lookup`), which answers `401` without a session and
  `403` to any other user (`apps/server/src/lookup/service-quota.test.ts`,
  `apps/server/src/http/routes/owner-health.test.ts`).
- **Allow-list projection.** The answer and the stored report contain only the fields of `LookupViewModel`
  (`packages/reports/src/lookup-types.ts`); the GraphQL response is never stored or forwarded.
- **No account enumeration through the opt-out.** A blocked account answers byte-for-byte the same `404` as an
  unknown login (`apps/server/src/http/routes/lookup.test.ts`).
- **No indexing.** `X-Robots-Tag: noindex` on every lookup answer and on the `/lookup` pages.
- **GitLab lane (`ODW_GITLAB_LOOKUP=on`).** gitlab.com only, read with no `Authorization`, `Private-Token` or cookie
  header, so only public events can be counted (`apps/server/src/lookup/service-gitlab.test.ts`). It has its own
  service (gate, breaker, cooldowns) and shares the store, the bot check and every daily quota with the GitHub lane,
  so it adds no capacity. A read is bounded by 20 pages of 100 events and 12 seconds for all of its requests, the account lookup and a page
  in flight included; a capped read is stored as `partial` and kept fresh for 1 hour, and a read that runs out of time
  before any page of events is `unavailable` (nothing stored). A `429` opens that lane's breaker for `Retry-After`, else until `RateLimit-Reset`, else 60 seconds. A
  GitLab own-token refresh first checks the token with `GET /oauth/token/info` and uses it only when every scope is
  in `read_user openid profile`, sends it only as `Authorization: Bearer` to gitlab.com, resolves a rename with
  `GET /users/<id>`, and uses the own-token breaker and the quarter-of-the-gate cap like GitHub refreshes. Blocks are
  per (provider, id): `odw lookup block --provider gitlab` never blocks a GitHub account with the same number, and a
  blocked GitLab account answers the same `404` bytes as an unknown one.

## Known limitations

- **OAuth token AAD does not bind the database row id.** Better Auth's update hook does not pass the row id, so the AAD
  binds only the column and the key: someone who can already write the database could swap a ciphertext between two
  rows' same column. It never moves between columns, into provider connection credentials, or across keys.
- **Unused OAuth tokens are deleted locally only.** ODW makes read-only calls to providers, so the 90-day sweep does
  not revoke the grant at the provider.

- **Sessions cannot be listed or ended one by one.** "Sign out other sessions" on `/settings/security` ends every
  session except the current one, and changing the password does the same. To end every session including your own,
  for example when you cannot sign in to do it, set a new `SESSION_SECRET` (32 characters or more) in `docker/.env`
  and restart the container: every existing sign-in cookie stops being valid ([env-reference.md](env-reference.md)).

## Operator checklist

- Keep the default `127.0.0.1` binding, or put a TLS reverse proxy in front ([reverse-proxy.md](reverse-proxy.md)).
- Back up the `odw-secrets` volume separately from the data and from database backups
  ([backup-restore.md](backup-restore.md)).
- Treat every backup and replica as private data: it holds plaintext activity metadata.
- Prefer a read-only fine-grained GitHub token or a GitHub App user token ([auth-setup.md](auth-setup.md)).
- After "Delete everything", delete your backups as well.
- Public lookup (`ODW_PUBLIC_LOOKUP=on`): use a GitHub token without any scope (a fine-grained one limited to public
  repositories, owned by a dedicated account with no organization memberships and no private repositories) for
  `ODW_GITHUB_LOOKUP_TOKEN`, keep
  Turnstile on, set `ODW_TRUSTED_PROXIES` so the limits see real client addresses, and handle opt-out requests with
  `odw lookup block <login> --reason subject_request` (add `--provider gitlab` for a gitlab.com account).
- Public pages: `ODW_PUBLIC_URL` must be the origin visitors use (for example `https://wrapped.example.invalid`).
  Public links, embed snippets and link-preview images are built from it, and the `Host` check rejects other names.
- Public pages: if your reverse proxy caches, cache `/embed/*` for no longer than the `Cache-Control` the app sends
  (5 minutes) and never cache `/p/*` or `/api/*`; a longer proxy cache keeps a revoked card visible longer. Set
  `ODW_TRUSTED_PROXIES` so the rate limits see real client addresses rather than the proxy's.
- Public pages: restoring a backup restores its `publication` rows, so pages revoked after that backup was taken
  become reachable again. `odw backup verify` (and `odw restore`, which checks the file first) prints how many live public pages the backup holds;
  revoke them again from the Share screen after a restore if needed.
