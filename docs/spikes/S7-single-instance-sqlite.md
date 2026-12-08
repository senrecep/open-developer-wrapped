# Spike S7: tek kurulumda `web` + `worker`, tek SQLite dosyası (WAL)

**Status: GO (koşullu, yalnız yerel ölçüm).** Worker transaction'ları sayfa başına (100 satır, hold p95 ~16 ms)
bölündüğünde görevdeki dört eşik ve §14.8'in loop p99 / worker tx eşikleri geçti. ~40 ms'lik transaction'larda (H)
görev eşikleri geçti ama worker tx ≤ 50 ms sınırı commit/checkpoint sıçramalarıyla aşıldı. Naif uzun transaction'lar
(D) ve commit'i hesaba katmayan zaman bütçesi (E) eşikleri bozdu. Linux/Docker volume, Litestream ve restart/lease
davranışı **doğrulanmadı**.

Tarih: 2026-12-08. Kod: `scripts/spikes/s7-sqlite-two-process/` (README'de parametreler).

## Soru

Plan §11 P0 madde 7, §14.4, §15: `web` ve `worker` iki ayrı process olarak tek SQLite dosyasını (WAL) paylaşabilir
mi? Worker owner deep sync yazarken fast-lane okuma gecikmesi, soğuk yol yazma gecikmesi, web event-loop p99,
worker'ın en uzun yazma transaction'ı ve iki taraftaki `SQLITE_BUSY` sayısı ölçülür.

## Neden önemli

`better-sqlite3` senkron çalışır: web'in bir yazması worker'ın tuttuğu write lock'u `busy_timeout` boyunca beklerken
event loop durur (§15.1 gerekçe). S7 geçmezse §14.4 yedek planı (tek container, iki process) ya da Postgres gündeme
gelir.

## Yöntem

- İki ayrı OS process'i (`child_process.fork`), OS temp dizininde tek DB dosyası. **Caveat:** bu, iki container'ın
  aynı host'taki tek yerel volume'u paylaşmasına yaklaşık bir modeldir (aynı kernel, aynı `-shm`). Docker
  overlay/bind mount ve Linux fsync maliyeti ölçülmedi.
- Pragma'lar `packages/db/src/database.ts` ile aynı: WAL, `synchronous=NORMAL`, `foreign_keys=ON`,
  `secure_delete=ON`, `wal_autocheckpoint` varsayılan (1000 sayfa). Web `busy_timeout` 50 ms, worker 5000 ms. Tüm
  yazmalar `BEGIN IMMEDIATE`.
- Sentetik DB ~84 MB: 2.000 `report_snapshot` (~20 KB `report_json`), 200k `commit_observation`. Şema gerçek
  tabloların kırpılmış hâli + planlanan `audit_log`, `lookup_quota`.
- Web yükü (open-loop, Poisson): fast-lane cache-hit okuma 200/s (`report_snapshot` + `JSON.parse`), soğuk lookup
  3/s. Soğuk lookup iki yazmadır: `coldStart` (kota + `audit started`, fail-closed) ve 50 ms simüle provider
  çağrısından sonra `coldResult` (snapshot insert + `audit succeeded`). C–F'de ayrıca audit-only yazma 20/s.
- Gecikme, **planlanan geliş anından** ölçülür (event loop'ta bekleme dahil). Saf statement süresi ayrıca kaydedildi.
  Event loop: `monitorEventLoopDelay({ resolution: 1 })`.
- Worker: her transaction bir provider sayfası (100 upsert) + `sync_checkpoint` cursor + `sync_job` lease, 2 ms ara.
  Bu, gerçek sync'ten çok daha yoğundur (gerçek sayfa fetch'i yüzlerce ms sürer); ~20k satır/s yazar.
- Senaryo başına 40 s ölçüm (E–G 25 s) + 3 s atılan warmup. Her senaryo **tek koşu**, varyans bilinmiyor.
- Makine: Apple M3 Pro (12 çekirdek), macOS (APFS), Node 24.3.0, better-sqlite3 13.2.0 (SQLite 3.54.1). Makine
  boşta değildi: `tsc -b`, `tsc -p tsconfig.tests.json` ve vitest, baseline A'nın ölçüm penceresiyle çakıştı. A bu
  yüzden bozulmuş bir baseline'dır (A'nın loop/okuma değerleri B'den biraz kötü).
- `monitorEventLoopDelay` p99'u örnek başınadır: nadir uzun duruşları seyreltir (ilk kısa denemede loop p99 1,3 ms
  iken okuma p99 49 ms çıktı). Kullanıcı etkisi için loop max ve "planlanan andan" okuma gecikmesine bakılmalı.

