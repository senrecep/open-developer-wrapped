// Spike S5 (docs/spikes/S5-better-auth.md): offline checks against the installed Better Auth 1.7.29.
// Not imported by app code and not a test (no *.test.ts), so CI globs never pick it up.
// No network: globalThis.fetch is replaced by a stub that records and refuses every call. Secrets are random per run
// and never printed. Run from the repo root: node scripts/spikes/s5-better-auth.mjs
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const req = createRequire(resolve(root, 'apps/server/package.json'));
const load = (spec) => import(pathToFileURL(req.resolve(spec)).href);

const fetchCalls = [];
globalThis.fetch = async (input) => {
  fetchCalls.push(String(input instanceof Request ? input.url : input));
  throw new Error('network disabled in spike');
};
process.env['BETTER_AUTH_TELEMETRY'] = '0';

const { betterAuth } = await load('better-auth');
const { genericOAuth, captcha } = await load('better-auth/plugins');
const { memoryAdapter } = await load('better-auth/adapters/memory');
const { symmetricEncrypt, symmetricDecrypt } = await load('better-auth/crypto');
const { passkey } = await load('@better-auth/passkey');

const rnd = () => randomBytes(32).toString('hex');
const origin = 'http://localhost:3000';
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });

function makeAuth({ withCaptcha }) {
  return betterAuth({
    baseURL: origin,
    basePath: '/api/auth',
    secret: rnd(),
    trustedOrigins: [origin],
    database: memoryAdapter({}),
    telemetry: { enabled: false },
    logger: { disabled: true },
    emailAndPassword: { enabled: true, disableSignUp: true },
    user: { additionalFields: { role: { type: 'string', required: false, input: false, defaultValue: 'user' } } },
    account: { encryptOAuthTokens: true, accountLinking: { disableImplicitLinking: true } },
    socialProviders: {
      github: { clientId: 'spike-client', clientSecret: rnd(), disableDefaultScope: true, scope: ['read:user'] },
      gitlab: { clientId: 'spike-client', clientSecret: rnd() },
    },
    plugins: [
      passkey({ rpID: 'localhost', rpName: 'spike', origin, registration: { requireSession: true } }),
      genericOAuth({
        config: [
          {
            providerId: 'bitbucket',
            clientId: 'spike-client',
            clientSecret: rnd(),
            authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize',
            tokenUrl: 'https://bitbucket.org/site/oauth2/access_token',
            scopes: ['account', 'email'],
            getUserInfo: async () => null,
          },
        ],
      }),
      ...(withCaptcha ? [captcha({ provider: 'cloudflare-turnstile', secretKey: rnd(), endpoints: ['/sign-in/social'] })] : []),
    ],
  });
}

// Q1: coexistence of passkey + social + genericOAuth (+ captcha) in one instance.
const auth = makeAuth({ withCaptcha: true });
const ctx = await auth.$context;
const providerIds = ctx.socialProviders.map((p) => p.id).sort();
check('Q1 providers registered', ['bitbucket', 'github', 'gitlab'].every((id) => providerIds.includes(id)), providerIds.join(','));
const paths = Object.values(auth.api).flatMap((e) => (typeof e?.path === 'string' ? [e.path] : []));
const want = ['/sign-in/social', '/callback/:id', '/link-social', '/passkey/verify-authentication', '/passkey/generate-authenticate-options', '/get-access-token', '/refresh-token'];
check('Q1 endpoints present', want.every((p) => paths.includes(p)), want.filter((p) => !paths.includes(p)).join(',') || 'all present');
check('Q1 no /oauth2/* endpoint from genericOAuth', !paths.some((p) => p.startsWith('/oauth2')), paths.filter((p) => p.startsWith('/oauth2')).join(','));

// Q3: captcha guards /sign-in/social when configured; a missing token is refused before any siteverify call.
const post = (a, path, body, headers = {}) =>
  a.handler(new Request(`${origin}/api/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) }));
const noToken = await post(auth, '/sign-in/social', { provider: 'github', callbackURL: '/' });
const noTokenBody = await noToken.json().catch(() => ({}));
check('Q3 captcha refuses missing x-captcha-response', noToken.status === 400, `status=${noToken.status} code=${noTokenBody.code ?? ''}`);

// Q1: social sign-in start (no captcha instance) builds the provider URL locally and sets a state cookie.
const plain = makeAuth({ withCaptcha: false });
for (const provider of ['github', 'gitlab', 'bitbucket']) {
  const res = await post(plain, '/sign-in/social', { provider, callbackURL: '/' });
  const body = await res.json().catch(() => ({}));
  const url = typeof body.url === 'string' ? new URL(body.url) : null;
  const cookies = res.headers.getSetCookie().map((c) => c.split('=')[0]);
  check(
    `Q1 sign-in/social ${provider}`,
    res.status === 200 && url !== null,
    `status=${res.status} host=${url?.host ?? '-'} scope=${url?.searchParams.get('scope') ?? '-'} pkce=${url?.searchParams.has('code_challenge') ?? false} cookies=${cookies.join(',')}`,
  );
}

// Q2: encryption envelope and rotation.
const oldS = rnd();
const newS = rnd();
const plainToken = `spike-${rnd()}`;
const bare = await symmetricEncrypt({ key: oldS, data: plainToken });
check('Q2 string secret -> bare hex, no version', /^[0-9a-f]+$/.test(bare), `len=${bare.length}`);
const v1 = { keys: new Map([[1, oldS]]), currentVersion: 1 };
const v2 = { keys: new Map([[2, newS], [1, oldS]]), currentVersion: 2, legacySecret: oldS };
const v2only = { keys: new Map([[2, newS]]), currentVersion: 2 };
const env1 = await symmetricEncrypt({ key: v1, data: plainToken });
const env2 = await symmetricEncrypt({ key: v2, data: plainToken });
check('Q2 versioned secrets -> $ba$<v>$ envelope', env1.startsWith('$ba$1$') && env2.startsWith('$ba$2$'));
check('Q2 old envelope decrypts after rotation', (await symmetricDecrypt({ key: v2, data: env1 })) === plainToken);
check('Q2 legacy bare hex decrypts via legacySecret', (await symmetricDecrypt({ key: v2, data: bare })) === plainToken);
let retired = '';
try {
  await symmetricDecrypt({ key: v2only, data: env1 });
} catch (e) {
  retired = e instanceof Error ? e.message : String(e);
}
check('Q2 retired version fails closed', retired.includes('not found'), retired.replace(/[0-9a-f]{16,}/g, '<redacted>'));
const tampered = env2.slice(0, -2) + (env2.endsWith('00') ? '11' : '00');
let tamperErr = false;
try {
  await symmetricDecrypt({ key: v2, data: tampered });
} catch {
  tamperErr = true;
}
check('Q2 tampered ciphertext rejected (AEAD)', tamperErr);

check('no network calls', fetchCalls.length === 0, fetchCalls.map((u) => new URL(u).host).join(','));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
