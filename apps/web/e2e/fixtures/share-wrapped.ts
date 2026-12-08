import type { LanguageName, RevealedName, ShareFigure, ShareProviderKey, ShareResponse, ShareViewModel } from "@odw/reports/share";

// Synthetic share answers for the composer specs (19-21). A share view is the server's redacted projection of a
// stored Wrapped: private repository names appear only in `composer.privateRepos` (for the reveal checkboxes) and in
// the share view only for the query that reveals them. The private names are unique markers so a spec can search
// every rendered byte for them. Provider ids are allowed here (fixtures folder, R12).

export const SHARE_REPORT_ID = "wr-share";
export const PRIVATE_MARKER = "zz-private-marker";
export const PRIVATE_ORG = "octo-private-org";

const name = (s: string) => s as RevealedName;
const lang = (s: string) => s as LanguageName;
const key = (s: string) => s as ShareProviderKey;
const exact = (value: number, lowerBound = false): ShareFigure => ({ kind: "exact", value, lowerBound });
const bucket = (floor: number): ShareFigure => ({ kind: "bucket", floor, lowerBound: false });

interface Opts {
  reveal: number[];
  hidePublic: boolean;
  revealOrgs: boolean;
  round: boolean;
  initials: boolean;
  hideProviders: boolean;
  activity: "auto" | "show" | "hide";
}

const NONE: Opts = { reveal: [], hidePublic: false, revealOrgs: false, round: false, initials: false, hideProviders: false, activity: "auto" };

// `label` is the last path segment for private repositories; `org` is the owner the server reports, if any. The
// server shows a revealed private repository by its segment only, and with its owner only when revealOrgs is on.
const REPOS: { kind: "public" | "private"; label: string; org?: string; ordinal: number; commits: number; permille: number }[] = [
  { kind: "public", label: "octo-org/hello-world", ordinal: 1, commits: 512, permille: 415 },
  { kind: "private", label: `${PRIVATE_MARKER}-1`, ordinal: 1, commits: 300, permille: 243 },
  { kind: "public", label: "octo-org/spoon-knife", ordinal: 2, commits: 200, permille: 162 },
  { kind: "private", label: `${PRIVATE_MARKER}-2`, org: PRIVATE_ORG, ordinal: 2, commits: 120, permille: 97 },
  { kind: "public", label: "octo-org/linguist-samples", ordinal: 3, commits: 102, permille: 83 },
];

const heatmap = Array.from({ length: 365 }, (_, i) => ((i * 3) % 5) as 0 | 1 | 2 | 3 | 4);
const byHour = Array.from({ length: 24 }, (_, h) => (h >= 9 && h <= 18 ? 80 : 20));

