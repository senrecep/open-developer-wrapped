# S4: Bitbucket Cloud

Plan §11 S4. Sadece GET: `/user`, `/user/emails`, `/workspaces`, `/user/workspaces`, `/pullrequests/{account_id}` (tüm state'ler), isteğe bağlı commit listesi.

```sh
ODW_SPIKE_BITBUCKET_TOKEN=... node scripts/spikes/s4-bitbucket/run.mjs --workspace example-org --repo example-repo
# API token (Basic) için: ODW_SPIKE_BITBUCKET_EMAIL=... da ver
```

- OAuth consumer token'ı için scope: `account`, `email`, `pullrequest`, `repository` (read). `/user/emails` için `email` scope'u gerekir.
- Hangi workspace endpoint'inin çalıştığı iki alanda ayrı görünür; çalışmayan eskimiş olabilir.
- `--workspace/--repo` verilmezse commit adımı atlanır.
- Çıktı: stdout JSON + `results.local.json` (gitignored).
- Açık soru (P4 review): own-token lane `/2.0/repositories/{ws}/{repo}/pullrequests` çağrısında tekrar eden `state=` parametrelerini bir `q` filtresiyle (`author.uuid=... AND created_on>=...`) birlikte gönderir. Bitbucket'ın bu durumda `state` parametrelerini hâlâ uygulayıp uygulamadığı (yoksa yalnız `OPEN` mı döndüğü) gerçek API'de doğrulanmadı. Spike'ta MERGED/DECLINED PR'ı olan bir repoda bu isteği at ve dönen state'leri kontrol et; uygulanmıyorsa state'leri `q` içine al (`AND (state="OPEN" OR state="MERGED" OR state="DECLINED" OR state="SUPERSEDED")`).
