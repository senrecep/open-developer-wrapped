# Backup and restore

An ODW instance has two things to back up, and they must be backed up **separately**:

| What | Where (Docker) | Why |
|---|---|---|
| The database | `odw-data` volume, `/data/odw.db` | All collected activity, settings, Wrapped snapshots and the **encrypted** provider credentials |
| The master key | `odw-secrets` volume, `/secrets/odw.key`, plus any rotation files `odw.<label>.key` beside it | Decrypts the stored credentials. It is never inside a database backup |

Without the matching key, a restored database cannot decrypt its credentials: startup stops with
`ODW_KEY_MISSING: credentials use keyId <id>; ...`. You can then either mount the right key or run
`odw credentials purge`, which deletes every stored credential so you can reconnect.

Commands below run from the repository root. `docker compose` stands for
`docker compose -f docker/compose.yaml -f docker/compose.backup.yaml` (add your other overlays, such as
`-f docker/compose.caddy.yaml`, to every command). See [docker.md](docker.md) for the overlays.

## What a backup contains

A backup is a complete, consistent SQLite copy made with `VACUUM INTO`. It contains:

- **plaintext activity metadata**: repository names (private ones included), dates, counts, line statistics, pull
  request titles if stored, email addresses used for attribution, Wrapped snapshots;
- **encrypted** provider credentials (AES-256-GCM; useless without the key file);
- the admin account (password hash, passkeys) and sessions.

Treat every backup as private data. Store it with the same care as the host. Deleting data in ODW does not remove it
from backups you already made.

## Scheduled backups

