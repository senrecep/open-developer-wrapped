# Provider guide

How a provider adapter (GitHub, including GitHub Enterprise Server, Bitbucket Cloud and GitLab) plugs into Open
Developer Wrapped. The
contract is `@odw/provider-sdk` 1.2.0 (`PROVIDER_CONTRACT_VERSION`), specified in the architecture report §9.2 to
§9.7; the additive 1.1.0 changes are listed in section 1a and the additive 1.2.0 changes (P8) in section 1b. This
guide summarises it for adapter authors; the
TypeScript in `packages/provider-sdk/src/contract.ts` is authoritative.

Ground rules, enforced by code and CI rather than by convention:

- **Read-only.** Adapters only read. The HTTP client refuses every request that is not in the adapter's own route
  allow-list, so a write cannot be sent even by mistake.
- **No source code.** No route may return file contents, blobs, archives, diffs or compare views. Commit stats keep
  sums only; their optional `detail` carries the commit message and signature verdict, never paths or patches. A file listing (paths and sizes) is allowed
  only to compute language totals inside the adapter.
- **No network of its own.** Adapters never call `fetch` (rule R10, `scripts/check-no-fetch.mjs`). All traffic goes
  through the `HttpClient` they receive in `ProviderDeps`.
- **Isolation.** A provider package imports only `@odw/provider-sdk`, `@odw/domain` and npm packages (R3), never
  `db`, `sync`, `analytics`, `reports` or `apps` (R4). Provider id literals such as the GitHub id may appear only in the
  provider package, in `fixtures/` folders, in `apps/server/src/providers.ts` and in
  `apps/web/src/capability-presentation/` (R12, `scripts/check-provider-literals.mjs`).

## 1. The contract (§9.2)

A provider package exports a `ProviderFactory`:

```ts
interface ProviderFactory {
  manifest: ProviderManifest;
  create(deps: ProviderDeps, conn: ConnectionConfig): ProviderAdapter;
  graphqlDocuments?: Readonly<Record<string, string>>; // persisted id -> exact document text
}
```

### Manifest

`ProviderManifest` is static data the server and the web UI read without creating an adapter:

| Field | Purpose |
|---|---|
| `id`, `displayName`, `branding` | Identity and UI presentation. The web app never hard-codes providers. |
| `contractVersion`, `adapterVersion` | Contract range the adapter implements (for example `^1.0.0`, or `^1.1.0` for an adapter that relies on the 1.1.0 additions) and its own version. The registry refuses an incompatible major. |
| `instanceKinds`, `defaultBaseUrl`, `authOrigin` | Cloud or self-managed, the API base URL, and an optional second origin used only by token and revoke routes (GitHub: `https://github.com` next to `https://api.github.com`). |
| `apiVersions` | A pinned API version and, optionally, the header that carries it. |
| `authMethods` | Ordered list of `AuthMethodDescriptor`s: `oauth` (flows `web` and/or `device`, plus `pkce`) or `token` (with `tokenLabel`, optional `extraFields` and `expiry`), each with `access` (`read_only` or `read_write`) and `coverage` (`single_owner`, `all_accessible` or `installations`). See "Token methods with extra fields" below. |
| `staticCapabilities` | Best-case capability states; `resolveCapabilities` narrows them per connection. A state may carry `optIn` (section 1a). |
| `allowedRoutes` | The route allow-list (section 2). |
| `rateBuckets` | Rate budget seeds for the governor (§9.4). |
| `stability` | `stable` or `experiment` per data source. |

### Auth strategy

`AuthStrategy` is the only code that sees secrets:

- `validate(creds)`: checks a pasted token and returns identity, scopes and the credential scope key.
- `beginAuthorization` / `completeAuthorization`: browser (web) flow with `state`, and PKCE when the method's
  `pkce` is `required` or `supported`. With `unsupported` or `unknown` the server sends no `code_challenge`
  (Bitbucket declares `unknown`, open question OQ-BB8).
- `beginDeviceAuthorization` / `pollDeviceAuthorization`: device flow. A poll returns `pending`, `slow_down`
  (with a new interval), `expired`, `denied` or `complete`.
- `refresh`: called only by the server's connections module, single-flight per connection.
- `revoke`: best effort on disconnect; returns `revoked`, `not_supported` or `failed`. A provider without a revoke
  endpoint (Bitbucket) returns `not_supported`, and the UI shows where to revoke the grant by hand.
- `authorize(req, creds)`: adds the authorization header. Secrets are `Secret` objects whose value is revealed only
  here; they are never logged.

