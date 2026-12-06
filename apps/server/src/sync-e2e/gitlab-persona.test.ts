// The GitLab persona, end to end and against the analytics golden builder: the EE and CE worlds are each synced through the real
// server (personal access token, real engine, MSW world), the viewer's suggested addresses are confirmed, and the
// analytics computed from the database (the dashboard's own path: loadAnalyticsInput -> buildParams ->
// computeAnalytics) must equal the analytics of the same persona written by hand with the provider-neutral
// FixtureBuilder: a generic provider whose language measure is 'percentage'. Commits (total and per day), active
// days, longest streak, merge requests authored and merged, reviews given and their comments, and the language shares
// all match, so GitLab needs no change to the analytics core. The dashboard reports the methodology caption.
import { LANGUAGE_CAPTION, computeAnalytics, type AnalyticsParams, type AnalyticsResult } from '@odw/analytics';
import { DEV_EMAIL, FixtureBuilder, OTHER_EMAIL, PROV_ALPHA, headline, value } from '@odw/analytics/test-support';
import { analyticsSettings } from '@odw/db';
import { toInstantUtc } from '@odw/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildParams, developerTimezone } from '../read-model/dashboard.js';
import { loadAnalyticsInput } from '../read-model/load-input.js';
import { parseDashboardQuery } from '../read-model/query.js';
import {
  GL_ALPHA_LANGUAGES,
  GL_APPROVED_AT,
  GL_BETA_LANGUAGES,
  GL_PERSONA_COMMITS,
  GL_ROOT,
  GL_VIEWER_COMMITS,
  METHOD_IDS,
  PROVIDER_IDS,
  gitlabPersonaWorld,
  gitlabSyntheticPat,
  gitlabWorld,
  type GlEdition,
  type GlWorldServer,
} from './fixtures/index.js';
import { createE2eHarness, type E2eHarness } from './harness.js';

const PROVIDER_ID = PROVIDER_IDS.gitlab;
const CLIENTS = { [PROVIDER_ID]: { baseUrl: GL_ROOT } };
const YEAR = 2026;

/** The persona by hand: one generic connection whose languages are percentages, the viewer's activity only. */
function expectedInput(syncedOn: string): ReturnType<FixtureBuilder['build']> {
  const b = new FixtureBuilder().connection('gl', PROV_ALPHA).account(PROV_ALPHA);
  const caps = b.caps['gl' as keyof typeof b.caps];
  if (caps === undefined) throw new Error('the builder connection has no capabilities');
  caps.semantics.languageMeasure = 'percentage';
  b.repo('alpha', 'gl').repo('beta', 'gl');
  const viewer = new Set(GL_VIEWER_COMMITS);
  for (const c of GL_PERSONA_COMMITS) {
    if (!viewer.has(c.n)) continue;
    b.commit(c.repo, c.at, { additions: c.additions, deletions: c.deletions });
  }
  // Merge request 1 (merged) and 2 (open) are the viewer's; 3 is someone else's, reviewed by the viewer.
  b.pr('alpha', { number: 1, createdAt: '2026-03-10T13:00:00.000Z', state: 'merged', mergedAt: '2026-03-12T10:00:00.000Z' });
  b.pr('beta', { number: 2, createdAt: '2026-04-16T09:00:00.000Z', state: 'open' });
  b.pr('alpha', { number: 3, createdAt: '2026-03-20T10:00:00.000Z', state: 'merged', mergedAt: '2026-03-22T10:00:00.000Z', authorEmail: OTHER_EMAIL, authorAccount: 'hubot-id' });
  const pr3 = 'cpr-canon-alpha-3';
  b.review('gl', { canonicalPr: pr3, at: GL_APPROVED_AT, state: 'approved' });
  // A reviewer entry in the 'reviewed' state: GitLab gives it no date.
  b.review('gl', { canonicalPr: pr3, at: null, state: 'reviewed' });
  // Someone else's approval and review of the viewer's merge request 1: stored, never counted as the viewer's.
  b.review('gl', { canonicalPr: 'cpr-canon-alpha-1', at: '2026-03-12T09:00:00.000Z', state: 'approved', reviewerAccount: 'hubot-id' });
  b.review('gl', { canonicalPr: 'cpr-canon-alpha-1', at: null, state: 'reviewed', reviewerAccount: 'hubot-id' });
  const template = b.reviews[0]?.source;
  if (template === undefined) throw new Error('no review source to copy');
  const author = { provider: PROV_ALPHA, instanceBaseUrl: template.instanceBaseUrl, email: DEV_EMAIL };
  for (const [id, kind, at] of [
    ['rc-1', 'inline', '2026-03-21T08:00:00.000Z'],
    ['rc-2', 'general', '2026-03-21T08:30:00.000Z'],
  ] as const) {
    b.reviewComments.push({
      id,
      idKind: 'native',
      pullRequestId: `pr-${pr3}`,
      canonicalPullRequestId: pr3,
      author,
      createdAt: toInstantUtc(new Date(at)),
      kind,
      source: { ...template, externalId: id },
    });
  }
  for (const [lang, pct] of Object.entries(GL_ALPHA_LANGUAGES)) b.language('alpha', lang, 'percentage', pct, syncedOn);
  for (const [lang, pct] of Object.entries(GL_BETA_LANGUAGES)) b.language('beta', lang, 'percentage', pct, syncedOn);
  return b.build();
}

