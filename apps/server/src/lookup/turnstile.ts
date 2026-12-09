// Cloudflare Turnstile server-side validation (siteverify). Fail-closed: anything but a well-formed
// `{ "success": true }` answer refuses the lookup, and so does a success for another action or for a page on a host this
// instance does not serve (a token minted on another site with the same site key). The client address is not sent
// (the optional `remoteip` field): the challenge token alone is validated, so no address leaves the server.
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

/** The `action` the lookup page renders the widget with (apps/web/src/lookup/Turnstile.tsx). */
export const TURNSTILE_ACTION = 'lookup';

/**
 * Cloudflare's documented testing secret keys. Their siteverify answer always names `example.com` as the host and
 * carries no action, so the host check is skipped for them; a production secret refuses their dummy tokens anyway.
 */
const TESTING_SECRET = /^[123]x0{31}AA$/;

/** True for Cloudflare's always-pass / always-fail dummy secret keys: never valid on a public (secure) instance. */
export function isTestingSecret(secretKey: string): boolean {
  return TESTING_SECRET.test(secretKey);
}

const SiteverifyResponse = z.object({ success: z.boolean(), hostname: z.string().nullish(), action: z.string().nullish() });

export interface TurnstileVerifier {
  verify(token: string, signal: AbortSignal): Promise<TurnstileVerdict>;
}

/** Host names (without port, lower-cased) of `host[:port]` entries such as ODW_ALLOWED_HOSTS. */
export function turnstileHostnames(hosts: readonly string[]): string[] {
  return hosts.map((h) => new URL(`http://${h}`).hostname.toLowerCase());
}

export function createTurnstileVerifier(o: {
  http: HttpClient;
  secretKey: string;
  /** Host names the widget may be rendered on (this instance's); a success for any other host is refused. */
  hostnames: readonly string[];
}): TurnstileVerifier {
  const url = new URL(TURNSTILE_SITEVERIFY_URL);
  const hostnames = new Set(o.hostnames.map((h) => h.toLowerCase()));
  const checkHost = !isTestingSecret(o.secretKey);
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
      if (!r.data.success) return 'invalid';
      // A token rendered for another action (or none) was not minted by the lookup page.
      const action = r.data.action ?? undefined;
      const hostname = r.data.hostname ?? undefined;
      if (action !== undefined && action !== TURNSTILE_ACTION) return 'invalid';
      if (checkHost && (hostname === undefined || !hostnames.has(hostname.toLowerCase()))) return 'invalid';
      return 'ok';
    },
  };
}
