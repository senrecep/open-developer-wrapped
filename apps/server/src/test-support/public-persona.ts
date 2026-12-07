// Public-page helpers over the share marker persona (share-persona.ts): publish a stored Wrapped through the API and
// fetch every public surface of the slug as a visitor (no cookie): the JSON, the SVG and PNG embeds in every size and
// theme, and the page HTML with its link-preview meta. All data is synthetic.
import type { ShareOptions } from '@odw/reports';
import { readPngText } from '../render/png-text.js';
import type { P2Harness } from './p2-harness.js';

export const PUBLIC_DEFAULT_OPTIONS: ShareOptions = {
  revealPrivateOrdinals: [],
  hidePublicNames: false,
  revealPrivateOrgs: false,
  roundCounts: false,
  activity: 'auto',
  initials: false,
  hideProviders: false,
};

/** Publishes (or updates) the public page of `reportId`; returns the slug. */
export async function publishReport(h: P2Harness, cookie: string, reportId: string, options: ShareOptions = PUBLIC_DEFAULT_OPTIONS): Promise<string> {
  const res = await h.send('PUT', `/api/publications/${reportId}`, { options }, cookie);
  if (res.status !== 200 && res.status !== 201) throw new Error(`publish failed: ${res.status}`);
  return ((await res.json()) as { publication: { slug: string } }).publication.slug;
}

export interface PublicSurfaces {
  json: string;
  svgs: string[];
  /** tEXt chunks of every PNG, as `keyword=text` lines. */
  pngText: string[];
  html: string;
  statuses: number[];
}

const SIZES = ['landscape', 'square', 'story'] as const;
const THEMES = ['paper', 'night', 'survey'] as const;

/** Everything a visitor can fetch for `slug`. `pngs: false` skips the rasters (they are slow). */
export async function fetchPublicSurfaces(h: P2Harness, slug: string, o: { pngs?: boolean } = {}): Promise<PublicSurfaces> {
  const statuses: number[] = [];
  const text = async (path: string) => {
    const res = await h.get(path);
    statuses.push(res.status);
    return res.text();
  };
  const json = await text(`/api/public/${slug}`);
  const svgs: string[] = [];
  const pngText: string[] = [];
  for (const size of SIZES) {
    for (const theme of THEMES) {
      svgs.push(await text(`/embed/${slug}/card.svg?size=${size}&theme=${theme}`));
    }
    if (o.pngs !== false) {
      const res = await h.get(`/embed/${slug}/card.png?size=${size}`);
      statuses.push(res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (res.status === 200) pngText.push(...readPngText(bytes).map(([k, v]) => `${k}=${v}`));
    }
  }
  const html = await text(`/p/${slug}`);
  return { json, svgs, pngText, html, statuses };
}
