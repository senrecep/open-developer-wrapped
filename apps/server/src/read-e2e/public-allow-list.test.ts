// The public page allow-list end to end (report §11.5): the share marker database (share-persona.ts), a Wrapped
// created and published through the API, then every surface a visitor can fetch without a session: the JSON, the SVG
// embeds in every size and theme, the PNG provenance chunks and the page HTML with its link-preview meta. No surface
// carries a private marker unless the stored options reveal a name; none carries emails, author names, commit
// messages, pull request titles or descriptions under any options. A revoked slug answers 404 on all of them. MSW
// fails unhandled requests and a `request:start` listener proves nothing went out.
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { fetchPublicSurfaces, PUBLIC_DEFAULT_OPTIONS, publishReport, type PublicSurfaces } from '../test-support/public-persona.js';
import { SHARE_MARKERS, SHARE_MARKER_PREFIX, SHARE_PRIVATE_NAMES, SHARE_PUBLIC_NAME, seedSharePersona } from '../test-support/share-persona.js';

const server = setupServer();
let outbound: string[] = [];
server.events.on('request:start', ({ request }) => {
  outbound.push(`${request.method} ${request.url}`);
});
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }));
afterAll(() => server.close());

let h: P2Harness;
let cookie: string;
let reportId: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedSharePersona(h.handle);
  cookie = await h.signIn();
  outbound = [];
  const created = await h.post('/api/wrapped', { year: 2025 }, cookie);
  expect(created.status).toBe(201);
  reportId = ((await created.json()) as { id: string }).id;
});
afterEach(() => h.close());

const NEVER = [SHARE_MARKERS.email, SHARE_MARKERS.authorName, 'zz-message-marker', 'zz-title-marker', 'zz-description-marker', '@example.com'];

function all(s: PublicSurfaces): string[] {
  return [s.json, ...s.svgs, ...s.pngText, s.html];
}

describe('public surfaces over a marker database', () => {
  it('default options: no marker on the JSON, any SVG, the PNG provenance or the page HTML', async () => {
    const slug = await publishReport(h, cookie, reportId);
    const s = await fetchPublicSurfaces(h, slug);
    expect(s.statuses.every((st) => st === 200)).toBe(true);
    for (const text of all(s)) {
      expect(text).not.toContain(SHARE_MARKER_PREFIX);
      for (const m of NEVER) expect(text).not.toContain(m);
    }
    expect(s.json).toContain(SHARE_PUBLIC_NAME);
    // Only the story card lists repositories; the last three SVGs are the story size.
    expect(s.svgs.slice(-3).every((svg) => svg.includes(SHARE_PUBLIC_NAME))).toBe(true);
    expect(s.json).not.toContain('composer');
    expect(s.json).not.toContain('privateRepos');
    expect(outbound).toEqual([]);
  });

  it('a revealed ordinal shows only that repository name; never its owner, other private names or free text', async () => {
    const slug = await publishReport(h, cookie, reportId, { ...PUBLIC_DEFAULT_OPTIONS, revealPrivateOrdinals: [1] });
    const s = await fetchPublicSurfaces(h, slug, { pngs: false });
    expect(s.json).toContain('zz-private-marker-1');
    for (const text of all(s)) {
      expect(text).not.toContain(SHARE_MARKERS.org);
      for (const name of SHARE_PRIVATE_NAMES) expect(text).not.toContain(name);
      expect(text).not.toContain('zz-private-marker-2');
      expect(text).not.toContain('zz-private-marker-3');
      for (const m of NEVER) expect(text).not.toContain(m);
    }
  });

  it('every option at once still leaves out emails, author names, messages, titles and descriptions', async () => {
    const slug = await publishReport(h, cookie, reportId, {
      revealPrivateOrdinals: [1, 2, 3],
      hidePublicNames: true,
      revealPrivateOrgs: true,
      roundCounts: true,
      activity: 'show',
      initials: true,
      hideProviders: true,
    });
    const s = await fetchPublicSurfaces(h, slug, { pngs: false });
    for (const text of all(s)) {
      for (const m of NEVER) expect(text).not.toContain(m);
      expect(text).not.toContain(SHARE_PUBLIC_NAME);
    }
    expect(outbound).toEqual([]);
  });

  it('a revoked slug answers 404 on the JSON, every embed and the page, and the page meta is generic', async () => {
    const slug = await publishReport(h, cookie, reportId, { ...PUBLIC_DEFAULT_OPTIONS, revealPrivateOrdinals: [1] });
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    const s = await fetchPublicSurfaces(h, slug);
    expect(s.statuses.every((st) => st === 404)).toBe(true);
    for (const text of all(s)) expect(text).not.toContain(SHARE_MARKER_PREFIX);
    expect(s.html).not.toContain('og:');
  });

  it('nothing about the page, the slug or the markers is logged', async () => {
    const slug = await publishReport(h, cookie, reportId, { ...PUBLIC_DEFAULT_OPTIONS, revealPrivateOrdinals: [1, 2, 3] });
    await fetchPublicSurfaces(h, slug, { pngs: false });
    const logs = h.logs.join('\n');
    expect(logs).not.toContain(slug);
    expect(logs).not.toContain(SHARE_MARKER_PREFIX);
  });
});
