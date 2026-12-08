# Spike S5: multi-provider login with Better Auth 1.7.29

**Status: ANSWERED FROM SOURCE + OFFLINE PROBE.** No live provider call was made.

| # | Question | Verdict |
|---|---|---|
| 1 | Do social (github, gitlab) + `genericOAuth` (Bitbucket) work alongside passkey and step-up? | **Partial.** Login side is Go. Step-up does not cover OAuth-only users. |
| 2 | `encryptOAuthTokens`: algorithm, key derivation, rotation | **Partial.** Encryption is adequate. Rotation is only possible after switching to `secrets` and separating it from the master key. |
| 3 | Does the `captcha` plugin support Turnstile, and which endpoints does it protect? | **Partial.** Turnstile is supported, but the plugin only protects Better Auth routes, not the username lookup. |
| 4 | Can auto-linking by email be turned off, and is claiming an account linked to someone else rejected? | **Go** |
| 5 | Where is the hardcoded `'admin'`, and what does Better Auth offer for roles? | **Go.** The fix is made in ODW. Better Auth is not a blocker. |

Date: 2026-12-08. Version: `better-auth` 1.7.29 and `@better-auth/core` 1.7.29 (`apps/server/node_modules/better-auth` links here).

## Evidence and abbreviations

- `ba:` = `node_modules/.pnpm/better-auth@1.7.29/node_modules/better-auth/dist/`
- `core:` = `node_modules/.pnpm/better-auth@1.7.29/node_modules/@better-auth/core/dist/`
- Repo paths are relative to the repo root.
- Context7 (`/better-auth/better-auth`) does not index 1.7.29; it returned the 1.7.15 docs. Where the docs and the installed source disagree, **the source wins**. Conflicts are noted separately below.
- Offline probes (run on 2026-12-08, all PASS):
  - `node scripts/spikes/s5-better-auth.mjs`: sets up passkey, github, gitlab, `genericOAuth`(bitbucket) and captcha in one instance. Checks the endpoint list, the start of `/sign-in/social` and the encryption/rotation round-trip. `fetch` is stubbed; the number of network calls is 0.
  - `node scripts/spikes/s5-better-auth-flows.mjs`: runs the GitHub callback flow against a **mock provider**: hidden email, implicit-link rejection, claim rejection and the token being encrypted in the DB. Canned responses (octocat) are used; real GitHub is never contacted.
  - Both scripts live under `scripts/spikes/`. App code does not import them, and since they are not `*.test.ts` the vitest glob does not pick them up. Secrets are generated randomly on every run and never printed.

## 1. Social + genericOAuth alongside passkey and step-up: **Partial**

**Current setup** (`apps/server/src/auth.ts`):
- email+password, sign-up disabled: `:224-230`
- passkey plugin: `:272-281`
- `freshAge: 0`: `:238`
- HTTP allow-list: `:49-55`. `api.ts:249` does an exact match.
- `DISABLED_AUTH_PATHS`: `:68-77`
- Step-up is a password check: `apps/server/src/http/reauth.ts:82-101` only looks at the `provider_id = 'credential'` row.

**Findings from source:**
- `genericOAuth` adds providers to the `socialProviders` list (`ba:plugins/generic-oauth/index.mjs:347`). There is no separate `/oauth2/*` endpoint (comment at `:101-107`). Probe result: all three providers registered, no `/oauth2*` path.
- Paths used for login:
  - `/sign-in/social` (`ba:api/routes/sign-in.mjs:118`)
  - `/callback/:id`, GET and POST (`ba:api/routes/callback.mjs:24-25`)
  - `/link-social` (`ba:api/routes/account.mjs:78`)
- Passkey endpoints remain unchanged side by side (probe).
- PKCE sends `code_challenge` for all three providers (probe). For `genericOAuth` the default is `pkce ?? true` (`ba:plugins/generic-oauth/index.mjs:242`).
- `emailAndPassword.disableSignUp` does **not** disable social sign-up. The gate is per provider: `disableImplicitSignUp`/`disableSignUp` (`ba:api/routes/callback.mjs:153`). `ODW_PUBLIC_SIGNUP=off` must be wired to this provider option.
- OAuth state is kept in the DB. The default strategy is `database` (`ba:context/create-context.mjs:138`). A signed cookie named `state` is written to the browser (`ba:state.mjs:75-76`). In the probe the cookie name came out as `better-auth.state`.
  - This cookie is **not** in the `AUTH_COOKIE_NAMES` list at `auth.ts:28`. It does not get the `__Host-` prefix on https.