const reviewSummary = (r: AnalyticsResult) => ({
  prsReviewed: value(r.reviews.prsReviewed),
  reviewEvents: value(r.reviews.reviewEvents),
  approvals: value(r.reviews.approvals),
  reviewComments: value(r.reviews.reviewComments),
});
const dailyCommits = (r: AnalyticsResult) => r.activity.daily.filter((d) => d.commits > 0).map((d) => ({ date: d.date, commits: d.commits }));
const roundShares = (r: AnalyticsResult) => value(r.languages).value.shares.map((s) => ({ language: s.language, share: Math.round(s.share * 1e9) / 1e9 }));

describe.each<{ edition: GlEdition }>([{ edition: 'ee' }, { edition: 'ce' }])('GitLab $edition persona: synced analytics equal the hand-written golden', ({ edition }) => {
  const token = gitlabSyntheticPat(`persona${edition}`);
  let world: GlWorldServer;
  let h: E2eHarness;
  let cookie: string;
  let actual: AnalyticsResult;
  let expected: AnalyticsResult;
  let params: AnalyticsParams;

  beforeAll(async () => {
    world = gitlabWorld(gitlabPersonaWorld(edition), { pats: [token] });
    h = await createE2eHarness({ providers: [{ providerId: PROVIDER_ID }], clients: CLIENTS, handlers: [world.handler] });
    cookie = await h.signIn();
    await h.connect(cookie, { provider: PROVIDER_ID, authMethodId: METHOD_IDS.gitlabPat, token });
    await h.engine.settled();
    const confirmed = await h.post('/api/identity/aliases/confirm-all', {}, cookie);
    expect(confirmed.status).toBe(200);

    const db = h.handle.db;
    const now = toInstantUtc(h.clock.now());
    const parsed = parseDashboardQuery(new URLSearchParams(`year=${YEAR}`), { timezone: developerTimezone(db), now });
    if (!parsed.ok) throw new Error(`dashboard query refused: ${JSON.stringify(parsed)}`);
    const input = loadAnalyticsInput(db, { now: h.clock.now() });
    params = buildParams(parsed.query, input, analyticsSettings.get(db), now);
    actual = computeAnalytics(input, params);
    // The same period and settings, over the hand-written persona (its repositories carry their own ids).
    expected = computeAnalytics(expectedInput(now.slice(0, 10)), { ...params, repoScopeOverrides: {} });
  });

  afterAll(async () => {
    await h?.close();
  });

  it('synced without a rule broken or a request left unanswered', () => {
    expect(h.unmatched).toEqual([]);
    expect(world.violations).toEqual([]);
  });

  it('runs both computations over the same calendar year in UTC', () => {
    expect(params.period).toMatchObject({ kind: 'year', start: `${YEAR}-01-01`, endExclusive: `${YEAR + 1}-01-01` });
    expect(params.timezone).toBe('UTC');
    expect(actual.period).toEqual(expected.period);
  });

  it('counts the same commits, active days and longest streak', () => {
    const got = headline(actual);
    const want = headline(expected);
    expect({ commits: got.commits, activeDays: got.activeDays, longestStreak: got.longestStreak }).toEqual({
      commits: want.commits,
      activeDays: want.activeDays,
      longestStreak: want.longestStreak,
    });
    expect(got.commits).toBe(GL_VIEWER_COMMITS.length);
    expect(got.longestStreak).toBe(3);
    // Nine commit days, the review day (03-21) and the day merge request 2 opened (04-16).
    expect(got.activeDays).toBe(11);
  });

  it('places every commit on the same day', () => {
    expect(dailyCommits(actual)).toEqual(dailyCommits(expected));
    expect(dailyCommits(actual).reduce((s, d) => s + d.commits, 0)).toBe(GL_VIEWER_COMMITS.length);
  });

  it('counts the same merge requests authored and merged', () => {
    expect(value(actual.pullRequests.authored)).toBe(value(expected.pullRequests.authored));
    expect(value(actual.pullRequests.merged)).toBe(value(expected.pullRequests.merged));
    expect(value(actual.pullRequests.authored)).toBe(2);
    expect(value(actual.pullRequests.merged)).toBe(1);
  });

  it('counts the same reviews given and review comments', () => {
    expect(reviewSummary(actual)).toEqual(reviewSummary(expected));
    expect(reviewSummary(actual)).toMatchObject({ prsReviewed: 1, approvals: 1, reviewComments: 2 });
  });

  it("weights the repositories' percentage compositions into the same language shares", () => {
    expect(roundShares(actual)).toEqual(roundShares(expected));
    const langs = value(actual.languages).value;
    expect(langs.basisMix.percentage).toBe(1);
    expect(langs.approximate).toBe(false);
    expect(langs.caption).toBe(LANGUAGE_CAPTION);
    expect(value(expected.languages).value.basisMix.percentage).toBe(1);
  });

  it('shows the language methodology caption on the dashboard', async () => {
    const res = await h.get(`/api/dashboard?year=${YEAR}`, cookie);
    expect(res.status).toBe(200);
    const view = (await res.json()) as { languages: { state: string; data?: { caption: string; shares: Array<{ language: string; share: number }> } } };
    expect(view.languages.state).toBe('ready');
    expect(view.languages.data?.caption).toBe(LANGUAGE_CAPTION);
    expect(view.languages.data?.shares.map((s) => s.language)).toEqual(value(actual.languages).value.shares.map((s) => s.language));
  });
});
