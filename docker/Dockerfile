# syntax=docker/dockerfile:1
# Open Developer Wrapped image. Build from the repository root:
#   docker build -f docker/Dockerfile -t odw:dev .
# Node >= 25 images ship without corepack, so pnpm is installed with npm.

# The build stage must run on the target architecture (docker buildx builds each platform natively or under
# emulation, never cross-installs): pnpm installs only the optional native packages that match the build platform,
# i.e. @resvg/resvg-js-linux-x64-gnu or @resvg/resvg-js-linux-arm64-gnu on this glibc (trixie) base, and
# `pnpm deploy --prod` copies that same package into /out/server. scripts/check-image.sh step 6b loads it in the image.
FROM node:26-trixie-slim AS build
ENV CI=true
# Toolchain for better-sqlite3 in case no prebuilt binary matches the platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.26.0
WORKDIR /src

# Dependency layer: manifests only, so source edits do not bust the install cache.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc* ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/analytics/package.json packages/analytics/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/provider-bitbucket/package.json packages/provider-bitbucket/package.json
COPY packages/provider-github/package.json packages/provider-github/package.json
COPY packages/provider-gitlab/package.json packages/provider-gitlab/package.json
COPY packages/provider-sdk/package.json packages/provider-sdk/package.json
COPY packages/reports/package.json packages/reports/package.json
COPY packages/sync/package.json packages/sync/package.json
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY apps apps
COPY packages packages
RUN pnpm -r run build

# Production server tree (workspace packages are copied in, dev dependencies dropped).
# What lands here is decided upstream, not pruned after the fact:
# - every @odw package and apps/server publish only `files` (dist; @odw/db also migrations), so sources, tests,
#   tsconfig and tsbuildinfo never reach the deploy;
# - pnpm-workspace.yaml keeps better-auth's optional peers (drizzle-kit, react, react-dom, vitest) and drizzle-orm's
#   type-only peers out of the server's production closure (projectScopedOptionalPeers plus `:peer` removal overrides).
# scripts/check-prod-tree.mjs asserts both outcomes on a real `pnpm deploy --prod`; scripts/check-image.sh step 6
# re-checks the image.
RUN pnpm deploy --prod --filter @odw/server /out/server

# Source maps (ours and third-party ones shipped inside npm packages) and the symlinks left dangling by the deploy
# are removed here; check-image.sh scans all of /app for both.
RUN cd /out/server \
 && find . -type f -name '*.map' -delete \
 && find . -xtype l -delete

FROM node:26-trixie-slim AS runtime
# Release version for the image label; the release checklist sets it (docker build --build-arg ODW_VERSION=x.y.z).
ARG ODW_VERSION=1.0.0
LABEL org.opencontainers.image.title="Open Developer Wrapped" \
      org.opencontainers.image.description="Self-hosted, privacy-first, read-only developer year in review" \
      org.opencontainers.image.version=$ODW_VERSION \
      org.opencontainers.image.licenses=Apache-2.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PORT=3000 \
    ODW_DATA_DIR=/data \
    APP_ENCRYPTION_KEY_FILE=/secrets/odw.key \
    ODW_WEB_DIST=/app/web \
    BETTER_AUTH_TELEMETRY=0
WORKDIR /app/server
COPY --from=build --chown=root:root /out/server /app/server
COPY --from=build --chown=root:root /src/apps/web/dist /app/web
# Writable state lives only on these volumes. /backups is the mount point of the opt-in backup volume
# (docker/compose.backup.yaml): a new named volume copies this owner and mode, so backups are private to node.
RUN mkdir -p /data /secrets /backups && chown node:node /data /secrets /backups && chmod 700 /secrets /backups
# `odw` CLI on PATH, so the primary first-admin path works: docker compose exec odw odw admin create
RUN printf '#!/bin/sh\nexec node /app/server/dist/cli/index.js "$@"\n' > /usr/local/bin/odw \
 && chmod 755 /usr/local/bin/odw
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/main.js"]
