# Spike S7: `web` + `worker` in one installation, one SQLite file (WAL)

**Status: GO (conditional), re-checked in Linux containers with Litestream.** The first measurement (two macOS
processes, below) passed with per-page worker transactions. The container rerun (section "Linux containers +
Litestream") confirmed the topology: two containers on one named volume showed no lock or `-shm` errors, reads never
got `SQLITE_BUSY`, `integrity_check` stayed ok after graceful stop and SIGKILL, and a Litestream restore matched the
source. It also showed that **checkpointing is the binding constraint**. Without Litestream, the commit-time
autocheckpoint pushes worker transactions to p95 ~43 ms. With Litestream, per-page worker transactions stay ≤ 17 ms, but
Litestream's own checkpoint blocks writers for up to ~150–220 ms, so 3–10 % of web cold-path writes give up at the 50 ms
`busy_timeout`, and `wal_checkpoint(TRUNCATE)` never succeeds (19/19 busy). Still not measured on a real VPS disk.

Date: 2026-12-08. Code: `scripts/spikes/s7-sqlite-two-process/` (parameters in its README).

## Question

Plan §11 P0 item 7, §14.4, §15: can `web` and `worker`, as two separate processes, share one SQLite file (WAL)? While
the worker writes the owner deep sync, measure fast-lane read latency, cold-path write latency, web event-loop p99,
the worker's longest write transaction and the `SQLITE_BUSY` count on both sides.

## Why it matters

`better-sqlite3` is synchronous: while a web write waits for the worker's write lock for up to `busy_timeout`, the
event loop stops (§15.1 rationale). If S7 fails, the §14.4 fallback (single container, two processes) or Postgres
comes into play.

## Method

- Two separate OS processes (`child_process.fork`), one DB file in the OS temp directory. **Caveat:** this
  approximates two containers sharing one local volume on the same host (same kernel, same `-shm`). Docker
  overlay/bind mount and Linux fsync cost were not measured.
- Pragmas match `packages/db/src/database.ts`: WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `secure_delete=ON`,
  `wal_autocheckpoint` default (1000 pages). Web `busy_timeout` 50 ms, worker 5000 ms. All writes use
  `BEGIN IMMEDIATE`.
- Synthetic DB ~84 MB: 2,000 `report_snapshot` (~20 KB `report_json`), 200k `commit_observation`. Schema is a trimmed
  version of the real tables + the planned `audit_log`, `lookup_quota`.
- Web load (open-loop, Poisson): fast-lane cache-hit read 200/s (`report_snapshot` + `JSON.parse`), cold lookup 3/s.
  A cold lookup is two writes: `coldStart` (quota + `audit started`, fail-closed) and, after a 50 ms simulated
  provider call, `coldResult` (snapshot insert + `audit succeeded`). C–F also add audit-only writes at 20/s.
- Latency is measured from the **scheduled arrival time** (including waiting on the event loop). Pure statement time
  was recorded separately. Event loop: `monitorEventLoopDelay({ resolution: 1 })`.
- Worker: each transaction is one provider page (100 upserts) + `sync_checkpoint` cursor + `sync_job` lease, 2 ms gap.
  This is far heavier than a real sync (a real page fetch takes hundreds of ms); it writes ~20k rows/s.
- 40 s measurement per scenario (E–G 25 s) + 3 s discarded warmup. Each scenario is a **single run**; variance is
  unknown.
- Machine: Apple M3 Pro (12 cores), macOS (APFS), Node 24.3.0, better-sqlite3 13.2.0 (SQLite 3.54.1). The machine was
  not idle: `tsc -b`, `tsc -p tsconfig.tests.json` and vitest overlapped baseline A's measurement window. A is
  therefore a degraded baseline (A's loop/read values are slightly worse than B's).
- `monitorEventLoopDelay` p99 is per sample: it dilutes rare long stalls (in a first short trial loop p99 was 1.3 ms
  while read p99 was 49 ms). For user impact, look at loop max and read latency "from the scheduled time".

| Scenario | Load |
|---|---|
| A | Baseline: web only, no worker |
| B | Heavy worker: 1 page (100 rows) per transaction, 2 ms gap |
| C | B + web audit writes 20/s |
| D | Naive worker: ~500 ms transactions + audit 20/s (failure mode) |
| E | Time budget only: 40 ms body, no row limit, 10 ms gap + audit 20/s |
| F | C, web `busy_timeout` 1000 ms (the example value in §14.4) |
| G | B + erasure (delete + `wal_checkpoint(TRUNCATE)`) 0.5/s |
| H | Medium transaction: 2,000 rows/tx (hold p50 ~40 ms), 10 ms gap + audit 20/s |

## Results

All times in ms. "ok/att" is succeeded / attempted. Read and write latencies are from the scheduled arrival time,
successful operations only.

| Scenario | Loop p99 / max | Read p50 / p95 / p99 / max | Read BUSY | coldStart ok/att, p95 | coldResult ok/att, p95 | audit ok/att, p95 | Worker tx hold p50 / p95 / max | Worker tx > 50 ms | Worker BUSY |
|---|---|---|---|---|---|---|---|---|---|
| A | 2.27 / 13.96 | 0.91 / 1.67 / 2.26 / 11.43 | 0 | 111/111, 2.07 | 111/111, 2.89 | - | - | - | - |
| B | 1.60 / 8.61 | 0.71 / 1.26 / 2.14 / 7.40 | 0 | 121/121, 2.32 | 121/121, 1.43 | - | 1.00 / 16.41 / 49.33 | 0 / 8,090 | 0 |
| C | 2.46 / 55.38 | 0.70 / 1.41 / 3.09 / 54.04 | 0 | 128/128, 2.44 | 129/129, 1.63 | 804/804, 2.40 | 1.02 / 16.23 / 23.70 | 0 / 8,103 | 0 |
| D | 382.47 / 558.89 | 119.74 / 423.85 / 505.86 / 555.50 | 0 | 78/106, 401.11 | 17/78, 13.70 | 371/797, 286.15 | 581.92 / 608.94 / 616.96 | 68 / 68 | 0 |
| E | 56.20 / 82.97 | 1.14 / 51.70 / 60.51 / 78.02 | 0 | 73/76, 73.71 | 73/73, 41.51 | 505/522, 61.62 | 75.02 / 93.89 / 96.89 | 275 / 275 | 0 |
| F | 1.46 / 20.74 | 0.67 / 1.20 / 1.44 / 20.02 | 0 | 74/74, 2.27 | 74/74, 1.41 | 485/485, 2.30 | 1.03 / 16.31 / 22.13 | 0 / 5,119 | 0 |
| G | 1.55 / 16.42 | 0.69 / 1.22 / 2.60 / 13.08 | 0 | 79/79, 2.41 | 79/79, 1.42 | - | 0.96 / 15.96 / 33.34 | 0 / 5,169 | 0 |
| H | 6.58 / 59.74 | 0.82 / 15.45 / 28.78 / 58.93 | 0 | 75/75, 24.86 | 75/75, 24.21 | 488/489, 24.53 | 39.67 / 44.84 / 121.01 | 9 / 525 | 0 |

H is a separate run (25 s), added after the first seven scenarios.

Additional observations:

- **Reads never got `SQLITE_BUSY`** (all scenarios). Pure read statement time was p95 0.26 ms even in D. All of the
  high read latency in D and E comes from the web's **own write** stopping the event loop while waiting on
  `busy_timeout`, not from the read itself.
- Web BUSYs occurred only in D and E: all `SQLITE_BUSY` (write side, `BEGIN IMMEDIATE`). D: `coldStart` 28/106
  (lookup returns "busy"), `coldResult` 61/78 (snapshot cannot be written), audit 426/797. E: `coldStart` 3, audit 17.
  A failed write with a 50 ms timeout still blocks the loop for ~56–62 ms (p50–p95).
- The worker got no BUSY in any scenario. Lock wait p99: B/C/F/G ≤ 0.36 ms, D 1.69 ms, E 0.52 ms, H 0.56 ms. The max
  of 22.68 ms in G is probably waiting behind the TRUNCATE checkpoint (**inference**).
- In C one audit write succeeded at 54.2 ms while the worker's longest transaction was 23.7 ms: a web write can wait
  across several worker transactions and approach the 50 ms give-up limit. Zero give-ups across ~1,060 web writes in
  B/C/F/G bounds the rate below ~0.3 %; it does not prove it is zero.
- In B/C the worker tx p95 (~16 ms) is almost entirely COMMIT time (commit p95 15.5–15.7 ms, body ~1 ms). This is
  probably the autocheckpoint during commit (**inference**). In short (4 s) trials with the same large-chunk load,
  commit p50 was ~52 ms with the default setting and ~18 ms with `wal_autocheckpoint=0`; in the 25 s E run with the
  default setting commit p50 was 34.89 ms. The single 49.33 ms tx in B is also commit-driven (commit max 48.5 ms);
  close to the 50 ms limit.
- E: a 40 ms body budget comes to 75–97 ms including commit. A time budget does not see the commit cost; the budget
  must be set on hold (body + commit) with margin, or used together with a row limit.
- H (~40 ms tx): task thresholds passed (loop p99 6.58, read p95 15.45, cold write p95 ~25 ms, read BUSY 0, audit
  give-up 1/489). But 9/525 worker txs exceeded 50 ms (max 121 ms, commit max 79.5 ms) and loop max was 59.74 ms.
  Transactions targeted near 50 ms do not reliably hold the 50 ms limit because of commit/checkpoint spikes.
- F (web `busy_timeout` 1000 ms): no difference from C with short worker transactions, because the wait rarely
  happens at all. How long 1000 ms blocks the loop under a long transaction like D was **not measured** (expected:
  as long as the tx, ~600 ms).
- G: **in 4 of 23 erasures `wal_checkpoint(TRUNCATE)` returned `busy=1`** (the WAL could not be truncated while the
  worker was writing). This rate was measured with web `busy_timeout` 50 ms; the application's current default
  (`database.ts`) is 5000 ms. `packages/db/src/report-snapshots.ts` and `connections.ts` do not check the return
  value; deleted JSON may remain in the `-wal` file until the next successful checkpoint. Erasure time p95 13.2 ms,
  small loop impact.

## Verdict (Go/No-go)

Thresholds are the task's values; the stricter plan §14.8 values are in parentheses. Of §14.8, only loop p99 and the
worker tx thresholds can be measured here; cold p95 ≤ 10 s and warm p95 ≤ 300 ms include provider calls and were not
measured. The verdict rests on the **B, C, F, G** profile (one transaction per page); D, E and H show what happens
when deviating from that profile.

| Threshold | B | C | D | E | F | G | H |
|---|---|---|---|---|---|---|---|
| Web loop p99 < 100 ms (§14.8: ≤ 50) | pass | pass | FAIL | pass (§14.8: FAIL) | pass | pass | pass |
| Fast-lane read p95 < 50 ms | pass | pass | FAIL | FAIL | pass | pass | pass |
| Unhandled `SQLITE_BUSY` on reads = 0 | pass | pass | pass | pass | pass | pass | pass |
| Cold write p95 < 200 ms | pass | pass | FAIL | pass | pass | pass | pass |
| Worker longest tx ≤ 50 ms (§14.8) | pass (49.33) | pass | FAIL | FAIL | pass | pass | FAIL (121) |
| Web write give-up rate | 0 | 0 | 52 % (515/981) | 3 % (20/671) | 0 | 0 | 0.2 % (1/639) |
| Loop max ≤ 50 ms (info) | yes | no (55.38) | no | no | yes | yes | no |

**GO (conditional):** the two processes + one SQLite (WAL) layout meets the task thresholds on this machine, with the
plan's settings, while the worker writes far more heavily than is realistic. The read-side margin is large (p95
~1.3 ms); the margin for write give-up is limited (a 54 ms wait was seen in C). Conditions:

1. Worker transactions are kept small: one transaction per page (~100 rows, measured hold p95 ~16 ms). A target near
   50 ms is not enough (H: spikes reached 121 ms); the target hold should be ≤ ~20 ms. If a time budget is used, it
   is set on hold including commit (E). Long/bulk transactions (backfill, bulk delete, migration) stop the web (D);
   these are also chunked or run under the maintenance lock.
2. The worker tx max (49.33 ms) is close to the 50 ms limit because of commit/checkpoint cost. The checkpoint strategy
   is decided together with Litestream; in this measurement the committing connection performed the checkpoint.
3. On the erasure path the `wal_checkpoint(TRUNCATE)` result is checked and retried when `busy=1` (G).

**Fallback direction** (neither appears necessary right now):

- **Latency failure** (if on the target server the loop, read or give-up thresholds fail with the B/C profile): the
  data shows the problem is write transaction duration, not process/container separation. Two processes in a single
  container use the same file locks and would not change these results; the right direction is **Postgres** (no
  synchronous `busy_timeout` wait).
- **Lock/`-shm` sharing failure** (if two containers on the same volume cannot correctly share WAL locks or the
  `-shm` mmap: corruption, unexpected BUSY, `SQLITE_PROTOCOL`): the right direction is **single container, two
  processes** (the §14.4 fallback). Topologically this benchmark already ran that (one host, two processes); but on
  macOS/APFS, so the numbers must be re-measured for that layout on the Linux target too.