| Senaryo | Yük |
|---|---|
| A | Baseline: yalnız web, worker yok |
| B | Worker yoğun: transaction başına 1 sayfa (100 satır), 2 ms ara |
| C | B + web audit yazmaları 20/s |
| D | Naif worker: ~500 ms transaction'lar + audit 20/s (hata modu) |
| E | Yalnız zaman bütçesi: 40 ms gövde, satır sınırı yok, 10 ms ara + audit 20/s |
| F | C, web `busy_timeout` 1000 ms (§14.4'teki örnek değer) |
| G | B + erasure (delete + `wal_checkpoint(TRUNCATE)`) 0,5/s |
| H | Orta boy transaction: 2.000 satır/tx (hold p50 ~40 ms), 10 ms ara + audit 20/s |

## Sonuçlar

Tüm süreler ms. "ok/att" başarılı / denenen. Okuma ve yazma gecikmeleri planlanan geliş anından, yalnız başarılı
işlemler için.

| Senaryo | Loop p99 / max | Okuma p50 / p95 / p99 / max | Okuma BUSY | coldStart ok/att, p95 | coldResult ok/att, p95 | audit ok/att, p95 | Worker tx hold p50 / p95 / max | Worker tx > 50 ms | Worker BUSY |
|---|---|---|---|---|---|---|---|---|---|
| A | 2,27 / 13,96 | 0,91 / 1,67 / 2,26 / 11,43 | 0 | 111/111, 2,07 | 111/111, 2,89 | - | - | - | - |
| B | 1,60 / 8,61 | 0,71 / 1,26 / 2,14 / 7,40 | 0 | 121/121, 2,32 | 121/121, 1,43 | - | 1,00 / 16,41 / 49,33 | 0 / 8.090 | 0 |
| C | 2,46 / 55,38 | 0,70 / 1,41 / 3,09 / 54,04 | 0 | 128/128, 2,44 | 129/129, 1,63 | 804/804, 2,40 | 1,02 / 16,23 / 23,70 | 0 / 8.103 | 0 |
| D | 382,47 / 558,89 | 119,74 / 423,85 / 505,86 / 555,50 | 0 | 78/106, 401,11 | 17/78, 13,70 | 371/797, 286,15 | 581,92 / 608,94 / 616,96 | 68 / 68 | 0 |
| E | 56,20 / 82,97 | 1,14 / 51,70 / 60,51 / 78,02 | 0 | 73/76, 73,71 | 73/73, 41,51 | 505/522, 61,62 | 75,02 / 93,89 / 96,89 | 275 / 275 | 0 |
| F | 1,46 / 20,74 | 0,67 / 1,20 / 1,44 / 20,02 | 0 | 74/74, 2,27 | 74/74, 1,41 | 485/485, 2,30 | 1,03 / 16,31 / 22,13 | 0 / 5.119 | 0 |
| G | 1,55 / 16,42 | 0,69 / 1,22 / 2,60 / 13,08 | 0 | 79/79, 2,41 | 79/79, 1,42 | - | 0,96 / 15,96 / 33,34 | 0 / 5.169 | 0 |
| H | 6,58 / 59,74 | 0,82 / 15,45 / 28,78 / 58,93 | 0 | 75/75, 24,86 | 75/75, 24,21 | 488/489, 24,53 | 39,67 / 44,84 / 121,01 | 9 / 525 | 0 |

H ayrı bir koşudur (25 s), ilk yedi senaryodan sonra eklendi.

Ek gözlemler:

- **Okumalar hiç `SQLITE_BUSY` almadı** (tüm senaryolar). Saf okuma statement süresi D'de bile p95 0,26 ms. D ve
  E'deki yüksek okuma gecikmesinin tamamı, web'in **kendi yazmasının** `busy_timeout` beklemesiyle event loop'u
  durdurmasından geliyor, okumanın kendisinden değil.
- Web BUSY'leri yalnız D ve E'de: hepsi `SQLITE_BUSY` (yazma tarafı, `BEGIN IMMEDIATE`). D: `coldStart` 28/106
  (lookup "meşgul" döner), `coldResult` 61/78 (snapshot yazılamaz), audit 426/797. E: `coldStart` 3, audit 17. 50 ms
  timeout'la başarısız bir yazma yine ~56–62 ms (p50–p95) loop'u bloklar.
- Worker hiçbir senaryoda BUSY almadı. Lock bekleme p99: B/C/F/G ≤ 0,36 ms, D 1,69 ms, E 0,52 ms, H 0,56 ms. G'deki
  max 22,68 ms muhtemelen TRUNCATE checkpoint'in arkasında beklemedir (**çıkarım**).
- C'de bir audit yazması 54,2 ms'de başarılı oldu, worker'ın en uzun transaction'ı ise 23,7 ms idi: web yazması
  birden çok worker transaction'ı boyunca bekleyebiliyor ve 50 ms give-up sınırına yaklaşıyor. B/C/F/G'de ~1.060
  web yazmasında give-up sıfır; bu, oranı ~%0,3'ün altına sınırlar, sıfır olduğunu kanıtlamaz.
- B/C'de worker tx p95'i (~16 ms) neredeyse tamamen COMMIT süresi (commit p95 15,5–15,7 ms, gövde ~1 ms). Bu
  muhtemelen commit sırasındaki autocheckpoint'tir (**çıkarım**). Kısa (4 s) deneylerde aynı büyük-chunk yükünde
  commit p50 varsayılan ayarla ~52 ms, `wal_autocheckpoint=0` ile ~18 ms çıktı; 25 s'lik E koşusunda varsayılan
  ayarla commit p50 34,89 ms. B'deki tek 49,33 ms'lik tx de commit kaynaklı (commit max 48,5 ms); 50 ms sınırına yakın.
- E: 40 ms'lik gövde bütçesi commit'le birlikte 75–97 ms tutuyor. Zaman bütçesi commit maliyetini görmüyor; bütçe
  hold (gövde + commit) üzerinden ve payla konmalı, ya da satır sınırıyla birlikte kullanılmalı.
- H (~40 ms tx): görev eşikleri geçti (loop p99 6,58, okuma p95 15,45, soğuk yazma p95 ~25 ms, okuma BUSY 0, audit
  give-up 1/489). Ama worker tx 9/525'i 50 ms'yi aştı (max 121 ms, commit max 79,5 ms) ve loop max 59,74 ms. 50 ms'ye
  yakın hedeflenen transaction'lar, commit/checkpoint sıçramaları yüzünden 50 ms sınırını güvenilir şekilde tutmuyor.
- F (web `busy_timeout` 1000 ms): kısa worker transaction'larıyla C'den farkı yok, çünkü bekleme zaten nadiren
  gerçekleşiyor. 1000 ms'nin D gibi uzun bir transaction'da loop'u ne kadar bloke ettiği **ölçülmedi** (beklenen: tx
  süresi kadar, ~600 ms).
