// withChallengeCookie (apps/server/src/auth.ts) puts the server-held passkey challenge cookie in front of Better
// Auth's cookie parser. It has two independent layers, and each is pinned by its own test here:
//   A. client pairs whose name (trimmed, lower-cased) mentions `better-auth-passkey` are dropped;
//   B. the server pair is the first segment, so a parser that keeps the first occurrence of a name reads it.
// The route tests in http/routes/account-security.test.ts only fail when both layers are gone, because better-call's
// parser keeps the first occurrence and does not decode names: either layer alone yields the same end-to-end result.
import { describe, expect, it } from 'vitest';
import { withChallengeCookie } from './auth.js';

const NAME = 'odw.better-auth-passkey';
const HOST_NAME = '__Host-odw.better-auth-passkey';
const SERVER_VALUE = 'server-challenge.signature';
const SESSION = 'odw.session_token=session-value';

function segments(headers: Headers): string[] {
  return (headers.get('cookie') ?? '').split(';').map((p) => p.trim());
}

function nameOf(segment: string): string {
  const eq = segment.indexOf('=');
  return (eq === -1 ? segment : segment.slice(0, eq)).trim().toLowerCase();
}

describe('withChallengeCookie, layer A: client passkey cookies are dropped', () => {
  const smuggled: Array<[string, string, string]> = [
    ['the exact name', NAME, `${NAME}=client-value`],
    ['a space before =', NAME, `${NAME} =client-value`],
    ['a tab before =', NAME, `${NAME}\t=client-value`],
    ['spaces around the name', NAME, `  ${NAME}  =  client-value`],
    ['an upper-case name', NAME, `${NAME.toUpperCase()}=client-value`],
    ['a quoted value', NAME, `${NAME}="client-value"`],
    ['no value at all', NAME, NAME],
    ['the __Host- name', HOST_NAME, `${HOST_NAME}=client-value`],
    ['the __Host- name with a space before =', HOST_NAME, `${HOST_NAME} =client-value`],
    ['a repeated pair', NAME, `${NAME}=one; ${NAME} =two; ${NAME}=three`],
  ];
  for (const [label, name, pair] of smuggled) {
    it(`keeps no client pair spelled with ${label}; the only passkey pair is the server's`, () => {
      const out = withChallengeCookie(new Headers({ cookie: `${pair}; ${SESSION}` }), name, SERVER_VALUE);
      const passkeyPairs = segments(out).filter((s) => nameOf(s).includes('better-auth-passkey'));
      expect(passkeyPairs).toEqual([`${name}=${SERVER_VALUE}`]);
      expect(segments(out)).toContain(SESSION);
      expect(out.get('cookie')).not.toContain('client-value');
      expect(out.get('cookie')).not.toMatch(/one|two|three/);
    });
  }
});

describe('withChallengeCookie, layer B: the server pair comes first', () => {
  // Only pairs that layer A keeps: ordinary cookies and percent-encoded look-alike names that a name-decoding parser
  // would map onto the challenge cookie. Layer A cannot help with these, so the server pair must come first.
  const kept: Array<[string, string]> = [
    ['no client cookies', ''],
    ['only the session cookie', SESSION],
    ['ordinary cookies', `theme=dark; ${SESSION}; other=1`],
    ['a percent-encoded look-alike name', `odw.better-auth%2Dpasskey=client-value; ${SESSION}`],
    ['another percent-encoded look-alike name', `${SESSION}; odw.better-auth-pass%6Bey=client-value`],
  ];
  for (const [label, cookie] of kept) {
    it(`puts the server pair in segment 0 with ${label}, and keeps the client pairs in order after it`, () => {
      const headers = cookie === '' ? new Headers() : new Headers({ cookie });
      const out = withChallengeCookie(headers, NAME, SERVER_VALUE);
      const clientPairs = cookie === '' ? [] : cookie.split(';').map((p) => p.trim());
      expect(segments(out)[0]).toBe(`${NAME}=${SERVER_VALUE}`);
      expect(segments(out)).toEqual([`${NAME}=${SERVER_VALUE}`, ...clientPairs]);
    });
  }

  it('leaves every other header alone and does not modify the input', () => {
    const input = new Headers({ cookie: `${NAME}=client-value; ${SESSION}`, origin: 'http://localhost:3000', 'x-forwarded-for': '198.51.100.7' });
    const out = withChallengeCookie(input, NAME, SERVER_VALUE);
    expect(out.get('cookie')).toBe(`${NAME}=${SERVER_VALUE}; ${SESSION}`);
    expect(out.get('origin')).toBe('http://localhost:3000');
    expect(out.get('x-forwarded-for')).toBe('198.51.100.7');
    expect(input.get('cookie')).toBe(`${NAME}=client-value; ${SESSION}`);
  });
});
