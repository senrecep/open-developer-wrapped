// Link-preview meta on /p/:slug: escaped allow-listed fields for a live page (a hostile display name stays text),
// generic meta and 404 for a slug that is not live, no-store on both, and the meta injector on documents with and
// without a head.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { seedDataset } from '../test-support/seed.js';
import type { PublicationView } from './routes/publications.js';
import { escapeHtml, injectMeta } from './spa.js';

const HOSTILE = `"><script>alert(1)</script><meta property='og:image' content='https://evil.example.invalid/x.png'>&amp;`;

let h: P2Harness;
let cookie: string;
let reportId: string;
beforeEach(async () => {
  h = createP2Harness();
  h.clock.advance(Date.parse('2026-12-05T12:00:00.000Z') - h.clock.now().getTime());
  seedDataset(h.handle);
  h.handle.sqlite.prepare('update developer set display_name = ?').run(HOSTILE);
  cookie = await h.signIn();
  const res = await h.post('/api/wrapped', { year: 2026 }, cookie);
  expect(res.status).toBe(201);
  reportId = ((await res.json()) as { id: string }).id;
});
afterEach(() => h.close());

const OPTIONS = { revealPrivateOrdinals: [], hidePublicNames: false, revealPrivateOrgs: false, roundCounts: false, activity: 'auto', initials: false, hideProviders: false } as const;

async function publish(): Promise<PublicationView> {
  const res = await h.send('PUT', `/api/publications/${reportId}`, { options: OPTIONS }, cookie);
  expect(res.status).toBe(201);
  return ((await res.json()) as { publication: PublicationView }).publication;
}

describe('GET /p/:slug', () => {
  it('injects escaped og and twitter meta; the hostile display name reaches the share but never the markup', async () => {
    const pub = await publish();
    const shared = (await (await h.get(`/api/public/${pub.slug}`)).json()) as { share: { identity: { text: string } } };
    expect(shared.share.identity.text).toBe(HOSTILE);

    const res = await h.get(`/p/${pub.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain("content='https://evil.example.invalid/x.png'");
    expect(html.match(/<meta property="og:image" /g)).toHaveLength(1);
    expect(html).toContain(`<title>${escapeHtml(HOSTILE)} · 2026 · Developer Wrapped</title>`);
    const tag = (attr: string, key: string) => new RegExp(`<meta ${attr}="${key}" content="([^"]*)" />`).exec(html)?.[1];
    expect(tag('property', 'og:type')).toBe('website');
    expect(tag('property', 'og:url')).toBe(`${h.origin}/p/${pub.slug}`);
    expect(tag('property', 'og:image')).toBe(`${h.origin}/embed/${pub.slug}/card.png?size=landscape`);
    expect(tag('property', 'og:image:width')).toBe('1200');
    expect(tag('property', 'og:image:height')).toBe('630');
    expect(tag('property', 'og:image:alt')).toContain('Developer Wrapped card for');
    expect(tag('property', 'og:title')).toBe(escapeHtml(`${HOSTILE} · 2026 · Developer Wrapped`));
    expect(tag('property', 'og:description')).toMatch(/commits in 2026\. Published from Open Developer Wrapped\.$/);
    expect(tag('name', 'twitter:card')).toBe('summary_large_image');
    expect(tag('name', 'robots')).toBe('noindex');
    expect(html).toContain('<div id="root"></div>');
  });

  it('a slug that is not live is a 404 with generic meta only, also after a revoke', async () => {
    const pub = await publish();
    expect((await h.send('DELETE', `/api/publications/${reportId}`, undefined, cookie)).status).toBe(204);
    for (const slug of [pub.slug, 'A'.repeat(22), 'not-a-slug']) {
      const res = await h.get(`/p/${slug}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('<title>Open Developer Wrapped</title>');
      expect(html).toContain('<meta name="robots" content="noindex" />');
      expect(html).not.toContain('og:');
      expect(html).not.toContain('alert(1)');
      expect(html).toContain('<div id="root"></div>');
    }
  });

  it('other client routes keep the plain index.html', async () => {
    const res = await h.get('/reports');
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('robots');
  });
});

describe('injectMeta', () => {
  const meta = { title: 'T <b>', description: 'D', url: 'https://odw.example.invalid/p/x', image: 'https://odw.example.invalid/i.png', imageAlt: 'A' };

  it('replaces the existing title and description inside the head', () => {
    const html = '<!doctype html><html><head><meta charset="UTF-8" /><title>Old</title><meta name="description" content="old" /></head><body></body></html>';
    const out = injectMeta(html, meta);
    expect(out.match(/<title>/g)).toHaveLength(1);
    expect(out).toContain('<title>T &lt;b&gt;</title>');
    expect(out).not.toContain('content="old"');
    expect(out.indexOf('og:title')).toBeLessThan(out.indexOf('</head>'));
  });

  it('does not expand $ replacement patterns from the meta text', () => {
    const html = '<!doctype html><html><head><title>Old</title></head><body><script src="/a.js"></script></body></html>';
    const out = injectMeta(html, { ...meta, title: "a$'b$`c$&d$$e", imageAlt: "x$'y" });
    expect(out).toContain("<title>a$&#39;b$`c$&amp;d$$e</title>");
    expect(out).toContain('content="x$&#39;y"');
    expect(out.match(/<\/head>/g)).toHaveLength(1);
    expect(out.match(/<body>/g)).toHaveLength(1);
    expect(out.match(/<!doctype html>/g)).toHaveLength(1);
  });

  it('adds a head to a document without one', () => {
    expect(injectMeta('<!doctype html><html><body></body></html>', undefined)).toMatch(/^<!doctype html><html><head><title>Open Developer Wrapped<\/title>/);
    expect(injectMeta('<div></div>', undefined)).toMatch(/^<head><title>/);
  });

  it('escapes all five HTML metacharacters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});
