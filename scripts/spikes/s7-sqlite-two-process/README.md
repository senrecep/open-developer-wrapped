# S7 spike: iki process, tek SQLite dosyası (WAL)

Plan §11 P0 madde 7, §14.4, §15 için yerel benchmark. Sonuç notu: `docs/spikes/S7-single-instance-sqlite.md`.

Spike kodudur: uygulama kodu bunu import etmez, CI test glob'larına girmez (`.mjs`, `*.test.ts` yok). Network çağrısı
yapmaz, token okumaz. Veri tamamen sentetiktir.

## Ne yapar

- Senaryo tanımları ve template seed `scenarios.mjs`'tedir (`run.mjs` ve `docker/` ortak kullanır).
- `run.mjs` OS temp dizininde (`os.tmpdir()/odw-s7-*`) sentetik bir template DB seed eder: 2.000 `developer`,
  2.000 `report_snapshot` (~20 KB `report_json`), 200k `commit_observation`, toplam ~84 MB. Şema
  `packages/db/src/schema.ts`'teki tabloların kırpılmış hâli + planlanan `audit_log` ve `lookup_quota`.
- Her senaryo için template'i kopyalar, `child_process.fork` ile iki ayrı OS process'i başlatır:
  - `web.mjs`: open-loop (Poisson) gelişlerle fast-lane okuma (cache-hit `report_snapshot` + `JSON.parse`), soğuk
    yol yazmaları (`audit started` + kota, sonra snapshot + `audit succeeded`), isteğe bağlı audit-only yazma ve
    erasure (delete + `wal_checkpoint(TRUNCATE)`). Gecikme hem **planlanan geliş anından** (event loop kuyruğu dahil)
    hem saf statement süresi olarak ölçülür. Event loop: `perf_hooks.monitorEventLoopDelay({ resolution: 1 })`.
  - `worker.mjs`: owner deep sync benzeri `BEGIN IMMEDIATE` transaction'ları (sınırlı key space'te upsert +
    `sync_checkpoint` cursor + `sync_job` lease). Hold süresi, lock bekleme süresi ve commit süresi ayrı ölçülür.
- Pragma'lar `packages/db/src/database.ts` ile aynı: WAL, `synchronous=NORMAL`, `foreign_keys=ON`,
  `secure_delete=ON`. `wal_autocheckpoint` varsayılan (1000 sayfa).
- Bir başlangıç bariyeri iki process'i aynı pencerede ölçer; ilk `--warmup` saniye atılır.

## Çalıştırma

```sh
node scripts/spikes/s7-sqlite-two-process/run.mjs --duration=40 --warmup=3 --scenarios=A,B,C,D
node scripts/spikes/s7-sqlite-two-process/run.mjs --duration=25 --warmup=3 --scenarios=E,F,G
node scripts/spikes/s7-sqlite-two-process/run.mjs --duration=25 --warmup=3 --scenarios=H
```

Node >= 24. `better-sqlite3` `packages/db` üzerinden çözülür (root'a hoist edilmemiş), yani `node_modules` kurulu
olmalı. Çıktı: stderr'de ilerleme, stdout'ta markdown tablo + tek satır JSON. `--keep` temp dizini (DB'ler ve
`results.json`) silmez.

| Parametre | Varsayılan | Anlamı |
|---|---|---|
| `--duration` | 40 | Senaryo başına ölçüm süresi (s) |
| `--warmup` | 3 | Atılan ısınma süresi (s) |
| `--scenarios` | `A,B,C,D` | Çalışacak senaryolar |
| `--web-busy` | 50 | Web `busy_timeout` (ms); senaryo F bunu 1000 yapar |
| `--worker-busy` | 5000 | Worker `busy_timeout` (ms) |
| env `S7_WAL_AUTOCHECKPOINT` | (yok) | Deney için iki process'te `wal_autocheckpoint` değeri |
| env `S7_H_ROWS` | 2000 | Senaryo H'de transaction başına satır |

Sabit yük (`run.mjs` içindeki `BASE`): okuma 200/s, soğuk lookup 3/s, simüle provider gecikmesi 50 ms (ölçülmez),
worker transaction başına 100 satır (bir provider sayfası), transaction'lar arası 2 ms bekleme.

| Senaryo | Açıklama |
|---|---|
| A | Baseline: yalnız web, worker yok |
| B | Worker yoğun: transaction başına 1 sayfa (100 satır), 2 ms ara |
| C | B + web audit yazmaları 20/s |
| D | Naif worker: ~500 ms'lik transaction'lar + audit 20/s (hata modu) |
| E | Yalnız zaman bütçeli chunk: 40 ms gövde, satır sınırı yok, 10 ms ara + audit 20/s |
| F | C, ama web `busy_timeout` 1000 ms (plan §14.4 örneği) |
| G | B + erasure (delete + `wal_checkpoint(TRUNCATE)`) 0,5/s |
| H | Orta boy transaction: `S7_H_ROWS` satır/tx (varsayılan 2.000, hold ~40 ms), 10 ms ara + audit 20/s |

## Kapsam dışı

İki OS process'i tek host dosyasında, iki container'ın tek yerel volume'u paylaşmasına yaklaşık bir modeldir (aynı
kernel, aynı `-shm` mmap'i). Docker overlay/volume, Linux fsync maliyeti, Litestream, restart/lease/`stop_grace_period`
burada ölçülmez.

Bu kısımlar (iki container, tek named volume, Litestream, `stop_grace_period`, restore) `docker/` altındaki
compose kurulumu ile ölçülür; bkz. `docker/README.md`.
