import type { LanguageName, RevealedName, ShareFigure, ShareProviderKey, ShareViewModel } from '../../types.js';

// Synthetic share view models for the card unit tests. The brands are minted by casts here (the real minting happens
// on the server); provider ids are allowed in this fixtures folder (R12).

const name = (s: string) => s as RevealedName;
const lang = (s: string) => s as LanguageName;
const key = (s: string) => s as ShareProviderKey;
const exact = (value: number, lowerBound = false): ShareFigure => ({ kind: "exact", value, lowerBound });
const bucket = (floor: number): ShareFigure => ({ kind: "bucket", floor, lowerBound: false });

export const FIXTURE_PROVIDERS = [key("github"), key("gitlab")] as const;

const heatmap = Array.from({ length: 365 }, (_, i) => ((i * 7) % 5) as 0 | 1 | 2 | 3 | 4);
const byHour = Array.from({ length: 24 }, (_, h) => (h >= 9 && h <= 18 ? 70 : 10));

const base: ShareViewModel = {
  schemaVersion: 1,
  reportKind: "wrapped",
  period: { kind: "year", start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 12, day: 31 } },
  identity: { kind: "name", text: name("Octo Cat") },
  quiet: false,
  kpis: [
    { id: "commits", figure: exact(1234) },
    { id: "active_days", figure: exact(187) },
    { id: "longest_streak", figure: exact(21) },
    { id: "prs_opened", figure: exact(64, true) },
    { id: "prs_merged", figure: exact(58) },
    { id: "reviews_given", figure: exact(140) },
  ],
  topRepos: [
    { position: 1, name: { kind: "public", name: name("octo-org/hello-world") }, commits: exact(512), sharePermille: 415 },
    { position: 2, name: { kind: "private", ordinal: 1, org: null }, commits: exact(300), sharePermille: 243 },
    { position: 3, name: { kind: "public", name: name("octo-org/spoon-knife") }, commits: exact(200), sharePermille: 162 },
    { position: 4, name: { kind: "private", ordinal: 2, org: null }, commits: exact(120), sharePermille: 97 },
    { position: 5, name: { kind: "public", name: name("octo-org/linguist-samples") }, commits: exact(102), sharePermille: 83 },
  ],
  languages: [
    { name: lang("TypeScript"), sharePermille: 520, kind: "language" },
    { name: lang("Go"), sharePermille: 210, kind: "language" },
    { name: lang("C#"), sharePermille: 150, kind: "language" },
    { name: lang("Other languages"), sharePermille: 70, kind: "other" },
    { name: lang("Unknown language"), sharePermille: 50, kind: "unknown" },
  ],
  archetype: "steady_builder",
  providers: [
    { provider: FIXTURE_PROVIDERS[0], sharePermille: 700 },
    { provider: FIXTURE_PROVIDERS[1], sharePermille: 300 },
  ],
  activity: null,
  redaction: {
    privateRepoCount: 2,
    privateNamesRevealed: 0,
    privateOwnersInNames: 0,
    privateOwnerLabels: 0,
    publicNamesHidden: false,
    countsRounded: false,
    activityHidden: true,
    activityHiddenReason: "private_repos",
    providersHidden: false,
    initials: false,
  },
};

