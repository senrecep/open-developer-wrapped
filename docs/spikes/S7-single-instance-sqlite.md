# Spike S7: `web` + `worker` in one installation, one SQLite file (WAL)

**Status: GO (conditional, local measurement only).** When worker transactions were split per page (100 rows, hold
p95 ~16 ms), the four task thresholds and the §14.8 loop p99 / worker tx thresholds passed. With ~40 ms transactions
(H) the task thresholds passed, but the worker tx ≤ 50 ms limit was exceeded through commit/checkpoint spikes. Naive
long transactions (D) and a time budget that ignores commit (E) broke the thresholds. Linux/Docker volume, Litestream
and restart/lease behaviour are **not verified**.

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

- **Linux + Docker volume:** two containers, bind mount/named volume, ext4/xfs fsync cost. The same script should be
  run in two containers (same volume) on the target server.
- **Litestream:** not run. It changes checkpoint ownership (the application's autocheckpoint and Litestream's read
  transaction); commit time and TRUNCATE behaviour may differ. Configuration per its docs is **not verified**.
- Restart, lease release, `stop_grace_period`, migration ordering (the second half of §11 S7): not measured.
- Real provider load, real `report_json` size distribution, the render `worker_threads` pool: not in the model.
- Two web writers (a second web replica on the same host, §15.1): not measured.
- Variance: each scenario is a single run. In an independent review B, D, G were run once more for 10 s (2 s warmup):
  B loop p99 4.17 / read p95 2.28 / worker tx max 26.99 / give-up 0; D loop p99 463.73 / read p95 455.10 / tx max
  600.27; G read p95 1.28, `wal_checkpoint(TRUNCATE)` `busy=1` in 2 of 4 erasures. Order of magnitude and verdicts
  are the same; B's loop p99 moved by 2-3x, so single-run values are not definitive.
- No network call was made, no token was used; all data is synthetic.
