import { createPublication, getLivePublicationByReport, getReportSnapshot, revokePublication, updatePublicationOptions, type OdwDatabase, type PublicationRow } from '@odw/db';
import { DEFAULT_SHARE_OPTIONS, type ShareOptions } from '@odw/reports';
import { Hono } from 'hono';
import { parseShareOptionsJson, publicUrls, serializeShareOptions, storedOptions } from '../../read-model/public.js';
import { readShare, type ShareReadDeps } from '../../read-model/share.js';
import { primaryDeveloperId } from '../../read-model/wrapped.js';
import { badBodyResponse, BadBody, readJson } from '../body.js';
import type { ApiEnv } from '../env.js';

export interface PublicationRouteDeps extends ShareReadDeps {
  db: OdwDatabase;
  now: () => Date;
  /** ODW_PUBLIC_URL: the origin public links are built on. */
  publicOrigin: string;
}

/** The owner's view of a publication (apps/web/src/api-client/public.ts PublicationView). */
export interface PublicationView {
  slug: string;
  url: string;
  publishedAt: string;
  options: ShareOptions;
  status: 'live' | 'stale';
  embed: { svg: string; png: string };
}

function view(origin: string, row: PublicationRow, options: ShareOptions, status: PublicationView['status']): PublicationView {
  const urls = publicUrls(origin, row.slug);
  return { slug: row.slug, url: urls.page, publishedAt: row.createdAt, options, status, embed: { svg: urls.svg(), png: urls.png() } };
}

/**
 * `/api/publications` (report §11.5): publish, update and revoke the public page of a stored Wrapped. Admin-only
 * (mounted behind requireSession + requireAdmin); writes pass the CSRF Origin check and the JSON content-type rule.
 * Every answer is `Cache-Control: no-store`.
 *
 * - GET `/:reportId`: `{publication: PublicationView | null}`. `status: 'stale'` when the data changed after the
 *   report was made (or the snapshot can no longer be recomputed): the public page then answers not found.
 * - PUT `/:reportId` `{options: ShareOptions}`: publishes, or updates the options of the live publication (same slug).
 *   400 invalid_options, 404 not_found (no such Wrapped), 409 snapshot_stale / snapshot_unreadable.
 * - DELETE `/:reportId`: revokes the live publication (204, also when none is live). The slug never comes back.
 */
export function publicationRoutes(deps: PublicationRouteDeps): Hono<ApiEnv> {
  const r = new Hono<ApiEnv>();
  const readDeps: ShareReadDeps = {
    ...(deps.build !== undefined ? { build: deps.build } : {}),
    ...(deps.digest !== undefined ? { digest: deps.digest } : {}),
  };
  const ownWrapped = (reportId: string) => {
    const developerId = primaryDeveloperId(deps.db);
    if (developerId === undefined) return undefined;
    const snapshot = getReportSnapshot(deps.db, developerId, reportId);
    return snapshot !== undefined && snapshot.kind === 'wrapped' ? { developerId, snapshot } : undefined;
  };

  r.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  r.get('/:reportId', (c) => {
    const owned = ownWrapped(c.req.param('reportId'));
    if (owned === undefined) return c.json({ error: 'not_found' }, 404);
    const row = getLivePublicationByReport(deps.db, owned.developerId, owned.snapshot.id);
    if (row === undefined) return c.json({ publication: null });
    const options = storedOptions(row);
    const status = options !== undefined && readShare(deps.db, row.reportSnapshotId, options, deps.now(), readDeps).status === 'ok' ? 'live' : 'stale';
    return c.json({ publication: view(deps.publicOrigin, row, options ?? DEFAULT_SHARE_OPTIONS, status) });
  });

  r.put('/:reportId', async (c) => {
    let body: unknown;
    try {
      body = await readJson(c);
    } catch (err) {
      if (err instanceof BadBody) return badBodyResponse(c, err);
      throw err;
    }
    const keys = typeof body === 'object' && body !== null && !Array.isArray(body) ? Object.keys(body) : null;
    if (keys === null || keys.length !== 1 || keys[0] !== 'options') return c.json({ error: 'invalid_options' }, 400);
    const options = parseShareOptionsJson((body as { options: unknown }).options);
    if (options === undefined) return c.json({ error: 'invalid_options' }, 400);

    const owned = ownWrapped(c.req.param('reportId'));
    if (owned === undefined) return c.json({ error: 'not_found' }, 404);
    const now = deps.now();
    const read = readShare(deps.db, owned.snapshot.id, options, now, readDeps);
    if (read.status === 'snapshot_stale' || read.status === 'snapshot_unreadable') return c.json({ error: read.status }, 409);
    if (read.status !== 'ok') return c.json({ error: 'not_found' }, 404);

    const optionsJson = serializeShareOptions(options);
    const live = getLivePublicationByReport(deps.db, owned.developerId, owned.snapshot.id);
    if (live === undefined) {
      const created = createPublication(deps.db, { developerId: owned.developerId, reportSnapshotId: owned.snapshot.id, optionsJson, now });
      return c.json({ publication: view(deps.publicOrigin, created, options, 'live') }, 201);
    }
    const updated = live.optionsJson === optionsJson ? live : (updatePublicationOptions(deps.db, live.id, optionsJson, now) ?? live);
    return c.json({ publication: view(deps.publicOrigin, updated, options, 'live') });
  });

  r.delete('/:reportId', (c) => {
    const owned = ownWrapped(c.req.param('reportId'));
    if (owned === undefined) return c.json({ error: 'not_found' }, 404);
    revokePublication(deps.db, owned.developerId, owned.snapshot.id, deps.now());
    return c.body(null, 204);
  });

  return r;
}
