# Testing

How ODW is tested, which guards protect its security and architecture rules, and how to run all of it locally.
Development setup (Node, pnpm, the dev server) is in [dev-setup.md](dev-setup.md).

Run every command from the repository root. pnpm is always invoked as `npx -y pnpm@12.26.0` so that the pinned
version is used; TypeScript is pinned to 6.0.3.

## Rules for test data

- **Synthetic data only.** Fixtures use `example.com`, `odw.example.com`, `gitlab.example.com` and `ghe.example.com`
  domains, `admin@example.com`,
  octocat-style logins and `octocat-N@users.noreply.github.com`-style addresses, and documentation IP ranges
  (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`).
- **No real provider calls.** Tests never reach GitHub, GitHub Enterprise Server, Bitbucket or GitLab. Provider behaviour is reproduced with
  [MSW](https://mswjs.io/) handlers serving recorded, scrubbed fixtures.
- **No real credentials.** Tokens in tests are obviously fake strings. `scripts/check-fixtures.mjs` fails the build
  on anything in a fixture that looks like a real token, credential header, real email address or non-documentation
  IP address, and `scripts/ci-credential-guard.mjs` fails it when a provider credential variable is set in CI.
- No `test.skip` or `test.only` in committed code.

## Test layers

| Layer | Tool | Where | What it proves |
|---|---|---|---|
| Unit and property tests | Vitest, [fast-check](https://fast-check.dev/) | `*.test.ts` next to the code in every package and app, plus `scripts/*.test.ts` | Domain rules, analytics, report view models, share redaction, cryptography, configuration parsing, the guard scripts themselves |
| Provider tests | Vitest with MSW | `packages/provider-github`, `packages/provider-bitbucket`, `packages/provider-gitlab` | Pagination, rate-limit and error classification, permission handling, against fixtures only; GitHub also against GitHub Enterprise Server fixtures, GitLab against CE and EE fixtures |
| Sync tests | Vitest with fake providers | `packages/sync` | Frontier walking, resumption, deduplication; property tests generate repository histories |
| Server and read-path tests | Vitest, in-process server | `apps/server/src/**`, `apps/server/src/read-e2e/` | HTTP routes, security headers, CSRF, host checks, login lockout, re-authentication, backup and restore, export and delete |
| Sync end-to-end tests | Vitest with MSW, in-process server | `apps/server/src/sync-e2e/`, `apps/server/src/read-e2e/` | A full sync from fixtures into the database and back out through the read model; P7 adds GitLab EE and CE worlds, a GitHub Enterprise Server world, and a persona test: a GitLab world synced through the real engine must give the same analytics as a provider-neutral `FixtureBuilder` persona on a defined set of metrics |
| Zero-outbound tests | Vitest with MSW | `apps/server/src/read-e2e/zero-outbound.test.ts`, `wrapped-zero-outbound.test.ts` | Dashboard, repository and Wrapped reads are built from the database alone: MSW intercepts every request with no handlers and fails it, a listener counts what reached it, and a positive control proves the counter works |
| Browser end-to-end tests | Playwright (Chromium) with axe | `apps/web/e2e/` | The full app on a real build: setup, sign-in, CSRF, connections, sync, dashboard, Wrapped, monthly reports, sharing and data settings, accessibility, keyboard use, reduced motion, phone layouts, no external requests |
| Container checks | Docker, Bash | `scripts/check-image.sh` | Non-root user, read-only root filesystem, healthy health check, key file and directory modes, loopback-only port, no development packages, `odw admin create` and sign-in through compose |
| Restore drill | Docker, Bash | `scripts/restore-drill.sh` | A backup taken by the running container restores onto an empty data volume and the same admin can sign in again |

The Playwright specs are numbered (`01-setup.spec.ts` onward) and run in order against a server started by
`apps/web/playwright.config.ts` on a fresh data directory. The accessibility specs run axe on the main screens, in light and
dark mode, and fail on any WCAG 2.1 AA violation.

## Guards

Guards are scripts and dependency rules that keep security and architecture decisions from eroding. Each one below
runs in CI except the P7 gate, which is phase-scoped.

| Guard | Command | Enforces |
|---|---|---|
| Dependency rules R1 to R11 | `npx -y pnpm@12.26.0 lint:deps` | Package boundaries in `.dependency-cruiser.cjs` (see [architecture.md](architecture.md)) |
| Provider literals (R12) | `npx -y pnpm@12.26.0 lint:provider-literals` | Provider id literals (`"github"`, `"bitbucket"`, `"gitlab"`) appear only in `packages/provider-*`, `apps/server/src/providers.ts` and `apps/web/src/capability-presentation/` |
| No global fetch (R10) | `npx -y pnpm@12.26.0 lint:no-fetch` | Outbound HTTP goes only through the provider SDK's HTTP client (P1-A11) |
| Credential guard | `npx -y pnpm@12.26.0 ci:credential-guard` | No provider credential variable named in `.env.example` is set in the CI environment |
| Fixture deny-list | `node scripts/check-fixtures.mjs` | Fixtures contain no tokens, credential headers, real emails or real IP addresses |
| Production tree | `node scripts/check-prod-tree.mjs` | `pnpm deploy --prod` output holds built code and production dependencies only |
| Dependency audit | `npx -y pnpm@12.26.0 audit:prod` | No known high or critical vulnerability in production dependencies (P1-A12) |
| Licence audit | `node scripts/check-licenses.mjs` | Every production dependency uses an allow-listed licence (P6-A22) |
| Third-party notices | `node scripts/generate-notices.mjs --check` | `THIRD_PARTY_NOTICES` matches the current production dependencies (P6-A23) |
| P7 abstraction gate (historical, not in CI) | `npx -y pnpm@12.26.0 lint:p7-gate` (`node scripts/check-p7-gate.mjs`) | In the fixed committed range `ODW_P7_BASE..ODW_P7_HEAD` (defaults `b758eaa`, the last commit before P7, and `1b7021a`, the last P7 commit), only `packages/provider-gitlab`, `packages/provider-github`, `apps/web/src/capability-presentation/`, server tests and `apps/server/src/{providers,config,bootstrap}.ts` changed among packages and app sources, and no guard script changed. The working tree and later commits are ignored, so the result does not go stale. It is a historical check of the P7 range and therefore not run in CI. Exit 0 ok, 1 violations, 2 base or head not found (a shallow clone lacks them) |

CI also plants a forbidden import and expects `depcruise` to fail, which proves the dependency rules are active.

## Running everything locally

```sh
npx -y pnpm@12.26.0 install --frozen-lockfile

# Types
npx -y pnpm@12.26.0 typecheck
npx -y pnpm@12.26.0 typecheck:tests
npx -y pnpm@12.26.0 typecheck:web

# Unit, property, provider, sync and server tests
npx -y pnpm@12.26.0 test

# Guards
npx -y pnpm@12.26.0 lint:deps
npx -y pnpm@12.26.0 lint:provider-literals
npx -y pnpm@12.26.0 lint:no-fetch
npx -y pnpm@12.26.0 ci:credential-guard
npx -y pnpm@12.26.0 audit:prod
node scripts/check-fixtures.mjs
node scripts/check-prod-tree.mjs
node scripts/check-licenses.mjs
node scripts/generate-notices.mjs --check

# P7 abstraction gate (needs full git history; not part of CI)
npx -y pnpm@12.26.0 lint:p7-gate

# Browser end-to-end tests (installs Chromium on first use)
npx playwright install --with-deps chromium
npx -y pnpm@12.26.0 e2e

# Container checks and the restore drill (need Docker)
docker build -f docker/Dockerfile -t odw:ci .
npx -y pnpm@12.26.0 check:image
bash scripts/restore-drill.sh odw:ci
```

To run one test file: `npx vitest run packages/reports/src/share/share-build.test.ts`.

## When to add which test

- A new metric or report figure: unit tests for the analytics function, including the "unavailable" and partial
  coverage cases, and a property test when the input space is large.
- A new provider call: an MSW fixture and a test for its error classification; never a live call.
- A new HTTP route: a server test for authentication, CSRF, the host check and response shape; an end-to-end spec if
  it has a screen.
- Anything that adds outbound traffic or a dependency: expect a guard to fail, and record the decision in the report
  amendments before changing the guard.
