# Release checklist

Steps for cutting a release, written for 1.0.0. Copy the list into the release issue or pull request and tick each
item there. Every item must be done; an item that cannot be done blocks the release.

## Before the tag

- [ ] **CI is green on the release commit**: the `check` job (types, unit tests, dependency rules, guards, dependency
  audit, fixture and production-tree checks), the `docker` job (image build and `scripts/check-image.sh`), the
  Playwright end-to-end job, the licence audit (`node scripts/check-licenses.mjs`) and the notices check
  (`node scripts/generate-notices.mjs --check`).
- [ ] **The restore drill is green**: `bash scripts/restore-drill.sh odw:ci` against the image built from the release
  commit ([backup-restore.md](backup-restore.md), "The restore drill").
- [ ] **The security checklist has no unexplained row**: every row in [security.md](security.md) is either Done with
  an existing path as evidence, or Deferred with a P6 amendment id that explains why.
- [ ] **Versions are 1.0.0**: every workspace package (`packages/*/package.json`) and app (`apps/*/package.json`) is at `1.0.0`, except
  `@odw/provider-sdk`, which is already `1.0.0` and keeps its own version; the provider contract (`PROVIDER_CONTRACT_VERSION` in
  `packages/provider-sdk/src/contract.ts`) is `1.2.0`.
- [ ] **The CHANGELOG date is the tag date**: the `## [1.0.0] - YYYY-MM-DD` heading in [CHANGELOG.md](../CHANGELOG.md)
  carries the date on which the tag is created.
- [ ] **`THIRD_PARTY_NOTICES` is regenerated** with `node scripts/generate-notices.mjs` from the release lockfile, and
  `node scripts/generate-notices.mjs --check` passes.

## Build and smoke test

- [ ] **Build the release image** from the repository root:

  ```sh
  docker build -f docker/Dockerfile --build-arg ODW_VERSION=1.0.0 -t odw:1.0.0 .
  docker image inspect odw:1.0.0 --format '{{ index .Config.Labels "org.opencontainers.image.version" }}'
  ```

  The second command prints `1.0.0`.
- [ ] **Smoke test on a fresh volume**: run the image with new, empty volumes and check that

  - the container becomes healthy and `GET /healthz` returns `{"status":"ok"}`;
  - `odw admin create` works and the admin can sign in;
  - the setup wizard asks for the key backup confirmation;
  - a connection can be added with a test credential of your own, a sync completes, and the dashboard and a
    Wrapped render;
  - a share card downloads as PNG and static HTML with no external requests in the browser's network panel;
  - `odw backup now` and `odw backup verify` succeed with the backup overlay.

  ```sh
  ODW_IMAGE=odw:1.0.0 docker compose -p odw-smoke \
    -f docker/compose.yaml -f docker/compose.backup.yaml up -d
  ```

  Remove the smoke-test project afterwards with
  `docker compose -p odw-smoke -f docker/compose.yaml -f docker/compose.backup.yaml down -v`.

## Tag

- [ ] **The maintainer creates the tag `v1.0.0`** on the release commit. The tag is created by the maintainer only,
  never by automation.
