// sealAccountTokens (P1.5-e): every OAuth token is sealed before Better Auth writes it; a value is left as is only when
// this keyring can open it for that field, so a provider token that merely looks like an envelope is still sealed.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sealAccountTokens } from '../auth.js';
import { createKeyring, MasterKey, oauthTokenCipher } from '../secrets/index.js';

const cipher = oauthTokenCipher(createKeyring(new MasterKey(randomBytes(32), 'file', null)));

describe('sealAccountTokens', () => {
  it('seals plaintext tokens and drops the ID token', () => {
    const out = sealAccountTokens({ accessToken: 'gho_plain', refreshToken: 'ghr_plain', idToken: 'a.b.c' }, cipher);
    expect(cipher.open('access_token', out.accessToken)).toBe('gho_plain');
    expect(cipher.open('refresh_token', out.refreshToken)).toBe('ghr_plain');
    expect(out.idToken).toBeNull();
  });

  it('does not seal twice a value this keyring sealed for the same field', () => {
    const sealed = cipher.seal('access_token', 'gho_once');
    expect(sealAccountTokens({ accessToken: sealed }, cipher).accessToken).toBe(sealed);
  });

  it('seals a provider token that only looks like an envelope, or one sealed for the other field', () => {
    const lookalike = 'odw$v1$a$b$c';
    const out = sealAccountTokens({ accessToken: lookalike }, cipher);
    expect(out.accessToken).not.toBe(lookalike);
    expect(cipher.open('access_token', out.accessToken)).toBe(lookalike);
    const forRefresh = cipher.seal('refresh_token', 'ghr_x');
    const moved = sealAccountTokens({ accessToken: forRefresh }, cipher);
    expect(cipher.open('access_token', moved.accessToken)).toBe(forRefresh);
  });

  it('refuses a token without a cipher, even an envelope-shaped one', () => {
    expect(() => sealAccountTokens({ accessToken: 'odw$v1$a$b$c' }, undefined)).toThrow(/cipher missing/);
  });
});
