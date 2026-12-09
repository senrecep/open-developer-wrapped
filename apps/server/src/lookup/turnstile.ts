// Cloudflare Turnstile server-side validation (siteverify). Fail-closed: anything but a well-formed
// `{ "success": true }` answer refuses the lookup. The client address is not sent (the optional `remoteip` field):
// the challenge token alone is validated, so no address leaves the server.
import type { HttpClient } from '@odw/provider-sdk';
import { z } from 'zod';

export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Turnstile tokens are at most 2048 characters. */
export const TURNSTILE_TOKEN_MAX = 2048;
export const TURNSTILE_TIMEOUT_MS = 10_000;
/** Origin the browser loads the widget from (CSP script-src and frame-src). */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

/** `ok`: valid token; `invalid`: refused by Turnstile (expired, reused, forged); `unavailable`: no usable answer. */
export type TurnstileVerdict = 'ok' | 'invalid' | 'unavailable';

const TOKEN_CHARS = /^[\x21-\x7e]+$/;

/** Cheap shape check before any network call: a header that cannot be a token is refused without siteverify. */
export function plausibleTurnstileToken(token: string | undefined): token is string {
  return token !== undefined && token.length > 0 && token.length <= TURNSTILE_TOKEN_MAX && TOKEN_CHARS.test(token);
}

const SiteverifyResponse = z.object({ success: z.boolean() });

export interface TurnstileVerifier {
  verify(token: string, signal: AbortSignal): Promise<TurnstileVerdict>;
}

export function createTurnstileVerifier(o: { http: HttpClient; secretKey: string }): TurnstileVerifier {
  const url = new URL(TURNSTILE_SITEVERIFY_URL);
  return {
    async verify(token, signal) {
      const body = new URLSearchParams({ secret: o.secretKey, response: token }).toString();
      let res;
      try {
        res = await o.http.send({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }, signal);
      } catch {
        return 'unavailable';
      }
      if (res.status !== 200) return 'unavailable';
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.bodyText);
      } catch {
        return 'unavailable';
      }
      const r = SiteverifyResponse.safeParse(parsed);
      if (!r.success) return 'unavailable';
      return r.data.success ? 'ok' : 'invalid';
    },
  };
}
