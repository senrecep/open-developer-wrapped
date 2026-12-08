# S2: token'sız 401 ve public-only PAT ile başkasının public verisi

Plan §11 S2. Bir token'sız GraphQL çağrısı (beklenen 401) + hedef başına bir sorgu.

```sh
ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s2-github-public-pat/run.mjs octocat other-user
```

- Token: fine-grained PAT, "Public repositories (read-only)", hiçbir org'a erişimi yok. Hedefler token sahibinden farklı hesaplar olmalı; en az biri private katkısı olan biri (aksi halde `privateEntries: 0` bir şey kanıtlamaz).
- Hedefler: argüman, `--targets a,b` ya da `targets.local.txt` (gitignored).
- `privateEntries` `isPrivate: true` olan breakdown girdisi sayısıdır; geçmek için 0 olmalı.
- Çıktı: stdout JSON + `results.local.json` (gitignored).
