# Docker

ODW ships as one container image plus Docker Compose files in `docker/`. The base file runs the app; overlays add
TLS, backups and replication. Run every command from the repository root. For a first installation, follow
[self-hosting.md](self-hosting.md).

## The image

Built from `docker/Dockerfile` in two stages on `node:26-trixie-slim`:

- **build**: installs dependencies with pnpm 12.26.0, builds every workspace package and the web app, and produces a
  production-only tree with `pnpm deploy --prod`;
- **runtime**: the production tree in `/app/server`, the built web app in `/app/web`, `tini` as PID 1, and an `odw`
  CLI wrapper on the `PATH` (`/usr/local/bin/odw`).

| Property | Value |
|---|---|
| User | `node` (non-root); `scripts/check-image.sh` fails if the process runs as uid 0 |
| Root filesystem | Read-only in compose (`read_only: true`), with `tmpfs` on `/tmp` |
| Capabilities | All dropped (`cap_drop: [ALL]`), `no-new-privileges` |
| Writable paths | `/data`, `/secrets` (mode 0700) and `/backups` (mode 0700), all owned by `node` |
| Port | `3000` inside the container |
| Health check | `GET http://127.0.0.1:3000/healthz` every 30 seconds |
| Environment preset | `NODE_ENV=production`, `PORT=3000`, `ODW_DATA_DIR=/data`, `APP_ENCRYPTION_KEY_FILE=/secrets/odw.key`, `ODW_WEB_DIST=/app/web`, `BETTER_AUTH_TELEMETRY=0` |

The design is recorded in [ADR 0001](adr/0001-container-hardening-and-toolchain-pins.md). CI builds the image and
runs `scripts/check-image.sh` (non-root user, read-only root filesystem, healthy health check, key file and
directory modes, port published on loopback only, no development packages in the image).

### Labels and versioning

The image carries OCI labels: `org.opencontainers.image.title`, `org.opencontainers.image.description`,
`org.opencontainers.image.licenses` (`Apache-2.0`) and `org.opencontainers.image.version`, set from the
`ODW_VERSION` build argument:

```sh
docker build -f docker/Dockerfile --build-arg ODW_VERSION=1.0.0 -t odw:1.0.0 .
docker image inspect odw:1.0.0 --format '{{ index .Config.Labels "org.opencontainers.image.version" }}'
```

Versions follow semantic versioning. Compose runs the tag in `ODW_IMAGE` (default `odw:local`, which
`docker compose ... up --build` builds from source). To run a tagged build, set `ODW_IMAGE=odw:1.0.0`.

## Volumes

| Volume | Mount | Holds | Back up |
|---|---|---|---|
| `odw-data` | `/data` | `odw.db` (SQLite with its WAL files) and the one-time `setup-token` | Through ODW backups ([backup-restore.md](backup-restore.md)); do not copy the live file while the server runs |
| `odw-secrets` | `/secrets` | Master key `odw.key` and rotation files `odw.<label>.key` | Separately from everything else ([backup-restore.md](backup-restore.md), "Backing up the key") |
| `odw-backups` | `/backups` | Daily backups `odw-YYYY-MM-DD.db` (only with the backup overlay) | Copy off the host |

Keep the key on its own volume: a leak of the database volume or of a backup then does not expose provider tokens.

## Base compose file

`docker/compose.yaml` runs the `odw` service:

```sh
docker compose -f docker/compose.yaml up -d --build
```

- The port is published on `127.0.0.1:3000` only (`ODW_BIND`, `ODW_HOST_PORT`). Nothing on the network can reach
  the instance until you add a reverse proxy ([reverse-proxy.md](reverse-proxy.md)). `ODW_BIND=0.0.0.0` publishes it
  on every interface over plain HTTP, and Docker-published ports bypass host firewalls such as ufw.
- `restart: unless-stopped`.
- Logs go to Docker's `json-file` driver with rotation: at most 5 files of 10 MB each
  (`docker compose -f docker/compose.yaml logs odw`).

## Overlays

