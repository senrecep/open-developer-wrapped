import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Context, Hono } from 'hono';
import type { LookupContact } from '../config.js';

const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Paths the SPA fallback must not answer: hidden segments, or a last segment with a file extension. */
function isHiddenPath(path: string): boolean {
  return path.split('/').some((seg) => seg.startsWith('.'));
}

function looksLikeFile(path: string): boolean {
  const last = path.split('/').pop() ?? '';
  return last.includes('.');
}

/**
 * `/lookup/:provider/:login` of a lane that is on and a login it accepts: a client route of the lookup even when the
 * login has a dot (GitLab usernames may), so the fallback below must not take it for a missing file. Any other dotted
 * path stays a 404, as before the GitLab lane.
 */
function isLookupReportPath(path: string, isReportPath: ((provider: string, login: string) => boolean) | undefined): boolean {
  const m = /^\/lookup\/([a-z0-9-]{1,32})\/([^/]+)$/.exec(path);
  return m !== null && isReportPath !== undefined && isReportPath(m[1] as string, m[2] as string);
}

/** Link-preview fields of a live public page; every value is allow-listed text or a URL built from the slug. */
export interface PublicPageMeta {
  title: string;
  description: string;
  /** Absolute page URL. */
  url: string;
  /** Absolute landscape PNG URL (1200x630). Absent: a text-only preview (a published claimed report has no card). */
  image?: string;
  imageAlt?: string;
}

export interface SpaOptions {
  /** ODW_PRIVACY_FILE: served as `GET /privacy` (exact path) before the SPA; absent: `/privacy` is a client route as before. */
  privacyHtml?: Buffer;
  /** Meta of the live public page `/p/:slug`, or undefined when the slug is not live (404 with generic meta). */
  publicPageMeta?: (slug: string) => PublicPageMeta | undefined;
  /**
   * ODW_ANALYTICS_SINK is not off: every served `index.html` carries {@link ANALYTICS_META}, the only signal the web
   * client reads before it sends a beacon. Off (the default) leaves the HTML byte-for-byte as built.
   */
  analytics?: boolean;
  /**
   * ODW_PUBLIC_LOOKUP=on: every served `index.html` carries {@link lookupMeta} (the web client shows the lookup form
   * only with it), and `/lookup` pages are `X-Robots-Tag: noindex`. Absent (the default) changes nothing.
   */
  lookup?: {
    turnstileSiteKey: string | null;
    providers?: readonly string[];
    /** True when `login` (raw path segment) is a login the `provider` lane accepts; absent: no dotted lookup path. */
    isReportPath?: (provider: string, login: string) => boolean;
    /** ODW_OPERATOR_CONTACT, for the erasure page; absent: the page shows a neutral text. */
    operatorContact?: LookupContact;
    /** ODW_PRIVACY_URL, linked from the erasure page; absent: no link. */
    privacyUrl?: string;
  };
  /**
   * OAuth sign-in configured (P2): every served `index.html` carries {@link signInMeta}, the only source of the
   * sign-in buttons of the web client (no provider list is built into the bundle); `/me` pages are
   * `X-Robots-Tag: noindex`, and with `claims` so are the published pages (`/u/:slug`). Absent (the default) changes nothing.
   */
  signIn?: { providers: readonly { id: string; name: string }[]; claims: boolean };
  /**
   * With `signIn.claims`: text-only link-preview meta of a published claimed report `/u/:slug`, or undefined when the
   * slug is not live (404 with generic meta). Absent: `/u/:slug` is a client route like any other.
   */
  userPageMeta?: (slug: string) => PublicPageMeta | undefined;
}

/** Marker telling the web client that the first-party analytics beacon `/_e` is on. */
export const ANALYTICS_META = '<meta name="odw-analytics" content="on" />';

