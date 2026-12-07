// The share allow-list end to end (P6, §11.5): a database full of private markers (emails, author names, commit
// messages, pull request titles, repository descriptions, private owners and names), a Wrapped created through the
// API, then the share view. The share carries no marker unless an option reveals a name, and even then only that
// name; the composer lists the private names behind the ordinals. MSW intercepts every fetch in this process with no
// handlers and fails unhandled requests; a `request:start` listener proves nothing went out.
import { createFetchHttpClient } from '@odw/provider-sdk';
import { shareTextInventory } from '@odw/reports';
import { Hono } from 'hono';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ShareKpiId, ShareResponse, WrappedFigure, WrappedScreen, WrappedViewModel } from '@odw/reports';
import type { ApiEnv } from '../http/env.js';
import { shareRoutes } from '../http/routes/share.js';
import { providerDisplayLabel } from '../providers.js';
import { createP2Harness, type P2Harness } from '../test-support/p2-harness.js';
import { SHARE_MARKERS, SHARE_MARKER_PREFIX, SHARE_PRIVATE_NAMES, SHARE_PUBLIC_NAME, seedSharePersona } from '../test-support/share-persona.js';

const server = setupServer();
let outbound: string[] = [];
server.events.on('request:start', ({ request }) => {
  outbound.push(`${request.method} ${request.url}`);
});
// msw 3 has no `onUnhandledRequest` listen option; `onUnhandledFrame: 'error'` is its unhandled-traffic guard.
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

async function getShare(query = ''): Promise<ShareResponse> {
  const res = await h.get(`/api/share/${reportId}${query}`, cookie);
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  return (await res.json()) as ShareResponse;
}

const NEVER = [SHARE_MARKERS.email, SHARE_MARKERS.authorName, SHARE_MARKERS.message, SHARE_MARKERS.title, SHARE_MARKERS.description, 'zz-message-marker', 'zz-title-marker', 'zz-description-marker', '@example.com'];

