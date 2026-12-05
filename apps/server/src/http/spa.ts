import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';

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
 * Serves the built SPA from `webDist` (ODW_WEB_DIST): static files first (hashed `/assets/*` are immutable), then
 * `index.html` for client-side routes. Missing files with an extension and hidden paths get a plain 404.
 * Must be mounted after every `/api` route.
 */
export function mountSpa(app: Hono, webDist: string): void {
  const indexPath = join(webDist, 'index.html');

  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    if (isHiddenPath(c.req.path)) return c.text('Not Found', 404);
    await next();
    if (c.res.status === 200 && !c.res.headers.has('Cache-Control')) {
      c.res.headers.set('Cache-Control', c.req.path.startsWith('/assets/') ? IMMUTABLE : 'no-cache');
    }
  });

  app.on(['GET', 'HEAD'], '*', serveStatic({ root: webDist }));

  app.on(['GET', 'HEAD'], '*', async (c) => {
    if (c.req.path.startsWith('/assets/') || looksLikeFile(c.req.path)) return c.text('Not Found', 404);
    let html: string;
    try {
      html = await readFile(indexPath, 'utf8');
    } catch {
      return c.text('Web UI not found: build apps/web or set ODW_WEB_DIST', 503);
    }
    c.header('Cache-Control', 'no-cache');
    return c.html(html);
  });
}