function view(o: Opts): ShareViewModel {
  const figure = (n: number, floor: number) => (o.round ? bucket(floor) : exact(n));
  const activityShown = o.activity === "show";
  const privateWithOwner = o.revealOrgs ? REPOS.filter((r) => r.kind === "private" && r.org !== undefined) : [];
  return {
    schemaVersion: 1,
    reportKind: "wrapped",
    period: { kind: "year", start: { year: 2025, month: 1, day: 1 }, end: { year: 2025, month: 12, day: 31 } },
    identity: o.initials ? { kind: "initials", text: name("OC") } : { kind: "name", text: name("Octo Cat") },
    quiet: false,
    kpis: [
      { id: "commits", figure: figure(1234, 1000) },
      { id: "active_days", figure: figure(187, 100) },
      { id: "longest_streak", figure: figure(21, 10) },
      { id: "prs_opened", figure: figure(64, 50) },
      { id: "prs_merged", figure: figure(58, 50) },
      { id: "reviews_given", figure: figure(140, 100) },
    ],
    topRepos: REPOS.map((r, i) => ({
      position: i + 1,
      name:
        r.kind === "public"
          ? o.hidePublic
            ? { kind: "public_hidden" as const, ordinal: r.ordinal }
            : { kind: "public" as const, name: name(r.label) }
          : o.reveal.includes(r.ordinal)
            ? { kind: "private_revealed" as const, name: name(o.revealOrgs && r.org ? `${r.org}/${r.label}` : r.label) }
            : { kind: "private" as const, ordinal: r.ordinal, org: o.revealOrgs && r.org ? name(r.org) : null },
      commits: figure(r.commits, 100),
      sharePermille: r.permille,
    })),
    languages: [
      { name: lang("TypeScript"), sharePermille: 520, kind: "language" as const },
      { name: lang("Go"), sharePermille: 210, kind: "language" as const },
      { name: lang("Shell"), sharePermille: 150, kind: "language" as const },
      { name: lang("Other languages"), sharePermille: 120, kind: "other" as const },
      { name: lang("Unknown language"), sharePermille: 0, kind: "unknown" as const },
    ],
    archetype: "steady_builder",
    providers: o.hideProviders
      ? null
      : [
          { provider: key("github"), sharePermille: 700 },
          { provider: key("gitlab"), sharePermille: 300 },
        ],
    activity: activityShown ? { heatmapStart: { year: 2025, month: 1, day: 1 }, heatmap, byHourPermille: byHour } : null,
    redaction: {
      privateRepoCount: 2,
      privateNamesRevealed: o.reveal.length,
      // Mirrors the server: an owner is on the card only through a private entry that carries one, either inside a
      // revealed full name or as a hidden entry's organisation label.
      privateOwnersInNames: privateWithOwner.filter((r) => o.reveal.includes(r.ordinal)).length,
      privateOwnerLabels: privateWithOwner.filter((r) => !o.reveal.includes(r.ordinal)).length,
      publicNamesHidden: o.hidePublic,
      countsRounded: o.round,
      activityHidden: !activityShown,
      activityHiddenReason: activityShown ? null : o.activity === "hide" ? "option" : "private_repos",
      providersHidden: o.hideProviders,
      initials: o.initials,
    },
  };
}

function response(o: Opts): ShareResponse {
  return {
    share: view(o),
    composer: {
      reportId: SHARE_REPORT_ID,
      privateRepos: [
        { ordinal: 1, fullName: `${PRIVATE_MARKER}-1`, org: null },
        { ordinal: 2, fullName: `${PRIVATE_ORG}/${PRIVATE_MARKER}-2`, org: PRIVATE_ORG },
      ],
      publicRepoCount: 3,
      hasPrivateActivity: true,
    },
  };
}

/** The answers the mock serves for SHARE_REPORT_ID, keyed by the normalized query ("" for the defaults). */
export const SHARE_RESPONSES: Record<string, ShareResponse> = {
  "": response(NONE),
  "reveal=1": response({ ...NONE, reveal: [1] }),
  "reveal=1,2": response({ ...NONE, reveal: [1, 2] }),
  "hidePublic=1": response({ ...NONE, hidePublic: true }),
  "revealOrgs=1": response({ ...NONE, revealOrgs: true }),
  "round=1": response({ ...NONE, round: true }),
  "initials=1": response({ ...NONE, initials: true }),
  "hideProviders=1": response({ ...NONE, hideProviders: true }),
  "activity=show": response({ ...NONE, activity: "show" }),
  "activity=hide": response({ ...NONE, activity: "hide" }),
};

const SVG_DATA_URI_PREFIX = "data:image/svg+xml;charset=utf-8,";

/** The SVG markup inside a preview <img> src (a percent-encoded SVG data URI). Throws on any other kind of src. */
export function cardSvgFromSrc(src: string): string {
  if (!src.startsWith(SVG_DATA_URI_PREFIX)) throw new Error(`the card preview is not an SVG data URI: ${src.slice(0, 40)}`);
  const svg = decodeURIComponent(src.slice(SVG_DATA_URI_PREFIX.length));
  if (!svg.startsWith("<svg ")) throw new Error("the card preview data URI does not hold an SVG document");
  return svg;
}