Scheduled backups are **off** until `ODW_BACKUP_DIR` is set. The `docker/compose.backup.yaml` overlay adds the
`odw-backups` volume at `/backups` and sets `ODW_BACKUP_DIR=/backups`:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d
```

With the experimental split overlay (`docker/compose.split.yaml`) the backup runs in the worker container, so also
add `docker/compose.split-backup.yaml` after `docker/compose.backup.yaml`; see [docker.md](docker.md), "Separate web
and worker processes".

The daily maintenance job (`ODW_MAINTENANCE_CRON`, default `30 3 * * *` in the server's timezone) then:

- writes `/backups/odw-YYYY-MM-DD.db`, named by the UTC date of the run, with file mode 0600 (the directory is
  created with mode 0700). The copy is written to a hidden `.partial` file first and renamed when complete, so a
  crash never leaves a half-written backup under the final name. A second backup on the same date replaces that
  date's file;
- keeps the newest `ODW_BACKUP_RETENTION_DAYS` dates (default 7) and deletes older `odw-*.db` files in that
  directory. Other files there are never touched;
- prunes finished sync history older than 14 days;
- deletes expired WebAuthn challenge rows (`verification` table), logging `maintenance.verifications_pruned` when it deletes any;
- deletes expired passkey-enrollment step-up tokens (`step_up_token` table), logging
  `maintenance.step_up_tokens_pruned` when it deletes any;
- logs `db.size_warning` when the database is larger than `ODW_DB_SIZE_WARN_MB` (default 2048 MB).

All four variables are described in [env-reference.md](env-reference.md), "Backups and maintenance".

The `odw-backups` volume lives on the same host. Copy backups off the host as well (for example with your usual
volume backup tool), and keep the key backup in a different place from the database backups.

## Manual backup

While the server runs:

```sh
docker compose exec odw odw backup now
# or into another directory inside the container:
docker compose exec odw odw backup now --dir /backups/manual
```

Without `--dir`, the backup goes to `ODW_BACKUP_DIR`. Take a manual backup before every upgrade.

## Verifying a backup

```sh
docker compose exec odw odw backup verify /backups/odw-2026-12-05.db
```

`verify` opens the file read-only and checks:

- SQLite `integrity_check` returns `ok`;
- the backup's applied migrations are known to this build (a backup from a newer version is refused);
- every key id used by the backup's credentials matches a key the server has loaded.

It never writes to the backup and never generates a key file.

## Restoring

Restore replaces the live database with a verified backup. The server must be stopped first.

1. Stop the server (the volumes stay):

   ```sh
   docker compose stop odw
   ```

   With the Litestream overlay, stop the `litestream` sidecar too, and keep `-f docker/compose.litestream.yaml` in
   these commands. `depends_on` does not stop it with `odw`, and a running sidecar keeps the database open and goes
   on replicating while the file is replaced:

   ```sh
   docker compose -f docker/compose.yaml -f docker/compose.backup.yaml -f docker/compose.litestream.yaml stop odw litestream
   ```

2. Check the backup:

   ```sh
   docker compose run --rm odw odw backup verify /backups/odw-2026-12-05.db
   ```

3. Restore it. `--yes` confirms that the current database is replaced:

   ```sh
   docker compose run --rm odw odw restore /backups/odw-2026-12-05.db --yes
   ```

   `restore` runs the same checks as `verify` and refuses the file if any check fails, before the live database is
   touched. In particular, a backup whose credentials use a key id that is not loaded is refused, so a restore can
   never end in `ODW_KEY_MISSING`.

4. Start the server. Migrations newer than the backup run on boot:

   ```sh
   docker compose up -d
   ```

Sessions in the backup are restored with it; sign in again if your browser session is not among them.

With the Litestream overlay, give replication a fresh replica before you start the services in step 4: point
`LITESTREAM_REPLICA_URL` at a new, empty path (or delete the old replica at the storage provider), then run step 4
with `-f docker/compose.litestream.yaml` so both services start. The old replica describes the database you just replaced, and restoring from it later would bring that
database back.

### Restoring on a new host

Restore the key first, then the database:

1. Create the volumes and restore the key files into `odw-secrets` (see "Backing up the key" below).
2. Copy the backup file into the `odw-backups` volume as the server's user (uid 1000) with mode 0600, streaming it
   through the container the same way as the key:

   ```sh
   docker compose run --rm -T --no-deps --entrypoint sh odw \
     -c 'umask 077 && cat > /backups/odw-2026-12-05.db' < ./odw-2026-12-05.db
   ```

   Do not use `docker compose cp` for this: it keeps the host file's owner and mode (for example uid 501, mode
   0644, readable by every user in the container), and root in the container cannot fix that afterwards, because it
   runs with every capability dropped and `/backups` is mode 0700 for uid 1000.
3. Follow the restore steps above.

## The restore drill

CI runs `scripts/restore-drill.sh` against the built image: it backs up an instance, restores the backup with the
`odw` commands above and checks that the instance comes back with its data. The backup functions themselves (file
names, modes, same-day replacement, retention, damaged files) are covered by `packages/db/src/lifecycle.test.ts`. Run the drill on
your own setup once after installing, and again after you change volumes or overlays.

### Hosted mode

With the public lookup, OAuth sign-in and the audit log on (`ODW_PUBLIC_LOOKUP=on`, `ODW_PUBLIC_SIGNUP=on`,
`ODW_AUDIT` on), a backup also holds the claimed and published lookup reports, the audit log and the users' sign-in
tokens, sealed with the master key like provider credentials. The in-process drill
`apps/server/src/read-e2e/restore-drill.test.ts` ("hosted mode") checks that after `odw restore` with the same key
file:

- a user's claimed report and its public `/u/<slug>` page read back unchanged, and the user's session from before
  the backup still works;
- the audit log is still append-only (an `UPDATE` or `DELETE` on `audit_events` is refused) while new audited actions
  are added;
- a refresh with the user's own token works, so the sealed sign-in token opens with the copied key file;
- a restore whose key file holds a different key is refused before anything is written, and the message names the
  missing key id (`odw backup verify` lists the key ids a backup needs as `credential key ids`).

To run the same drill on your own hosted setup, restore the latest backup into a scratch data directory with a copy
of the key file (and any rotation files), start an instance on it that is not reachable from outside, sign in as a
test user, and check that `/me` shows the claimed report, that a published page opens, and that a refresh succeeds.
Then delete the scratch directory: it holds the same private data as the original.

## Backing up the key

The key changes rarely: back it up at first start (the setup wizard asks you to confirm this), and again whenever you
add a rotation file. The commands below stream the whole `/secrets` directory, rotation files included, through
`tar`:

```sh
# Back up (works while the server runs)
docker compose run --rm -T --no-deps --entrypoint tar odw -C /secrets -cf - . > odw-secrets.tar
chmod 600 odw-secrets.tar

