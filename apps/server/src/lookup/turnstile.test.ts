// Turnstile siteverify over a fake HttpClient: form-encoded POST without the client address, fail-closed on every
// answer that is not a well-formed success.
import type { HttpClient, HttpRequest, HttpResponse } from '@odw/provider-sdk';
import { describe, expect, it } from 'vitest';
import { createTurnstileVerifier, plausibleTurnstileToken, turnstileHostnames, TURNSTILE_ORIGIN, TURNSTILE_SITEVERIFY_URL } from './turnstile.js';
import { TURNSTILE_CONTENT_SECURITY_POLICY } from '../http/security.js';

const SECRET = 'synthetic-turnstile-secret';

function fake(res: Partial<HttpResponse> | Error): HttpClient & { sent: HttpRequest[] } {
  const sent: HttpRequest[] = [];
  return {
    sent,
    async send(req) {
      sent.push(req);
      if (res instanceof Error) throw res;
      return { status: 200, headers: {}, bodyText: '{}', ...res };
    },
  };
}

const HOSTS = ['odw.example.com'];
const verify = (res: Partial<HttpResponse> | Error, secretKey = SECRET) => {
  const http = fake(res);
  return { http, verdict: createTurnstileVerifier({ http, secretKey, hostnames: HOSTS }).verify('token-abc', new AbortController().signal) };
};
const ok = (over: Record<string, unknown> = {}) => ({ bodyText: JSON.stringify({ success: true, hostname: 'odw.example.com', action: 'lookup', ...over }) });

describe('Turnstile verifier', () => {
  it('posts the secret and the token form-encoded to siteverify, without the client address', async () => {
    const { http, verdict } = verify(ok());
    expect(await verdict).toBe('ok');
    expect(http.sent).toHaveLength(1);
    const sent = http.sent[0] as HttpRequest;
    expect(sent.method).toBe('POST');
    expect(sent.url.href).toBe(TURNSTILE_SITEVERIFY_URL);
    expect(sent.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(sent.body ?? '');
    expect([...form.keys()].sort()).toEqual(['response', 'secret']);
    expect(form.get('secret')).toBe(SECRET);
    expect(form.get('response')).toBe('token-abc');
  });

  it('maps a refusal to invalid and everything else to unavailable (fail-closed)', async () => {
    expect(await verify({ bodyText: JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }) }).verdict).toBe('invalid');
    expect(await verify({ status: 500 }).verdict).toBe('unavailable');
    expect(await verify({ bodyText: 'not json' }).verdict).toBe('unavailable');
    expect(await verify({ bodyText: JSON.stringify({ success: 'yes' }) }).verdict).toBe('unavailable');
    expect(await verify(new Error('network down')).verdict).toBe('unavailable');
  });

  it('refuses a success for another action or another host (a token minted elsewhere with the same site key)', async () => {
    expect(await verify(ok({ hostname: 'ODW.example.com' })).verdict).toBe('ok');
    expect(await verify(ok({ action: 'login' })).verdict).toBe('invalid');
    expect(await verify(ok({ action: '' })).verdict).toBe('invalid');
    expect(await verify(ok({ hostname: 'elsewhere.example.net' })).verdict).toBe('invalid');
    expect(await verify(ok({ hostname: undefined })).verdict).toBe('invalid');
    expect(await verify(ok({ hostname: null })).verdict).toBe('invalid');
  });

  it("accepts the answer of Cloudflare's testing secret (host example.com, no action); a production secret would not", async () => {
    const testing = { bodyText: JSON.stringify({ success: true, hostname: 'example.com' }) };
    expect(await verify(testing, '1x0000000000000000000000000000000AA').verdict).toBe('ok');
    expect(await verify(testing).verdict).toBe('invalid');
  });

  it('derives host names from host[:port] entries', () => {
    expect(turnstileHostnames(['odw.example.com', 'localhost:3000', 'ODW.example.com:8443'])).toEqual(['odw.example.com', 'localhost', 'odw.example.com']);
  });

  it('checks the token shape before any request', () => {
    expect(plausibleTurnstileToken('XXXX.DUMMY.TOKEN.XXXX')).toBe(true);
    for (const bad of [undefined, '', 'a b', 'x'.repeat(2049), 'ünicode', 'line\nbreak']) expect(plausibleTurnstileToken(bad), String(bad)).toBe(false);
  });

  it('the Turnstile CSP allows exactly the widget origin for scripts and frames', () => {
    expect(TURNSTILE_CONTENT_SECURITY_POLICY).toContain(`script-src 'self' ${TURNSTILE_ORIGIN};`);
    expect(TURNSTILE_CONTENT_SECURITY_POLICY).toContain(`frame-src ${TURNSTILE_ORIGIN};`);
  });
});