## Not verified

- **Linux + Docker volume:** measured in containers on a Linux VM (see the next section), but not on a VPS disk
  (ext4/xfs, real fsync cost, noisy neighbours). Rerun `scripts/spikes/s7-sqlite-two-process/docker/` on the target.
- **Litestream:** measured with defaults only (next section). Tuning its checkpoint settings was not tried.
- Lease release on restart and migration ordering (the second half of §11 S7): not measured. Graceful stop and
  SIGKILL integrity were measured (next section).
- Real provider load, real `report_json` size distribution, the render `worker_threads` pool: not in the model.
- Two web writers (a second web replica on the same host, §15.1): not measured.
- Variance: each scenario is a single run. In an independent review B, D, G were run once more for 10 s (2 s warmup):
  B loop p99 4.17 / read p95 2.28 / worker tx max 26.99 / give-up 0; D loop p99 463.73 / read p95 455.10 / tx max
  600.27; G read p95 1.28, `wal_checkpoint(TRUNCATE)` `busy=1` in 2 of 4 erasures. Order of magnitude and verdicts
  are the same; B's loop p99 moved by 2-3x, so single-run values are not definitive.
- No network call was made, no token was used; all data is synthetic.

## Linux containers + Litestream (rerun, 2026-12-08)

The sections above are the first measurement (two macOS processes). This section is S7 in its intended form.
Code: `scripts/spikes/s7-sqlite-two-process/docker/` (README there). Raw JSON was not committed.