- G: 23 erasure'ın **4'ünde `wal_checkpoint(TRUNCATE)` `busy=1` döndü** (worker yazarken WAL truncate edilemedi).
  Bu oran web `busy_timeout` 50 ms ile ölçüldü; uygulamanın bugünkü varsayılanı (`database.ts`) 5000 ms'dir.
  `packages/db/src/report-snapshots.ts` ve `connections.ts` dönüş değerini kontrol etmiyor; silinen JSON bir sonraki
  başarılı checkpoint'e kadar `-wal` dosyasında kalabilir. Erasure süresi p95 13,2 ms, loop etkisi küçük.

## Karar (Go/No-go)

Eşikler görevdeki değerler; parantez içinde plan §14.8'in daha sıkı değerleri. §14.8'den yalnız loop p99 ve worker
tx eşikleri burada ölçülebilir; soğuk p95 ≤ 10 s ve sıcak p95 ≤ 300 ms provider çağrısı içerir, ölçülmedi. Karar
**B, C, F, G** profiline (sayfa başına transaction) dayanır; D, E ve H bu profilden sapınca ne olduğunu gösterir.

| Eşik | B | C | D | E | F | G | H |
|---|---|---|---|---|---|---|---|
| Web loop p99 < 100 ms (§14.8: ≤ 50) | geçti | geçti | KALDI | geçti (§14.8: KALDI) | geçti | geçti | geçti |
| Fast-lane okuma p95 < 50 ms | geçti | geçti | KALDI | KALDI | geçti | geçti | geçti |
| Okumada işlenmemiş `SQLITE_BUSY` = 0 | geçti | geçti | geçti | geçti | geçti | geçti | geçti |
| Soğuk yazma p95 < 200 ms | geçti | geçti | KALDI | geçti | geçti | geçti | geçti |
| Worker en uzun tx ≤ 50 ms (§14.8) | geçti (49,33) | geçti | KALDI | KALDI | geçti | geçti | KALDI (121) |
| Web yazma give-up oranı | 0 | 0 | %52 (515/981) | %3 (20/671) | 0 | 0 | %0,2 (1/639) |
| Loop max ≤ 50 ms (bilgi) | evet | hayır (55,38) | hayır | hayır | evet | evet | hayır |

