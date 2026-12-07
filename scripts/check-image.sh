#!/usr/bin/env bash
# Runtime checks for the built image (report section 16, P1 test plan: "Image: non-root user, read-only FS,
# healthcheck"). Starts the image through docker/compose.yaml, so the shipped compose hardening is what is tested.
#
#   scripts/check-image.sh [image]        (default image: odw:ci; run from anywhere)
#
# Env: ODW_HOST_PORT (default 3999), ODW_CHECK_PROJECT (default odw-imagecheck-$$), ODW_HEALTH_TIMEOUT (s, default 180).
# Asserts: non-root user, OCI version label, read-only root FS, healthy healthcheck, /secrets 0700 and key file 0600,
# /backups owned by node with mode 0700, port published on 127.0.0.1 only, no sources/tests/maps/tsconfig/tsbuildinfo or dev-only packages in the image,
# a loadable resvg binary with the vendored raster fonts, and `odw admin create`
# via `docker compose exec` followed by a working sign-in. Always removes its containers and volumes.
set -euo pipefail

image="${1:-odw:ci}"
port="${ODW_HOST_PORT:-3999}"
project="${ODW_CHECK_PROJECT:-odw-imagecheck-$$}"
timeout="${ODW_HEALTH_TIMEOUT:-180}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
url="http://localhost:${port}"

export ODW_IMAGE="$image" ODW_HOST_PORT="$port" ODW_PUBLIC_URL="$url"
dc() { docker compose -p "$project" -f "$repo/docker/compose.yaml" "$@"; }
fail() { echo "image-check FAIL: $*" >&2; exit 1; }
ok() { echo "image-check ok: $*"; }
cleanup() { dc down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

dc up -d --no-build
cid="$(dc ps -q odw)"
[ -n "$cid" ] || fail "container did not start"

# 1. Non-root user.
user="$(docker inspect -f '{{.Config.User}}' "$image")"
case "$user" in ""|root|0|0:*) fail "image user is '${user}'";; esac
[ "$(dc exec -T odw id -u)" != "0" ] || fail "process runs as uid 0"
ok "non-root user ($user)"

# 1b. Release version label (Dockerfile ARG ODW_VERSION).
version="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$image")"
case "$version" in ""|"<no value>") fail "image has no org.opencontainers.image.version label";; esac
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$' || fail "image version label '$version' is not a semantic version"
ok "image version label $version"

# 2. Read-only root filesystem; /data stays writable.
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$cid")" = "true" ] || fail "ReadonlyRootfs is not true"
# /home/node is owned by the runtime user, so only a read-only root FS makes this write fail.
if dc exec -T odw sh -c 'touch /home/node/.rw-probe' 2>/dev/null; then fail "root filesystem is writable"; fi
dc exec -T odw sh -c 'touch /data/.rw-probe && rm /data/.rw-probe' || fail "/data is not writable"
ok "read-only root filesystem"

# 3. Healthcheck reaches healthy.
deadline=$((SECONDS + timeout))
while :; do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$cid")"
  [ "$status" = "healthy" ] && break
  [ "$status" = "unhealthy" ] && fail "healthcheck unhealthy"
  [ $SECONDS -ge $deadline ] && fail "not healthy after ${timeout}s (status: $status)"
  sleep 3
done
ok "healthcheck healthy"

# 4. Key material permissions (the key itself is never printed).
[ "$(dc exec -T odw stat -c %a /secrets)" = "700" ] || fail "/secrets is not 0700"
[ "$(dc exec -T odw stat -c %a /secrets/odw.key)" = "600" ] || fail "/secrets/odw.key is not 0600"
ok "/secrets 0700, odw.key 0600"

# 4b. Backup mount point (docker/compose.backup.yaml mounts a volume here, which copies this owner and mode).
[ "$(dc exec -T odw stat -c '%U %a' /backups)" = "node 700" ] || fail "/backups is not owned by node with mode 0700"
ok "/backups node 0700"

# 5. Published on loopback only by default.
bindings="$(docker port "$cid" 3000/tcp)"
echo "$bindings" | grep -qv '^127\.0\.0\.1:' && fail "port 3000 published beyond 127.0.0.1: $bindings"
ok "published on $bindings"

# 6. Runtime image contents: dist and production dependencies only.
leaks="$(dc exec -T odw sh -c '
  cd /app/server
  ls -d src tsconfig*.json *.tsbuildinfo 2>/dev/null
  find /app -name "*.map" -o -name "*.tsbuildinfo"
  find /app -name "*.test.*" -not -path "*/node_modules/*"
  find node_modules/.pnpm -maxdepth 5 -path "*/node_modules/@odw/*" \( -name src -o -name "tsconfig*.json" -o -name "*.test.*" \)
  ls node_modules/.pnpm | grep -E "^(@types\+[^@]+|@esbuild\+[^@]+|@esbuild-kit\+[^@]+|@drizzle-team\+brocli|tsx|drizzle-kit|esbuild|get-tsconfig|resolve-pkg-maps|source-map-support|source-map|buffer-from|undici-types|typescript|vitest|vite|react|react-dom|scheduler)@" || true
')"
[ -z "$leaks" ] || fail "non-runtime files in image:
$(echo "$leaks" | head -30)"
ok "image holds dist and production dependencies only"

# 6b. Share-card raster: the resvg native binary loads (pnpm installed the glibc optional package for this platform
# and `pnpm deploy --prod` carried it) and the vendored OFL fonts are present, since the image has no system fonts.
dc exec -T odw node -e "require('@resvg/resvg-js')" || fail "@resvg/resvg-js does not load in the image"
for f in IBMPlexSans-Regular IBMPlexSans-Medium IBMPlexSans-SemiBold IBMPlexMono-Regular IBMPlexMono-Medium IBMPlexMono-SemiBold Fraunces-SemiBold; do
  dc exec -T odw test -s "/app/server/assets/fonts/$f.ttf" || fail "missing /app/server/assets/fonts/$f.ttf"
done
dc exec -T odw test -s /app/server/assets/fonts/OFL.txt || fail "missing /app/server/assets/fonts/OFL.txt"
ok "resvg loads; raster fonts under /app/server/assets/fonts"

# 7. First-admin CLI on PATH, then a real sign-in through the HTTP API.
pw="$(head -c 18 /dev/urandom | base64 | tr -d '/+=')Aa1!"
printf '%s\n' "$pw" | dc exec -T odw odw admin create --name "Image Check" --email imagecheck@example.com >/dev/null \
  || fail "'docker compose exec odw odw admin create' failed"
curl -fsS "$url/api/setup/status" | grep -q '"adminExists":true' || fail "setup status does not report the admin"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$url/api/auth/sign-in/email" \
  -H "Origin: $url" -H 'Content-Type: application/json' \
  --data "{\"email\":\"imagecheck@example.com\",\"password\":\"$pw\"}")"
[ "$code" = "200" ] || fail "sign-in returned HTTP $code"
ok "odw admin create via compose exec, sign-in 200"

echo "image-check: all checks passed for $image"
