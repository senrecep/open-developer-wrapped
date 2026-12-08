# S1: kendi private contribution'ları (read:user token)

Plan §11 S1. Tek GraphQL sorgusu (`viewer.contributionsCollection`), read-only.

```sh
ODW_SPIKE_GITHUB_TOKEN=... node scripts/spikes/s1-github-own-private/run.mjs --scenario a-personal-private
```

- `--scenario`: etiket (`a-personal-private`, `b-org-private`, `c-oauth-restricted-org`, `d-saml-active`, `d-saml-none`, `app-user-token`).
- `--show-names`: private repo adlarını ve owner login'lerini yerel sonuç dosyasına yazar (varsayılan: gizli).
- Çıktı: stdout JSON + `results.local.json` (gitignored). Token hiçbir yerde yazılmaz.
- Her matris satırı için ayrı token ile ayrı koşu gerekir. Sonuç dosyası her koşuda ezilir; satırı runbook tablosuna taşı.