### Setup

- `web` and `worker` run as **two containers** (`node:26-trixie-slim`, the base of `docker/Dockerfile`; Node
  26.14.0, better-sqlite3 13.2.0 built for linux-arm64, SQLite 3.54.1) on **one named Docker volume** holding
  `/data/odw.db` (WAL). `web.mjs` and `worker.mjs` keep the same benchmark logic (`worker.mjs` only gained a SIGTERM handler for the stop test). A file barrier on the shared volume replaces fork
  IPC, and the containers share one kernel clock, so both start at the same instant. Same pragmas, load, scenarios
  and synthetic 84 MB DB as above.
- Litestream ON: a third container (`litestream/litestream:0.5.19`, the same tag as `docker/compose.litestream.yaml`)
  runs `replicate` with default settings to a `file://` replica on a second named volume. Each run starts from a fresh
  DB copy and an empty replica. Litestream is started first, and the measurement starts only after its initial
  snapshot is stable. In every ON run the replica grew during the run (to ~0.3–0.9 GB). Litestream logged no errors
  except in D (`checkpoint: bump litestream seq: database is locked`, recovered after 3 retries).
- 30 s measurement + 3 s warmup per run. B ON and H ON were run 3 times each. H OFF was run twice in a second
  invocation right after the first one. Run order was B ON ×3, H ON ×3, D ON, G ON, G OFF, B OFF, then H OFF ×2, so
  ON and OFF runs were not interleaved. H kept 2,000 rows/tx and was not re-tuned to ~40 ms: hold p50 was ~18–27 ms
  ON and ~31 ms OFF here.
- Host: **OrbStack** Linux VM (kernel 7.2.12, 12 vCPU, 9.4 GB) on an Apple M3 Pro Mac. The named volume is **btrfs**
  on the VM's virtual disk. This is a real Linux kernel, real Linux file locks and a real `-shm` mmap shared across
  containers. It is **not** a VPS: fsync goes to a virtual disk backed by the Mac's SSD, and there are no noisy
  neighbours. Absolute numbers will differ on the target server.