### Adapter

`ProviderAdapter` exposes `validateConnection` (returns a `ConnectionCheck`; failure codes include `auth_expired`,
`missing_scope`, `forbidden_scope_present` and `pending_approval`), `resolveCapabilities`, `getViewer`, and the
streams and reads: `listRepositories`, `listContributedRepositories?`, `getRepository?`, `listBranches?`,
`listCommits`, `getCommitStats?`, `getCommitDetails?` (1.1.0), `listPullRequests`, `getPullRequestMergeInfo?`
(1.1.0), `listReviewedPullRequests?`, `listPullRequestCommits?`, `listReviews?`, `listReviewComments?`,
`getLanguages?` and `getContributionCalendar?`.

Streams are `AsyncIterable<Page<T>>`. Every page carries a cursor, so the sync engine can stop and resume. Every DTO
is parsed with the sdk's zod schemas (`parseDto`) before it leaves the adapter, and so is the `getViewer` result
(`parseDto(dtoSchemas.viewer, account)`). A failed parse is an `InvalidResponse` whose detail names only the paths
and issue codes, never the values. Optional facets use
`Availability<T>` (`available`, `unavailable` with a reason, or `not_collected`) instead of `null`. Every method
takes an `AbortSignal` and must stop promptly when it fires.

Errors are thrown as `ProviderFailure` carrying a typed `ProviderError` (`AuthExpired`, `Forbidden` with a cause,
`NotFound`, `RateLimited`, `Transient`, `PartialFailure`, `InvalidResponse`, `Unsupported`). The sync engine decides on retries; adapters classify
responses and never sleep on their own.

### Token methods with extra fields

A `token` method describes what the connect form asks for:

- `tokenLabel`: the label of the secret field;
- `expiry`: `mandatory`, `optional` or `none`, shown next to the field;
- `extraFields`: additional values the provider needs besides the token, from `email`, `username` and
  `resourceOwner`.

`GET /api/providers` returns all three for each token method. The connect request carries the extra values as
`username` and `email` (trimmed, 1 to 254 characters; `email` must be a valid address) and `resourceOwner` (trimmed,
1 to 100 characters). A value is **required
exactly when the method lists it** (a missing one is a `400` with code `missing_field`) and **rejected with a `400`
when it does not**. The extra values are part of the credential: they are stored encrypted with the token (a
`username` as the Basic-auth user name) and reach the adapter only through `AuthStrategy.authorize`. The exception is
`resourceOwner`: it is not stored with the credential. `validate` uses it to build the credential scope key and returns
it in `AuthValidation.resourceOwner`, and the server stores it in `provider_connection.resource_owner`.

A token connect that would replace the credential of a live connection with the same natural key answers
`409 would_replace` with `{ connectionId, label, login, resourceOwner }`. If the validation returns a `legacyCredentialScopeKey` and
only a connection with that key exists, it answers `409 legacy_owner_choice`. The client resubmits with
`confirm: "replace"` (re-key and replace the token, keeping the connection's data) or `confirm: "add"` (a new
connection). Connections in `needs_reauth` or `disabled` are repaired without asking.

Bitbucket's API token method uses `extraFields: ['username']` to carry the **Atlassian account email**, which
Bitbucket expects as the Basic-auth user name; the web app labels the field "Atlassian account email" in its
provider presentation code ([bitbucket-setup.md](bitbucket-setup.md)).

### Dependencies

`ProviderDeps` gives the adapter everything from outside: `http` (guarded for `read` and `graphql_read` routes),
`authHttp` (guarded for `token` and `revoke` routes), `credentials`, the rate `governor`, a `clock`, a redacting
`logger` and the validated `baseUrl`. Nothing else is reachable.

## 1a. Contract 1.1.0 additions

1.1.0 is additive: a 1.0.0 adapter (such as the GitHub adapter, `^1.0.0`) keeps working unchanged, because every
addition is optional and sync only uses it when present.

### `getPullRequestMergeInfo?(pr, signal)`

Returns `PullRequestMergeInfoDTO { mergedAt: Availability<InstantUtc | null>; mergedAtMethod?: MergedAtMethod }`
for one merged pull request. Implement it when the listing cannot say when a pull request was merged: the listing
then reports `mergedAt` as `not_collected`, and sync calls this method (in its `pr.details` step) **only for merged
pull requests it keeps**, never for the rest of a shared repository. `mergedAtMethod` names the source:
`native`, `activity_log` or `merge_commit_date`. Never derive a merge time from an "updated" timestamp; return
`unavailable` instead. Sync never replaces an available `mergedAt` with a missing one.

