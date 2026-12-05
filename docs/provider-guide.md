# Provider guide

How a provider adapter (GitHub today; Bitbucket and GitLab later) plugs into Open Developer Wrapped. The contract is
`@odw/provider-sdk` 1.0.0 (`PROVIDER_CONTRACT_VERSION`), specified in the architecture report §9.2 to §9.7. This
guide summarises it for adapter authors; the TypeScript in `packages/provider-sdk/src/contract.ts` is authoritative.

Ground rules, enforced by code and CI rather than by convention:

- **Read-only.** Adapters only read. The HTTP client refuses every request that is not in the adapter's own route
  allow-list, so a write cannot be sent even by mistake.
- **No source code.** No route may return file contents, blobs, archives, diffs or compare views. Commit stats keep
  sums only; their optional `detail` carries the commit message and signature verdict, never paths or patches.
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
| `contractVersion`, `adapterVersion` | Contract range the adapter implements (for example `^1.0.0`) and its own version. The registry refuses an incompatible major. |
| `instanceKinds`, `defaultBaseUrl`, `authOrigin` | Cloud or self-managed, the API base URL, and an optional second origin used only by token and revoke routes (GitHub: `https://github.com` next to `https://api.github.com`). |
| `apiVersions` | A pinned API version and, optionally, the header that carries it. |
| `authMethods` | Ordered list of `AuthMethodDescriptor`s: `oauth` (flows `web` and/or `device`) or `token`, each with `access` (`read_only` or `read_write`) and `coverage` (`single_owner`, `all_accessible` or `installations`). |
| `staticCapabilities` | Best-case capability states; `resolveCapabilities` narrows them per connection. |
| `allowedRoutes` | The route allow-list (section 2). |
| `rateBuckets` | Rate budget seeds for the governor (§9.4). |
| `stability` | `stable` or `experiment` per data source. |

### Auth strategy

`AuthStrategy` is the only code that sees secrets:

- `validate(creds)`: checks a pasted token and returns identity, scopes and the credential scope key.
- `beginAuthorization` / `completeAuthorization`: browser (web) flow with `state` and PKCE.
- `beginDeviceAuthorization` / `pollDeviceAuthorization`: device flow. A poll returns `pending`, `slow_down`
  (with a new interval), `expired`, `denied` or `complete`.
- `refresh`: called only by the server's connections module, single-flight per connection.
- `revoke`: best effort on disconnect; returns `revoked`, `not_supported` or `failed`.
- `authorize(req, creds)`: adds the authorization header. Secrets are `Secret` objects whose value is revealed only
  here; they are never logged.

### Adapter

`ProviderAdapter` exposes `validateConnection` (returns a `ConnectionCheck`; failure codes include `auth_expired`,
`missing_scope`, `forbidden_scope_present` and `pending_approval`), `resolveCapabilities`, `getViewer`, and the
streams: `listRepositories`, `listContributedRepositories?`, `listBranches?`, `listCommits`, `getCommitStats?`,
`listPullRequests`, `listPullRequestCommits?`, `listReviews?`, `listReviewComments?`, `getLanguages?` and
`getContributionCalendar?`.

Streams are `AsyncIterable<Page<T>>`. Every page carries a cursor, so the sync engine can stop and resume. Every DTO
is parsed with the sdk's zod schemas (`parseDto`) before it leaves the adapter, and so is the `getViewer` result
(`parseDto(dtoSchemas.viewer, account)`). A failed parse is an `InvalidResponse` whose detail names only the paths
and issue codes, never the values. Optional facets use
`Availability<T>` (`available`, `unavailable` with a reason, or `not_collected`) instead of `null`. Every method
takes an `AbortSignal` and must stop promptly when it fires.

Errors are thrown as `ProviderFailure` carrying a typed `ProviderError` (`AuthExpired`, `Forbidden` with a cause,
`NotFound`, `RateLimited`, `Transient`, `PartialFailure`, `InvalidResponse`, `Unsupported`). The sync engine decides on retries; adapters classify
responses and never sleep on their own.

### Dependencies

`ProviderDeps` gives the adapter everything from outside: `http` (guarded for `read` and `graphql_read` routes),
`authHttp` (guarded for `token` and `revoke` routes), `credentials`, the rate `governor`, a `clock`, a redacting
`logger` and the validated `baseUrl`. Nothing else is reachable.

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
(default `github`; an unknown id stops startup). OAuth app credentials are read generically as
`ODW_<ID>_CLIENT_ID` and `ODW_<ID>_CLIENT_SECRET` and handed to the provider's factory function.

To add a provider:

1. Create `packages/provider-<id>` with `"files": ["dist"]` in its `package.json`, exporting a `ProviderFactory`.
2. Add it to the import map in `apps/server/src/providers.ts` and as a dependency of `apps/server`.
3. Add its `ODW_<ID>_CLIENT_ID` / `ODW_<ID>_CLIENT_SECRET` names to `.env.example` (empty) and document them in
   [env-reference.md](env-reference.md). CI fails if any of them is set (`scripts/ci-credential-guard.mjs`).
4. Add fixtures, the allow-list snapshot test and a `contractChecks` run.
5. The web app needs no provider-specific code: it renders from the manifest returned by `GET /api/providers`.