### Results

ms, from the scheduled arrival time, successful operations only. "ok/att" = succeeded / attempted. LS = Litestream.

| Run | LS | Loop p99 / max | Read p50 / p95 / p99 / max | Read BUSY | coldStart ok/att, p95 | coldResult ok/att, p95 | audit ok/att, p95 | Worker hold p50 / p95 / p99 / max | Commit p95 / max | Tx > 50 ms | Worker lock wait p99 / max | WAL at end MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B #1 | on | 5.44 / 118.29 | 1.63 / 3.41 / 34.60 / 99.13 | 0 | 91/96, 12.03 | 88/91, 7.00 | - | 2.38 / 5.50 / 6.50 / 13.44 | 2.20 / 9.71 | 0 / 3,754 | 2.45 / 189.91 | 65.7 |
| B #2 | on | 4.94 / 69.99 | 1.63 / 3.27 / 16.70 / 96.42 | 0 | 73/77, 9.21 | 71/73, 4.89 | - | 2.16 / 5.45 / 6.56 / 17.46 | 2.23 / 15.60 | 0 / 3,779 | 2.78 / 149.09 | 70.6 |
| B #3 | on | 5.85 / 123.67 | 1.72 / 3.93 / 50.46 / 121.97 | 0 | 83/90, 57.15 | 79/83, 6.91 | - | 2.28 / 5.57 / 6.90 / 14.82 | 2.32 / 12.35 | 0 / 3,652 | 2.88 / 145.30 | 72.0 |
| B | off | 5.00 / 45.65 | 1.54 / 3.34 / 4.25 / 31.85 | 0 | 83/83, 5.21 | 83/83, 4.73 | - | 1.06 / 43.58 / 53.24 / 101.44 | 42.70 / 98.98 | 58 / 2,882 | 0.51 / 9.09 | 0.0 |
| H #1 | on | 62.13 / 614.47 | 3.62 / 281.57 / 421.38 / 609.79 | 0 | 86/97, 331.70 | 76/87, 39.49 | 498/606, 144.02 | 26.97 / 47.52 / 65.62 / 213.43 | 16.82 / 75.31 | 19 / 521 | 483.52 / 686.86 | 438.9 |
| H #2 | on | 28.34 / 347.87 | 2.26 / 154.02 / 252.66 / 345.05 | 0 | 89/96, 133.50 | 86/89, 22.55 | 530/594, 99.91 | 17.86 / 22.52 / 26.92 / 39.52 | 7.37 / 10.00 | 0 / 751 | 356.69 / 491.31 | 471.2 |
| H #3 | on | 27.97 / 425.46 | 2.22 / 143.67 / 241.75 / 426.83 | 0 | 95/103, 184.93 | 93/96, 23.39 | 566/629, 103.46 | 17.67 / 22.17 / 26.72 / 49.10 | 7.23 / 17.17 | 0 / 735 | 300.30 / 498.69 | 485.9 |
| H #1 | off | 26.97 / 261.36 | 1.95 / 48.27 / 112.47 / 254.26 | 0 | 75/75, 52.62 | 75/75, 58.33 | 601/601, 63.03 | 31.41 / 85.20 / 93.32 / 117.13 | 72.37 / 105.33 | 222 / 529 | 2.71 / 6.84 | 0.0 |
| H #2 | off | 26.85 / 371.98 | 1.86 / 53.75 / 164.20 / 366.84 | 0 | 94/94, 116.87 | 94/94, 55.54 | 584/584, 63.59 | 31.22 / 85.87 / 91.20 / 104.46 | 73.15 / 91.95 | 220 / 526 | 1.80 / 7.14 | 278.2 |
| D | on | 2,107.64 / 2,625.63 | 614.99 / 1,960.34 / 2,315.26 / 2,602.58 | 0 | 9/82, 551.56 | 4/9, 0.43 | 254/620, 815.06 | 520.51 / 554.32 / 578.08 / 578.08 | 54.23 / 77.92 | 54 / 54 | 1,199.28 / 1,199.28 | 204.9 |
| G | on | 6.37 / 208.67 | 1.77 / 25.28 / 84.27 / 206.46 | 0 | 76/84, 26.60 | 74/76, 6.97 | - | 2.31 / 5.87 / 7.38 / 13.81 | 2.26 / 9.06 | 0 / 3,389 | 75.65 / 222.41 | 59.3 |
| G | off | 5.14 / 40.67 | 1.55 / 3.29 / 4.60 / 40.35 | 0 | 96/96, 5.57 | 96/96, 3.28 | - | 1.00 / 43.24 / 53.85 / 62.23 | 42.58 / 61.47 | 68 / 2,954 | 1.66 / 46.63 | 5.1 |

