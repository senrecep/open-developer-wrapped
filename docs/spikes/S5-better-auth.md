# Spike S5: Better Auth 1.7.29 ile çoklu provider login

**Durum: KAYNAK + OFFLINE PROBE ile cevaplandı.** Live provider çağrısı yapılmadı.

| # | Soru | Karar |
|---|---|---|
| 1 | Social (github, gitlab) + `genericOAuth` (Bitbucket), passkey ve step-up ile birlikte çalışır mı? | **Partial.** Login tarafı Go. Step-up OAuth-only kullanıcıyı kapsamıyor. |
| 2 | `encryptOAuthTokens`: algoritma, key derivation, rotation | **Partial.** Şifreleme yeterli. Rotation ancak `secrets`'e geçilip master key'den ayrılırsa mümkün. |
| 3 | `captcha` plugin'i Turnstile'ı destekliyor mu, hangi endpoint'leri korur? | **Partial.** Turnstile var, ama plugin yalnızca Better Auth route'larını korur, username lookup'ı korumaz. |
| 4 | Email ile auto-linking kapatılabilir mi, başkasına bağlı hesabı claim etmek reddedilir mi? | **Go** |
| 5 | Sabit `'admin'` nerede, Better Auth rol için ne sunuyor? | **Go.** Düzeltme ODW'de yapılır. Better Auth engel değil. |

Tarih: 2026-12-08. Sürüm: `better-auth` 1.7.29 ve `@better-auth/core` 1.7.29 (`apps/server/node_modules/better-auth` buraya link'li).

## Kanıt ve kısaltmalar

- `ba:` = `node_modules/.pnpm/better-auth@1.7.29/node_modules/better-auth/dist/`
- `core:` = `node_modules/.pnpm/better-auth@1.7.29/node_modules/@better-auth/core/dist/`
- Repo yolları repo köküne göredir.
- Context7 (`/better-auth/better-auth`) 1.7.29'u indekslemiyor, 1.7.15 dokümanını döndürdü. Doküman ile kurulu kaynak çelişirse **kaynak geçerlidir**. Çelişkiler aşağıda ayrıca not edildi.
- Offline probe'lar (2026-12-08'de koşuldu, hepsi PASS):
  - `node scripts/spikes/s5-better-auth.mjs`: passkey, github, gitlab, `genericOAuth`(bitbucket) ve captcha'yı tek instance'ta kurar. Endpoint listesini, `/sign-in/social` başlangıcını ve şifreleme/rotation round-trip'ini kontrol eder. `fetch` stub'lıdır, network çağrısı sayısı 0'dır.
  - `node scripts/spikes/s5-better-auth-flows.mjs`: GitHub callback akışını **mock provider** ile koşar: gizli email, implicit link reddi, claim reddi ve token'ın DB'de şifreli olması. Canned yanıtlar (octocat) kullanılır, gerçek GitHub'a gidilmez.
  - İki script de `scripts/spikes/` altında. App kodu bunları import etmez, `*.test.ts` olmadıkları için vitest glob'u da almaz. Secret'lar her koşuda rastgele üretilir ve yazdırılmaz.

## 1. Social + genericOAuth, passkey ve step-up ile birlikte: **Partial**

**Bugünkü kurulum** (`apps/server/src/auth.ts`):
- email+password, sign-up kapalı: `:224-230`
- passkey plugin'i: `:272-281`
- `freshAge: 0`: `:238`
- HTTP allow-list'i: `:49-55`. `api.ts:249` exact match yapar.
- `DISABLED_AUTH_PATHS`: `:68-77`
- Step-up bir parola kontrolüdür: `apps/server/src/http/reauth.ts:82-101` yalnızca `provider_id = 'credential'` satırına bakar.

**Kaynaktan bulgular:**
- `genericOAuth` provider'ları `socialProviders` listesine ekler (`ba:plugins/generic-oauth/index.mjs:347`). Ayrı bir `/oauth2/*` endpoint'i yoktur (`:101-107` yorumu). Probe sonucu: üç provider da kayıtlı, `/oauth2*` path'i yok.
- Login için kullanılan yollar:
  - `/sign-in/social` (`ba:api/routes/sign-in.mjs:118`)
  - `/callback/:id`, GET ve POST (`ba:api/routes/callback.mjs:24-25`)
  - `/link-social` (`ba:api/routes/account.mjs:78`)
