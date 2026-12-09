# S6: soğuk GitHub raporu süresi ve maliyeti

Plan §11 S6 ve §15.2. Her hesap için tek büyük sorgu ve 3 bölünmüş sorgu (profile, calendar+commits, prs+issues+reviews) ayrı ayrı ölçülür; her yanıtta `rateLimit { cost }` okunur.

```sh
ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s6-github-cold-report/run.mjs octocat user-b user-c ...
```

- En az 10 hesap ver: az aktif, orta, çok yoğun, 100+ repo'ya commit atan. Hedefler `targets.local.txt` (gitignored) içinde de tutulabilir.
- Süre yalnızca istemci tarafı duvar saati; bölünmüş toplam sıralı koşunun toplamıdır (üretimde paralel olabilir). "Soğuk" kesin değildir: GitHub tarafı önbelleği [Unverified]; ölçümü farklı saatlerde tekrarla.
- `hitMaxRepositories100`: breakdown listelerinden biri 100 girdiye ulaştıysa true, yani üst sınır kesmiş olabilir.
- Tablo stderr'e (hesap numarasıyla, login'siz), tam JSON stdout'a ve `results.local.json`'a (gitignored) yazılır.
- Go koşulu: hiçbir ölçüm > 10 s olmaz, rapor başı maliyet <= 20 point. Maliyet > ~10 ise §15.2 yeniden hesaplanır.