describe('share allow-list over a marker database', () => {
  it('control: the database holds every marker the share must leave out', () => {
    const count = (sql: string) => (h.handle.sqlite.prepare(sql).get() as { n: number }).n;
    expect(count("select count(*) as n from commit_observation where message_text like 'zz-message-marker%'")).toBe(105);
    expect(count("select count(*) as n from commit_observation where author_email_norm = 'zz-marker-mail@example.com' and author_name = 'zz-author-marker'")).toBe(105);
    expect(count("select count(*) as n from pull_request where title_text like 'zz-title-marker%'")).toBe(2);
    expect(count("select count(*) as n from canonical_repository where description like 'zz-description-marker%'")).toBe(4);
    expect(count("select count(*) as n from canonical_repository where full_name like 'zz-org-marker/%' and visibility = 'private'")).toBe(3);
  });

  it('the default share carries no marker at all, and the composer lists every private name', async () => {
    const body = await getShare();
    const text = JSON.stringify(body.share);
    expect(text).not.toContain(SHARE_MARKER_PREFIX);
    for (const m of NEVER) expect(text).not.toContain(m);
    expect(text).toContain(SHARE_PUBLIC_NAME);
    expect(body.composer.reportId).toBe(reportId);
    expect(body.composer.privateRepos.map((r) => r.fullName)).toEqual([...SHARE_PRIVATE_NAMES]);
    expect(body.composer.privateRepos.map((r) => r.ordinal)).toEqual([1, 2, 3]);
    expect(body.composer.privateRepos.every((r) => r.org === SHARE_MARKERS.org)).toBe(true);
    expect(body.composer.hasPrivateActivity).toBe(true);
    // Private repositories contributed, so the activity pattern is hidden by default.
    expect(body.share.activity).toBeNull();
    expect(body.share.redaction).toMatchObject({ privateRepoCount: 2, privateNamesRevealed: 0, activityHidden: true, activityHiddenReason: 'private_repos' });
    expect(outbound).toEqual([]);
  });

  it('revealing one ordinal shows that repository name only, without its owner', async () => {
    const body = await getShare('?reveal=1');
    const text = JSON.stringify(body.share);
    expect(body.share.topRepos.map((r) => r.name)).toEqual([
      { kind: 'private_revealed', name: 'zz-private-marker-1' },
      { kind: 'private', ordinal: 2, org: null },
      { kind: 'public', name: SHARE_PUBLIC_NAME },
    ]);
    expect(text).not.toContain(SHARE_MARKERS.org);
    expect(text).not.toContain('zz-private-marker-2');
    expect(text).not.toContain('zz-private-marker-3');
    for (const m of NEVER) expect(text).not.toContain(m);
    expect(outbound).toEqual([]);
  });

  it('every option at once still leaves out emails, author names, messages, titles and descriptions', async () => {
    const body = await getShare('?reveal=1,2,3&revealOrgs=1&activity=show&round=1&initials=1&hideProviders=1&hidePublic=1');
    const text = JSON.stringify(body.share);
    for (const m of NEVER) expect(text).not.toContain(m);
    expect(text).not.toContain(SHARE_PUBLIC_NAME);
    expect(body.share.activity).not.toBeNull();
    expect(body.share.identity.kind).toBe('initials');
    expect(body.share.kpis.every((k) => k.figure.kind === 'bucket')).toBe(true);
    expect(outbound).toEqual([]);
  });

  it('the share KPIs and top three repositories are the frozen Wrapped snapshot figures', async () => {
    const row = h.handle.sqlite.prepare('select report_json from report_snapshot where id = ?').get(reportId) as { report_json: string };
    const view = JSON.parse(row.report_json) as WrappedViewModel;
    const screen = <I extends WrappedScreen['id']>(id: I): Extract<WrappedScreen, { id: I }> => {
      const slot = view.screens.find((x) => x.id === id);
      if (slot?.state !== 'shown') throw new Error(`expected the ${id} screen to be shown`);
      return slot.screen as Extract<WrappedScreen, { id: I }>;
    };
    const valueOf = (f: WrappedFigure): number => {
      if (f.kind !== 'value' && f.kind !== 'lower_bound') throw new Error(`expected a counted figure, got ${f.kind}`);
      return f.value;
    };
    const total = screen('total_activity');
    const top = screen('top_repos');
    // Control: the persona's four repositories have distinct commit counts, so the top three and their order are decided.
    expect(top.repos.map((r) => valueOf(r.commits))).toEqual([40, 30, 25, 10]);
    const top3 = top.repos.slice(0, 3);

    const body = await getShare('?reveal=1,2&revealOrgs=1');
    const kpi = (id: ShareKpiId): number => {
      const f = body.share.kpis.find((k) => k.id === id)?.figure;
      if (f?.kind !== 'exact') throw new Error(`expected an exact ${id} figure`);
      return f.value;
    };
    expect(kpi('commits')).toBe(valueOf(total.commits));
    expect(kpi('active_days')).toBe(valueOf(total.activeDays));
    expect(kpi('prs_opened')).toBe(valueOf(total.prsOpened));
    expect(kpi('commits')).toBe(105);

    expect(body.share.topRepos.map((r) => r.position)).toEqual([1, 2, 3]);
    expect(body.share.topRepos.map((r) => (r.commits.kind === 'exact' ? r.commits.value : null))).toEqual(top3.map((r) => valueOf(r.commits)));
    expect(body.share.topRepos.map((r) => ('name' in r.name ? r.name.name : null))).toEqual(top3.map((r) => r.label));
    expect(body.share.topRepos.map((r) => r.sharePermille)).toEqual(top3.map((r) => Math.round(r.share * 1000)));
    expect(outbound).toEqual([]);
  });

  describe('the card image', () => {
    /** The text nodes of an SVG, entities decoded. */
    const svgTexts = (svg: string): string[] =>
      [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map((m) =>
        (m[1] ?? '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&'),
      );

    /** Renders the card through the route with the rasteriser swapped for a capture, so the intermediate SVG is visible. */
    async function cardSvg(query: string): Promise<string> {
      let captured = '';
      const app = new Hono<ApiEnv>().route(
        '/share',
        shareRoutes({
          db: h.handle.db,
          now: () => h.clock.now(),
          renderPng: (svg) => {
            captured = svg;
            return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
          },
        }),
      );
      const res = await app.request(`/share/${reportId}/card.png${query}`);
      expect(res.status).toBe(200);
      return captured;
    }

    it.each([
      ['the default options', ''],
      ['one revealed name', '&reveal=1'],
      ['every option at once', '&reveal=1,2,3&revealOrgs=1&activity=show&round=1&initials=1&hidePublic=1'],
    ])('with %s, every card text is a share text or fixed chrome', async (_name, options) => {
      const { share } = await getShare(options ? `?${options.slice(1)}` : '');
      const allowed = new Set<string>([...shareTextInventory(share), 'ODW', 'Open Developer Wrapped']);
      for (const p of share.providers ?? []) allowed.add(providerDisplayLabel(p.provider));
      const isChrome = (t: string): boolean =>
        /^Open Developer Wrapped · [^·]+ · generated \d{4}-\d{2}-\d{2}$/.test(t) || /^RECORD · [\d,.+~<>≥ ]+[- ]day streak$/.test(t);
      for (const size of ['story', 'square', 'landscape'] as const) {
        for (const theme of ['paper', 'night', 'survey'] as const) {
          const svg = await cardSvg(`?size=${size}&theme=${theme}${options}`);
          // The owner appears only when the composer asked for it.
          if (!options.includes('revealOrgs')) expect(svg).not.toContain(SHARE_MARKERS.org);
          for (const m of NEVER) expect(svg).not.toContain(m);
          const texts = svgTexts(svg);
          expect(texts.length).toBeGreaterThan(5);
          for (const t of texts) {
            const ok = allowed.has(t) || isChrome(t) || (t.endsWith('…') && [...allowed].some((a) => a.startsWith(t.slice(0, -1))));
            expect(ok, `${size}/${theme}: unexpected card text ${JSON.stringify(t)}`).toBe(true);
          }
        }
      }
      expect(outbound).toEqual([]);
    });

    it('the default card carries no private name; one revealed ordinal shows that name only', async () => {
      const plain = svgTexts(await cardSvg('?size=story&theme=paper')).join('\n');
      expect(plain).not.toContain(SHARE_MARKER_PREFIX);
      const one = svgTexts(await cardSvg('?size=story&theme=paper&reveal=1')).join('\n');
      expect(one).toContain('zz-private-marker-1');
      expect(one).not.toContain('zz-private-marker-2');
      expect(one).not.toContain('zz-private-marker-3');
    });

    it('the real PNG endpoint answers through the API without any outbound request or log of the report', async () => {
      const res = await h.get(`/api/share/${reportId}/card.png?size=landscape&theme=survey&reveal=1,2,3&revealOrgs=1`, cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/png');
      const png = Buffer.from(await res.arrayBuffer());
      expect(png.readUInt32BE(16)).toBe(1200);
      expect(png.readUInt32BE(20)).toBe(630);
      expect(png.toString('latin1')).not.toContain(SHARE_MARKER_PREFIX);
      expect(h.logs.join('\n')).not.toContain(SHARE_MARKER_PREFIX);
      expect(outbound).toEqual([]);
    });
  });

  it('nothing about the report is logged', async () => {
    await getShare('?reveal=1,2,3&revealOrgs=1');
    expect(h.logs.join('\n')).not.toContain(SHARE_MARKER_PREFIX);
  });

  it('positive control: a request through the provider HTTP transport is seen by the counter and refused', async () => {
    const client = createFetchHttpClient({ clock: h.clock, userAgent: 'odw-test', maxRetries: 0 });
    const probe = client.send({ method: 'GET', url: new URL('https://api.example.test/share-allow-list-probe'), headers: {} }, new AbortController().signal);
    await expect(probe).rejects.toThrow();
    expect(outbound).toEqual(['GET https://api.example.test/share-allow-list-probe']);
  });
});