**Hidden email and `disableDefaultScope` (last question of plan §11 S5):**
- With `disableDefaultScope`, `read:user, user:email` are dropped (`core:social-providers/github.mjs:16`).
- Email comes from `/user` or `/user/emails` (`:67-77`).
- Without an email the callback rejects with `email_not_found` (`ba:api/routes/callback.mjs:137-139`).
- The result of `mapProfileToUser` overwrites the email (`github.mjs:78-85`). So if `${id}+${login}@users.noreply.github.com` is synthesised, registration succeeds. PASS in the mock probe, `emailVerified=false`.
- The mock assumed GitHub returns 404 for `/user/emails` without scope. **Not verified.**
- GitLab reads `email_verified` from the profile (`core:social-providers/gitlab.mjs:70`). Bitbucket's `getUserInfo` is S4's subject.

**Reason for Partial and required changes:**
1. Add `POST /sign-in/social` to the allow-list. Add a separate `GET /callback/github|gitlab|bitbucket` entry per provider; `/callback/:id` does not fit the exact match. `/link-social` is exposed only behind an owner/user session.
2. `/get-access-token` and `/refresh-token` return plaintext tokens (`ba:api/routes/account.mjs:422,454`). These, along with `/list-accounts` and `/account-info`, are **not** exposed over HTTP.
3. `/unlink-account` uses `freshSessionMiddleware` (`ba:api/routes/account.mjs:277`). The repo disables the freshness check with `freshAge: 0` (`ba:api/routes/session.mjs:340`), so if this path is exposed over HTTP it only checks the session. If it is exposed, it must sit behind ODW step-up.
4. **Step-up gap:** an OAuth-only `user` has no `credential` row, so `reauth.ts:96-101` always returns 401. Account deletion and export need a new re-auth for the `user` role: a redirect back to the provider and a short-lived step-up token. Better Auth does not provide this out of the box. The owner flow is unchanged; the owner has a password.
5. Add `state` (and `oauth_state` if `storeStateStrategy: 'cookie'` is chosen) to `AUTH_COOKIE_NAMES`. SameSite=Lax works on the GET callback. Whether a `__Host-` name is sent on the provider return over https is **not verified**.

## 2. `encryptOAuthTokens`: **Partial**

**Algorithm:**
- XChaCha20-Poly1305 is used. The nonce is generated randomly by `managedNonce` and attached to the ciphertext. Output is hex (`ba:crypto/index.mjs:30-41`).
- Being AEAD, tampered ciphertext is rejected (probe PASS).

**Key derivation:**
- The key is `SHA-256(secret)` (`ba:crypto/index.mjs:31,37`).
- OAuth tokens are encrypted **without purpose separation**: `setTokenUtil` and `decryptOAuthToken` pass `ctx.secretConfig` directly (`ba:oauth2/utils.mjs:10-27`).
- The OAuth state cookie, link session token and oauth-proxy, by contrast, derive a purpose key with HKDF (`ba:crypto/purpose.mjs:5-17`, `ba:state.mjs:65`). The same secret is also used for cookie signing (HMAC). There is key reuse, but no known practical attack **[inference]**.

**What is encrypted:**
- Only `accessToken` and `refreshToken` are encrypted.
- `idToken` is written in **plaintext** (`ba:oauth2/link-account.mjs:82,199`). This contradicts the "ID tokens" wording in the docstring at `core:types/init-options.d.mts:1185`.
- In the mock probe the access token in the DB was hex, not plaintext.

**Rotation:**
- The repo passes a `secret:` string (`auth.ts:220`). In this mode the output is **unversioned bare hex** (`ba:crypto/index.mjs:43`), so there is no rotation. Probe PASS.
- If `secrets: [{version, value}, …]` or `BETTER_AUTH_SECRETS="2:…,1:…"` is given, the output becomes a `$ba$<v>$<hex>` envelope (`ba:crypto/index.mjs:42-48`, `ba:context/secret-utils.mjs:13-51`, `ba:context/create-context.mjs:70-81`).
- On decrypt the key is selected by version. A retired version fails **closed** with an error (`ba:crypto/index.mjs:54`). Old bare-hex data is decrypted via the `secret` legacy fallback (`:57`). All four PASS in the probe.
- Re-encryption is lazy: it only happens when the token is written again (sign-in, refresh) (`ba:oauth2/link-account.mjs:248-249`, `ba:api/routes/account.mjs:386-388`). The docs also say "lazily re-encrypted … when it is next written".
- GitHub OAuth App tokens have no refresh, so they stay on the old version. The old key must be kept in the list until every user has logged in again.
- `decryptOAuthToken` returns a value that "does not look encrypted" (non-hex) as is (`ba:oauth2/utils.mjs:6-9,13`). Old plaintext tokens from the pre-encryption era remain readable.

