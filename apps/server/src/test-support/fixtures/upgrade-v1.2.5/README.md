# v1.2.5 upgrade fixture

Input of `apps/server/src/read-e2e/upgrade-from-1.2.x.test.ts`. The test checks that a database left by v1.2.5
upgrades to the current release and that the instance still gives the same answers with hosted flags off.

| File | Contents |
| --- | --- |
| `migrations/` | The migrations and journal shipped in v1.2.5 (`0000`..`0010`), copied byte for byte from the `v1.2.5` tag. The test checks that they match the first eleven bundled migrations. |
| `data.sql` | The data of every table of a v1.2.5 instance, as `INSERT` statements. The schema comes from `migrations/`. |
| `golden.json` | The answers v1.2.5 gave to the owner's read requests, and to the public ones: status and exact body. |
| `generate.v1.2.5.ts.txt` | The script that produced `data.sql` and `golden.json`. It runs inside a v1.2.5 checkout and never in this repository's test run. |

## What the instance holds

The generator boots the v1.2.5 server with every hosted feature off and with `Date` frozen at
`2026-12-15T12:00:00.000Z`. The provider is the fake test provider, served through MSW, so no network is used. It then
creates:

- the owner account (`admin@example.com`, role `admin`) with its session, a passkey and a pending step-up token,
  and setup finished: key backup confirmed, timezone `Europe/Berlin`;
- one connection made through the API, as `octocat`. Its token is sealed with the fixture key;
- the standard read-model dataset from `test-support/seed.ts`. This includes repositories, commits, pull requests,
  reviews, languages, contribution days, a finished sync and an open sync issue;
- repository settings and a repository group;
- Wrapped snapshots for 2025 and 2026, with the 2026 one published as a public page;
- two sync jobs. One is queued; the other was still running when the process stopped.

Before the dump the generator replaces each session's loopback address with the documentation address `192.0.2.1`;
no recorded answer carries it, and `verify` replays `golden.json` unchanged on the rewritten data.

The master key is derived from a public label, as in the generator and the test. It is not a secret, and it only
decrypts the fake token in this fixture.

## Regenerating

You only need to regenerate if the fixture itself has to change. The data must always come from v1.2.5.

1. Extract the tag into a scratch directory: `git archive v1.2.5 | tar -x -C <scratch>`.
2. Make this repository's dependencies available there. Link `node_modules` and copy each package's
   `node_modules` links with `cp -P`.
3. Copy `generate.v1.2.5.ts.txt` to `<scratch>/apps/server/src/read-e2e/generate-upgrade-fixture.test.ts`.
4. Run the generator from `<scratch>`:

   ```sh
   TZ=UTC ODW_UPGRADE_FIXTURE_MODE=generate ODW_UPGRADE_FIXTURE_DIR=<this directory> \
     ./node_modules/.bin/vitest run apps/server/src/read-e2e/generate-upgrade-fixture.test.ts
   ```

5. Run the same command with `ODW_UPGRADE_FIXTURE_MODE=verify`. This rebuilds a database from `migrations/` and
   `data.sql`, boots v1.2.5 on it and replays `golden.json`. Every answer must be byte-identical, which proves that the
   dump holds everything the answers depend on.
