# S7 spike image: Node + better-sqlite3 for the container's platform (linux-arm64 or linux-amd64) and the spike's
# .mjs files. Build context is the spike directory (scripts/spikes/s7-sqlite-two-process), see compose.yaml.
# Same base image as docker/Dockerfile. better-sqlite3 is installed here with npm; the repo lockfile is not used.
FROM node:26-trixie-slim
# Toolchain in case no prebuilt better-sqlite3 binary matches this Node ABI / platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# Mirror the repo layout so common.mjs resolves better-sqlite3 via ../../../packages/db/package.json unchanged.
WORKDIR /app/packages/db
RUN echo '{"name":"s7-db-stub","private":true}' > package.json \
 && npm install --no-audit --no-fund better-sqlite3@13.2.0 \
 && node -e "const D=require('better-sqlite3'); console.log('sqlite', new D(':memory:').prepare('select sqlite_version() v').get().v)"
WORKDIR /app/scripts/spikes/s7-sqlite-two-process
COPY common.mjs scenarios.mjs web.mjs worker.mjs ./
COPY docker/entry.mjs docker/
ENTRYPOINT ["node", "/app/scripts/spikes/s7-sqlite-two-process/docker/entry.mjs"]