### `getCommitDetails?(repo, shas, signal)`

Streams `Page<CommitDetailEntryDTO>`, where `CommitDetailEntryDTO = { sha, detail: CommitDetailDTO }`: the message,
signature verdict and raw author date of commits that sync first stored from a graph-only row (an observation
promoted from a commit it had only seen as a parent, report §12.4 step 4). Sync enqueues a `commit.detail` job for
such rows when they lack detail, **independently of any line-stats opt-in**, because on some providers (Bitbucket)
the stats read is not where the detail comes from. One item per SHA found; a SHA the provider cannot read is left
out and reported through `Page.partial`. Providers whose `getCommitStats` already returns `detail` need not
implement it.

### `PullRequestDTO.participants?`

`PullRequestParticipantDTO[]`, each `{ user: ContributorRef; role: 'reviewer' or 'participant'; approved: boolean;
state: 'approved', 'changes_requested' or null }`. Set it when the listing carries reviewers and participants. Sync
uses it to keep pull requests the viewer took part in (see `per_repo` below). The `user.externalUserId` must use the
same identity form as the connection's `externalAccountId` (for Bitbucket: `account_id`, else `uuid` with braces).

### `CapabilityState.optIn?`

```ts
interface CapabilityOptIn {
  requestsPerItem: number;
  requestsPerHour: number;
  skipMergeCommits: boolean;
}
```

When a capability state carries `optIn`, that capability runs **only when the connection's opt-in for that
capability key is enabled**. The adapter never sees the toggle (rule R4): sync combines the stored capability state
with the connection's opt-in in one gate. Today sync honours it for `commitStats`:

- while the opt-in is off, the observations stay `not_collected` (`expensive_opt_in`);
- the gate is read again from `provider_connection.opt_ins_json` before every `getCommitStats` page or batch; when the
  opt-in has been turned off, the loop stops and nothing further is persisted;
- `requestsPerItem` and `requestsPerHour` feed the cost preview: `estimatedHours = ceil(pendingItems ×
  requestsPerItem / requestsPerHour × 10) / 10`, where `pendingItems` counts your attributed commits that still lack
  stats. Set `requestsPerHour` to the paced budget (Bitbucket: 800, 80 % of 1,000);
- `skipMergeCommits: true` excludes commits with more than one parent; they stay `not_collected` and are never
  enqueued again.

The opt-ins are stored per connection (`provider_connection.opt_ins_json`) and deleted with it. The admin API is
`GET /api/connections/:id/opt-ins` and `PUT /api/connections/:id/opt-ins/:capability` with `{ enabled }`; enabling
requests a sync of that connection.

### `semantics.prListing: 'per_repo'`

`prListing` (in `ResolvedCapabilities.semantics`) tells sync how pull requests are found:

- `viewer_authored` (GitHub): `listPullRequests({ scope: 'viewer', ... })` returns the viewer's own pull requests;
  reviewed ones come from `listReviewedPullRequests`.
- `per_repo` (Bitbucket): there is no cross-repository listing, so sync calls `listPullRequests({ scope: { repo },
  states, order: 'updated_desc', updatedSince, cursor })` once per repository, with its own checkpoint per
  repository. `states` is always explicit and names every state, because some providers (Bitbucket) return open
  pull requests only when no state is given. `updatedSince` is the watermark of the previous run. Sync then
  filters on the client: pull requests the viewer authored get full details; pull requests where the viewer is a
  participant or reviewer get review details only; all others are dropped without being stored.

The adapter does not filter by author or participant and does not enumerate other owners on its own; it lists what
it is asked for.

### The `workspace_scope` partial convention

A `listRepositories` page may carry `partial: { reason: 'workspace_scope', affected: [ownerSlug, ...] }` to name
owners (Bitbucket workspaces, or organisations) whose repositories could not be listed, for example because the
token is limited to another workspace or the owner answered `403`/`404`. Sync's discover step records one
`workspace_scope` sync issue per owner (stream `repositories`, no repository, detail `{ owner }`) and resolves it
once a later discover lists that owner without a partial. A `partial` without `affected` keeps the generic
`partial_listing` meaning. Do not return an empty page for an unreachable owner as if it had no repositories.

## 1b. Contract 1.2.0 additions (P8)

1.2.0 is additive as well: an adapter built for `^1.1.0` keeps working, because every addition is optional. The
GitHub, GitLab and Bitbucket adapters declare `^1.2.0`.