**GO (koşullu):** iki process + tek SQLite (WAL) düzeni bu makinede, plan ayarlarıyla, worker gerçekçi olandan çok
daha yoğun yazarken görev eşiklerini karşılıyor. Okuma tarafında pay büyük (p95 ~1,3 ms); yazma give-up'ı için pay
sınırlı (C'de 54 ms'lik bekleme görüldü). Koşullar:

1. Worker transaction'ı küçük tutulur: sayfa başına bir transaction (~100 satır, ölçülen hold p95 ~16 ms). 50 ms'ye
   yakın hedef yetmez (H: sıçramalar 121 ms'ye çıktı); hedef hold ≤ ~20 ms olmalı. Zaman bütçesi kullanılırsa commit
   dahil hold üzerinden konur (E). Uzun/toplu transaction (backfill, toplu silme, migration) web'i durdurur (D); bunlar
   da chunk'lanır ya da maintenance lock altında yapılır.
2. Worker tx max'ı (49,33 ms) commit/checkpoint maliyetinden dolayı 50 ms sınırına yakın. Checkpoint stratejisi
   Litestream ile birlikte belirlenir; bu ölçümde checkpoint'i commit eden connection yapıyordu.
3. Erasure yolunda `wal_checkpoint(TRUNCATE)` sonucu kontrol edilir, `busy=1` ise tekrar denenir (G).

**Fallback yönü** (şu an ikisine de gerek görünmüyor):

- **Gecikme hatası** (hedef sunucuda B/C profiliyle loop, okuma ya da give-up eşikleri tutmazsa): veriler sorunun
  yazma transaction süresi olduğunu gösteriyor, process/container ayrımı değil. Tek container içinde iki process aynı
  dosya kilitlerini kullanır ve bu sonuçları değiştirmez; doğru yön **Postgres** (senkron `busy_timeout` beklemesi yok).
- **Kilit/`-shm` paylaşım hatası** (iki container aynı volume'da WAL kilitlerini ya da `-shm` mmap'ini doğru
  paylaşamazsa: corruption, beklenmedik BUSY, `SQLITE_PROTOCOL`): doğru yön **tek container, iki process** (§14.4
  yedek planı). Bu benchmark topoloji olarak zaten bunu koştu (tek host, iki process); ancak macOS/APFS üzerinde,
  yani Linux hedefte o düzen için de sayılar yeniden ölçülmelidir.

## Doğrulanmayanlar

- **Linux + Docker volume:** iki container, bind mount/named volume, ext4/xfs fsync maliyeti. Hedef sunucuda aynı
  script iki container'da (aynı volume) koşulmalı.
- **Litestream:** çalıştırılmadı. Checkpoint sahipliğini değiştirir (uygulamanın autocheckpoint'i ve Litestream'in
  okuma transaction'ı); commit süresi ve TRUNCATE davranışı farklı olabilir. Belgeye göre ayar **doğrulanmadı**.
- Restart, lease bırakma, `stop_grace_period`, migration sırası (§11 S7'nin ikinci yarısı): ölçülmedi.
- Gerçek provider yükü, gerçek `report_json` boyut dağılımı, render `worker_threads` havuzu: modelde yok.
- İki web yazıcısı (aynı host'ta ikinci web replica, §15.1): ölçülmedi.
- Varyans: her senaryo tek koşu. Bağımsız review'da B, D, G 10 s (2 s warmup) ile bir kez daha koşuldu: B loop p99
  4,17 / okuma p95 2,28 / worker tx max 26,99 / give-up 0; D loop p99 463,73 / okuma p95 455,10 / tx max 600,27;
  G okuma p95 1,28, `wal_checkpoint(TRUNCATE)` 4 erasure'ın 2'sinde `busy=1`. Büyüklük sırası ve kararlar
  aynı; B'nin loop p99'u 2-3 kat oynadı, yani tek koşuluk değerler kesin değil.
- Network çağrısı yapılmadı, token kullanılmadı; tüm veri sentetik.