Errors: no web or worker error other than `SQLITE_BUSY` in any run (in particular no `SQLITE_PROTOCOL`, `SQLITE_IOERR`
or `SQLITE_CORRUPT`), and the worker never got BUSY. All web give-ups are `SQLITE_BUSY` on writes (`BEGIN IMMEDIATE`
past the 50 ms `busy_timeout`). "WAL at end" is the `-wal` file size when the web finished. With Litestream off the
WAL is reset by the app's checkpoints, so its size there says little.

### Variance

- B ON over 3 runs: read p95 3.27–3.93 and loop p99 4.94–5.85 are stable. The tails are not: read p99 16.7–50.5,
  loop max 70–124, coldStart p95 9–57. Give-ups were 5/96, 4/77, 7/90.
- H ON: run #1 differed from #2/#3 (hold p50 27 vs 18, read p95 282 vs ~150, 19 vs 0 transactions over 50 ms). Run #1
  was the first H run after three B runs. The cause is unknown. Runs #2/#3 agree within ~10 %.
- H OFF over 2 runs: hold and commit are nearly identical. Read p95 48–54 straddles the 50 ms threshold.
- Single runs (B OFF, D, G ON/OFF): no variance data.

### Litestream impact

- **Commit cost moves from the worker to Litestream.** Without Litestream the committing connection runs the
  autocheckpoint (1000 pages), and on this volume that costs worker commit p95 ~43 ms (B/G OFF). The macOS run measured
  ~16 ms, so the Linux fsync path is ~3x more expensive here. With Litestream, worker commit p95 is ~2 ms and the WAL
  grows to 66–72 MB (B) or 440–490 MB (H) between Litestream's own checkpoints. **Inference:** the app's PASSIVE
  autocheckpoint cannot get past Litestream's read position, so it does almost nothing. Commits get cheaper and the
  WAL gets longer.
- **Litestream's checkpoint blocks writers.** With Litestream, the worker's longest lock wait is 145–222 ms in
  B/G (vs 9–47 ms OFF), and the web's 50 ms `busy_timeout` writes give up in 3–10 % of cold lookups (B ON:
  coldStart 16/263, coldResult 9/247; G ON: 8/84, 2/76; 0 in every OFF run). This is the source of the read tail (read
  p99 up to 50, max ~120): reads never get BUSY. They queue behind a web write that is blocking the event loop.
  **Inference** from the lock-wait maxima and the D log line: Litestream checkpoints under the write lock and does
  not return quickly on a large WAL.
- **`wal_checkpoint(TRUNCATE)` gets busy more often with Litestream: always.** G ON: 19/19 erasures returned `busy=1`
  (erase p95 167 ms, because TRUNCATE also waits on `busy_timeout`). G OFF: 5/17 (similar to macOS, 4/23). With
  Litestream, an erasure-time TRUNCATE never shrinks the WAL. Deleted JSON stays in the `-wal` until Litestream
  checkpoints, and in the replica until retention expires (already stated in `docker/compose.litestream.yaml`).
- **H** (2,000 rows/tx): with Litestream, hold p50 drops to ~18 ms (cheap commits), but web writes wait for each
  ~20 ms transaction *plus* the Litestream checkpoints. Read p95 is 144–282, cold p95 133–332, and 10–18 % of audit
  writes give up. Without Litestream, the web is better (read p95 48–54, no give-ups), but worker tx p95 is ~85 ms with
  42 % of transactions over 50 ms. H fails either way on this volume.

### Graceful stop, SIGKILL, restore

Fresh DB + Litestream. The worker runs alone and writes scenario B pages (767 transactions committed before the stop).