/** `html` with {@link ANALYTICS_META} in its head (a document without a head gets one). */
export function withAnalyticsMeta(html: string): string {
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `  ${ANALYTICS_META}\n  </head>`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${ANALYTICS_META}</head>`);
  return `<head>${ANALYTICS_META}</head>${html}`;
}

/**
 * Marker telling the web client that the public lookup is on, with the Turnstile site key (public by design) and,
 * only when more than the default lane is on, the provider lanes in display order (absent: the default lane only).
 */
export function lookupMeta(
  turnstileSiteKey: string | null,
  providers?: readonly string[],
  privacy: { operatorContact?: LookupContact; privacyUrl?: string } = {},
): string {
  const key = turnstileSiteKey === null ? '' : ` data-turnstile-sitekey="${escapeHtml(turnstileSiteKey)}"`;
  const lanes = providers !== undefined && providers.length > 1 ? ` data-providers="${escapeHtml(JSON.stringify(providers))}"` : '';
  // The erasure page's contact and privacy-policy link (both public by design), only when the operator set them.
  const contact = privacy.operatorContact === undefined ? '' : ` data-operator-contact="${escapeHtml(JSON.stringify(privacy.operatorContact))}"`;
  const policy = privacy.privacyUrl === undefined ? '' : ` data-privacy-url="${escapeHtml(privacy.privacyUrl)}"`;
  return `<meta name="odw-lookup" content="on"${key}${lanes}${contact}${policy} />`;
}

/** Marker naming the configured OAuth sign-in providers (id and display name) and whether claims are on. */
export function signInMeta(signIn: NonNullable<SpaOptions['signIn']>): string {
  const providers = escapeHtml(JSON.stringify(signIn.providers.map((p) => ({ id: p.id, name: p.name }))));
  return `<meta name="odw-sign-in" content="on" data-providers="${providers}" data-claims="${signIn.claims ? 'on' : 'off'}" />`;
}

/** Path prefix of a public user's published report page (P2). */
export const USER_PAGE_PREFIX = '/u/';

/** `html` with `tag` in its head (a document without a head gets one). */
function withHeadTag(html: string, tag: string): string {
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, () => `  ${tag}\n  </head>`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${tag}</head>`);
  return `<head>${tag}</head>${html}`;
}

/** Path prefix of the lookup pages of the web client. */
export const LOOKUP_PAGE_PREFIX = '/lookup';

const GENERIC_TITLE = 'Open Developer Wrapped';
const GENERIC_DESCRIPTION = 'This public page is not available.';

/** HTML text and attribute escaping (both contexts: & < > " '). */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

function metaTags(meta: PublicPageMeta | undefined): string {
  const tags: string[] = [];
  const name = (n: string, content: string) => tags.push(`<meta name="${n}" content="${escapeHtml(content)}" />`);
  const prop = (p: string, content: string) => tags.push(`<meta property="${p}" content="${escapeHtml(content)}" />`);
  tags.push(`<title>${escapeHtml(meta?.title ?? GENERIC_TITLE)}</title>`);
  name('description', meta?.description ?? GENERIC_DESCRIPTION);
  name('robots', 'noindex');
  if (meta !== undefined) {
    prop('og:title', meta.title);
    prop('og:description', meta.description);
    prop('og:type', 'website');
    prop('og:url', meta.url);
    if (meta.image !== undefined) {
      prop('og:image', meta.image);
      prop('og:image:width', '1200');
      prop('og:image:height', '630');
      prop('og:image:alt', meta.imageAlt ?? meta.title);
      name('twitter:card', 'summary_large_image');
    } else {
      name('twitter:card', 'summary');
    }
  }
  return tags.join('\n    ');
}

/**
 * `index.html` with the page's meta tags in its head: the existing `<title>` and description are replaced, and a
 * document without a head gets one.
 */
