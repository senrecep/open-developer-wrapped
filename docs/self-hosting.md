# Self-hosting

ODW runs as one container with a SQLite database. Each instance has its own admin, its own provider credentials and
its own data; nothing depends on a central service or on a maintainer account. This page covers installation, the
first admin, upgrades and safe exposure. Container details are in [docker.md](docker.md).

Supported providers in 1.0: **GitHub** (github.com) and **Bitbucket Cloud**. GitLab and GitHub Enterprise Server are
planned for P7 and are not available yet.

## Requirements

- Docker Engine with Docker Compose v2.24 or later (the overlays use the `!reset` tag).
- A clone of this repository (the compose files build the image from source), or an image you built with
  `docker build` ([docker.md](docker.md), "Labels and versioning").
- Outbound HTTPS to the providers you connect (`api.github.com`, `github.com`, `api.bitbucket.org`,
  `bitbucket.org`). ODW makes no other outbound requests.
- For remote access: a domain name and ports 80 and 443, or an existing reverse proxy.

### Resources

One user needs little: a single small VM or a home server is enough. CPU is used mainly while a sync runs and while
the dashboard or a Wrapped is computed (analytics run at read time). Disk use is the SQLite database plus backups;
the daily maintenance job logs `db.size_warning` when the database exceeds `ODW_DB_SIZE_WARN_MB` (default 2048 MB).
Plan backup space for `ODW_BACKUP_RETENTION_DAYS` copies (default 7) of the database.

## Install

From the repository root:

```sh
docker compose -f docker/compose.yaml up -d --build
```

The app listens on `http://localhost:3000`, published on `127.0.0.1` only. On first start it creates the master key
at `/secrets/odw.key` (volume `odw-secrets`, mode 0600) and logs its path, never its content.

To turn on scheduled backups from the start, add the backup overlay to this and every later command:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d --build
```

## First admin

ODW has exactly one admin account, and sign-up is disabled.

**Primary: the `odw` CLI.** It prompts for name, email and password (the password is not echoed):

```sh
docker compose -f docker/compose.yaml exec odw odw admin create
```

For scripted installs, pass `--name` and `--email` and pipe the password on stdin (`-T` disables the TTY):

```sh
printf '%s\n' "$PASSWORD" | docker compose -f docker/compose.yaml exec -T odw \
  odw admin create --name "Admin" --email admin@example.com
```

Then open `http://localhost:3000`, sign in, and finish the setup wizard.

**Fallback: the setup token.** Before any admin exists, the wizard asks for a one-time setup token. It is written to
`/data/setup-token` (mode 0600), works once, expires after 30 minutes and is never logged:

```sh
docker compose -f docker/compose.yaml exec odw cat /data/setup-token
```

### Confirm the key backup

The wizard does not finish until you confirm that the master key is backed up. Do it now:
[backup-restore.md](backup-restore.md), "Backing up the key". Without the key, a restored database cannot decrypt
its provider credentials.

### Connect providers

Add connections under **Connections**. Which credential to use, and the permissions it needs:
[auth-setup.md](auth-setup.md), [github-setup.md](github-setup.md), [bitbucket-setup.md](bitbucket-setup.md). The
recommended GitHub credential is a read-only fine-grained token or a GitHub App user token.

## Upgrade

1. **Back up first**, and check the backup:

   ```sh
   docker compose -f docker/compose.yaml -f docker/compose.backup.yaml exec odw odw backup now
   docker compose -f docker/compose.yaml -f docker/compose.backup.yaml exec odw odw backup verify /backups/odw-2026-12-06.db
   ```

   Use the file name that `backup now` prints. Note the image you are running (`ODW_IMAGE`, or the commit you
   built).

2. **Get the new version**: check out the new release tag and rebuild, or pull your new image and set
   `ODW_IMAGE`:

   ```sh
   git fetch --tags && git checkout v1.0.0
   docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d --build
   ```

3. **Migrations run on boot.** Wait until `docker compose -f docker/compose.yaml -f docker/compose.backup.yaml ps`
   shows the `odw` container as healthy, and check the logs for errors:

   ```sh
   docker compose -f docker/compose.yaml -f docker/compose.backup.yaml logs odw
   ```

4. Read the [CHANGELOG](../CHANGELOG.md) for notes about the new version.

**Rollback.** Migrations only move forward; an older image is not guaranteed to work with a database that a newer
version has migrated. To go back, restore the pre-upgrade backup with the old image:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml stop odw
ODW_IMAGE=odw:<previous-tag> docker compose -f docker/compose.yaml -f docker/compose.backup.yaml \
  run --rm odw odw restore /backups/odw-2026-12-06.db --yes
ODW_IMAGE=odw:<previous-tag> docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d
```

Data synced after the backup is lost by a rollback; the next sync fetches it again.

## Exposing the instance safely

- Keep the default `127.0.0.1` binding and put a TLS reverse proxy in front: the Caddy overlay, nginx or Traefik
  ([reverse-proxy.md](reverse-proxy.md)).
- Set `ODW_PUBLIC_URL` to the `https://` URL, `ODW_ALLOWED_HOSTS` to its host name, and `ODW_TRUSTED_PROXIES` to the
  proxy's address only (the Caddy overlay does all three).
- Create the admin before the instance is reachable from the network.
- `GET /healthz` returns only `{"status":"ok"}`, needs no authentication and is exempt from the host check, so a load
  balancer or container health check can call it on `127.0.0.1`. Everything else needs the admin session.
- Do not publish the port with `ODW_BIND=0.0.0.0` unless a firewall in front of Docker restricts it.

More: [security.md](security.md) (threat model and controls), [privacy.md](privacy.md) (what is stored),
[env-reference.md](env-reference.md) (all settings).