- **Graceful:** `docker compose stop worker` (`stop_grace_period: 10s`) during writes. The container entry forwards
  SIGTERM to `worker.mjs`, which finishes the current transaction and exits. It stopped in **431 ms**, exit code
  **0**, `stoppedBySignal=true`. `sync_checkpoint.pages` advanced 796 → 877 between the pre-stop check and the end.
  `integrity_check` = **ok**. Note: `worker.mjs` needed this SIGTERM handler. Node as PID 1 ignores SIGTERM, and
  without the handler `compose stop` would become a SIGKILL after the grace period.
- **SIGKILL** (`docker compose kill -s SIGKILL worker`) mid-write: exit 137, `integrity_check` = **ok** (the open
  transaction is simply not in the WAL).
- **Restore:** after 5 s for Litestream to ship the tail, Litestream was stopped and `litestream restore -o
  /restore/odw.db file:///replica` was run into a fresh, empty volume (1.1 s, 56 replica files, 152 MB).
  `integrity_check` = **ok**. The restored DB matches the source on every marker: `sync_checkpoint` pages (1,432) and
  cursor, row counts of `commit_observation`/`audit_log`/`report_snapshot`, and the last `updated_at`.

### Updated verdict

| Threshold | B ON (3 runs) | B OFF | H ON (3 runs) | H OFF (2 runs) | D ON | G ON | G OFF |
|---|---|---|---|---|---|---|---|
| Web loop p99 < 100 ms | pass (4.9–5.9) | pass | pass (28–62) | pass | FAIL | pass | pass |
| Read p95 < 50 ms | pass (3.3–3.9) | pass | FAIL (144–282) | borderline (48–54) | FAIL | pass (25.3) | pass |
| Read `SQLITE_BUSY` = 0 | pass | pass | pass | pass | pass | pass | pass |
| Cold write p95 < 200 ms | pass (≤ 57) | pass | 2/3 pass (133, 185; 332 fails) | pass (≤ 117) | FAIL | pass | pass |
| Worker tx ≤ ~20 ms | pass (max 13–17) | FAIL (p95 44, max 101) | FAIL (p50 18–27, max 40–213) | FAIL (p95 85) | FAIL | pass (max 14) | FAIL (p95 43) |
| Web write give-up rate (info) | 3–8 % of cold lookups | 0 | 10–18 % of audit | 0 | 62 % (444/711) | 10 % of cold starts | 0 |
| Loop max ≤ 50 ms (info) | no (70–124) | yes | no | no | no | no (209) | yes |

**GO (conditional) stands for the topology:** two containers on one volume work correctly (no lock/`-shm` errors, no
read BUSY, integrity ok after graceful stop and SIGKILL, restore ok). The §14.4 single-container fallback is not
needed for correctness. The per-page profile (B/G) passes all four task thresholds with Litestream on. **But neither
configuration passes every condition:**

1. **Litestream ON:** worker tx ≤ 20 ms passes, but web writes with a 50 ms `busy_timeout` give up in 3–8 % of cold
   lookups and loop max reaches ~120–210 ms. Before launch, decide one of: raise the web write `busy_timeout` to
   ~250 ms (blocks the loop for that long in the worst case; loop p99 would likely still pass, loop max would not),
   move web writes off the request thread / retry them, or tune Litestream's checkpoint settings (not tested here).
2. **Litestream OFF:** no give-ups, but the commit-time autocheckpoint costs worker tx p95 ~43 ms on this disk. The
   worker ≤ 20 ms target then needs a dedicated checkpointer (e.g. `wal_autocheckpoint=0` plus a periodic PASSIVE
   checkpoint off the hot path). Not measured.
3. Keep worker transactions at one page (~100 rows). H-size transactions (2,000 rows) fail on this volume with and
   without Litestream. D-style transactions remain a hard failure (read p95 ~2 s).
4. **Erasure must not rely on `wal_checkpoint(TRUNCATE)`** when Litestream runs (19/19 busy, up to ~170 ms
   blocked). Check the result, retry later off the request path, and document that deleted rows live on in the WAL
   until the next Litestream checkpoint, and in the replica until retention.
5. Rerun `docker/orchestrate.mjs` on the target VPS before launch. The fsync cost (which drives both the OFF commit
   time and Litestream's checkpoint time) is the number most likely to change.