export function injectMeta(html: string, meta: PublicPageMeta | undefined): string {
  const tags = metaTags(meta);
  const cleaned = html.replace(/<title>[\s\S]*?<\/title>\s*/i, '').replace(/<meta\s+name=["']description["'][^>]*>\s*/gi, '');
  if (/<\/head>/i.test(cleaned)) return cleaned.replace(/<\/head>/i, () => `    ${tags}\n  </head>`);
  if (/<html[^>]*>/i.test(cleaned)) return cleaned.replace(/<html[^>]*>/i, (m) => `${m}<head>${tags}</head>`);
  return `<head>${tags}</head>${cleaned}`;
}

async function readIndex(indexPath: string): Promise<string | undefined> {
  try {
    return await readFile(indexPath, 'utf8');
  } catch {
    return undefined;
  }
}

const MISSING_UI = 'Web UI not found: build apps/web or set ODW_WEB_DIST';

/**
 * Serves the built SPA from `webDist` (ODW_WEB_DIST): static files first (hashed `/assets/*` are immutable), then
 * `index.html` for client-side routes. Missing files with an extension and hidden paths get a plain 404.
 * `/p/:slug` (a public page) gets `index.html` with link-preview meta for a live slug, or a 404 with generic meta;
 * both are no-store, so a revoked page's preview never outlives the revocation. Public pages never carry the
 * analytics marker, so a visitor of a shared page sends no beacon even when analytics is on.
 * Must be mounted after every `/api` route.
 */
export function mountSpa(app: Hono, webDist: string, options: SpaOptions = {}): void {
  const indexPath = join(webDist, 'index.html');
  const lookup = options.lookup;
  const signIn = options.signIn;
  const page = (html: string): string => {
    let marked = options.analytics === true ? withAnalyticsMeta(html) : html;
    if (lookup !== undefined) marked = withHeadTag(marked, lookupMeta(lookup.turnstileSiteKey, lookup.providers, lookup));
    return signIn !== undefined ? withHeadTag(marked, signInMeta(signIn)) : marked;
  };
  const marks = options.analytics === true || lookup !== undefined || signIn !== undefined;

  if (options.privacyHtml !== undefined) {
    const body = new Uint8Array(options.privacyHtml);
    app.on(['GET', 'HEAD'], '/privacy', (c) => c.body(body, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' }));
  }

  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    if (isHiddenPath(c.req.path)) return c.text('Not Found', 404);
    if (lookup !== undefined && (c.req.path === LOOKUP_PAGE_PREFIX || c.req.path.startsWith(`${LOOKUP_PAGE_PREFIX}/`))) {
      c.header('X-Robots-Tag', 'noindex');
    }
    // A signed-in user's own pages are never indexed, with or without claims; published pages only exist with claims.
    if (signIn !== undefined && (c.req.path === '/me' || c.req.path.startsWith('/me/') || (signIn.claims && c.req.path.startsWith(USER_PAGE_PREFIX)))) {
      c.header('X-Robots-Tag', 'noindex');
    }
    // With analytics or the lookup on, the static handler must not serve index.html unmarked: the root and the file
    // itself are answered here, like every other client route below.
    if (marks && (c.req.path === '/' || c.req.path === '/index.html')) {
      const html = await readIndex(indexPath);
      if (html === undefined) return c.text(MISSING_UI, 503);
      c.header('Cache-Control', 'no-cache');
      return c.html(page(html));
    }
    await next();
    if (c.res.status === 200 && !c.res.headers.has('Cache-Control')) {
      c.res.headers.set('Cache-Control', c.req.path.startsWith('/assets/') ? IMMUTABLE : 'no-cache');
    }
  });

  if (options.publicPageMeta !== undefined) {
    const lookup = options.publicPageMeta;
    app.on(['GET', 'HEAD'], '/p/:slug', async (c: Context) => {
      const html = await readIndex(indexPath);
      if (html === undefined) return c.text(MISSING_UI, 503);
      const meta = lookup(c.req.param('slug') ?? '');
      c.header('Cache-Control', 'no-store');
      return c.html(injectMeta(html, meta), meta === undefined ? 404 : 200);
    });
  }

  if (signIn?.claims === true && options.userPageMeta !== undefined) {
    const userMeta = options.userPageMeta;
    // A published claimed report: the same markers as any client route (the web app shows /u only with the sign-in
    // marker), plus its text-only meta. no-store, so an unpublished page's preview never outlives the unpublish.
    app.on(['GET', 'HEAD'], `${USER_PAGE_PREFIX}:slug`, async (c: Context) => {
      const html = await readIndex(indexPath);
      if (html === undefined) return c.text(MISSING_UI, 503);
      const meta = userMeta(c.req.param('slug') ?? '');
      c.header('Cache-Control', 'no-store');
      return c.html(page(injectMeta(html, meta)), meta === undefined ? 404 : 200);
    });
  }

  app.on(['GET', 'HEAD'], '*', serveStatic({ root: webDist }));

  app.on(['GET', 'HEAD'], '*', async (c) => {
    const lookupPage = lookup !== undefined && isLookupReportPath(c.req.path, lookup.isReportPath);
    if (c.req.path.startsWith('/assets/') || (looksLikeFile(c.req.path) && !lookupPage)) return c.text('Not Found', 404);
    const html = await readIndex(indexPath);
    if (html === undefined) return c.text(MISSING_UI, 503);
    c.header('Cache-Control', 'no-cache');
    return c.html(page(html));
  });
}