**ODW-specific risk:**
- If `SESSION_SECRET` is empty, the secret is derived from the master key with HKDF (`apps/server/src/bootstrap.ts:123-125`, `apps/server/src/secrets/index.ts:33-39`: "Rotating the master key therefore also invalidates every session").
- If this coupling is kept, master key rotation **makes every OAuth token unreadable**: the key is unversioned and the old secret is not kept either.

**Required:**
1. Switch to `secrets` (versioned) mode before tokens are written.
2. Master key rotation keeps the old Better Auth secret in the list as a decrypt-only version, or the token key is separated from the master key.
3. For `idToken`, either do not store it at all (not needed for GitHub and GitLab OAuth) or add a `databaseHooks.account` step. The hook's ordering is **not verified**.

## 3. `captcha` plugin and Turnstile: **Partial**

- `provider: 'cloudflare-turnstile'` is supported (`ba:plugins/captcha/constants.mjs:14-26`).
- Verification POSTs to `challenges.cloudflare.com/turnstile/v0/siteverify`, sending `secret`, `response` and `remoteip`, and fails closed with a 10 s timeout (`ba:plugins/captcha/verify-handlers/cloudflare-turnstile.mjs:6-45`, `constants.mjs:8`).
- Optional `expectedAction` (`cloudflare-turnstile.mjs:35`) and `allowedHostnames` (`cloudflare-turnstile.mjs:40`) exist.
- The token is read only from the `x-captcha-response` header (`ba:plugins/captcha/index.mjs:36`). Without the header it returns 400 `MISSING_RESPONSE` (`:38-42`). Probe PASS, and no siteverify call was made.
- `remoteip` comes from the repo's `CLIENT_IP_HEADER` (`x-odw-client-ip`, `auth.ts:14`) header. `getIP` uses the `advanced.ipAddress` setting (`index.mjs:37`, `auth.ts:270`).
- **Protected endpoints:** by default `/sign-up/email`, `/sign-in/email` and `/request-password-reset` (`constants.mjs:9-13`). If `endpoints` is given it replaces the defaults. Wildcards are supported (`index.mjs:25-29`).
  - The plugin is an `onRequest` hook (`index.mjs:23`). It only covers Better Auth paths that pass through the HTTP `handler`, not `auth.api.*` server calls.
  - `/callback/:id` is a provider redirect and cannot carry a header, so it cannot be put on the protected list.

**Reason for Partial:** the plan wants Turnstile **on the username lookup form**, not on the owner and OAuth flows (plan §14.6). `/lookup/...` is not a Better Auth route, so the plugin cannot protect it.
- If the plugin is added with default settings, the owner's `/sign-in/email` login requires a captcha. This contradicts the plan.
- Options:
  - (a) The plugin is not used at all. ODW writes its own siteverify call for the lookup route. Since this lives in `apps/server/src`, it must go through an HTTP client that complies with the `check-no-fetch` rule.
  - (b) The plugin is added only with `endpoints: ['/sign-in/social']`, to cut bot sign-ups.
- No live call to Turnstile siteverify was made.

## 4. Account linking: **Go**

- **Disabling auto-linking by email:** `account.accountLinking.disableImplicitLinking: true` (`core:types/init-options.d.mts:1105`). The gate is at `ba:oauth2/link-account.mjs:172`: if a user with the same email exists, the new provider is not linked and `account_not_linked` is returned. Mock probe PASS (tried with a verified email and a separate GitHub id).
  - `enabled: false` is **not** used. It also disables explicit `linkSocial()` (`link-account.mjs:68`).
  - `requireLocalEmailVerified` defaults to `true` (`init-options.d.mts:1124`, deprecated, will become unconditional). The owner row is created with `email_verified=0` (`apps/server/src/admin.ts:54`), so an implicit link to the owner cannot happen anyway.
