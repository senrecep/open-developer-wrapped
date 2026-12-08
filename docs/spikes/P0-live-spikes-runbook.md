# P0 canlı spike runbook (S1, S2, S3, S4, S6)

**Status: PENDING, harness'ler yazıldı ama hiçbiri gerçek token ile koşulmadı.**

Plan: `.omc/plans/multi-tenant-oauth.md` §11 P0 ve §15.2. S5 ve S7 bu runbook'un kapsamı dışında.
Harness'ler `scripts/spikes/` altında, uygulama kodundan import edilmez, CI/test glob'larında yok. Hepsi read-only (GET ya da GraphQL query).

## Ortak kurallar

- Token yalnızca env'den okunur, hiçbir yere yazılmaz (yalnızca bilinen prefix türü, ör. `ghp_`, raporlanır). Eksikse script net mesajla çıkar (exit 2).
- Hedef kullanıcılar argümandan, `--targets a,b` ile ya da script klasöründeki `targets.local.txt` dosyasından (satır başına bir login) gelir. Örneklerde yalnızca `octocat` kullanılır.
- Çıktı: stdout'a JSON, klasöre `results.local.json` (ikisi de `.gitignore`'da: `scripts/spikes/**/results.local.*`, `targets.local.*`). Sonuç dosyası her koşuda ezilir.
- Gerçek login, email, org adı, sunucu adı bu repoya (bu doküman dahil) yazılmaz. Tabloya yalnızca anonim sonuçları taşı.
- Çalıştırma: `node scripts/spikes/<spike>/run.mjs ...` (Node >= 24, global `fetch`; tsx/pnpm/corepack gerekmez).

## Harness'ler

### S1 kendi private katkıları
`ODW_SPIKE_GITHUB_TOKEN=... node scripts/spikes/s1-github-own-private/run.mjs --scenario a-personal-private [--show-names]`