# Restore into an empty odw-secrets volume (server stopped)
docker compose run --rm -T --no-deps --entrypoint tar odw -C /secrets -xf - < odw-secrets.tar
```

Store `odw-secrets.tar` offline or in a password manager, never next to the database backups: someone who holds both
can decrypt your provider tokens.

### Rotation files

Key rotation is file-based. Put a new key file beside the current one, named `odw.<label>.key` (for example
`odw.2027.key`, mode 0600; `odw keygen` prints a suitable key). The newest file by modification time encrypts; every
loaded key still decrypts. A credential moves to the new key only when it is written again, for example when you
reconnect. There is no automatic re-encryption job in 1.0 (P6-A32), so **keep every old key file** that stored
credentials may still use; startup tells you with `ODW_KEY_MISSING` if one is missing. Back up the secrets again after
adding a rotation file.

## Litestream (opt-in)

The `docker/compose.litestream.yaml` overlay adds continuous replication of the database to object storage with
[Litestream](https://litestream.io/). It is **off** unless you add the overlay:

```sh
docker compose -f docker/compose.yaml -f docker/compose.litestream.yaml up -d
```

It reads `LITESTREAM_REPLICA_URL`, `LITESTREAM_ACCESS_KEY_ID` and `LITESTREAM_SECRET_ACCESS_KEY` from your `.env`
file ([env-reference.md](env-reference.md), "Litestream overlay only").

Before you enable it, know that:

- **Replicas are plaintext.** They hold the same private activity metadata as the database. ODW does not encrypt
  them, and Litestream's own encryption support has not been checked (open question OQ-SEC3). **Encrypt the target
  storage** (server-side encryption on the bucket, or storage you control).
- **Replicas keep deleted data** until their own retention expires, including after "Delete everything".
- **Erasing takes longer.** Litestream holds a read transaction on the database, so the app's checkpoint after a
  delete stays pending while the sidecar runs, and the in-app note that erasing finishes within a day does not hold
  ([privacy.md](privacy.md), "With the Litestream overlay"). To finish an erase, stop `litestream`, restart `odw`,
  then point `LITESTREAM_REPLICA_URL` at a new, empty path (or delete the old replica at the storage provider) before
  you start `litestream` again.
- **Checkpoint settings.** `docker/litestream.yml` sets Litestream 0.5's documented checkpoint options explicitly
  (`checkpoint-interval: 1m`, `min-checkpoint-page-count: 1000`, `truncate-page-n: 121359`, the documented defaults),
  so they do not change silently with a new image.
- **The master key is never replicated.** Back it up separately as described above.
- **A `file://` target needs a volume owned by uid 1000.** The sidecar's root filesystem is read-only, so mount a
  volume at the target path. A new named volume belongs to root and the sidecar runs as uid 1000 without
  capabilities, so change its owner once before the first start, for example
  `docker run --rm -v docker_odw-replica:/replica alpine:3 chown 1000:1000 /replica` (the volume name carries the
  compose project prefix, `docker_` by default).
- CI only validates the overlay's configuration (`docker compose config`); it does not run a replica.

## After "Delete everything"

**Data settings → Delete everything** (`/settings/data`) empties the database but does **not** delete backups or replicas (see
[privacy.md](privacy.md)). If another process has the database open when you delete (for example `odw backup now` run
from a second container, or a replication sidecar), the app may report that the erase is unfinished; restart the server
to complete it. The same applies to disconnecting with **Delete data**, deleting a Wrapped and `odw credentials purge`:
they report `walCheckpoint: "pending"` (or print a warning) when a reader blocked the final checkpoint, and the end of
a data export, the next delete, the daily maintenance run or a restart finishes it. Delete backups and replicas yourself:

```sh
docker compose exec odw sh -c 'rm -f /backups/odw-*.db'
```

Remove copies you made off the host, and delete Litestream replicas at the storage provider. The key file is kept by
"Delete everything"; delete the `odw-secrets` volume only if you also want to discard the key
(`docker compose down` followed by `docker volume rm` of that volume).