- **Claiming an account linked to someone else:**
  - On explicit link, if `findAccountByKey(providerId, accountId)` belongs to another user, `ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER` is returned (`ba:oauth2/link-account.mjs:73-75`). Mock probe PASS; ownership did not change.
  - An unverified email or a different email is stopped earlier with `unable_to_link_account` (`:68`, `:72`). Probe PASS.
  - The `selectedUser` flow also has `account_ownership_conflict` (`:129-132`).
- **Extra gate:** the `user.validateUserInfo` hook (`core:types/init-options.d.mts:877`, `ba:utils/validate-user-info.mjs:24`) fails closed. `source.action` is `link-account` or `sign-in` (`link-account.mjs:56,189,236`). ODW can enforce banned provider/account rules here.

**Points to watch:**
1. For the owner to link their own OAuth account (plan §14.1), the provider email must match the owner's local email. If it does not, `allowDifferentEmails: true` is needed (`link-account.mjs:72`, `account.mjs:219`). The provider email must be verified or the provider must be in `trustedProviders` (`:68`). This option is global but only affects explicit linking with a session.
2. `user.email` is UNIQUE (`packages/db/src/schema.ts:135`). Someone arriving from a second provider with the same email cannot create a new user and gets `account_not_linked`. They must sign in with the first provider and run `linkSocial`. Someone registering with an unverified email can block registration by the real owner of that email. This is not a takeover but a DoS **[inference]**. Option: write a synthetic, provider-independent value to `user.email`. This is a decision item.
3. The `account` table has **no** UNIQUE index on `(provider_id, account_id)`; only `account_userId_idx` exists (`packages/db/src/schema.ts:188`). Two concurrent callbacks for the same external account could create two rows **[not verified, race]**. A UNIQUE index should be added by migration.

## 5. Role and the hardcoded `'admin'`: **Go**

**Hardcoded `'admin'` sites in the repo** (app code, tests excluded):
- `apps/server/src/auth.ts:242`: `additionalFields.role.defaultValue: 'admin'`. Every user Better Auth creates, OAuth sign-up included, becomes admin.
- `apps/server/src/auth.ts:374`: `'admin'` fallback in `getSession` when the role is missing.
- `apps/server/src/http/api.ts:233`: `requireAdmin`, `role !== 'admin'` check (13 uses).
- `apps/server/src/admin.ts:54`: `odw admin create` / setup, `INSERT … 'admin'`.
- `packages/db/src/schema.ts:127,143,145` and `packages/db/migrations/0000_init.sql:673-674`: DB default `'admin'`, CHECK `('admin','member')`.
- `packages/db/src/repositories.ts:223-225`: `countAdmins`. Its comment: "any user Better Auth creates counts". The setup state looks at this count.
- `packages/db/src/connections.ts:64`: `ensurePrimary` links the first `'admin'` user to the primary developer.

**What Better Auth offers:**
- **Keeping the role ourselves:** `additionalFields` with `input: false` is enough. In the mock probe, with `defaultValue: 'user'`, the OAuth user got `role=user`.
- **`admin` plugin:**
  - Provides `defaultRole` (`'user'`), `adminRoles` (`['admin']`), `adminUserIds` and access-control roles (`ba:plugins/admin/admin.mjs:12-31`).
  - The user-create hook has the form `{ role: defaultRole, ...user }` (`:27-31`). An incoming value overrides the default. Its ordering relative to `additionalFields` is **not verified**.
  - The plugin adds `banned*` and `impersonatedBy` columns (`schema.mjs`) and 15 `/admin/*` endpoints including impersonation (`routes.mjs:45-875`). It enlarges the surface and does not fit the single-owner model.

**Recommendation:** do not use the plugin.
- Set `defaultValue: 'user'`. A migration changes the CHECK to `('owner','user')` and converts existing `admin` rows to `owner`.
- `owner` is written explicitly only in the bootstrap at `admin.ts:54`.
- `requireAdmin` → `requireOwner`; the `:374` fallback becomes `'user'` (fail-closed).
- `countAdmins` and `ensurePrimary` move to the `owner` role and `owner_developer_id`.
- This is the P1.5 gate in plan §14.1 and §15.3. It must be done before sign-up is opened.

## Not verified

- Live provider behaviour: GitHub's `/user/emails` response without scope, GitLab `email_verified`, Bitbucket `getUserInfo` (S4). The mock only shows the Better Auth side.
- The https callback with a `__Host-`-prefixed `state` cookie.
- The concurrent-callback race on `account`.
- The ordering of the `admin` plugin hook versus the `additionalFields` default.
- Live Turnstile siteverify response.
- Side effects of deleting `idToken` with a hook.
