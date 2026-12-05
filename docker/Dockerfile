# syntax=docker/dockerfile:1
# Open Developer Wrapped image. Build from the repository root:
#   docker build -f docker/Dockerfile -t odw:dev .
# Node >= 25 images ship without corepack, so pnpm is installed with npm.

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
COPY packages/provider-sdk/package.json packages/provider-sdk/package.json
COPY packages/reports/package.json packages/reports/package.json
COPY packages/sync/package.json packages/sync/package.json
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json tsconfig.json ./
COPY apps apps
COPY packages packages
RUN pnpm -r run build

# Production server tree (workspace packages are copied in, dev dependencies dropped).
RUN pnpm deploy --prod --filter @odw/server /out/server

# Keep only dist and production dependencies in the runtime tree:
# - sources, tests, tsconfig and tsbuildinfo of the server and the deployed @odw workspace packages, and all source maps;
# - dev-only tools that the lockfile pulls in through better-auth's optional peers (drizzle-kit, react, react-dom,
#   vitest -> tsx/esbuild) and their dependency closures. No runtime code imports them; scripts/check-image.sh proves
#   the server still boots, creates the admin and signs in after the prune.
RUN cd /out/server \
 && rm -rf src tsconfig*.json *.tsbuildinfo \
 && for d in node_modules/.pnpm/@odw+*/node_modules/@odw/*; do rm -rf "$d/src" "$d"/tsconfig*.json "$d"/*.tsbuildinfo; done \
 && cd node_modules/.pnpm \
 && rm -rf tsx@* drizzle-kit@* esbuild@* @esbuild+* @esbuild-kit+* @drizzle-team+brocli@* get-tsconfig@* \
      resolve-pkg-maps@* source-map-support@* source-map@* buffer-from@* react@* react-dom@* scheduler@* @types+* \
      undici-types@* \
 && cd /out/server \
 && find . -type f -name '*.map' -delete \
 && find . -xtype l -delete

FROM node:26-trixie-slim AS runtime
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
# Writable state lives only on these two volumes.
RUN mkdir -p /data /secrets && chown node:node /data /secrets && chmod 700 /secrets
# `odw` CLI on PATH, so the primary first-admin path works: docker compose exec odw odw admin create
RUN printf '#!/bin/sh\nexec node /app/server/dist/cli/index.js "$@"\n' > /usr/local/bin/odw \
 && chmod 755 /usr/local/bin/odw
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/main.js"]