Overlays are extra compose files that change or extend the base. Pass every file on every command, in the same order;
they combine freely. With the experimental split overlay, backups need one more file (see "Separate web and worker
processes").

### TLS with Caddy: `docker/compose.caddy.yaml`

Adds a Caddy reverse proxy with automatic HTTPS, removes odw's host port, and sets `ODW_PUBLIC_URL`,
`ODW_ALLOWED_HOSTS` and `ODW_TRUSTED_PROXIES` (Caddy's pinned address):

```sh
ODW_DOMAIN=odw.example.com docker compose -f docker/compose.yaml -f docker/compose.caddy.yaml up -d
```

DNS for the domain must point at the host, and ports 80 and 443 must be reachable. Details:
[reverse-proxy.md](reverse-proxy.md).

### Scheduled backups: `docker/compose.backup.yaml`

Adds the `odw-backups` volume at `/backups` and sets `ODW_BACKUP_DIR=/backups`, which turns on the daily backup:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d
```

Details: [backup-restore.md](backup-restore.md).

### Replication with Litestream: `docker/compose.litestream.yaml`

Opt-in continuous replication to object storage, configured with `LITESTREAM_REPLICA_URL`,
`LITESTREAM_ACCESS_KEY_ID` and `LITESTREAM_SECRET_ACCESS_KEY` in `.env`:

```sh
docker compose -f docker/compose.yaml -f docker/compose.litestream.yaml up -d
```

Replicas are **plaintext** private metadata and keep deleted data until their retention expires; encrypt the target
storage. The key is never replicated. Read [backup-restore.md](backup-restore.md), "Litestream", before enabling it.

### Everything together

```sh
ODW_DOMAIN=odw.example.com docker compose \
  -f docker/compose.yaml -f docker/compose.caddy.yaml -f docker/compose.backup.yaml \
  up -d
```

### Separate web and worker processes: `docker/compose.split.yaml`

**Experimental and optional.** The default `docker/compose.yaml` is unchanged and still runs everything in one process
(`ODW_PROCESS_ROLE=all`). This overlay splits the work into two containers that use the same image and share the same
`odw-data` and `odw-secrets` volumes:

```sh
docker compose -f docker/compose.yaml -f docker/compose.split.yaml up -d --build
```

- `odw` runs with `ODW_PROCESS_ROLE=web`. It serves HTTP, is the only service that publishes a port, and migrates the
  database at startup. "Sync now" queues a job in the database for the worker instead of running it. A write
  that cannot get the database within `ODW_DB_BUSY_TIMEOUT_MS` (250 ms by default for `web`) gets
  `503 Service Unavailable` with `Retry-After: 2`.
- `odw-worker` runs with `ODW_PROCESS_ROLE=worker`. It runs the sync jobs, the sync schedule and the daily maintenance.
  It never migrates: at startup it waits up to 5 minutes for the web process to bring the schema up to date and stops
  with an error if that does not happen. Its `/health/live` and `/health/ready` endpoints
  (`ODW_WORKER_HEALTH_PORT=3001`) listen on the container's loopback interface only, for its own healthcheck.
- A job is leased to one worker at a time. When the worker is stopped it finishes the provider page in flight, saves
  the job's position and hands the job back, so the overlay gives it `stop_grace_period: 90s` and
  `update_config.order: stop-first`. Plain Docker Compose ignores `update_config` (only Docker Swarm reads it);
  `docker compose up -d` stops the old worker container before it starts the new one, so do not rely on the setting
  outside Swarm and run one worker replica. If a worker is killed, the job is resumed from its saved position about a
  minute later, when the lease runs out.
- Maintenance, wipe and `odw backup now` take a lock in the database, so they never run at the same time in either
  process.
- An OAuth access token is refreshed by one process at a time. A request or job that needs the same connection's
  token while the other process refreshes it waits for that refresh, at most 90 seconds (one 60-second token exchange
  plus a margin); past that it fails as a temporary error and is retried.

Scheduled backups with this overlay need `docker/compose.backup.yaml` and then `docker/compose.split-backup.yaml`, in
this order:

```sh
docker compose -f docker/compose.yaml -f docker/compose.split.yaml -f docker/compose.backup.yaml \
  -f docker/compose.split-backup.yaml up -d --build
```

The daily backup runs in `odw-worker`, which is defined with `extends` from `docker/compose.yaml` and so does not get
what `docker/compose.backup.yaml` adds to `odw`. Without the third file only `odw` has `/backups`, the worker has no
`ODW_BACKUP_DIR`, and scheduled backups stop without an error. The worker's backup, "Delete everything" in `odw` and
`odw backup now` take the database lock, so a backup never copies a database that is half erased.

Keep the defaults unless you have a reason to split the processes.

## Everyday commands

Replace `docker compose` with your full `docker compose -f ...` list.

| Task | Command |
|---|---|
| Create the first admin | `docker compose exec odw odw admin create` |
| Read the fallback setup token | `docker compose exec odw cat /data/setup-token` |
| Follow the logs | `docker compose logs -f odw` |
| Back up now | `docker compose exec odw odw backup now` |
| Verify a backup | `docker compose exec odw odw backup verify /backups/odw-2026-12-05.db` |
| Restore | `docker compose stop odw`, then `docker compose run --rm odw odw restore /backups/odw-2026-12-05.db --yes`, then `docker compose up -d` |
| Print a new random key | `docker compose run --rm --no-deps odw odw keygen` |
| Delete stored credentials after a lost key | `docker compose run --rm odw odw credentials purge` |
| Stop (volumes are kept) | `docker compose down` |

`docker compose down -v` deletes the volumes, including the database and the key. Do not use it unless you mean to
discard the instance.
