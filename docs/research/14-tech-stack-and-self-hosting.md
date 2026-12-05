# 14 - Technology Stack & Self-Hosting Research (Phase 0 research)

- Status: research only. This file contains no implementation code. Config snippets are illustrative fragments.
- Date: 2026-12-05
- Scope: a greenfield, TypeScript-first app that self-hosts with Docker Compose (BRIEF §13, §19 item 14). Thirteen decision areas follow, each with a decision table and a recommendation.
- Tag legend (same as sibling files):
  - **[Verified]**: read during this task in an official doc, the npm registry entry, or a package tarball/source file. The URL or command is given.
  - **[Inferred]**: my reasoning from verified facts. No source states it.
  - **[Unverified/Assumption]**: I could not confirm it from a primary source. These also appear in §15 Open questions.
- Registry evidence: versions and declared licences come from `npm view <pkg> version license` against registry.npmjs.org on 2026-12-05 (`https://registry.npmjs.org/<pkg>`). The `license` field is **declared metadata**, not a reviewed LICENSE file. §13 adds a transitive audit.
- Runtime baseline: Node.js **v26 "Lithium"** (first released 2026-05-05) and **v24 "Krypton"** are both listed as **LTS**. v27 is Alpha. **[Verified]** [nodejs.org previous releases](https://nodejs.org/en/about/previous-releases)
- Fact-check pass (2026-12-05): an independent re-check of registry metadata, tarballs and official docs. Changes are marked "(corrected in fact-check)" or "(added in fact-check)". See the "Fact-check log" at the end.

---

## 0. TL;DR - recommended stack

| Area | Recommendation | Main reason | Licence | Tag |
|---|---|---|---|---|
| Runtime | Node 26 LTS (support 24 LTS as a floor) | Both are LTS. Vitest 5 needs Node >= 22.12 and better-sqlite3 13 needs Node >= 22 | MIT | [Verified] ([Node](https://nodejs.org/en/about/previous-releases), [Vitest](https://vitest.dev/guide/), `npm view better-sqlite3 engines`) |
| App framework | **Hono API + Vite React SPA in one Node process, with the sync worker in the same process** (default). Next.js 16 standalone is the documented alternative | Long-running worker, one container, explicit auth middleware. The app is single-user with no public SSR pages | MIT | [Inferred] from §1 evidence |
| DB | **SQLite (better-sqlite3 13, WAL)** default. PostgreSQL (`pg`) optional and **deferred** until it is a stated requirement | Single-user and zero-ops. Backups are a file copy. Two schemas/migration sets is a real cost | MIT | [Verified]/[Inferred] §2 |
| ORM | **Drizzle ORM 0.45.x (pin `latest`), SQLite dialect**. Keep DB access behind repository interfaces. Re-evaluate at Drizzle 1.0 stable | Typed schema, generated SQL migrations. No tool offers one schema for both dialects | Apache-2.0 (orm), MIT (kit) | [Verified] §3 |
| Jobs | **Custom `jobs` table + in-process runner + `croner`** for schedules | Portable SQL. No Redis. pg-boss and graphile-worker are Postgres-only | MIT | [Verified] §4 |
| GitHub client | `@octokit/core` + `plugin-throttling` + `plugin-retry` + `plugin-paginate-rest` + `plugin-paginate-graphql` | Official, follows GitHub's rate-limit guidance | MIT | [Verified] §5 |
| Bitbucket client | Thin hand-written client on native `fetch`. Optionally generate types with `openapi-typescript` from the **OpenAPI 3.0 file `swagger.v3.json`** that the REST intro page links. The "canonical" `swagger.json` is Swagger **2.0**, which openapi-typescript 7 does not accept (corrected in fact-check) | No official TS SDK found in docs. Atlassian publishes `swagger.json` (2.0) and `swagger.v3.json` (3.0.0) | MIT | [Verified]/not-found §5 |
| App login | **Better Auth** (email+password, passkey plugin), single-admin bootstrap. Provider connections live in separate tables, **not** Better Auth `account` | Maintained. Auth.js is now under Better Auth and Lucia is deprecated | MIT | [Verified] §6 |
| Secrets at rest | AES-256-GCM (`node:crypto`), 12-byte random IV, 16-byte tag, AAD = record identity, versioned key ring from `APP_ENCRYPTION_KEY(S)` | No dependency. Rotation by key id | n/a (Node core) | [Verified] API / [Inferred] design §7 |
| Charts | **Apache ECharts 6** (tree-shaken) for charts and calendar heatmap. Hand-rolled SVG heatmap for share cards. **Motion** for story transitions | ECharts has calendar + heatmap and zero-dependency SVG SSR. Recharts has no heatmap | Apache-2.0 / MIT | [Verified] §8 |
| Share image / PDF | **Client-side `modern-screenshot`** (PNG) + print CSS for PDF. Server-side satori+resvg is **opt-in only** and needs approval of an MPL-2.0 exception | Data never leaves the browser and no extra licence class | MIT | [Verified] §9 |
| Monorepo | **pnpm workspaces** (no Turborepo at start) + **dependency-cruiser** for boundaries in CI | Fewest moving parts. `turbo boundaries` is experimental | MIT | [Verified] §10 |
| Tests | Vitest 5, MSW (`msw/node`), fast-check, Playwright | Standard and permissive | MIT / Apache-2.0 | [Verified] §11 |
| Docker | Multi-stage `node:26-*-slim`, `USER node` (uid 1000), `--init`/tini, `HEALTHCHECK`, `/data` volume, Compose profile `postgres`, amd64+arm64 | Official image guidance. better-sqlite3 ships linux-arm64/musl prebuilds in the tarball | - | [Verified] §12 |
| Project licence | **Apache-2.0** (MIT acceptable) | Explicit patent grant with a litigation-termination clause. All recommended runtime deps are permissive | - | [Verified] text / [Inferred] choice §13 |

---

## 1. App framework

### Evidence

| Fact | Tag / source |
|---|---|
| Next.js `latest` = 16.5.0, MIT, `engines.node >=20.9.0`. `sharp` is an **optional dependency** of `next` | [Verified] `npm view next version license engines optionalDependencies` |
| `output: 'standalone'` creates `.next/standalone` with a minimal `server.js`. It "does not copy the `public` or `.next/static` folders by default". In monorepos you set `outputFileTracingRoot`. Native or runtime assets may need `outputFileTracingIncludes` | [Verified] [Next output docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/output) |
| Standalone copies `.env`/`.env.production` into the output. Docs advise non-secret defaults only, with secrets supplied at runtime | [Verified] same page |
| `instrumentation.ts` `register()` "will be called **once** when a new Next.js server instance is initiated". Node-only code must be guarded by `NEXT_RUNTIME === 'nodejs'` | [Verified] [Next instrumentation guide](https://nextjs.org/docs/app/guides/instrumentation) |
| Next's Background Jobs guide: `after()` is best-effort and lost on crash. For durable jobs on "Node.js server or Docker container: Use the Postgres World. Its worker needs a long-running process, which you start from `instrumentation.ts`". The local World "is meant for development" | [Verified] [Next background jobs guide](https://nextjs.org/docs/app/guides/background-jobs) |
| Self-hosting guide recommends a reverse proxy. Multi-instance needs `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, a shared cache, and a `deploymentId` | [Verified] [Next self-hosting guide](https://nextjs.org/docs/app/guides/self-hosting) |
| On glibc, Image Optimization "may require additional configuration … to prevent excessive memory usage". It can be disabled (`unoptimized`) | [Verified] same page |
| React Router `latest` = 8.5.3 (v7 line is the `version-7` tag). Framework Mode "wraps Data Mode with a Vite plugin" and offers SPA/SSR/static strategies | [Verified] `npm view react-router dist-tags`, [RR modes](https://reactrouter.com/start/modes) |
| SvelteKit 3.5.0. `adapter-node` builds a Node server (`node build`), handles SIGTERM/SIGINT with `SHUTDOWN_TIMEOUT` (default 30 s), and exports `handler.js` for custom servers | [Verified] [adapter-node](https://svelte.dev/docs/kit/adapter-node), npm |
| Hono 4.13.23 MIT. Runs on Node through `@hono/node-server` (`serve(app)`, `serveStatic`). `serve()` returns the `node:http` server, so you implement graceful shutdown yourself | [Verified] [Hono Node docs](https://hono.dev/docs/getting-started/nodejs), npm |
| Fastify 5.12.8 MIT. Vite 8.4.1 MIT | [Verified] npm |
| (added in fact-check) Hono has a **5.0.0-rc.1** on its `next` dist-tag, so a Hono major upgrade is coming, the same kind of churn held against options B/C. The Node guide shows the graceful-shutdown pattern (`server.close()` on SIGINT/SIGTERM) and requires Node > 18.x | [Verified] `npm view hono dist-tags`, [Hono Node docs](https://hono.dev/docs/getting-started/nodejs) |

### Decision table

| Option | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|
| **A. Hono (API) + Vite React SPA, one Node process; worker started in `main.ts`** | You own the process entry, so the worker, scheduler, graceful shutdown and DB connection share one lifecycle. Tokens stay on the server because the SPA only sees JSON DTOs. Explicit auth middleware on every `/api/*` route. Small image with no `sharp`/standalone tracing. Charts and story animations are client-side anyway | No SSR, which matters little for an authenticated single-user dashboard with no public profile pages (BRIEF §11 forbids a hosted profile). You build routing/data-loading conventions yourself (React Router data mode or TanStack Router). Fewer contributors know the exact setup than know Next | MIT (hono, vite, react, react-router) | **Recommended default** [Inferred] |
| B. Next.js 16 App Router, `output: 'standalone'`, worker from `instrumentation.ts` (or as a 2nd process) | Most familiar to contributors. Server Components keep tokens server-side by default. Route handlers and server actions. Officially documented self-hosting For Node/Docker the Next guide names only the Workflow **Postgres World**. That is the only Vercel-maintained self-hosted World. Community Worlds exist (MySQL, MongoDB, Redis, NATS and others), but none is a self-hosted SQLite World, so it does not fit SQLite-default (corrected in fact-check). Running our own worker from `register()` couples the worker to the web server lifecycle. A **separate** worker entry is not part of `.next/standalone` tracing and needs its own bundle **[Inferred]**. Server actions are public POST endpoints, so each needs an auth check **[Inferred]**. Optional `sharp` pulls LGPL-3.0 libvips (§13). Faster major-version churn | MIT | **Acceptable alternative.** Choose it if contributor familiarity outweighs runtime simplicity |
| C. React Router v8 framework mode + custom server | SSR + loaders/actions with a Vite build. Custom server could host the worker | Two majors (v7→v8) in about a year means churn. Custom-server integration for v8 not verified this session | MIT | Not recommended now [Unverified: custom-server details] |
| D. SvelteKit 3 + adapter-node | Clean Node build, graceful shutdown built in, `handler.js` allows a custom server that hosts the worker | Smaller React-chart/animation ecosystem. Team and brief lean React/TS | MIT | Viable, not recommended (ecosystem fit) |
| E. Fastify API + Vite SPA | Like A, with a mature Node plugin ecosystem (cookies, rate-limit, static) | Node-specific request model. Hono's Web-standard `Request/Response` fits Better Auth's handler style. Better Auth documents a Hono integration (`auth.handler(c.req.raw)`) **[Verified]** [Better Auth Hono](https://www.better-auth.com/docs/integrations/hono) (corrected in fact-check, previously [Unverified]) | MIT | Equal to A. Pick one in the architecture doc |

**Token-never-to-frontend.** All options satisfy it only if provider calls run server-side and DTOs never include credentials. Enforce it structurally: the credential repository lives in a server-only package that the web client package cannot import, checked by dependency-cruiser (§10). **[Inferred]**

---

## 2. Database

### Evidence

| Fact | Tag / source |
|---|---|
| better-sqlite3 13.2.0 MIT, `engines.node >=22`. The npm tarball **bundles prebuilt binaries** `prebuilds/linux-x64.node`, `linux-arm64.node`, `linuxmusl-x64.node`, `linuxmusl-arm64.node`, darwin/win32. Install needs no compiler on those targets | [Verified] `npm pack better-sqlite3@13.2.0 && tar tzf` |
| better-sqlite3 default busy `timeout` = **5000 ms** (`'timeout' in options ? options.timeout : 5000`) | [Verified] `package/lib/database.js` line 40 in the 13.2.0 tarball |
| `node:sqlite` is "Stability: 1.2 – Release candidate", promoted from experimental in v25.7.0. Docs are for Node v26.14.0. It has `backup(sourceDb, path)`. Its `timeout` (busy timeout) **defaults to 0**. (added in fact-check) The class is now `Database`; "`DatabaseSync` is a deprecated alias for `Database`" (DEP0210), so any future `node:sqlite` code should use `Database` | [Verified] [Node sqlite docs](https://nodejs.org/api/sqlite.html) |
| `@libsql/client` 0.18.0 MIT depends on native `libsql` | [Verified] `npm view @libsql/client dependencies` |
| WAL: "readers do not block writers and a writer does not block readers". "There can only be one writer at a time". "All processes using a database must be on the same host computer; WAL does not work over a network filesystem". A long-running reader can stall checkpoints and grow the WAL | [Verified] [sqlite.org/wal.html](https://www.sqlite.org/wal.html) |
| `VACUUM INTO 'file'` produces a "consistent snapshot" of a live database. "The backup API uses fewer CPU cycles and can be executed incrementally" | [Verified] [sqlite.org VACUUM](https://www.sqlite.org/lang_vacuum.html) |
| Litestream: Apache-2.0, "Streaming replication for SQLite". Latest release v0.5.19 (2026-12-02). Replicates WAL to file/S3 and other backends | [Verified] [GitHub repo](https://github.com/benbjohnson/litestream), `gh api …/releases/latest` |
| `pg` 8.23.1 MIT. `postgres` (postgres.js) 4.2.0 is **Unlicense** | [Verified] npm |

### Decision table

| Option | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|
| **SQLite via better-sqlite3 13** | Zero extra services. One file on the `/data` volume. Synchronous API suits a single-writer worker. Bundled arm64/musl prebuilds. 5 s busy timeout by default. `.backup()` available | One writer at a time. Not for network filesystems. Native addon (prebuilt) | MIT | **Default** |
| SQLite via `node:sqlite` | No native dependency at all | Release-candidate stability. Busy timeout defaults to 0. Drizzle 0.45.x has **no** `node-sqlite` driver (only the 1.0 RC line does, see §3) | MIT (Node) | Revisit when stable and Drizzle 1.0 ships |
| SQLite via libsql | Turso/remote option | Extra native dep. Remote features not needed | MIT | Not needed |
| PostgreSQL (`pg`) | Concurrent writers. Multi-user future. Ecosystem queues (pg-boss) | Extra container, ops and backups. Doubles schema/migration and CI work (§3) | MIT (`pg`), PostgreSQL Licence (server) | **Optional, deferred**. Compose profile reserved (§12) |

**Concurrency model with the worker [Inferred].** With option 1-A (one process), one better-sqlite3 connection serves both API and worker, so there is no cross-process locking. Run sync as many short write transactions (per page/batch), not one long transaction. Readers keep serving the dashboard under WAL. If the worker is later split into a second container, both containers must mount the **same local volume on the same host** (the WAL same-host rule) and keep the 5 s busy timeout.

**Backups [Inferred from verified primitives].** (1) A built-in `POST /api/admin/backup` or CLI that calls `db.backup()` (or `VACUUM INTO`) to `/data/backups/<ts>.db` and then runs `PRAGMA integrity_check`. (2) Document an optional Litestream sidecar for continuous replication. (3) Restore = stop the container and replace the file. The `APP_ENCRYPTION_KEY` must be backed up **separately**: a DB backup without the key cannot decrypt stored tokens, which is a feature.

---

## 3. ORM / query layer

### Evidence

| Fact | Tag / source |
|---|---|
| drizzle-orm `latest` = **0.45.4** (Apache-2.0). drizzle-kit `latest` 0.31.11 (MIT). `rc` = **1.0.0-rc.6**, `beta` = 1.0.0-beta.22 | [Verified] `npm view drizzle-orm dist-tags` |
| Drizzle release log: v1.0.0-rc.6 (Nov 20 2026) has "breaking changes to codecs and migrations". rc.5 Oct 21, rc.4 Jun 27. **No stable 1.0** | [Verified] [Drizzle latest releases](https://orm.drizzle.team/docs/latest-releases) |
| Drizzle docs (v1.0 docs): "there is no such thing as a common table object in drizzle". You choose `pgTable` / `sqliteTable` per dialect | [Verified] [Drizzle schema docs](https://orm.drizzle.team/docs/sql-schema-declaration) |
| Drizzle v1 docs list SQLite drivers `drizzle-orm/libsql`, `drizzle-orm/node-sqlite`, `drizzle-orm/better-sqlite3` | [Verified] [Drizzle SQLite get-started](https://orm.drizzle.team/docs/get-started-sqlite) |
| The **0.45.4 tarball** contains `better-sqlite3/`, `libsql/`, `node-postgres/`, `postgres-js/` drivers but **no `node-sqlite/`** | [Verified] `npm pack drizzle-orm@0.45.4 && tar tzf` |
| Prisma: "You can only have **one** `datasource` block in a schema" with a single `provider`. `prisma-client` is the default generator in Prisma ORM 7 | [Verified] [Prisma schema reference](https://www.prisma.io/docs/orm/reference/prisma-schema-reference) |
| Prisma registry state: `prisma` CLI `latest` = **8.0.0-rc.40**, while `@prisma/client` `latest` = **7.10.1** (Apache-2.0) | [Verified] `npm view prisma dist-tags` |
| Kysely 0.29.9 MIT. Core dialects: PostgreSQL, MySQL, MSSQL, SQLite, PGlite. Community dialects include node-native SQLite and libSQL | [Verified] [Kysely dialects](https://kysely.dev/docs/dialects), npm |
| Kysely migrations: `up`/`down` with `Kysely<any>` and a `Migrator`. The CLI (kysely-ctl) is "not part of the core". The examples use different column types per dialect (`serial`/`now()` vs `integer`/`CURRENT_TIMESTAMP`) | [Verified] [Kysely migrations](https://kysely.dev/docs/migrations) |
| Better Auth depends on Kysely (`^0.28.17 \|\| ^0.29.0`) and ships Drizzle/Prisma/Kysely adapters. Its CLI `migrate` works only with the built-in Kysely adapter. For Drizzle, `generate` produces the schema and you migrate with Drizzle | [Verified] `npm view better-auth dependencies`, [Better Auth DB docs](https://www.better-auth.com/docs/concepts/database) |

### Decision table

| Option | One schema for SQLite + PG? | Migrations | Footprint | Licence | Verdict |
|---|---|---|---|---|---|
| **Drizzle 0.45.x** | **No**. Two schema modules (`sqliteTable` / `pgTable`). Query code is typed against each table object | `drizzle-kit generate` produces SQL files per dialect. The migrator runs at startup | Small runtime, no codegen step for the client **[Unverified: no size measurement made]** | Apache-2.0 / MIT | **Recommended** (SQLite-only v1). Pin `0.45.x`. Plan a 1.0 upgrade after stable, because rc.6 broke migrations |
| Drizzle 1.0 RC | No (same model) | Changing during the RC | - | Apache-2.0 | Do not adopt the RC for a new OSS project |
| Prisma 7 / 8-RC | **No**. One datasource per schema | `prisma migrate`, per provider | Codegen step. CLI on the 8.0 RC line | Apache-2.0 | Not recommended (CLI/client version split, codegen, single provider) |
| Kysely | **Partly**. One typed `Database` interface and the same query-builder code for both dialects. Migrations are hand-written per dialect | Hand-written `up/down` | Small, no codegen required | MIT | **Best fit if PostgreSQL becomes a v1 requirement** |

**Cost of dual-dialect support (any tool) [Inferred]:** two schema or migration sets, a CI matrix (SQLite + PG service), dialect-specific types (timestamps, JSON, booleans), and tests for both. Recommendation: ship v1 SQLite-only. Put all SQL behind repository interfaces in `packages/db` so analytics and providers never import the ORM. Revisit PG (and Drizzle vs Kysely) only if multi-user or HA becomes a requirement.

---

## 4. Background jobs without Redis

### Evidence

| Fact | Tag / source |
|---|---|
| pg-boss 12.41.0 MIT requires "PostgreSQL 13 or higher" and relies on `SKIP LOCKED` | [Verified] [pg-boss README](https://github.com/timgit/pg-boss) |
| graphile-worker 0.18.1 MIT uses PostgreSQL with `LISTEN/NOTIFY`. No non-Postgres support mentioned | [Verified] [graphile-worker docs](https://worker.graphile.org/docs) |
| croner 11.0.1 MIT: "Zero dependencies". `timezone` option. `protect` "will block new triggers as long as an old trigger is in progress". `pause/resume/stop`. `catch` | [Verified] [croner README](https://github.com/Hexagon/croner) |
| bree 9.2.9 MIT (worker-thread based scheduler) | [Verified] npm (features not reviewed) |
| SQLite supports `RETURNING` since 3.35.0 (2021-03-12). It is a clause that "can optionally appear near the end of top-level DELETE, INSERT, and UPDATE statements" (corrected in fact-check: the "not as a subquery" wording was not on the page) | [Verified] [sqlite.org RETURNING](https://www.sqlite.org/lang_returning.html) |
| Next's Workflow SDK (`workflow` 5.9.0, Apache-2.0). For a Node server or Docker container, the Next guide recommends the **Postgres World** (a long-running worker started from `instrumentation.ts`). The Worlds catalogue lists Postgres as the only Vercel-maintained self-hosted World, plus about 20 community Worlds (MySQL, MongoDB, Redis/BullMQ, NATS, AWS, Azure and others). None is a self-hosted SQLite World (corrected in fact-check: earlier text said "Postgres World only") | [Verified] [Next background jobs](https://nextjs.org/docs/app/guides/background-jobs), [Workflow Worlds](https://workflow-sdk.dev/worlds), npm |

### Decision table

| Option | Portable SQLite+PG | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|---|
| **Custom `jobs` table + in-process runner + croner** | Yes (plain SQL: claim with `UPDATE … SET status='running', lease_until=… WHERE id=? AND status='queued'`, then check the affected row count) | Fully owned. Fits sync semantics (checkpoints per provider/repo, cancellation, partial failure, BRIEF §10). Single worker process, so no SKIP LOCKED needed. Restart-safe through leases | About 300-500 LOC to write and test **[Inferred]** | MIT (croner) | **Recommended** |
| pg-boss / graphile-worker | No (PG only) | Mature retries/cron | Forces Postgres | MIT | Only if PG becomes the default |
| Workflow SDK | No (no self-hosted SQLite World) | Durable steps | The Vercel-maintained self-host path is Postgres. Other self-hosted Worlds are community-maintained and need MySQL/Mongo/Redis/NATS (corrected in fact-check). Adds framework coupling. Its execution route is unauthenticated by default | Apache-2.0 | No |
| bree | Yes (no DB) | Worker threads | No persistence. Jobs are lost on restart | MIT | No |
| `after()` (Next) | n/a | Trivial | Best-effort, "work that has not finished is lost" | MIT | No |

**Design notes [Inferred]:** job kinds `sync.full`, `sync.incremental`, `analytics.recompute`. Use idempotent upserts keyed by `(provider, external_id)`. Use `p-limit`/`p-queue` (MIT, [Verified] npm) for per-provider concurrency. Cancel with `AbortController`, passed down to fetch/Octokit. A croner schedule enqueues jobs and does not run them inline (use `protect: true`). Cap and log rate-limit sleeps as job state so the UI can show "waiting for GitHub rate limit until 14:05".

---

## 5. HTTP clients for providers

| Fact | Tag / source |
|---|---|
| `@octokit/core` 7.0.8, `plugin-throttling` 11.0.5, `plugin-retry` 8.1.1, `plugin-paginate-rest` 16.0.0, `plugin-paginate-graphql` 6.0.0, all MIT | [Verified] npm |
| plugin-throttling "Implements all recommended best practices to prevent hitting secondary rate limits". It requires `onRateLimit` and `onSecondaryRateLimit` handlers and uses `bottleneck/light` (no Redis) by default. Redis is needed only for clustering | [Verified] [plugin-throttling README](https://github.com/octokit/plugin-throttling.js) |
| plugin-retry retries "server 4xx/5xx responses except 400, 401, 403, 404, 410, 422, and 451", 3 retries by default | [Verified] [plugin-retry README](https://github.com/octokit/plugin-retry.js) |
| `octokit.graphql.paginate` needs a single `$cursor` variable and `pageInfo`. It "only supports pagination of a single resource". No nested pagination | [Verified] [plugin-paginate-graphql README](https://github.com/octokit/plugin-paginate-graphql.js) |
| Bitbucket: "Bitbucket uses the Open API Specification … Our OAI specification schema is hosted at https://api.bitbucket.org/swagger.json". The page points to generic swagger tooling. **No official JS/TS SDK is mentioned** | [Verified] spec statement. SDK = **not found in docs** ([Bitbucket REST intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/)) |
| Bitbucket intro: "App passwords are deprecated. Use API tokens." **(corrected in fact-check: "deprecated" understates it.)** Atlassian's deprecation notice set brownouts from 2026-06-09 to 2026-07-27 and "app passwords will be fully removed on July 28, 2026 … app passwords will no longer work". As of this file's date they are **end-of-life**, so the client must support only API tokens (Basic auth with Atlassian email + token) and OAuth 2.0 | [Verified] same page, [Atlassian deprecation notice: app password brownout schedule](https://community.atlassian.com/forums/Bitbucket-articles/Deprecation-notice-Bitbucket-Cloud-app-password-brownout/ba-p/3237429) |
| `https://api.bitbucket.org/swagger.json` (≈894 KB) and `https://dac-static.atlassian.com/cloud/bitbucket/swagger.v3.json` (≈1.39 MB) both return HTTP 200 | [Verified] `curl -sI` 2026-12-05 |
| (added in fact-check) `swagger.json` declares `"swagger": "2.0"` and `swagger.v3.json` declares `"openapi": "3.0.0"`. Both have 173 paths. The intro page links the v3 file as its spec download (`swaggerUrl: /cloud/bitbucket/swagger.v3.json`) | [Verified] downloaded both files and parsed them, 2026-12-05. Link found in the [REST intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/) page HTML |
| (added in fact-check) openapi-typescript "Supports OpenAPI 3.0 and 3.1". "OpenAPI 2.x is supported with versions 5.x and previous". So types must come from `swagger.v3.json`, not the canonical 2.0 `swagger.json` | [Verified] [openapi-typescript intro](https://openapi-ts.dev/introduction) |
| `openapi-typescript` 7.13.0 MIT, `openapi-fetch` 0.17.0 MIT, `undici` 8.14.1 MIT | [Verified] npm |

| Option | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|
| **GitHub: `@octokit/core` + throttling + retry + paginate-rest + paginate-graphql** | Official. Rate-limit handling encoded. Typed endpoints. Composable (no full `octokit` bundle) | GraphQL paginate can't do nested pagination, so nested connections need manual loops | MIT | **Recommended** |
| GitHub: plain fetch | No deps | Re-implements secondary-limit and retry semantics | - | No |
| **Bitbucket: thin `fetch` client + zod validation, types optionally generated from `swagger.v3.json` with `openapi-typescript`** | Matches the provider-adapter boundary. Spec is official | Spec may lag runtime behaviour. Handle `next`-URL pagination and 429s ourselves | MIT | **Recommended** |
| Bitbucket: community SDKs | - | Unofficial, licence/maintenance unknown **[Unverified]** | ? | Avoid |

Use Node's built-in `fetch` (undici-backed). A direct `undici` dependency is needed only for custom dispatchers such as proxies or keep-alive tuning. **[Inferred]**

---

## 6. Authentication for the self-hosted app itself

**Separation rule [Inferred, from BRIEF §9.4/§9.5]:** *App login* (who may use this instance) and *provider connections* (read-only GitHub/Bitbucket credentials used by the sync engine) are different aggregates in different tables and modules. Do **not** model GitHub/Bitbucket connections as Better Auth "social sign-in accounts". Provider OAuth flows live in `packages/providers-*` with their own state/PKCE handling and encrypted token storage (§7).

| Fact | Tag / source |
|---|---|
| Lucia: "Lucia was deprecated in March 2025". npm `lucia` 3.2.2 carries a deprecation message. The site now offers a single-file session reference implementation | [Verified] [lucia-auth.com](https://lucia-auth.com/), `npm view lucia deprecated` |
| Auth.js is "now being maintained and overseen by Better Auth team" (2025-09-22). Security patches continue. The post "strongly recommend[s] new projects to start with Better Auth" | [Verified] [Better Auth blog](https://better-auth.com/blog/authjs-joins-better-auth) |
| `next-auth` latest 4.24.15 (ISC). v5 is still `beta` (5.0.0-beta.32). `@auth/core` 0.41.3 (ISC) | [Verified] npm dist-tags |
| better-auth 1.7.29 MIT. Telemetry is "optional, transparent, and disabled by default". `BETTER_AUTH_TELEMETRY=0` disables it. Its `@better-auth/telemetry` package is still a runtime dependency | [Verified] [Better Auth telemetry](https://www.better-auth.com/docs/reference/telemetry), npm deps |
| Better Auth hashes passwords with scrypt by default (8-128 chars) | [Verified] [email-password docs](https://www.better-auth.com/docs/authentication/email-password) |
| Passkey plugin `@better-auth/passkey` (MIT, 1.7.29) is "powered by SimpleWebAuthn". It needs a `passkey` table. `rpID`/`origin` must be exact | [Verified] [passkey docs](https://www.better-auth.com/docs/plugins/passkey), npm |
| `@simplewebauthn/server` 14.1.0 MIT, `arctic` 3.7.0 MIT (OAuth clients) | [Verified] npm |
| (added in fact-check) Options reference: `emailAndPassword.disableSignUp`, "Disable email and password sign up (default: `false`)". `telemetry` "(default: `false`)" | [Verified] [Better Auth options](https://www.better-auth.com/docs/reference/options) |
| (added in fact-check) An official Hono integration page exists. Mount it with `app.all("/api/auth/*", (c) => auth.handler(c.req.raw))`. Register CORS middleware before it with an explicit origin (not `*`) when credentials are on, and add the origin to `trustedOrigins` | [Verified] [Better Auth Hono integration](https://www.better-auth.com/docs/integrations/hono) |

| Option | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|
| **Better Auth** (email+password + passkey plugin, sign-up closed after first admin) | Maintained, framework-agnostic. Sessions, rate limiting and passkeys included. Drizzle adapter + schema generation | Heavier than needed for one user. Generic user/account tables. `emailAndPassword.disableSignUp` and an official Hono integration both exist **[Verified]** (corrected in fact-check, previously [Unverified]). The "first admin signs up, then sign-up closes" bootstrap is still **[Inferred]**: the flag is static config, so the bootstrap needs either a CLI/seed step or a config flip after setup | MIT | **Recommended** |
| Hand-rolled session cookie (Lucia-style reference) + scrypt + optional SimpleWebAuthn | Minimal, fully understood. No vendor coupling | Security-sensitive code we own and must test (CSRF, session fixation, rotation) | MIT deps | Fallback if Better Auth's footprint is rejected |
| Auth.js | Familiar to Next users | Now in maintenance under Better Auth. v5 still beta | ISC | No |
| Lucia | - | Deprecated | MIT | No |
| No auth ("localhost mode") | Zero friction on a LAN | Unsafe when internet-exposed (BRIEF §9.5) | - | Allow only with an explicit `AUTH_MODE=none` and a startup warning, bound to 127.0.0.1 **[Inferred]** |

---

## 7. Credential encryption at rest

| Fact | Tag / source |
|---|---|
| GCM in `createCipheriv`: "`authTagLength` … defaults to 16 bytes". "IVs typically do not have to be secret and can be transmitted with the ciphertext". Requirements depend on the algorithm | [Verified] [Node crypto](https://nodejs.org/api/crypto.html) |
| `cipher.setAAD()` must precede `update()`. `decipher.final()` throws if the tag is missing or the ciphertext was tampered with | [Verified] same |
| Since **v26.0.0**, GCM tag lengths other than 128 bits without explicit `authTagLength` are "not allowed anymore" | [Verified] same (`decipher.setAuthTag` history) |
| `crypto.hkdf`/`hkdfSync` (RFC 5869) and `randomBytes` exist in `node:crypto` | [Verified] same |
| Next.js server-action key must be "base64-encoded … valid AES key length (16, 24, or 32 bytes)", relevant only if Next is chosen | [Verified] [Next self-hosting](https://nextjs.org/docs/app/guides/self-hosting) |

**Recommended design [Inferred]:**

| Element | Choice |
|---|---|
| Algorithm | AES-256-GCM, 12-byte random IV per encryption (`randomBytes(12)`), 16-byte tag (explicit `authTagLength: 16`) |
| Master key | `APP_ENCRYPTION_KEY` = base64 of 32 random bytes. Startup fails if it is missing or the wrong length. Never logged |
| Sub-keys | `hkdfSync('sha256', masterKey, salt=installId, info='odw/provider-token/v1', 32)`, so the master key is never used directly and purposes are separated |
| AAD | `connection_id \|\| provider \|\| field_name \|\| key_id`. This stops ciphertext swapping between rows |
| Stored format | `v1.<keyId>.<iv_b64>.<ct_b64>.<tag_b64>` in a TEXT column |
| Rotation | `APP_ENCRYPTION_KEYS="k2:<b64>,k1:<b64>"` (first = active). Decrypt with any listed key. A `secrets.rotate` job re-encrypts rows with the active key. After it finishes, the old key can be removed |
| Envelope encryption | **Optional / not default.** A per-record DEK wrapped by the KEK only helps when the KEK lives in an external KMS. On a single VPS with an env key it adds complexity for no gain. Leave a `KeyProvider` interface so a KMS/age/Docker-secret provider can be added later |
| Docker secrets | Support `APP_ENCRYPTION_KEY_FILE` (read the key from a file) so Compose `secrets:` can be used **[Inferred]** |
| Disconnect | Delete ciphertext rows (BRIEF §9.4). Provider-side revocation is attempted where the provider supports it (see provider research files) |

---

## 8. Charts, heatmaps and animation

| Fact | Tag / source |
|---|---|
| Recharts 3.11.3 MIT. Its 3.11.3 package ships Area/Bar/Line/Pie/Radar/RadialBar/Scatter/Funnel/Sankey/Sunburst/Treemap components and **no Heatmap/Calendar component**. Depends on Redux Toolkit/immer | [Verified] `npm pack recharts@3.11.3`, `npm view recharts dependencies` |
| ECharts 6.1.0 **Apache-2.0** (deps: tslib, zrender). SSR: `renderToSVGString`, `ssr: true`, a "zero-dependency server-side string based SVG rendering solution", optional <4 KB hydration runtime | [Verified] npm, [ECharts SSR handbook](https://echarts.apache.org/handbook/en/how-to/cross-platform/server/) |
| ECharts calendar heatmap: the official examples repo has `calendar-heatmap.ts` using a `calendar` coordinate with a heatmap series | [Verified] [Apache echarts-examples `calendar-heatmap.ts`](https://apache.googlesource.com/echarts-examples/+/5743f814891088758e986038e655e9207c4c31cf/public/examples/ts/calendar-heatmap.ts) (`calendar: { range: '2016', cellSize: ['auto', 13] }`, series `type: 'heatmap', coordinateSystem: 'calendar'`). This example is from a pinned commit and may predate ECharts 6. (added in fact-check) In the **6.1.0 tarball**, `lib/chart/heatmap/HeatmapSeries.js` declares `dependencies = ['grid', 'geo', 'calendar', 'matrix']` and `HeatmapView.js` handles `coordSys.type === 'calendar'`, so calendar heatmaps are still supported in v6 **[Verified]** `npm pack echarts@6.1.0` |
| visx 4.0.0 MIT (`@visx/heatmap` 4.0.0), low-level d3 + React primitives | [Verified] npm |
| Nivo `@nivo/calendar` 0.99.0 MIT, **last published 2025-05-23** (more than 18 months before this date) | [Verified] `npm view @nivo/calendar time` |
| Observable Plot 0.6.19 **ISC** | [Verified] npm (cell-mark doc returned HTTP 429, so features are not verified) |
| `motion` 15.0.1 MIT ("previously Framer Motion"), import from `motion/react`. `AnimatePresence` enables exit animations. `layout`/`layoutId` | [Verified] npm, [Motion React docs](https://motion.dev/docs/react) |
| `react-calendar-heatmap` 1.10.0 MIT (2025-02), `cal-heatmap` 4.2.4 MIT (last modified 2024-03) | [Verified] npm |

| Option | Heatmap | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|---|
| **Apache ECharts 6** | Calendar coordinate + heatmap | One library for every chart type. Canvas or SVG. SSR to SVG string (reusable for server-side cards). Theming for dark/light | Large package (≈60 MB unpacked on npm). Must tree-shake via `echarts/core` imports **[Inferred]**. Imperative options API | Apache-2.0 | **Recommended** |
| Recharts 3 | None built-in | Idiomatic React, easy | No heatmap. Redux dependency chain | MIT | Acceptable for basic charts, but needs a second library for the heatmap |
| visx 4 | `@visx/heatmap` | Full design control, small pieces | More code per chart | MIT | Good for bespoke story visuals |
| Nivo | `@nivo/calendar` | Ready-made calendar | Stale (no release since 2025-05) | MIT | Avoid (maintenance risk) |
| Observable Plot | cell mark | Concise grammar | Not React-native. Features not verified | ISC | No |
| **Hand-rolled SVG heatmap** (53×7 `<rect>`) | Yes | Trivial, deterministic, works in DOM, print and screenshot. Exact GitHub-like look | Our code | n/a | **Recommended for the Wrapped/share heatmap** |

Animation: **Motion** for story screens (`AnimatePresence` between slides, `layoutId` for shared-element transitions). Respect `prefers-reduced-motion` with a global toggle. Motion's accessibility page documents `<MotionConfig reducedMotion="user" | "always" | "never">` ("user" disables transform and layout animations) and a `useReducedMotion()` hook **[Verified]** [Motion accessibility](https://motion.dev/docs/react-accessibility) (corrected in fact-check, previously [Unverified]). That page imports both from `"framer-motion"`. Importing them from `motion/react` in the `motion` package is **[Inferred]**. Avoid animating chart internals during export (§9).

---

## 9. Share image & PDF generation

| Fact | Tag / source |
|---|---|
| `satori` 0.64.3, `@resvg/resvg-js` 2.6.2, `@vercel/og` 1.0.3 are **MPL-2.0** | [Verified] npm |
| Satori: TTF/OTF/WOFF/WOFF2 fonts. Flexbox/Grid/block layout via Taffy. "**not** a complete CSS implementation". Outputs SVG. For PNG "use Sharp, which draws SVG with librsvg" | [Verified] [satori README](https://github.com/vercel/satori) |
| `sharp` 0.35.6 Apache-2.0, but its `@img/sharp-libvips-*` binaries are **LGPL-3.0-or-later** | [Verified] `npm view sharp`, `npm view @img/sharp-libvips-linux-arm64 license` |
| MPL-2.0 FAQ: copyleft "applies to any files containing MPLed code". Executables may be distributed under your own licence, but you "must inform the recipients where they can get the source for the MPLed code". Combining with BSD/Apache: "Yes to both" (MIT not explicitly addressed) | [Verified] [MPL 2.0 FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) |
| `modern-screenshot` 4.7.0 MIT, "Fork from html-to-image". Outputs PNG/JPEG/WebP/SVG/Blob/canvas. Worker context. "Partial embedding will fail due to CORS" | [Verified] [README](https://github.com/qq15725/modern-screenshot), npm |
| `html-to-image` 1.11.13 MIT, last published 2025-04 | [Verified] npm |
| `@react-pdf/renderer` 4.9.2 MIT. `playwright` 1.65.2 Apache-2.0 | [Verified] npm |
| Fonts: `@fontsource-variable/inter` and `@fontsource/jetbrains-mono` 5.3.0 are **OFL-1.1** | [Verified] npm |

| Option | Where | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|---|
| **`modern-screenshot` of a dedicated share-card DOM node** | Browser | Report data never leaves the browser. Reuses the real React components/fonts. No server deps. Field-selection UI happens before render (BRIEF §11) | Browser rendering differences. Self-host fonts and images on the same origin (CORS) | MIT | **Recommended default** |
| satori + resvg-js (or sharp) | Server | Deterministic output. Shareable `/api/card.png` | **MPL-2.0** (needs exception approval + source-location notice). The sharp path adds LGPL libvips. CSS subset means card components must be re-authored | MPL-2.0 (+LGPL) | **Opt-in later**, only with explicit approval |
| ECharts `renderToSVGString` + client rasterise | Server SVG / client PNG | Same chart engine as UI | Only charts, not full cards | Apache-2.0 | Complementary |
| **PDF: print stylesheet + `window.print()`** | Browser | Zero deps. Vector text | Varies by browser. User picks "Save as PDF" | n/a | **Recommended default** **[Inferred]** |
| PDF: `@react-pdf/renderer` | Browser/server | Programmatic multi-page PDF | Separate primitive set, so charts must be redrawn as react-pdf SVG **[Unverified]** | MIT | Optional later |
| PDF: Playwright/Chromium on server | Server | Pixel-perfect | Chromium in the runtime image is heavy and grows the attack surface **[Inferred]** | Apache-2.0 | **Reject** for runtime (keep Playwright for tests only) |

Fonts: bundle OFL fonts (Inter, JetBrains Mono) from Fontsource and ship their `OFL.txt` in `THIRD_PARTY_NOTICES` **[Inferred: OFL permits bundling/embedding. Licence text not fetched this session, see Open questions]**.

---

## 10. Monorepo tooling & boundary enforcement

| Fact | Tag / source |
|---|---|
| pnpm 12.26.0 MIT. Workspaces need `pnpm-workspace.yaml`. The `workspace:` protocol refuses non-local resolution | [Verified] [pnpm workspaces](https://pnpm.io/workspaces), npm |
| turbo 2.11.13 MIT. Docs moved to turborepo.dev. `turbo boundaries` "is experimental" and checks imports outside the package directory, undeclared deps, and tag rules | [Verified] [turbo boundaries](https://turborepo.dev/docs/reference/boundaries) |
| dependency-cruiser 18.9.0 MIT: "validates them against (your own) rules". Supports TypeScript. `forbidden` rules. Can output mermaid/dot graphs | [Verified] [README](https://github.com/sverweij/dependency-cruiser) |
| eslint-plugin-boundaries 7.4.5 MIT: element types and `boundaries/dependencies` policies, reported as ESLint errors | [Verified] [README](https://github.com/javierbrea/eslint-plugin-boundaries) |

| Option | Pros | Cons | Licence | Verdict |
|---|---|---|---|---|
| **pnpm workspaces only** (`pnpm -r --filter`) | One tool. `workspace:` protocol | No task cache | MIT | **Recommended to start** |
| pnpm + Turborepo | Cached, parallel task graph | Extra config. Boundaries feature experimental | MIT | Add when CI time justifies it |
| **dependency-cruiser** rules in CI | Works across packages, independent of ESLint. Generates architecture diagrams for docs | Separate config | MIT | **Recommended** (rules: `analytics` ↛ `providers-*`; `web-client` ↛ `db`/`crypto`; `providers-*` ↛ each other) |
| eslint-plugin-boundaries | IDE feedback | Folder-type based. Duplicates depcruise | MIT | Optional |

Proposed packages **[Inferred]**: `apps/server` (Hono + worker), `apps/web` (Vite SPA), `packages/domain` (normalized types, pure), `packages/analytics` (pure functions over domain), `packages/provider-contract`, `packages/provider-github`, `packages/provider-bitbucket`, `packages/sync` (jobs, checkpoints), `packages/db` (Drizzle schema, repositories), `packages/crypto`, `packages/report` (wrapped/story view-models).

---

## 11. Testing

| Fact | Tag / source |
|---|---|
| Vitest 5.1.2 MIT, "requires Vite >=v6.4.0 and Node >=v22.12.0" | [Verified] [Vitest guide](https://vitest.dev/guide/), npm |
| MSW 3.0.9 MIT. `setupServer` from `msw/node` controls "API mocking in the current Node.js process". `server.close()` restores native modules | [Verified] [MSW Node integration](https://mswjs.io/docs/integrations/node), npm |
| fast-check 4.11.0 MIT. Playwright / @playwright/test 1.65.2 Apache-2.0 | [Verified] npm |

| Layer | Tool | Notes | Verdict |
|---|---|---|---|
| Unit/analytics | Vitest + **fast-check** | Property tests: streak invariants, dedup idempotence (`dedup(dedup(x)) = dedup(x)`), timezone/year-boundary/leap-year, totals = sum of per-repo stats | **Recommended** |
| Provider adapters | Vitest + **MSW** (`msw/node`) | Handlers serve **recorded, sanitised fixtures**. Covers 401/403/404/429/5xx, pagination and secondary rate limits. Octokit and our Bitbucket client use `fetch`, so MSW interception applies **[Inferred]** | **Recommended** |
| Fixture recording | Custom `scripts/record-fixtures.ts` (dev-only, the developer's own token, redaction pass, commit JSON) | MSW has no built-in recorder, per the fetched page **[Unverified]**. Never commit real tokens or private names (BRIEF §14) | Recommended |
| DB | Vitest against a temp-file SQLite (and PG in CI only if/when PG is enabled) | Migrations are run in tests | Recommended |
| E2E | Playwright against the Docker image (`docker compose up`) | Connect-flow tests use MSW-backed fake provider servers, not real APIs | Recommended |

---

## 12. Docker & Compose

| Fact | Tag / source |
|---|---|
| Official `node` image architectures: amd64, arm32v6, arm32v7, **arm64v8**, ppc64le, s390x. Variants: default (Debian bookworm/trixie), `-slim`, `-alpine` (musl) | [Verified] [Docker Hub node](https://hub.docker.com/_/node) |
| Node image best practice: run unprivileged. "The node images provide the `node` user with uid 1000". `NODE_ENV=production`. "Node.js was not designed to run as PID 1", so use `--init` or Tini | [Verified] [docker-node BestPractices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md) |
| `HEALTHCHECK [OPTIONS] CMD …`, defaults `--interval 30s --timeout 30s --start-period 0s --start-interval 5s --retries 3`. Exit 0 healthy, 1 unhealthy (2 is reserved). (added in fact-check) `--start-interval` requires **Docker Engine 25.0 or later** | [Verified] [Dockerfile reference](https://docs.docker.com/reference/dockerfile/) |
| (added in fact-check) `node:26-trixie-slim` contains **neither `curl` nor `wget`** (`command -v curl wget` printed nothing). Docker Hub only says slim "does not contain the common packages contained in the default tag" | [Verified] local `docker run --rm node:26-trixie-slim` 2026-12-05, [Docker Hub node](https://hub.docker.com/_/node) |
| (added in fact-check) `pnpm deploy` copies one workspace package plus an isolated `node_modules` to a target dir. `--prod` skips devDependencies. `injectWorkspacePackages` "is no longer required since v12.2.0". An ambiguous peer binding fails with `ERR_PNPM_DEPLOY_AMBIGUOUS_PEER` | [Verified] [pnpm deploy](https://pnpm.io/cli/deploy) |
| (added in fact-check) better-sqlite3 13.2.0 has `"gypfile": false`, depends on `node-addon-api`, and exports per-platform subpaths (`better-sqlite3/linux-x64`, `linuxmusl-arm64`, …) that `require('../prebuilds/<target>.node')` | [Verified] tarball `package.json`, `lib/*.js` |
| Compose `profiles:`. Services without profiles always start. Enable with `--profile` or `COMPOSE_PROFILES` | [Verified] [Compose profiles](https://docs.docker.com/compose/how-tos/profiles/) |
| better-sqlite3 13 tarball ships `linux-arm64` and `linuxmusl-arm64` prebuilds | [Verified] §2 |

**Recommended layout [Inferred]:**

| Concern | Choice |
|---|---|
| Base | `node:26-trixie-slim` (or bookworm-slim). glibc avoids musl surprises. Alpine stays possible because musl prebuilds exist |
| Stages | `deps` (pnpm fetch/install with lockfile) → `build` (vite build + esbuild/tsup server bundle) → `runtime` (pruned prod deps with `pnpm --filter server --prod deploy <dir>` **[Verified]** [pnpm deploy](https://pnpm.io/cli/deploy) (corrected in fact-check, previously [Unverified]), built assets). Mark `better-sqlite3` as **external** in the esbuild/tsup server bundle so its `.node` prebuild is loaded from `node_modules` **[Inferred]** |
| User | `USER node` (uid 1000). `/data` owned by 1000 |
| Init | `tini` as entrypoint or `init: true` in Compose |
| Health | `HEALTHCHECK CMD ["node","-e","fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]`. The slim image lacks curl and wget **[Verified]** by a local `docker run` (corrected in fact-check, previously [Unverified]). `HEALTHCHECK --start-interval` needs Engine >= 25.0 **[Verified]**. `/healthz` checks DB open + migrations applied |
| Volumes | `odw-data:/data` (SQLite DB, backups). Never a network FS (WAL rule, §2) |
| Secrets | `APP_ENCRYPTION_KEY(_FILE)`, `SESSION_SECRET`, provider OAuth client creds from env/Compose secrets. `.env.example` without values |
| Postgres | `postgres` service with `profiles: [postgres]`. The app switches on `DATABASE_URL` scheme (deferred, §2) |
| Backups | Optional `litestream` service under `profiles: [backup]` |
| Multi-arch | `docker buildx build --platform linux/amd64,linux/arm64` in CI **[Unverified: buildx docs not fetched]** |
| Read-only FS | `read_only: true` + `tmpfs: /tmp` + writable `/data` **[Inferred]** |

---

## 13. Licence check

### 13.1 Direct dependencies of the recommended stack (declared licence, npm registry 2026-12-05)

| Package | Version | Licence | Status |
|---|---|---|---|
| hono, @hono/node-server | 4.13.23 / 2.1.11 | MIT | OK |
| react, react-dom, react-router | 19.3.1 / 19.3.1 / 8.5.3 | MIT | OK |
| vite | 8.4.1 | MIT | OK |
| better-sqlite3 | 13.2.0 | MIT | OK (bundles SQLite, public domain **[Unverified: SQLite licence not re-read]**) |
| drizzle-orm / drizzle-kit | 0.45.4 / 0.31.11 | Apache-2.0 / MIT | OK |
| croner, p-limit, p-queue | 11.0.1 / 7.3.3 / 10.0.0 | MIT | OK |
| @octokit/* (core, throttling, retry, paginate-rest, paginate-graphql) | see §5 | MIT | OK |
| openapi-typescript (dev) | 7.13.0 | MIT | OK |
| better-auth, @better-auth/passkey | 1.7.29 | MIT | OK |
| zod | 4.6.7 | MIT | OK |
| echarts | 6.1.0 | Apache-2.0 | OK (keep its NOTICE, §13.3) |
| motion | 15.0.1 | MIT | OK |
| modern-screenshot | 4.7.0 | MIT | OK |
| pino | 10.4.0 | MIT | OK |
| @fontsource-variable/inter, @fontsource/jetbrains-mono | 5.3.0 | OFL-1.1 | OK for fonts (ship licence text) |
| vitest, msw, fast-check, dependency-cruiser, pnpm | 5.1.2 / 3.0.9 / 4.11.0 / 18.9.0 / 12.26.0 | MIT | OK (dev) |
| playwright, @playwright/test | 1.65.2 | Apache-2.0 | OK (dev) |
| pg (deferred) | 8.23.1 | MIT | OK |

### 13.2 Packages outside the MIT/Apache/BSD/ISC/OFL allow-list (need a decision)

| Package | Licence | How it would enter | Obligation | Mitigation / alternative | Recommendation |
|---|---|---|---|---|---|
| satori, @resvg/resvg-js, @vercel/og | MPL-2.0 | Server-side share cards (§9) | File-level copyleft. Tell recipients where the MPL source is. Modified MPL files stay MPL ([FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)) | Use client-side `modern-screenshot` (MIT) | **Exclude by default**. Requires explicit user approval to add |
| sharp → @img/sharp-libvips-* | LGPL-3.0-or-later (libvips binaries) | Optional dep of `next` (Option 1-B), or the satori PNG path | Distributing the Docker image distributes LGPL binaries: source availability plus the ability to replace the library **[Inferred: standard LGPL obligations, licence text not fetched]** | Option 1-A has no `next`. If Next is chosen: `images.unoptimized` + install with optional deps omitted, or document LGPL compliance | Avoid in default image |
| postgres (postgres.js) | Unlicense | Alternative PG driver | Public-domain dedication. Some legal teams avoid it **[Inferred]** | Use `pg` (MIT) | Use `pg` |
| caniuse-lite (transitive of next/browserslist) | CC-BY-4.0 | Build-time data | Attribution **[Inferred]** | Build-time only. Not shipped in Option 1-A runtime **[Unverified]** | Acceptable (data, build-time) |

### 13.3 Transitive audit (scratch install)

A scripts-disabled install (`npm install --ignore-scripts --omit=optional`) of `next, react, react-dom, drizzle-orm, better-sqlite3, pg, croner, @octokit/{core,plugin-throttling,plugin-retry,plugin-paginate-rest,plugin-paginate-graphql}, better-auth, @better-auth/passkey, zod, echarts, motion, modern-screenshot, pino, @fontsource-variable/inter, satori, @resvg/resvg-js` resolved **144 packages**: MIT 122, Apache-2.0 6, ISC 5, 0BSD 4, BSD-3-Clause 3, **MPL-2.0 2 (satori, resvg-js)**, OFL-1.1 1, **CC-BY-4.0 1 (caniuse-lite)**. **[Verified]** (local tally of `node_modules/*/package.json` `license` fields, 2026-12-05. The fact-check pass re-ran the same install and got the same result: 144 packages with identical counts, and the only packages outside MIT/Apache/ISC/BSD/0BSD were `satori` and `@resvg/resvg-js` (MPL-2.0), `caniuse-lite` (CC-BY-4.0) and `@fontsource-variable/inter` (OFL-1.1).) Optional native packages (sharp/libvips, resvg binaries) were omitted from this tally. Their licences are covered in §13.2. This was a superset (it included Next and satori). A real lockfile audit with `license-checker`-style CI should follow once the stack is fixed. See Open questions.

### 13.4 MIT vs Apache-2.0 for this project

| Aspect | MIT | Apache-2.0 |
|---|---|---|
| Patent grant | None explicit | §3: contributors grant a patent licence. It terminates for anyone who "institute[s] patent litigation … alleging that the Work … constitutes … patent infringement" **[Verified]** [Apache-2.0 text](https://www.apache.org/licenses/LICENSE-2.0) |
| NOTICE handling | Keep copyright notice | §4(d): if the Work includes a NOTICE file, redistributors must carry its attribution notices **[Verified]** same |
| Compatibility with deps above | All compatible **[Inferred]** | All compatible. Apache-2.0 deps (drizzle-orm, echarts) are already in the tree **[Inferred]** |
| Reuse of Git Wrapped API (MIT per BRIEF §3.1) | Compatible | Compatible (MIT code can be included in Apache-2.0 projects with its notice) **[Inferred]** |
| Ecosystem norm | Dominant in JS **[Inferred]** | Common for infra tools |

**Recommendation [Inferred]:** **Apache-2.0**. The project invites many contributors and runs in companies against their source-hosting accounts, so an explicit contributor patent grant and defensive termination is worth the small NOTICE overhead. MIT is an acceptable alternative if maximum simplicity is preferred. Either way, add `THIRD_PARTY_NOTICES` (generated) and ship OFL font licence texts.

---

## 14. Remaining risks (stack-specific)

| Risk | Impact | Mitigation | Tag |
|---|---|---|---|
| Drizzle 0.45 → 1.0 breaking migration format (rc.6) | Upgrade effort | Pin `0.45.x`. Keep the repository layer. Upgrade once, after stable | [Verified] fact / [Inferred] mitigation |
| `node:sqlite` still RC | Could replace the native addon later | Abstract the driver choice in `packages/db` | [Verified]/[Inferred] |
| One process hosts API and worker | CPU-heavy analytics could block requests | Run analytics in `worker_threads`, and keep sync IO-bound | [Inferred] |
| Option 1-A is less familiar than Next | Contributor onboarding | Document conventions. Small, explicit server | [Inferred] |
| ECharts bundle size | Slower first load | `echarts/core` modular imports. Lazy-load story charts | [Inferred] |
| Client screenshot fidelity (CORS, fonts) | Broken share images | Same-origin assets only. Fonts embedded via `@font-face` from Fontsource | [Verified] CORS limitation / [Inferred] fix |
| (added in fact-check) Hono 5 is at RC (`next` = 5.0.0-rc.1) | A major upgrade soon after the project starts | Pin `hono@4.x` and keep Hono-specific code in `apps/server` route adapters | [Verified] fact / [Inferred] mitigation |
| (added in fact-check) Bitbucket app passwords reached end of life on 2026-07-28 | Setup guides or code that accept app passwords fail at runtime | Support only API tokens and OAuth 2.0 in the Bitbucket client and docs | [Verified] (§5) |

---

## 15. Open questions

1. **`$FILE` placeholder**: the task's output path was not expanded. This file follows the sibling `NN-name.md` pattern as `14-tech-stack-and-self-hosting.md` (BRIEF §19 item 14).
2. **Framework decision (user)**: Option 1-A (Hono + Vite SPA, one process) vs 1-B (Next.js 16 standalone). Both are viable. The choice trades runtime simplicity against contributor familiarity.
3. **Is PostgreSQL a v1 requirement?** If yes, reconsider Kysely over Drizzle and budget a dual-dialect CI matrix (§3).
4. **MPL-2.0 exception**: should server-side share cards (satori/resvg) ever be allowed? The default plan avoids them.
5. **Better Auth details**: resolved in fact-check. `emailAndPassword.disableSignUp` exists ([options](https://www.better-auth.com/docs/reference/options)) and an official Hono integration exists ([Hono](https://www.better-auth.com/docs/integrations/hono)). Still open: how the single-admin bootstrap works (seed CLI vs. toggling `disableSignUp` after the first sign-up). Spike before locking.
6. **Separate worker bundle under Next (1-B only)**: confirm how a second Node entry is bundled alongside `.next/standalone` (not covered by the fetched docs).
7. **MSW fixture recording**: no built-in recorder found on the fetched page. Plan a custom recorder with redaction.
8. **Observable Plot**: the docs returned HTTP 429, so its features are unverified. ECharts 6 calendar heatmap: resolved in fact-check from the 6.1.0 tarball source (§8).
9. **Motion reduced-motion API**: resolved in fact-check. `MotionConfig reducedMotion` and `useReducedMotion` are documented ([Motion accessibility](https://motion.dev/docs/react-accessibility)). The docs import them from `framer-motion`, and the `motion/react` path is not yet confirmed.
10. **OFL-1.1 and LGPL-3.0 licence texts** were not fetched this session. The obligations stated are standard readings, tagged [Inferred].
11. **Full lockfile licence audit** (including optional native packages per platform) must run in CI once dependencies are fixed. §13.3 is a pre-selection superset.
12. **`pnpm deploy --prod`**: resolved in fact-check ([pnpm deploy](https://pnpm.io/cli/deploy)). pnpm catalogs remain unchecked.
13. **Docker buildx multi-arch** was not verified. Slim curl: resolved in fact-check (no curl/wget in `node:26-trixie-slim`).
14. **Bitbucket OpenAPI fidelity**: whether `swagger.v3.json` matches runtime responses (pagination `next`, PR activity) needs spot-checking against recorded fixtures.
15. (added in fact-check) **File-path mismatch**: the fact-check task named `docs/research/06-stack-and-selfhosting.md`, which does not exist. This file (`14-…`) was audited in place instead. The orchestrator should settle the canonical file name/number.
16. (added in fact-check) **Single-admin bootstrap with Better Auth**: `disableSignUp` is static config. Decide between a seed CLI (`odw admin create`) and a first-run setup route that is closed afterwards.
17. (added in fact-check) **Hono 4 vs 5**: Hono 5 is RC. Check its breaking changes and `@hono/node-server` compatibility before scaffolding.

---

## Fact-check log

Independent fact-check on 2026-12-05. Results: **confirmed** (source re-opened and the claim matches), **corrected** (claim changed in place and marked), **downgraded** (tag lowered). Additions are listed separately. Registry checks used `npm view` against registry.npmjs.org on 2026-12-05.

| # | Claim (section) | Result | Source |
|---|---|---|---|
| 1 | Node v26 "Lithium" (2026-05-05) and v24 "Krypton" are LTS. v27 is Alpha (header, §0) | confirmed | [nodejs.org previous releases](https://nodejs.org/en/about/previous-releases) |
| 2 | Vitest 5 requires Vite >= 6.4.0 and Node >= 22.12.0 (§0, §11) | confirmed | [vitest.dev/guide](https://vitest.dev/guide/) |
| 3 | better-sqlite3 13.2.0 MIT, `engines.node >=22`, tarball bundles linux/linuxmusl x64+arm64 prebuilds (§2, §12) | confirmed | `npm pack better-sqlite3@13.2.0` + `tar tzf`, `npm view` |
| 4 | better-sqlite3 default busy timeout 5000 ms (`lib/database.js` l.40) (§2) | confirmed | 13.2.0 tarball, line 40 |
| 5 | `node:sqlite` is Stability 1.2 RC since v25.7.0, `timeout` defaults to 0, `backup(sourceDb, path)` exists, docs for v26.14.0 (§2) | confirmed | [Node sqlite docs](https://nodejs.org/api/sqlite.html) |
| 6 | SQLite WAL: one writer, same host only, no network FS, long readers stall checkpoints (§2) | confirmed | [sqlite.org/wal.html](https://www.sqlite.org/wal.html) |
| 7 | `VACUUM INTO` gives a consistent snapshot. The backup API uses fewer CPU cycles (§2) | confirmed | [sqlite.org VACUUM](https://www.sqlite.org/lang_vacuum.html) |
| 8 | Litestream Apache-2.0, latest v0.5.19 (2026-12-02) (§2) | confirmed | `gh api repos/benbjohnson/litestream/releases/latest` |
| 9 | drizzle-orm latest 0.45.4 (Apache-2.0), kit 0.31.11 (MIT), rc 1.0.0-rc.6, beta 1.0.0-beta.22 (§3) | confirmed | `npm view drizzle-orm dist-tags` |
| 10 | Drizzle rc.6 (Nov 20 2026) has "breaking changes to codecs and migrations". No stable 1.0 (§3, §14) | confirmed | [Drizzle latest releases](https://orm.drizzle.team/docs/latest-releases) |
| 11 | drizzle-orm 0.45.4 tarball has no `node-sqlite/` driver (§3) | confirmed | `npm pack drizzle-orm@0.45.4` (dirs: better-sqlite3, libsql, bun-sqlite, … no node-sqlite) |
| 12 | Drizzle: "no such thing as a common table object" (§3) | confirmed (the page is v1-era docs) | [Drizzle schema docs](https://orm.drizzle.team/docs/sql-schema-declaration) |
| 13 | Prisma: one `datasource` block. `prisma-client` is the default generator in v7. CLI `latest` = 8.0.0-rc.40 vs client 7.10.1 (§3) | confirmed | [Prisma schema reference](https://www.prisma.io/docs/orm/reference/prisma-schema-reference), `npm view` |
| 14 | Better Auth CLI `migrate` only for the built-in Kysely adapter. Kysely dep `^0.28.17 \|\| ^0.29.0` (§3) | confirmed | [Better Auth DB docs](https://www.better-auth.com/docs/concepts/database), `npm view better-auth dependencies` |
| 15 | Kysely core dialects and community node-sqlite/libSQL dialects (§3) | confirmed | [Kysely dialects](https://kysely.dev/docs/dialects) |
| 16 | pg-boss requires PostgreSQL 13+ and relies on SKIP LOCKED (§4) | confirmed | pg-boss README via `gh api` |
| 17 | croner zero deps, `protect` "will block new triggers…", `timezone`, `catch` (§4) | confirmed | croner README via `gh api` |
| 18 | SQLite RETURNING since 3.35.0, "top-level statements only, not as a subquery" (§4) | corrected (the subquery wording was not on the page) | [sqlite.org RETURNING](https://www.sqlite.org/lang_returning.html) |
| 19 | Workflow SDK durable Docker path is "Postgres World only" (§1-B, §4) | corrected (Postgres is the only Vercel-maintained self-hosted World. Community Worlds exist. No self-hosted SQLite World) | [Next background jobs](https://nextjs.org/docs/app/guides/background-jobs), [Workflow Worlds](https://workflow-sdk.dev/worlds) |
| 20 | Workflow Postgres World execution route is unauthenticated by default. `after()` work is lost on crash. The local World is for development (§1, §4) | confirmed | [Next background jobs](https://nextjs.org/docs/app/guides/background-jobs) |
| 21 | Next standalone: no `public`/`.next/static` copy, `outputFileTracingRoot`/`Includes`, `.env` copied, secrets at runtime (§1) | confirmed | [Next output docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/output) |
| 22 | Next self-hosting: reverse proxy. `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` base64, 16/24/32 bytes. `deploymentId`. glibc image-optimisation memory note (§1, §7) | confirmed | [Next self-hosting](https://nextjs.org/docs/app/guides/self-hosting) |
| 23 | next 16.5.0 MIT, `engines >=20.9.0`, `sharp` optional dependency (§1) | confirmed | `npm view next` |
| 24 | Hono 4.13.23 MIT. `serve()` returns the `node:http` server, so graceful shutdown is manual (§1) | confirmed | [Hono Node docs](https://hono.dev/docs/getting-started/nodejs), `npm view hono` |
| 25 | plugin-throttling: best practices for secondary limits, both handlers required, `bottleneck/light`, Redis only for clustering (§5) | confirmed | [plugin-throttling README](https://github.com/octokit/plugin-throttling.js) |
| 26 | plugin-retry skips 400/401/403/404/410/422/451. 3 retries (§5) | confirmed (the README shows "up to 3 times" only in an example comment) | [plugin-retry README](https://github.com/octokit/plugin-retry.js) |
| 27 | `graphql.paginate`: single `$cursor`, single resource, no nested pagination (§5) | confirmed | plugin-paginate-graphql README via `gh api` |
| 28 | Bitbucket: OAI spec at `swagger.json`. No official JS/TS SDK mentioned (§5) | confirmed. Added that `swagger.json` is Swagger 2.0 and unusable by openapi-typescript 7 | [Bitbucket REST intro](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), downloaded specs, [openapi-typescript](https://openapi-ts.dev/introduction) |
| 29 | Bitbucket: "App passwords are deprecated. Use API tokens." (§5) | corrected (end of life on 2026-07-28. They no longer work) | [Atlassian brownout/EOL notice](https://community.atlassian.com/forums/Bitbucket-articles/Deprecation-notice-Bitbucket-Cloud-app-password-brownout/ba-p/3237429) |
| 30 | Lucia deprecated March 2025. npm `lucia` carries a deprecation message (§6) | confirmed | [lucia-auth.com](https://lucia-auth.com/), `npm view lucia deprecated` |
| 31 | Auth.js maintained by the Better Auth team (2025-09-22). Security patches continue. New projects told to use Better Auth (§6) | confirmed | [Better Auth blog](https://better-auth.com/blog/authjs-joins-better-auth) |
| 32 | next-auth 4.24.15 latest, v5 beta 5.0.0-beta.32. `@auth/core` 0.41.3 ISC (§6) | confirmed | `npm view` |
| 33 | Better Auth telemetry disabled by default. `BETTER_AUTH_TELEMETRY=0`. `@better-auth/telemetry` is a runtime dep (§6) | confirmed | [Better Auth telemetry](https://www.better-auth.com/docs/reference/telemetry), `npm view better-auth dependencies` |
| 34 | Better Auth scrypt, 8-128 chars (§6) | confirmed | [email-password docs](https://www.better-auth.com/docs/authentication/email-password) |
| 35 | Better Auth "disable sign-up" option and Hono integration [Unverified] (§1-E, §6) | corrected (both exist. Tag upgraded with sources. Bootstrap flow still [Inferred]) | [options](https://www.better-auth.com/docs/reference/options), [Hono integration](https://www.better-auth.com/docs/integrations/hono) |
| 36 | Node crypto: GCM `authTagLength` defaults to 16. v26.0.0 disallows non-128-bit tags without `authTagLength`. IVs need not be secret (§7) | confirmed | [Node crypto](https://nodejs.org/api/crypto.html) |
| 37 | Recharts 3.11.3 has no Heatmap/Calendar component and depends on Redux Toolkit/immer (§8) | confirmed | `npm pack recharts@3.11.3` (no heat/calendar files), `npm view recharts dependencies` |
| 38 | ECharts 6.1.0 Apache-2.0. Zero-dependency SVG SSR (since 5.3.0). Hydration runtime < 4 KB. ≈60 MB unpacked (§8) | confirmed | [ECharts SSR handbook](https://echarts.apache.org/handbook/en/how-to/cross-platform/server/), `npm view echarts dist.unpackedSize` = 60,297,703 |
| 39 | ECharts calendar heatmap works in v6 (§8, open question 8) | confirmed (6.1.0 source) | `npm pack echarts@6.1.0` |
| 40 | `@nivo/calendar` 0.99.0 last published 2025-05-23 (§8) | confirmed | `npm view @nivo/calendar time` |
| 41 | Motion "previously Framer Motion", `motion/react`, AnimatePresence, layout/layoutId (§8) | confirmed | [Motion React docs](https://motion.dev/docs/react) |
| 42 | Motion reduced-motion API [Unverified] (§8) | corrected (API verified. `motion/react` import path for it [Inferred]) | [Motion accessibility](https://motion.dev/docs/react-accessibility) |
| 43 | satori/resvg-js/@vercel/og MPL-2.0. sharp Apache-2.0 with LGPL-3.0-or-later libvips binaries (§9) | confirmed | `npm view` (incl. `@img/sharp-libvips-linux-arm64` = LGPL-3.0-or-later) |
| 44 | Satori: TTF/OTF/WOFF/WOFF2. Taffy layout. "not a complete CSS implementation". Sharp/librsvg for PNG (§9) | confirmed | satori README via `gh api` |
| 45 | MPL-2.0 FAQ: file-level copyleft. Must inform recipients of the source location. "Yes to both" for BSD/Apache. MIT not addressed (§9, §13) | confirmed | [MPL 2.0 FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/) |
| 46 | modern-screenshot 4.7.0 MIT, "Fork from html-to-image", "Partial embedding will fail due to CORS" (§9) | confirmed | README via `gh api`, `npm view` |
| 47 | `turbo boundaries` is experimental and checks out-of-package imports and undeclared deps (§10) | confirmed | [turbo boundaries](https://turborepo.dev/docs/reference/boundaries) |
| 48 | MSW `setupServer` controls mocking "in the current Node.js process". `server.close()` restores modules. No recorder (§11) | confirmed | [MSW Node](https://mswjs.io/docs/integrations/node) |
| 49 | Docker `node` image architectures and variants (§12) | confirmed | [Docker Hub node](https://hub.docker.com/_/node) |
| 50 | docker-node best practices: uid 1000 `node` user, `NODE_ENV=production`, "not designed to run as PID 1", `--init`/Tini (§12) | confirmed | [BestPractices.md](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md) |
| 51 | HEALTHCHECK defaults 30s/30s/0s/5s/3 (§12) | confirmed. Added that `--start-interval` needs Engine 25.0+ | [Dockerfile reference](https://docs.docker.com/reference/dockerfile/) |
| 52 | Compose profiles: unprofiled services always start. `--profile` / `COMPOSE_PROFILES` (§12) | confirmed | [Compose profiles](https://docs.docker.com/compose/how-tos/profiles/) |
| 53 | Slim image lacks curl [Unverified] (§12) | corrected (verified: no curl or wget) | local `docker run --rm node:26-trixie-slim` |
| 54 | `pnpm deploy --prod` [Unverified] (§12) | corrected (verified. `injectWorkspacePackages` not required since v12.2.0) | [pnpm deploy](https://pnpm.io/cli/deploy) |
| 55 | Transitive tally: 144 packages, MIT 122 / Apache 6 / ISC 5 / 0BSD 4 / BSD-3 3 / MPL 2 / OFL 1 / CC-BY 1 (§13.3) | confirmed (re-ran an identical `--ignore-scripts --omit=optional` install and got identical counts) | local scratch install, 2026-12-05 |
| 56 | Apache-2.0 §3 patent-litigation termination and §4(d) NOTICE (§13.4) | confirmed | [Apache-2.0 text](https://www.apache.org/licenses/LICENSE-2.0.txt) |
| 57 | Every npm version/licence row in §§1-13 (hono, vite, react, react-router dist-tags, pg, postgres = Unlicense, kysely, croner, pg-boss, graphile-worker, bree, octokit plugins, openapi-*, undici, better-auth, passkey, zod, pino, motion, visx, Observable Plot ISC, fontsource OFL, playwright, fast-check, pnpm, turbo, dependency-cruiser, eslint-plugin-boundaries, @libsql/client deps) | confirmed | `npm view <pkg> version license dist-tags` |

**Added in fact-check (omissions):**
- Bitbucket app passwords are end-of-life (2026-07-28), not just deprecated (§5, §14).
- Bitbucket `swagger.json` is Swagger 2.0 and `swagger.v3.json` is OAS 3.0.0. openapi-typescript 7 accepts only OAS 3.x (§0, §5).
- `node:sqlite` `DatabaseSync` is a deprecated alias of `Database` (DEP0210) (§2).
- Hono 5.0.0-rc.1 is on the `next` tag, a major-version churn risk for the recommended default (§1, §14).
- `HEALTHCHECK --start-interval` requires Docker Engine 25.0+ (§12).
- better-sqlite3 must stay external to the server bundle (prebuilt `.node` loading) [Inferred] (§12).

**Not re-checked in this pass (tags left as the author set them):** SvelteKit adapter-node details (§1), React Router modes page (§1), Next instrumentation guide quote (§1), graphile-worker docs (§4), Better Auth passkey docs (§6), Kysely migrations page (§3), eslint-plugin-boundaries and dependency-cruiser README quotes (§10), pnpm workspaces page (§10), Fontsource/OFL texts (§9).
