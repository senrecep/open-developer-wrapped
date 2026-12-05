# Contributing

Thanks for helping. By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems
as described in [SECURITY.md](SECURITY.md), not in public issues. Contributions are licensed under Apache-2.0.

## Development setup (summary)

```sh
npx -y pnpm@12.26.0 install --frozen-lockfile
npx tsc -b
npx vitest run
npx depcruise apps packages --config .dependency-cruiser.cjs
```

Node 24, pnpm 12.26.0 (run through `npx -y pnpm@12.26.0`), TypeScript 6.0.3 (do not bump to 7; dependency-cruiser 18
cannot parse it). Full details: [docs/dev-setup.md](docs/dev-setup.md). Environment variables:
[docs/env-reference.md](docs/env-reference.md).

## Architecture rules

`.dependency-cruiser.cjs` enforces rules R1-R12 (report section 15). In short: `domain` and `analytics` are pure,
providers depend only on `provider-sdk` and `domain` and never on each other, `web` imports no server code,
packages never import `apps/*`, and there are no cycles. Two rules dependency-cruiser cannot see are checked by scripts:

- `node scripts/check-provider-literals.mjs` (R12): no `"github"`, `"bitbucket"` or `"gitlab"` string literals outside
  `packages/provider-*`, `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/` (fixtures excepted).
- `node scripts/check-no-fetch.mjs` (R10): no global `fetch(` in `apps/server/src` or `packages/*`, except
  `packages/provider-sdk/src/http/`. Outbound HTTP goes through the provider-sdk `HttpClient`.

CI runs all of these, plus a self-test that plants a forbidden import and expects depcruise to fail.

## How to add a provider (outline; report section 9.7)

1. Write the research file first: a capability table per `CapabilityKey` (native, computed, unavailable) with endpoint
   and caveat, plus date semantics, pagination, rate limits, token lifetimes, minimal read-only scopes, revocation.
2. Create `packages/provider-<id>` depending only on `@odw/provider-sdk` and `@odw/domain`.
3. Write the `ProviderManifest` (contract version range, auth methods with `forbiddenScopes`, static capabilities,
   `allowedRoutes`, rate buckets, stability).
4. Implement `AuthStrategy`, `validateConnection()` and `resolveCapabilities()`.
5. Implement the streams as `AsyncIterable<Page<T>>` returning DTOs only; reduce diff data to sums inside the adapter.
6. Implement `classify()` for every documented error shape, including "200 with errors".
7. Record fixtures with redaction (below) and pass the `@odw/provider-sdk/testkit` suite.
8. Register the adapter with one new entry in the import map in `apps/server/src/providers.ts`.
9. Document setup (app registration or token creation, scopes), capabilities and privacy notes.
10. A provider PR must not touch `packages/{analytics,domain,reports,db,sync}`, other providers, or `apps/web/src/**`
    outside `capability-presentation/`. A needed change requires an ADR and a contract version bump.

## Fixture redaction rules

Fixtures live under `fixtures/` and must never contain real credentials or real data.

- Record only from a throwaway account.
- Remove tokens and `Authorization`/`Cookie` headers.
- Replace emails with `user<N>@example.invalid`, names with neutral placeholders, avatar URLs, message and title
  text with fixed lorem, and file paths with generic ones.
- No personal names, emails or home-directory paths anywhere in the repository; use placeholders like
  `you@example.com`.
- Never log tokens or keys, and never put real values in `.env.example`.

## Pull requests

Use conventional commit messages (`fix(scope): ...`). Keep CI green, add tests with behaviour changes, and do not add
TODO placeholders, skipped tests or stub tests.
