# S7 spike in Linux containers (+ Litestream)

Runs the S7 benchmark in its intended form: `web` and `worker` in **two containers** sharing **one named Docker
volume** that holds the SQLite file (WAL), with a third container running Litestream 0.5 that replicates the same DB to
a file replica on a second volume. Result note: `docs/spikes/S7-single-instance-sqlite.md` (section "Linux containers
+ Litestream").

Spike code only: no network calls at run time (only image pulls and the `npm install` in the image build), no
tokens, synthetic data. The compose project is named `odw-s7-spike`, so it never shares containers or volumes with the
app stack in `docker/`.

## Files

| File | Purpose |
|---|---|
| `Dockerfile` | `node:26-trixie-slim` (same base as `docker/Dockerfile`) + `better-sqlite3@13.2.0` installed with npm for the container's platform; the repo lockfile is not used. Mirrors the repo layout so `../common.mjs` resolves it unchanged. |
| `compose.yaml` | Services `web`, `worker` (`stop_grace_period: 10s`), `tools` (seed/prep/check), `litestream`, `restore`; volumes `s7-data`, `s7-replica`, `s7-restore`. |
| `litestream.yml` | One DB (`/data/odw.db`) → `file:///replica`, Litestream defaults otherwise. |
| `entry.mjs` | Container entry. `web`/`worker` fork `../web.mjs` / `../worker.mjs` (same benchmark logic as the host run) and replace fork IPC with a file barrier on the shared volume (`/data/ctl`); the containers share one kernel clock, so both start at the same instant. |
| `orchestrate.mjs` | Host-side driver: per run resets the DB from the template, (re)starts Litestream and waits for its initial snapshot, runs both containers, collects result JSON; then the stop/kill/restore test; ends with `docker compose down -v`. |

## Run

```sh
node scripts/spikes/s7-sqlite-two-process/docker/orchestrate.mjs --duration=30 --warmup=3 \
  --plan=B:on:3,H:on:3,D:on,G:on,G:off,B:off --out=/tmp/s7-docker.json
```

Needs Docker with compose v2, Node >= 24 and the repo's `node_modules` on the host: `orchestrate.mjs` drives
`docker compose` and imports `../scenarios.mjs`, which loads better-sqlite3 from `packages/db`. `--plan` is a list of
`SCENARIO:on|off[:repeat]` (Litestream on/off); scenarios are those of `../scenarios.mjs`. `--no-stop-test` skips the
stop/restore test, `--keep` skips the final `down -v`. Total time for the default plan: about 9 minutes.

Stop/restore test (after the scenario runs): fresh DB + Litestream, worker alone writing scenario B pages;
`docker compose stop worker` (SIGTERM, forwarded to `worker.mjs`, which finishes the current transaction and exits);
`integrity_check`; restart the worker and `docker compose kill -s SIGKILL` it mid-write; `integrity_check`; wait 5 s,
stop Litestream, `litestream restore` into the empty `s7-restore` volume, `integrity_check` and compare markers
(`sync_checkpoint` pages/cursor, row counts, last `updated_at`) with the source.

## Limits

On a macOS host this runs inside the Docker VM (e.g. OrbStack or Docker Desktop): a Linux kernel and a Linux
filesystem on a virtual disk, but not the fsync cost or noisy neighbours of a real VPS disk. Rerun on the target
server before treating the numbers as final.