export const SHARE_VMS: Record<string, ShareViewModel> = {
  default: base,
  allRevealed: {
    ...base,
    topRepos: base.topRepos.map((r) =>
      r.name.kind === "private" ? { ...r, name: { kind: "private_revealed", name: name(`secret-${r.name.ordinal}`) } } : r,
    ),
    redaction: { ...base.redaction, privateNamesRevealed: 2 },
  },
  orgsRevealed: {
    ...base,
    topRepos: base.topRepos.map((r) => (r.name.kind === "private" ? { ...r, name: { ...r.name, org: name("octo-org") } } : r)),
    redaction: { ...base.redaction, privateOwnerLabels: 2 },
  },
  publicHidden: {
    ...base,
    topRepos: base.topRepos.map((r, i) => (r.name.kind === "public" ? { ...r, name: { kind: "public_hidden", ordinal: i + 1 } } : r)),
    redaction: { ...base.redaction, publicNamesHidden: true },
  },
  rounded: {
    ...base,
    kpis: [
      { id: "commits", figure: bucket(1000) },
      { id: "active_days", figure: bucket(100) },
      { id: "longest_streak", figure: bucket(0) },
      { id: "prs_opened", figure: bucket(50) },
      { id: "prs_merged", figure: bucket(50) },
      { id: "reviews_given", figure: bucket(2500) },
    ],
    topRepos: base.topRepos.map((r) => ({ ...r, commits: bucket(100) })),
    redaction: { ...base.redaction, countsRounded: true },
  },
  initials: { ...base, identity: { kind: "initials", text: name("OC") }, redaction: { ...base.redaction, initials: true } },
  activityShown: {
    ...base,
    activity: { heatmapStart: { year: 2025, month: 1, day: 1 }, heatmap, byHourPermille: byHour },
    redaction: { ...base.redaction, activityHidden: false, activityHiddenReason: null },
  },
  providersHidden: { ...base, providers: null, redaction: { ...base.redaction, providersHidden: true } },
  /** A commits-by-host split built from partial (lower-bound) commit counts. */
  providersPartial: { ...base, providers: (base.providers ?? []).map((p) => ({ ...p, partial: true })) },
  quiet: {
    ...base,
    quiet: true,
    kpis: [{ id: "commits", figure: exact(3) }, { id: "active_days", figure: exact(2) }],
    topRepos: [{ position: 1, name: { kind: "public", name: name("octo-org/tiny") }, commits: exact(3), sharePermille: 1000 }],
    languages: [],
    archetype: null,
    providers: null,
    redaction: { ...base.redaction, privateRepoCount: 0, activityHiddenReason: "unavailable" },
  },
  longNames: {
    ...base,
    period: { kind: "custom", start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 6, day: 30 } },
    identity: { kind: "name", text: name("Mona Lisa Octocat-Hubbard With A Very Long Display Name Indeed") },
    topRepos: [
      { position: 1, name: { kind: "public", name: name("an-organisation-with-a-long-name/a-repository-with-an-even-longer-name-x") }, commits: exact(98765), sharePermille: 1000 },
    ],
    languages: [{ name: lang("Some Really Long Lang Name 123"), sharePermille: 1000 }],
    activity: { heatmapStart: { year: 2025, month: 1, day: 1 }, heatmap: heatmap.slice(0, 181), byHourPermille: byHour },
    redaction: { ...base.redaction, activityHidden: false, activityHiddenReason: null },
  },
  markup: {
    ...base,
    identity: { kind: "name", text: name(`Q&A <b>"Bot"</b> 'x'`) },
    topRepos: [{ position: 1, name: { kind: "public", name: name("octo-org/a&b<c>") }, commits: exact(1), sharePermille: 1000 }],
  },
  /** Three named languages and the folded rest; activity without language data rounds under 1% (drawn '<1%', no bar segment). */
  languagesUnknownUnder1: {
    ...base,
    activity: { heatmapStart: { year: 2025, month: 1, day: 1 }, heatmap, byHourPermille: byHour },
    redaction: { ...base.redaction, activityHidden: false, activityHiddenReason: null },
    languages: [
      { name: lang("TypeScript"), sharePermille: 350, kind: "language" },
      { name: lang("C#"), sharePermille: 110, kind: "language" },
      { name: lang("MDX"), sharePermille: 20, kind: "language" },
      { name: lang("Other languages"), sharePermille: 520, kind: "other" },
      { name: lang("Unknown language"), sharePermille: 0, kind: "unknown" },
    ],
  },
  /** A share built before language rows carried a kind: every row reads as a named language. */
  languagesLegacy: { ...base, languages: [{ name: lang("TypeScript"), sharePermille: 610 }, { name: lang("Go"), sharePermille: 250 }, { name: lang("Shell"), sharePermille: 140 }] },
  monthEmpty: {
    ...base,
    period: { kind: "month", start: { year: 2025, month: 3, day: 1 }, end: { year: 2025, month: 3, day: 31 } },
    kpis: [],
    topRepos: [],
    languages: [],
    archetype: null,
    providers: null,
    quiet: true,
    redaction: { ...base.redaction, privateRepoCount: 0, activityHiddenReason: "unavailable" },
  },
};

