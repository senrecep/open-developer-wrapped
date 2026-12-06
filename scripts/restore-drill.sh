#!/usr/bin/env bash
# Docker-level restore drill (P6, report sections 11.6 and 14): proves that a backup taken by the running container
# can be restored onto an empty data volume and that the instance comes back with the same admin account. Runs the
# image through docker/compose.yaml + docker/compose.backup.yaml, so the shipped backup wiring is what is tested.
#
#   scripts/restore-drill.sh [image]        (default image: odw:ci; run from anywhere, after the image build)
#
# Env: ODW_HOST_PORT (default 3998), ODW_HEALTH_TIMEOUT (s, default 180). Compose project: odw-drill.
# Steps:
#   1. up -d, wait for healthy;
#   2. `odw admin create` via compose exec (synthetic admin@example.com, generated password), sign-in 200;
#   3. `odw backup now`, record the new file in /backups, `odw backup verify` it;
#   4. stop and remove odw, delete the odw-data volume (the key volume stays), recreate with up --no-start;
#   5. `compose run --rm odw odw restore /backups/<file> --yes` with the server stopped;
#   6. up -d, wait for healthy, sign in with the same credentials and expect 200.
# Containers and volumes are always removed, also on failure. Nothing here talks to a provider.
set -euo pipefail

image="${1:-odw:ci}"
port="${ODW_HOST_PORT:-3998}"
project="odw-drill"
timeout="${ODW_HEALTH_TIMEOUT:-180}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
url="http://localhost:${port}"
email="admin@example.com"

export ODW_IMAGE="$image" ODW_HOST_PORT="$port" ODW_PUBLIC_URL="$url"
unset ODW_BACKUP_RETENTION_DAYS
dc() { docker compose -p "$project" -f "$repo/docker/compose.yaml" -f "$repo/docker/compose.backup.yaml" "$@"; }
fail() { echo "restore-drill FAIL: $*" >&2; exit 1; }
ok() { echo "restore-drill ok: $*"; }
cleanup() { dc down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

wait_healthy() {
  local cid status deadline=$((SECONDS + timeout))
  cid="$(dc ps -q odw)"
  [ -n "$cid" ] || fail "odw container is not running"
  while :; do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$cid")"
    [ "$status" = "healthy" ] && return 0
    [ "$status" = "unhealthy" ] && fail "healthcheck unhealthy"
    [ $SECONDS -ge $deadline ] && fail "not healthy after ${timeout}s (status: $status)"
    sleep 3
  done
}

sign_in() {
  curl -s -o /dev/null -w '%{http_code}' -X POST "$url/api/auth/sign-in/email" \
    -H "Origin: $url" -H 'Content-Type: application/json' \
    --data "{\"email\":\"$email\",\"password\":\"$pw\"}"
}

list_backups() { dc exec -T odw sh -c 'ls -1A /backups'; }

# A leftover project from an interrupted run would make every later step lie.
cleanup

# 1. Start with the backup overlay.
dc up -d --no-build
wait_healthy
ok "started and healthy"

# 2. Admin through the CLI, then a real sign-in.
pw="$(head -c 18 /dev/urandom | base64 | tr -d '/+=')Aa1!"
printf '%s\n' "$pw" | dc exec -T odw odw admin create --name "Restore Drill" --email "$email" >/dev/null \
  || fail "'odw admin create' failed"
code="$(sign_in)"
[ "$code" = "200" ] || fail "sign-in before backup returned HTTP $code"
ok "admin created, sign-in 200"

# 3. Backup now. The file is taken from the CLI output when it names one under /backups; otherwise it is the file
# that appeared in /backups, or (a same-day backup overwritten in place) the most recently modified one.
before="$(list_backups)"
out="$(dc exec -T odw odw backup now)" || fail "'odw backup now' failed"
new="$(printf '%s\n' "$out" | grep -oE '/backups/[^[:space:]"'"'"',]+' | head -n 1 | sed 's|^/backups/||' || true)"
if [ -n "$new" ] && ! dc exec -T odw test -f "/backups/$new"; then new=""; fi
if [ -z "$new" ]; then
  after="$(list_backups)"
  added="$(comm -13 <(printf '%s\n' "$before" | sed '/^$/d' | sort) <(printf '%s\n' "$after" | sed '/^$/d' | sort))"
  db="$(printf '%s\n' "$added" | grep -E '\.(db|sqlite|sqlite3)$' || true)"
  if [ "$(printf '%s\n' "$added" | sed '/^$/d' | wc -l | tr -d ' ')" -eq 1 ]; then
    new="$added"
  elif [ "$(printf '%s\n' "$db" | sed '/^$/d' | wc -l | tr -d ' ')" -eq 1 ]; then
    # Several new files (the CLI also wrote a sidecar): take the database file.
    new="$db"
  elif [ -z "$added" ]; then
    new="$(dc exec -T odw sh -c 'ls -1t /backups' | grep -E '\.(db|sqlite|sqlite3)$' | head -n 1 || true)"
  fi
fi
case "$new" in */*|"") fail "could not identify the backup file (CLI output: $(printf '%s' "$out" | head -c 300))";; esac
backup="/backups/$new"
dc exec -T odw odw backup verify "$backup" >/dev/null || fail "'odw backup verify $backup' failed"
ok "backup $backup written and verified"

# 4. Lose the data volume (the key volume stays, as after a disk failure on the data disk).
dc stop odw >/dev/null
dc rm -f odw >/dev/null
volume="$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.volume=odw-data")"
[ -n "$volume" ] || fail "odw-data volume not found"
docker volume rm "$volume" >/dev/null || fail "could not remove $volume"
dc up --no-start --no-build >/dev/null
dc run --rm -T --no-deps odw sh -c 'test ! -e /data/odw.db' || fail "the recreated data volume is not empty"
ok "data volume $volume deleted and recreated empty"

# 5. Restore with the server stopped.
dc run --rm -T --no-deps odw odw restore "$backup" --yes >/dev/null || fail "'odw restore $backup --yes' failed"
ok "restored $backup"

# 6. Back up, healthy, same admin can sign in.
dc up -d --no-build
wait_healthy
curl -fsS "$url/api/setup/status" | grep -q '"adminExists":true' || fail "setup status does not report the admin after restore"
code="$(sign_in)"
[ "$code" = "200" ] || fail "sign-in after restore returned HTTP $code"
ok "healthy after restore, sign-in 200"

echo "restore-drill: all steps passed for $image"