- Kontrol: `viewer.contributionsCollection` içinde `restrictedContributionsCount`, `hasAnyRestrictedContributions` ve `commitContributionsByRepository` içinde `isPrivate: true` girdileri dönüyor mu.
- Token: OAuth App token'ı, scope `read:user` (matriste ayrıca GitHub App user token'ı bilgi amaçlı). `x-oauth-scopes` ve token son kullanma header'ı rapora girer (süresiz olup olmadığı notu için).
- Matris (her satır ayrı koşu): a kişisel private repo, b kısıtsız org private repo, c OAuth App erişim kısıtlı org, d SAML-SSO org (oturumlu / oturumsuz), e installation'sız App user token.
- Geçme: Plan "S1 geçer" der ve sonucu GitHub app tipini (karar #2) belirler. Ölçüt: a ve b'de private breakdown ya da `restrictedContributionsCount` > 0 görünür. c ve d'de görünmemesi beklenen bir kısıt olabilir; sonuç olduğu gibi kaydedilir.

### S2 token'sız 401 ve public-only PAT
`ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s2-github-public-pat/run.mjs octocat <başka-hesap>`

- Kontrol: token'sız GraphQL status'u; public-only fine-grained PAT ile başkasının `contributionsCollection` verisi; `isPrivate: true` girdi sayısı.
- Token: fine-grained PAT, "Public repositories (read-only)", org üyeliği yok. Hedeflerden en az biri private katkısı olan bir hesap olmalı.
- Geçme (plan): token'sız çağrı 401, public PAT başkasının public verisini okur, `privateEntries` = 0. Script `checks` ve `verdictHint` üretir; son hüküm sahibindir.

### S3 GitLab events
`ODW_SPIKE_GITLAB_TOKEN=... node scripts/spikes/s3-gitlab-events/run.mjs octocat --max-pages 5`

- Kontrol: `/users/:id/events` sayfalama, sonun ötesindeki boş sayfa (status, boş dizi, header'lar), token'sız ve token'lı fark, `target_type`/`action_name` dağılımı (MergeRequest kapsamı).
- Token: `read_user` scope'lu PAT (OAuth app token'ı varsa onunla da). Varsayılan gitlab.com.
- Elle: PKCE desteği ve OAuth token prefix'i OAuth app akışında kontrol edilir (script ölçmez).
- Geçme: go/no-go değil, P3 kapsamını belirler. Ölçüt: sayfalama güvenilir biter, MR event'leri MR metriklerini (açılan, merge, kapanan) karşılıyor mu; karşılamıyorsa P3'te MR metrikleri `unavailable` olur.

### S4 Bitbucket
`ODW_SPIKE_BITBUCKET_TOKEN=... node scripts/spikes/s4-bitbucket/run.mjs --workspace example-org --repo example-repo`

- Kontrol: `/2.0/user`, `/2.0/user/emails`, `/2.0/workspaces` ve `/2.0/user/workspaces`, `/2.0/pullrequests/{account_id}` tüm state'lerle, repo commit endpoint'i (author alanları).
- Token: OAuth consumer token'ı, scope `account`, `email`, `pullrequest`, `repository` (read). API token (Basic) için `ODW_SPIKE_BITBUCKET_EMAIL` de ver. OAuth token prefix'i ve API token durumu OAuth akışından not edilir.
- Geçme: go/no-go değil, P4 kapsamını belirler. Ölçüt: email okunabiliyor (login için), çalışan bir workspace listeleme endpoint'i var, PR listesi tüm state'leri döndürüyor, commit author eşlemesi mümkün.

### S6 soğuk rapor süresi ve maliyet
`ODW_SPIKE_GITHUB_PUBLIC_TOKEN=... node scripts/spikes/s6-github-cold-report/run.mjs octocat <hesap2> ... <hesap10>`

- Kontrol: hesap başına tek büyük sorgu ve 3 bölünmüş sorgu için süre ve `rateLimit.cost`; `maxRepositories: 100` sınırına çarpıldı mı.
- Token: public-only PAT yeterli (ya da `ODW_SPIKE_GITHUB_TOKEN`).
- Hesaplar: en az 10, farklı profilde (az aktif, orta, çok yoğun, 100+ repo'ya commit).
- Geçme (plan): çok yoğun hesap dahil hiçbir ölçüm 10 s'yi geçmez ve rapor başı maliyet <= 20 point. Maliyet > ~10 point ise §15.2 kapasite hesabı yeniden yapılır. Tek hesaptan p95 çıkmaz.

## Sorgu kaynağı

Alan adları `packages/provider-github/src/graphql.ts` içindeki mevcut sorgulardan alındı (`restrictedContributionsCount`, `contributionCalendar`, `commitContributionsByRepository(maxRepositories: 100)`, `pullRequestContributionsByRepository`). `issueContributionsByRepository`, `pullRequestReviewContributionsByRepository` ve `hasAnyRestrictedContributions` repo'da yoktu; GitHub GraphQL şemasından (OQ-GH1 notunda alıntılanan `schema.docs.graphql`) bilinen alanlar, ama harness hiç koşulmadığı için bunlar **[Unverified]**. Bir alan şemada reddedilirse `errors` alanında görünür.
Bitbucket ve GitLab endpoint yolları dokümantasyon bilgisine dayanır, canlı doğrulanmadı **[Unverified]**.

## Sonuç tablosu

| Spike | Alt kontrol | Sonuç | Not |
|---|---|---|---|
| S1 | a kişisel private repo | PENDING — needs owner-run with real tokens | |
| S1 | b kısıtsız org private | PENDING — needs owner-run with real tokens | |
| S1 | c OAuth App erişim kısıtlı org | PENDING — needs owner-run with real tokens | |
| S1 | d SAML-SSO (oturumlu / oturumsuz) | PENDING — needs owner-run with real tokens | |
| S1 | e App user token (bilgi amaçlı) ve token süresi | PENDING — needs owner-run with real tokens | |
| S2 | token'sız GraphQL 401 | PENDING — needs owner-run with real tokens | |
| S2 | public-only PAT başkasının public verisi | PENDING — needs owner-run with real tokens | |
| S2 | private repo adı sızmıyor | PENDING — needs owner-run with real tokens | |
| S3 | events sayfalama ve boş sayfa | PENDING — needs owner-run with real tokens | |
| S3 | token'sız vs `read_user` | PENDING — needs owner-run with real tokens | |
| S3 | MergeRequest event kapsamı | PENDING — needs owner-run with real tokens | |
| S3 | PKCE ve OAuth token prefix | PENDING — needs owner-run with real tokens | elle |
| S4 | `/user` ve `/user/emails` | PENDING — needs owner-run with real tokens | |
| S4 | workspace listeleme | PENDING — needs owner-run with real tokens | |
| S4 | `pullrequests/{selected_user}` tüm state | PENDING — needs owner-run with real tokens | |
| S4 | commit endpoint davranışı | PENDING — needs owner-run with real tokens | |
| S4 | API token durumu ve OAuth prefix | PENDING — needs owner-run with real tokens | elle |
| S6 | >= 10 hesap, süre <= 10 s | PENDING — needs owner-run with real tokens | |
| S6 | rapor başı maliyet <= 20 point | PENDING — needs owner-run with real tokens | |
| S6 | tek sorgu vs bölünmüş karşılaştırma | PENDING — needs owner-run with real tokens | |
| S6 | `maxRepositories: 100` doğrulaması | PENDING — needs owner-run with real tokens | |

Her spike bitince plan §11 "Kabul" gereği `docs/spikes/` altına ayrı sonuç notu yazılır (`OQ-*.md` biçimi).