- Passkey endpoint'leri değişmeden yan yana duruyor (probe).
- PKCE üç provider'da da `code_challenge` gönderiyor (probe). `genericOAuth` için default `pkce ?? true` (`ba:plugins/generic-oauth/index.mjs:242`).
- Social sign-up'ı `emailAndPassword.disableSignUp` **kapatmaz**. Gate provider başınadır: `disableImplicitSignUp`/`disableSignUp` (`ba:api/routes/callback.mjs:153`). `ODW_PUBLIC_SIGNUP=off` bu provider option'ına bağlanmalı.
- OAuth state DB'de tutulur. Varsayılan strateji `database`'dir (`ba:context/create-context.mjs:138`). Tarayıcıya `state` adlı signed bir cookie yazılır (`ba:state.mjs:75-76`). Probe'da cookie adı `better-auth.state` çıktı.
  - Bu cookie `auth.ts:28`'deki `AUTH_COOKIE_NAMES` listesinde **yok**. Https'te `__Host-` prefix'i almaz.

**Gizli email ve `disableDefaultScope` (plan §11 S5'in son sorusu):**
- `disableDefaultScope` ile `read:user, user:email` düşer (`core:social-providers/github.mjs:16`).
- Email `/user` ya da `/user/emails`'ten gelir (`:67-77`).
- Email yoksa callback `email_not_found` ile reddeder (`ba:api/routes/callback.mjs:137-139`).
- `mapProfileToUser` sonucu email'in üstüne yazılır (`github.mjs:78-85`). Bu yüzden `${id}+${login}@users.noreply.github.com` sentezlenirse kayıt geçer. Mock probe'da PASS, `emailVerified=false`.
- GitHub'ın scope'suz `/user/emails` için 404 dönmesi mock'ta varsayıldı. **Doğrulanmadı.**
- GitLab `email_verified`'ı profilden okur (`core:social-providers/gitlab.mjs:70`). Bitbucket'ın `getUserInfo`'su S4'ün konusu.

**Partial'ın gerekçesi ve gereken değişiklikler:**
1. Allow-list'e `POST /sign-in/social` eklenir. Her provider için ayrı bir `GET /callback/github|gitlab|bitbucket` girişi eklenir; `/callback/:id` exact match'e uymaz. `/link-social` yalnızca owner/user session'ı arkasında açılır.
2. `/get-access-token` ve `/refresh-token` plaintext token döndürür (`ba:api/routes/account.mjs:422,454`). Bunlar ve `/list-accounts` ile `/account-info` HTTP'ye **açılmaz**.
3. `/unlink-account`, `freshSessionMiddleware` kullanır (`ba:api/routes/account.mjs:277`). Repo `freshAge: 0` ile freshness kontrolünü kapatıyor (`ba:api/routes/session.mjs:340`), bu yüzden bu path HTTP'ye açılırsa yalnızca session'a bakar. Açılacaksa ODW step-up'ı arkasında açılmalı.
4. **Step-up boşluğu:** OAuth-only `user`'ın `credential` satırı yoktur, `reauth.ts:96-101` her zaman 401 döner. Hesap silme ve export için `user` rolüne yeni bir re-auth gerekir: provider'a yeniden yönlendirme ve kısa ömürlü bir step-up token'ı. Better Auth bunu hazır vermiyor. Owner akışı değişmez, owner'ın parolası var.
5. `AUTH_COOKIE_NAMES`'e `state` (ve `storeStateStrategy: 'cookie'` seçilirse `oauth_state`) eklenir. SameSite=Lax GET callback'te çalışır. Https'te `__Host-` adının provider dönüşünde gönderildiği **doğrulanmadı**.

## 2. `encryptOAuthTokens`: **Partial**

**Algoritma:**
- XChaCha20-Poly1305 kullanılır. Nonce `managedNonce` ile rastgele üretilip ciphertext'e eklenir. Çıktı hex'tir (`ba:crypto/index.mjs:30-41`).
- AEAD olduğu için değiştirilmiş ciphertext reddedilir (probe PASS).

**Key derivation:**
- Key `SHA-256(secret)`'tir (`ba:crypto/index.mjs:31,37`).
- OAuth token'ları **purpose ayrımı olmadan** şifrelenir: `setTokenUtil` ve `decryptOAuthToken` `ctx.secretConfig`'i doğrudan verir (`ba:oauth2/utils.mjs:10-27`).
- OAuth state cookie, link session token ve oauth-proxy ise HKDF ile purpose-key türetir (`ba:crypto/purpose.mjs:5-17`, `ba:state.mjs:65`). Aynı secret cookie imzası (HMAC) için de kullanılıyor. Key reuse var, ama bilinen pratik bir saldırısı yok **[çıkarım]**.

**Neler şifrelenir:**
- Yalnızca `accessToken` ve `refreshToken` şifrelenir.
- `idToken` **plaintext** yazılır (`ba:oauth2/link-account.mjs:82,199`). Bu, `core:types/init-options.d.mts:1185` docstring'indeki "ID tokens" ifadesiyle çelişir.
- Mock probe'da DB'deki access token hex çıktı, plaintext değildi.

**Rotation:**
- Repo `secret:` string'i veriyor (`auth.ts:220`). Bu modda çıktı **versiyonsuz bare hex**'tir (`ba:crypto/index.mjs:43`), yani rotation yoktur. Probe PASS.
- `secrets: [{version, value}, …]` ya da `BETTER_AUTH_SECRETS="2:…,1:…"` verilirse çıktı `$ba$<v>$<hex>` envelope'u olur (`ba:crypto/index.mjs:42-48`, `ba:context/secret-utils.mjs:13-51`, `ba:context/create-context.mjs:70-81`).
- Decrypt sırasında key versiyonla seçilir. Retire edilmiş bir versiyon **fail-closed** hata verir (`ba:crypto/index.mjs:54`). Eski bare-hex veri `secret` legacy fallback'iyle çözülür (`:57`). Probe'da dördü de PASS.
- Yeniden şifreleme lazy'dir: yalnızca token tekrar yazıldığında (sign-in, refresh) olur (`ba:oauth2/link-account.mjs:248-249`, `ba:api/routes/account.mjs:386-388`). Doküman da "lazily re-encrypted … when it is next written" diyor.
- GitHub OAuth App token'ları refresh olmadığı için eski versiyonda kalır. Eski key, bütün kullanıcılar yeniden login olana kadar listede tutulmalı.
- `decryptOAuthToken` "şifreli görünmeyen" (hex olmayan) değeri olduğu gibi döndürür (`ba:oauth2/utils.mjs:6-9,13`). Şifrelemesiz döneme ait eski plaintext token'lar okunmaya devam eder.

**ODW'ye özgü risk:**
- `SESSION_SECRET` boşsa secret master key'den HKDF ile türetilir (`apps/server/src/bootstrap.ts:123-125`, `apps/server/src/secrets/index.ts:33-39`: "Rotating the master key therefore also invalidates every session").
- Bu bağ korunursa master key rotation **bütün OAuth token'larını okunamaz yapar**: versiyonsuz key, eski secret de tutulmuyor.

**Gerekenler:**
1. Token yazılmadan önce `secrets` (versiyonlu) moduna geçilir.
2. Master key rotation, eski Better Auth secret'ını decrypt-only versiyon olarak listede tutar, ya da token key'i master key'den ayrılır.
3. `idToken` için ya hiç saklamamak (GitHub ve GitLab OAuth için gerekmiyor) ya da bir `databaseHooks.account` adımı. Hook'un sırası **doğrulanmadı**.

## 3. `captcha` plugin'i ve Turnstile: **Partial**

- `provider: 'cloudflare-turnstile'` destekleniyor (`ba:plugins/captcha/constants.mjs:14-26`).
- Doğrulama `challenges.cloudflare.com/turnstile/v0/siteverify`'a POST edilir: `secret`, `response` ve `remoteip` gönderilir, 10 s timeout'la fail-closed çalışır (`ba:plugins/captcha/verify-handlers/cloudflare-turnstile.mjs:6-45`, `constants.mjs:8`).
- Opsiyonel `expectedAction` (`cloudflare-turnstile.mjs:35`) ve `allowedHostnames` (`cloudflare-turnstile.mjs:40`) var.
- Token yalnızca `x-captcha-response` header'ından okunur (`ba:plugins/captcha/index.mjs:36`). Header yoksa 400 `MISSING_RESPONSE` döner (`:38-42`). Probe PASS ve siteverify çağrısı yapılmadı.
- `remoteip`, repo'nun `CLIENT_IP_HEADER` (`x-odw-client-ip`, `auth.ts:14`) header'ından gelir. `getIP`, `advanced.ipAddress` ayarını kullanır (`index.mjs:37`, `auth.ts:270`).
- **Korunan endpoint'ler:** default olarak `/sign-up/email`, `/sign-in/email` ve `/request-password-reset` (`constants.mjs:9-13`). `endpoints` verilirse default'ların yerine geçer. Wildcard desteklenir (`index.mjs:25-29`).
  - Plugin bir `onRequest` hook'udur (`index.mjs:23`). Yalnızca HTTP `handler`'dan geçen Better Auth path'lerini kapsar, `auth.api.*` server çağrılarını kapsamaz.
  - `/callback/:id` provider redirect'idir, header taşıyamaz. Bu yüzden korunacak listeye konamaz.

**Partial'ın gerekçesi:** Plan Turnstile'ı **username lookup formunda** istiyor; owner ve OAuth akışlarında istemiyor (plan §14.6). `/lookup/...` bir Better Auth route'u değil, plugin onu koruyamaz.
- Plugin default ayarla eklenirse owner'ın `/sign-in/email` login'i captcha ister. Bu planla çelişir.
- Seçenekler:
  - (a) Plugin hiç kullanılmaz. Lookup route'u için ODW kendi siteverify çağrısını yazar. Bu `apps/server/src` içinde olacağı için `check-no-fetch` kuralına uygun HTTP client'tan geçmeli.
  - (b) Plugin yalnızca `endpoints: ['/sign-in/social']` ile, bot sign-up'larını kesmek için eklenir.
- Turnstile siteverify'a live çağrı yapılmadı.

## 4. Account linking: **Go**

- **Email ile auto-linking kapatma:** `account.accountLinking.disableImplicitLinking: true` (`core:types/init-options.d.mts:1105`). Gate `ba:oauth2/link-account.mjs:172`'dedir: aynı email'e sahip bir kullanıcı varsa yeni provider bağlanmaz, `account_not_linked` döner. Mock probe PASS (doğrulanmış email ve ayrı GitHub id ile denendi).
  - `enabled: false` **kullanılmaz**. O, açık `linkSocial()`'ı da kapatır (`link-account.mjs:68`).
  - `requireLocalEmailVerified` default olarak `true` (`init-options.d.mts:1124`, deprecated, koşulsuz hale gelecek). Owner satırı `email_verified=0` ile yaratılıyor (`apps/server/src/admin.ts:54`). Bu yüzden owner'a implicit link zaten olmaz.
- **Başkasına bağlı hesabı claim etme:**
  - Explicit link'te `findAccountByKey(providerId, accountId)` başka bir kullanıcıya aitse `ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER` döner (`ba:oauth2/link-account.mjs:73-75`). Mock probe PASS; sahiplik değişmedi.
  - Doğrulanmamış email ya da farklı email ise daha önce `unable_to_link_account` ile kesilir (`:68`, `:72`). Probe PASS.
  - `selectedUser` akışında da `account_ownership_conflict` vardır (`:129-132`).
- **Ek gate:** `user.validateUserInfo` hook'u (`core:types/init-options.d.mts:877`, `ba:utils/validate-user-info.mjs:24`) fail-closed çalışır. `source.action` değeri `link-account` ya da `sign-in` olur (`link-account.mjs:56,189,236`). ODW burada yasaklı provider/hesap kurallarını uygulayabilir.

**Dikkat edilecekler:**
1. Owner'ın kendi OAuth hesabını bağlaması (plan §14.1) için provider email'inin owner'ın yerel email'iyle eşleşmesi gerekir. Eşleşmezse `allowDifferentEmails: true` gerekir (`link-account.mjs:72`, `account.mjs:219`). Provider email'i doğrulanmış olmalı ya da provider `trustedProviders` listesinde olmalı (`:68`). Bu option global'dir, ama yalnızca session'lı explicit link'i etkiler.
2. `user.email` UNIQUE (`packages/db/src/schema.ts:135`). Aynı email'le ikinci bir provider'dan gelen kişi yeni kullanıcı açamaz, `account_not_linked` alır. İlk provider'la girip `linkSocial` yapması gerekir. Doğrulanmamış email'le kayıt olan biri, o email'in gerçek sahibinin kaydını engelleyebilir. Bu takeover değil, DoS **[çıkarım]**. Çözüm seçeneği: `user.email`'e provider'dan bağımsız sentetik bir değer yazmak. Bu bir karar konusu.
3. `account` tablosunda `(provider_id, account_id)` için UNIQUE index **yok**; yalnızca `account_userId_idx` var (`packages/db/src/schema.ts:188`). Aynı dış hesapla eş zamanlı iki callback iki satır yaratabilir **[doğrulanmadı, race]**. Migration ile UNIQUE index eklenmeli.

## 5. Rol ve sabit `'admin'`: **Go**

**Repodaki sabit `'admin'` yerleri** (app kodu, testler hariç):
- `apps/server/src/auth.ts:242`: `additionalFields.role.defaultValue: 'admin'`. Better Auth'un yarattığı her kullanıcı, OAuth sign-up dahil, admin olur.
- `apps/server/src/auth.ts:374`: `getSession`'da rol yoksa `'admin'` fallback'i.
- `apps/server/src/http/api.ts:233`: `requireAdmin`, `role !== 'admin'` kontrolü (13 kullanım).
- `apps/server/src/admin.ts:54`: `odw admin create` / setup, `INSERT … 'admin'`.
- `packages/db/src/schema.ts:127,143,145` ve `packages/db/migrations/0000_init.sql:673-674`: DB default'u `'admin'`, CHECK `('admin','member')`.
- `packages/db/src/repositories.ts:223-225`: `countAdmins`. Yorumu: "any user Better Auth creates counts". Setup durumu bu sayıya bakıyor.
- `packages/db/src/connections.ts:64`: `ensurePrimary`, ilk `'admin'` kullanıcısını primary developer'a bağlar.

**Better Auth'un sundukları:**
- **Rolü kendimiz tutmak:** `additionalFields` ile `input: false` yeterli. Mock probe'da `defaultValue: 'user'` ile OAuth kullanıcısı `role=user` aldı.
- **`admin` plugin'i:**
  - `defaultRole` (`'user'`), `adminRoles` (`['admin']`), `adminUserIds` ve access-control rolleri verir (`ba:plugins/admin/admin.mjs:12-31`).
  - User create hook'u `{ role: defaultRole, ...user }` biçimindedir (`:27-31`). Gelen değer default'u ezer. `additionalFields` ile sırası **doğrulanmadı**.
  - Plugin `banned*` ve `impersonatedBy` kolonlarını (`schema.mjs`) ve impersonation dahil 15 `/admin/*` endpoint'ini (`routes.mjs:45-875`) ekler. Yüzeyi büyütür ve tek-owner modeline uymaz.

**Öneri:** Plugin kullanılmaz.
- `defaultValue: 'user'` yapılır. Migration ile CHECK `('owner','user')` olur ve mevcut `admin` satırları `owner`'a çevrilir.
- `owner` yalnızca `admin.ts:54`'teki bootstrap'ta açıkça yazılır.
- `requireAdmin` → `requireOwner` olur, `:374` fallback'i `'user'` (fail-closed) yapılır.
- `countAdmins` ve `ensurePrimary` `owner` rolüne ve `owner_developer_id`'ye taşınır.
- Bu, plan §14.1 ve §15.3'teki P1.5 gate'idir. Sign-up açılmadan önce yapılmalıdır.

## Doğrulanmayanlar

- Live provider davranışı: GitHub'ın scope'suz `/user/emails` yanıtı, GitLab `email_verified`, Bitbucket `getUserInfo` (S4). Mock yalnızca Better Auth tarafını gösterir.
- `__Host-` prefix'li `state` cookie'si ile https callback'i.
- `account` için eş zamanlı callback race'i.
- `admin` plugin hook'u ile `additionalFields` default'unun sırası.
- Turnstile siteverify'ın live yanıtı.
- `idToken`'ı hook ile silmenin yan etkisi.