### `CommitDTO.coAuthors?`

An array of `{ email, externalUserId }` (`CommitCoAuthorDTO`): the commit's co-authors as a normalised email and/or
the provider account id, at most 20 per commit, without the primary author and without duplicates. Leave the field
out when the listing gives no information (sync then keeps whatever it parsed before); return `[]` when you looked
and found none. Never put a display name or the message text in it. Adapters that only have the message use the
shared parser in `@odw/provider-sdk` (`parseCoAuthorTrailers`, then `toCoAuthors`), which reads `Co-authored-by:`
trailer lines only; parse before the message is dropped for the `graph` field set, so co-authors survive it. The
testkit's `coAuthorViolation` check enforces these rules on every listed commit. GitHub reads `Commit.authors` in the
commit-listing query instead, which detects at most four co-authors per commit
([api-limitations.md](api-limitations.md#co-authored-commits-all-providers)).

### `CapabilitySemantics.walkCostCap?` and `authorFilteredWalk?`

- `walkCostCap: { defaultMaxPages }`: declare it when the provider cannot bound a commit walk server-side (no date
  filter). Sync stops a repository's walk after that many pages per run, counted across its branch walks, raises a
  `heuristic_stop` issue and resumes from the checkpoint next run. `ODW_COMMIT_WALK_MAX_PAGES` overrides the number.
  Bitbucket declares 300.
- `authorFilteredWalk: true`: declare it only when `listCommits` honours `CommitQuery.authorFilter.externalUserId`
  (an account-id filter that also matches the account's provider-linked emails) and `CommitQuery.since`. Sync then
  walks very large repositories in filtered mode (report §12.4, P8-A7 to P8-A12). GitHub declares it.

## 2. The route allow-list (§9.5, §11.7)

Every request, pagination URLs and redirects included, passes `createGuardedHttpClient`, which enforces:

1. **Origin pinning.** Requests go to the connection base URL only; `token` and `revoke` routes marked
   `origin: 'auth'` may go to `manifest.authOrigin` instead. Nothing else.
2. **Route match.** Method and path must match a route of a category the client was created for. `pathPattern` is
   matched in full, relative to the base URL's path prefix; `{name}` is exactly one non-empty segment (no `/`, no
   encoded slash or backslash, no dot segment).
3. **Query rules, default deny.** Every query parameter needs a rule; its value must full-match the rule's regex;
   `required` parameters must be present; a repeated name needs `repeatable`. Credential parameters (`token`,
   `access_token`, `private_token`) are always refused.
4. **GraphQL.** A `graphql_read` POST is accepted only when its `query` is byte-equal to a document in
   `graphqlDocuments` whose id is listed in the route's `persistedQueryIds`, and that document contains no mutation or
   subscription.
5. **Redirects.** At most 3, followed manually, and only when the target passes the same checks.

Route categories:

| Category | Methods | Used by |
|---|---|---|
| `read` | `GET`, `HEAD` | Sync streams |
| `graphql_read` | `POST` to the GraphQL endpoint | Sync streams (persisted documents only) |
| `token` | `POST` | Auth module: device code, token exchange, refresh |
| `revoke` | `DELETE`, `POST` | Disconnect only |

Rules for writing an allow-list:

- List the narrowest path patterns the streams need, each with explicit query rules. No wildcards.
- Never add contents, git data, blob, archive, tarball, zipball, compare or file routes. The adapter's allow-list
  snapshot test must prove their absence and the absence of write methods outside `token`/`revoke`.
- Base URLs are screened with `validateBaseUrl` when a connection is created: `https://` only, no userinfo, query or
  fragment, and no loopback, link-local, metadata, multicast or reserved address. Private ranges are allowed only with
  `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1` ([env-reference.md](env-reference.md)).

A request outside the allow-list fails with `RouteDeniedError` (`route_not_allowed`, `query_not_allowed`,
`credential_in_query`, `host_mismatch`, `redirect_denied`, `graphql_document_not_allowed`, `insecure_base_url` or
`forbidden_address`).

## 3. Testkit

`@odw/provider-sdk/testkit` is exported only under the `@odw/source` condition and excluded from the build, so it
(and `msw`) never reach `dist` or the image. It does not import a test runner. It provides:

- `fixtureHandlers(exchanges, options?)`: msw handlers that serve recorded `FixtureExchange`s, matched on method,
  full URL (query order-insensitive) and GraphQL document id/variables. `options.unmatched` decides what happens to a
  request no exchange matches:
  - `'error'` (the default): the handler answers it with a network error, which the fetch client reports as a
    `Transient` without a status. It never reaches the real network, and msw does not count it as unhandled.
  - `'fallthrough'`, as in `fixtureHandlers(exchanges, { unmatched: 'fallthrough' })`: the handler does not match
    the request, so a later handler answers it. Use it only to layer several handler sets, and end the last layer
    with `blockNetworkHandler()`. With no later handler the request is unhandled and the server option below
    rejects it.

  Always start the server with `server.listen({ onUnhandledFrame: 'error' })`. This is the msw 3 name;
  `onUnhandledRequest` is the msw 2 name.
- `createTestDeps(...)`: real guarded clients over the fixtures, a fake clock, and captured requests and logs.
- `contractChecks(...)`: the shared conformance suite. It checks, among other things, that every recorded request
  matches the manifest allow-list and that the standard failure scenarios (`http401`, `http403`, `http404`,
  `http429`, `http5xx`, `unsupported`) map to the right `ProviderError`. Each provider runs it over its own fixtures.
- `createRedactionContext`, `redactExchange`, `createRecordingHttpClient`: used by the fixture recorder (section 4).
- `createFakeClock`.

Tests never touch a real provider: no real credentials, no network, no stored CLI tokens. Token-shaped strings in
tests are built at runtime (for example `'gh' + 'p_' + 'x'.repeat(36)`) so the fixture deny-list below stays
meaningful.

## 4. Fixtures and the recorder

Fixtures live in `packages/provider-<id>/fixtures/` as JSON `FixtureExchange` files (request method, URL, GraphQL
document id and variables; response status, headers and body). They contain synthetic data only:

- logins `octocat-1`, `octocat-2`, ...; emails `user<N>@example.invalid` and the octocat-style noreply forms;
- hosts on the provider's real API origin or `example.com` subdomains (avatars: `https://avatars.example.com/u/<N>`);
- documentation IP addresses (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) if any;
- lorem text of a similar length in place of titles, descriptions and messages.

`scripts/check-fixtures.mjs` scans every `fixtures/` directory (the root one, `e2e/fixtures/`, and any below
`packages/` and `apps/`) and fails CI on provider token shapes, private key blocks, email addresses outside the
example domains, non-documentation IPv4 addresses, and `Authorization` / `Cookie` / `Set-Cookie` headers. Run it
locally with `node scripts/check-fixtures.mjs`.

### Recording new fixtures (manual only)

Hand-written fixtures are preferred. When a real response shape is needed, a maintainer may record one with the
manual recorder. **The recorder is never run by CI or by automated agents**, and its output is never committed
without review.

1. Use a throwaway account or a token with the narrowest read-only access, and revoke it afterwards.
2. Run the recorder from the repository root, with the token only in the environment of that one command:

   ```sh
   ODW_RECORD_TOKEN=... apps/server/node_modules/.bin/tsx --conditions=@odw/source scripts/record-github-fixtures.ts
   ```

   It sends requests through the same guarded client as production (`createFetchHttpClient` →
   `createGuardedHttpClient` → `createRecordingHttpClient`), so it can only reach allow-listed routes.
3. Every exchange passes `redactExchange` before it is written. Redaction maps emails, logins, numeric ids and avatar
   URLs to stable synthetic values, replaces message, title, body and description text with lorem text of the same
   length class, drops `authorization`, `cookie`, `set-cookie` and request-id headers, and strips token-shaped
   strings.
4. Review the diff by eye, then run `node scripts/check-fixtures.mjs`. Anything it flags is fixed by hand, never
   allow-listed.
5. Clear the shell history entry that held the token.

## 5. Registering a provider

Providers are wired in one place, `apps/server/src/providers.ts`. Its `loadProviders(env)` holds a static import map
from provider id to a dynamic import of the provider package and registers the factories listed in `ODW_PROVIDERS`
(default `github,bitbucket,gitlab`; an unknown id stops startup). OAuth app credentials are read generically as
`ODW_<ID>_CLIENT_ID` and `ODW_<ID>_CLIENT_SECRET` and handed to the provider's factory function.

### Self-managed instances: `ODW_<ID>_BASE_URL`

A provider that also runs self-managed (GitLab Self-Managed, GitHub Enterprise Server) takes its instance once per
server, from `ODW_<ID>_BASE_URL` (today `ODW_GITLAB_BASE_URL` and `ODW_GITHUB_BASE_URL`):

1. `apps/server/src/config.ts` parses the value and applies the syntactic checks only: `https://`, no userinfo, no
   query, no fragment. An invalid value stops startup.
2. `apps/server/src/providers.ts` passes it to the factory as an option (`createGitlabProvider({ baseUrl })`,
   `createGithubProvider({ baseUrl })`).
3. The factory builds its manifest from it: `manifest.defaultBaseUrl` is the instance root, and
   `manifest.authOrigin` is pinned to **the same origin**. The connections module, the connect UI and the database
   need no change: a new connection simply takes `defaultBaseUrl` as its `instanceBaseUrl`.
4. When the connection is created, the existing `validateBaseUrl` resolves the host and applies the address checks
   above (private ranges only with `ODW_ALLOW_PRIVATE_PROVIDER_HOSTS=1`). Because `authOrigin` is the same origin,
   the token exchange and refresh are covered by the same check.

Rules for the instance root:

- `defaultBaseUrl` (and `ContributorRef.instanceBaseUrl`) is the **instance root** as a user would open it in a
  browser, for example `https://gitlab.example.com` or `https://gitlab.example.com/gitlab` under a relative URL root,
  or `https://ghe.example.com`. API prefixes such as `/api/v4`, `/api/v3` or `/api/graphql` belong in the route
  `pathPattern`s, so the guard's prefix matching handles relative roots.
- `ODW_<ID>_BASE_URL` is the provider's **primary** instance; `ODW_<ID>_EXTRA_BASE_URLS` (GitHub and GitLab, at most
  16) lists more. `apps/server/src/providers.ts` builds one factory per instance with the same factory function (the
  extra ones without the OAuth client values, so they offer token methods only) and registers a routing factory whose
  `create` hands each connection to the factory of the instance it was created against
  (`apps/server/src/connections/instances.ts`). A provider package needs no change for this: it only has to accept a
  `baseUrl` option. A connection whose instance is no longer configured gets a non-refreshable `AuthExpired`, so it
  needs re-authentication and sends nothing to another host. Changing or removing a variable does not move existing
  connections; users disconnect and connect again.
- Path parameters stay single segments. GitLab projects are therefore addressed by numeric id, never by an
  `owner%2Frepo` path: the guard refuses encoded slashes.

### GitLab as the abstraction proof (P7)

`packages/provider-gitlab` was added without any change to the contract (then 1.1.0; 1.2.0 came later, in P8), `domain`, `sync`, `db`,
`analytics`, `reports`, the other providers or the web app outside `capability-presentation/`.
`scripts/check-p7-gate.mjs` checks this against the last pre-P7 commit (`npx -y pnpm@12.26.0 lint:p7-gate`). What a
new provider can learn from it:

- **Semantics instead of special cases.** GitLab declares `commitWalk: 'graph_closure'`, `branchExclude: false`,
  `commitDateKind: 'author'`, `languageMeasure: 'percentage'` and `prListing: 'viewer_authored'`; sync and analytics
  read these declarations and never test the provider id.
- **Unavailable is a value.** The contribution calendar, commit verification and merge request line stats are
  declared `unavailable`; commit stats are an opt-in at one request per commit (`CapabilityState.optIn`).
- **Cursors hold state, not URLs.** A GitLab cursor stores only the phase and `idAfter` (keyset, `/projects`) or the
  page number (offset, everything else). The adapter rebuilds each request from it and never follows a raw `Link`
  URL, and it never reads `x-total` or `x-total-pages`.
- **Scope policy is an allow-list.** Any scope outside `read_api`, `read_user`, `read_repository`, `read_registry`,
  `openid`, `profile` and `email` fails the connection check with `forbidden_scope_present`.
- **Gaps in the core are reported, not patched.** Where the contract has no exact value (an `UnavailableReason` or
  `ForbiddenCause`), the adapter uses the nearest existing one and the gap is recorded in the report's P7
  amendments.

To add a provider:

1. Create `packages/provider-<id>` with `"files": ["dist"]` in its `package.json`, exporting a `ProviderFactory`.
2. Add it to the import map in `apps/server/src/providers.ts` and as a dependency of `apps/server`.
3. Add its `ODW_<ID>_CLIENT_ID` / `ODW_<ID>_CLIENT_SECRET` names to `.env.example` (empty) and document them in
   [env-reference.md](env-reference.md). CI fails if any of them is set (`scripts/ci-credential-guard.mjs`).
4. Add fixtures, the allow-list snapshot test and a `contractChecks` run.
5. The web app needs no provider-specific code: it renders from the manifest returned by `GET /api/providers`.
