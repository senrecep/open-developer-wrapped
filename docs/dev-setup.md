# Development setup

## Toolchain

- Node 24 locally (`.nvmrc`); the container image uses `node:26-trixie-slim`. CI tests both.
- pnpm 12.26.0. The global pnpm may be older, so run it as `npx -y pnpm@12.26.0 <args>`
  (Node 25+ images have no corepack, so the Dockerfile uses `npm i -g pnpm@12.26.0`).
- TypeScript is pinned to 6.0.3. Do not move to 7 yet: dependency-cruiser 18 cannot parse code with TypeScript 7.0.

## Commands

```sh
npx -y pnpm@12.26.0 install --frozen-lockfile
npx tsc -b                                   # typecheck all packages and apps/server
npx -y pnpm@12.26.0 --filter @odw/web build  # SPA build (vite)
npx vitest run                               # unit tests (also scripts/**)
npx depcruise apps packages --config .dependency-cruiser.cjs
node scripts/check-provider-literals.mjs     # R12, TypeScript AST
node scripts/check-no-fetch.mjs              # R10, any reference to the global fetch
node scripts/ci-credential-guard.mjs
npx -y pnpm@12.26.0 dev                      # server in watch mode
```

Relative imports need a `.js` suffix (NodeNext). Workspace packages expose the `@odw/source` export condition so
tests and `tsx` read TypeScript sources directly.

## Dependency rules

`.dependency-cruiser.cjs` encodes rules R1-R12 from the architecture report (section 15). It must stay green.
The CI "planted bad import" step proves it still fails when `packages/analytics` imports `packages/db`.

## End-to-end tests

Playwright (`@playwright/test`) drives the built server and SPA:

```sh
cd apps/web
npx playwright install --with-deps chromium
npx playwright test
```

`apps/web/playwright.config.ts` is the only Playwright config, so run it from `apps/web` (or `npx -y pnpm@12.26.0 e2e`
from the repository root).

## Docker

```sh
docker build -f docker/Dockerfile -t odw:dev .
docker compose -f docker/compose.yaml up
docker compose -f docker/compose.yaml exec odw odw admin create   # first admin
bash scripts/check-image.sh odw:dev                               # image runtime checks, as in CI
```

`scripts/check-image.sh` starts the image through `docker/compose.yaml` under its own compose project on host port
`ODW_HOST_PORT` (default 3999) and removes its containers and volumes afterwards. It asserts a non-root user, a
read-only root filesystem, a healthy healthcheck, `/secrets` 0700 with the key file 0600, a loopback-only port, no
sources, tests, source maps or dev-only packages in the image, and `odw admin create` followed by a sign-in.
CI also runs `pnpm audit --prod --audit-level high` (fails on high or critical advisories).
