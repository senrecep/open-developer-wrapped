// Spike S5 (docs/spikes/S5-better-auth.md): OAuth callback flows of the installed Better Auth 1.7.29 against a MOCKED
// provider. globalThis.fetch is replaced by canned responses (octocat / example-org data); nothing leaves the machine.
// Not imported by app code, not a test file. Run from the repo root: node scripts/spikes/s5-better-auth-flows.mjs
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const req = createRequire(resolve(root, 'apps/server/package.json'));
const load = (spec) => import(pathToFileURL(req.resolve(spec)).href);
process.env['BETTER_AUTH_TELEMETRY'] = '0';

// Mock provider. `profiles` maps the mock access token to a GitHub-shaped profile and email list.
const profiles = new Map();
let nextCode = null;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const unexpected = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization') ?? '';
  const tok = auth.replace(/^Bearer\s+/i, '');
  if (url.host === 'github.com' && url.pathname === '/login/oauth/access_token') return json({ access_token: nextCode, token_type: 'bearer', scope: 'read:user' });
  if (url.host === 'api.github.com' && url.pathname === '/user') return profiles.has(tok) ? json(profiles.get(tok).profile) : json({ message: 'Bad credentials' }, 401);
  if (url.host === 'api.github.com' && url.pathname === '/user/emails') {
    const p = profiles.get(tok);
    return p?.emails ? json(p.emails) : json({ message: 'Not Found' }, 404);
  }
  unexpected.push(url.host);
  throw new Error('network disabled in spike');
};

const { betterAuth } = await load('better-auth');
const { memoryAdapter } = await load('better-auth/adapters/memory');

const rnd = () => randomBytes(32).toString('hex');
const origin = 'http://localhost:3000';
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail });

const db = { user: [], session: [], account: [], verification: [] };
const auth = betterAuth({
  baseURL: origin,
  secret: rnd(),
  trustedOrigins: [origin],
  database: memoryAdapter(db),
  telemetry: { enabled: false },
  logger: { disabled: true },
  emailAndPassword: { enabled: true, disableSignUp: true },
  user: {
    additionalFields: { role: { type: 'string', required: false, input: false, defaultValue: 'user' } },
  },
  account: { encryptOAuthTokens: true, accountLinking: { disableImplicitLinking: true } },
  socialProviders: {
    github: {
      clientId: 'spike-client',
      clientSecret: rnd(),
      disableDefaultScope: true,
      scope: ['read:user'],
      // Hidden-email users: synthesize the documented noreply form from the numeric id when no email is returned.
      mapProfileToUser: (p) => (p.email ? {} : { email: `${p.id}+${p.login}@users.noreply.github.com` }),
    },
  },
});

const cookieJar = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
async function oauthRound({ token, profile, emails, sessionCookie, link }) {
  profiles.set(token, { profile, emails });
  nextCode = token;
  const path = link ? '/api/auth/link-social' : '/api/auth/sign-in/social';
  const start = await auth.handler(
    new Request(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...(sessionCookie ? { cookie: sessionCookie } : {}) },
      body: JSON.stringify({ provider: 'github', callbackURL: '/done', errorCallbackURL: '/err' }),
    }),
  );
  const body = await start.json();
  const state = new URL(body.url).searchParams.get('state');
  const cookies = [cookieJar(start), sessionCookie].filter(Boolean).join('; ');
  const cb = await auth.handler(new Request(`${origin}/api/auth/callback/github?code=mock&state=${state}`, { headers: { cookie: cookies } }));
  return { status: cb.status, location: cb.headers.get('location') ?? '', cookie: cookieJar(cb) };
}

// 1. Hidden email, no user:email scope: /user returns email null, /user/emails 404 -> synthetic noreply email.
const r1 = await oauthRound({ token: `mockA-${rnd()}`, profile: { id: 583231, login: 'octocat', name: 'Octo', email: null } });
check('hidden-email sign-up succeeds with mapProfileToUser', r1.location.endsWith('/done') && db.user.length === 1, `status=${r1.status} loc=${r1.location}`);
const u1 = db.user[0];
check('new OAuth user gets role "user" (additionalFields default)', u1?.role === 'user', `role=${u1?.role}`);
check('synthetic email not verified', u1?.emailVerified === false, `emailVerified=${u1?.emailVerified}`);
const acc1 = db.account.find((a) => a.providerId === 'github');
check('access token stored encrypted (hex, not plaintext)', acc1 && /^[0-9a-f]+$/.test(acc1.accessToken) && !acc1.accessToken.startsWith('mock'), `len=${acc1?.accessToken?.length}`);

// 2. Same GitHub id, second sign-in -> same user, no duplicate account.
const r2 = await oauthRound({ token: `mockA2-${rnd()}`, profile: { id: 583231, login: 'octocat', name: 'Octo', email: null } });
check('repeat sign-in reuses user', db.user.length === 1 && db.account.length === 1, `users=${db.user.length} accounts=${db.account.length} loc=${r2.location}`);

// 3. Another GitHub identity whose verified email equals user 1's email -> implicit linking refused.
const r3 = await oauthRound({
  token: `mockB-${rnd()}`,
  profile: { id: 9000001, login: 'example-org-bot', name: 'Other', email: u1.email },
  emails: [{ email: u1.email, primary: true, verified: true }],
});
check('disableImplicitLinking: same-email sign-in refused', r3.location.includes('account_not_linked') && db.user.length === 1, `loc=${r3.location.replace(/\?.*$/, '?…')}&err=${new URL(r3.location, origin).searchParams.get('error')}`);

// 4. Claim: user 2 (fresh GitHub id) tries linkSocial with user 1's GitHub identity.
const r4a = await oauthRound({ token: `mockC-${rnd()}`, profile: { id: 9000002, login: 'octocat2', name: 'Two', email: 'two@example.com' }, emails: [{ email: 'two@example.com', primary: true, verified: true }] });
const session2 = r4a.cookie;
check('user 2 signed up', db.user.length === 2 && session2.includes('session_token'), `users=${db.user.length}`);
// 4a. Unverified/different email: refused by the trust + email-match gates before the ownership check.
const r4 = await oauthRound({ token: `mockA3-${rnd()}`, profile: { id: 583231, login: 'octocat', name: 'Octo', email: null }, sessionCookie: session2, link: true });
const err4 = new URL(r4.location, origin).searchParams.get('error');
check('claim (unverified email) refused', err4 !== null && db.account.filter((a) => a.accountId === '583231').length === 1, `error=${err4}`);
// 4b. Same GitHub id, but the provider now reports user 2's verified email: only the ownership check is left.
const r4b = await oauthRound({
  token: `mockA4-${rnd()}`,
  profile: { id: 583231, login: 'octocat', name: 'Octo', email: 'two@example.com' },
  emails: [{ email: 'two@example.com', primary: true, verified: true }],
  sessionCookie: session2,
  link: true,
});
const err4b = new URL(r4b.location, origin).searchParams.get('error');
const owner = db.account.filter((a) => a.accountId === '583231');
check('claim (verified, matching email) refused by ownership check', err4b === 'account_already_linked_to_different_user' && owner.length === 1 && owner[0].userId === u1.id, `error=${err4b}`);

check('no unexpected network calls', unexpected.length === 0, unexpected.join(','));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
