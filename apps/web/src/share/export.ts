import {
  cardAccessibleLabel,
  escapeXml,
  SHARE_KPI_LABELS,
  SHARE_SIZES,
  SHARE_STATIC,
  shareFigureText,
  shareLanguagePercentText,
  sharePeriodText,
  shareRepoNameText,
  type ShareDate,
  type ShareSize,
  type ShareViewModel,
} from "@odw/reports/share";

// Export of the share card (report §11.5). The PNG comes from the server (GET /api/share/:id/card.png), drawn from
// the same allow-list view as the preview. The SVG is the previewed card itself. The static HTML page holds the PNG
// as a data URI plus a plain list of the card's figures; it loads nothing (its own CSP forbids every fetch, and it has
// no script and no URL).

/** The static page's own policy: nothing may load, inline styles only for the page's small <style> block. */
export const STATIC_PAGE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** The share page title: the card title and the period. */
export function sharePageTitle(vm: ShareViewModel): string {
  return `${SHARE_STATIC.title} ${sharePeriodText(vm.period)}`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A share date as YYYY-MM-DD (digits only, so it is safe in a file name). */
export function isoDate(d: ShareDate): string {
  return `${String(Math.trunc(d.year)).padStart(4, "0")}-${pad2(Math.trunc(d.month))}-${pad2(Math.trunc(d.day))}`;
}

/** Period part of export file names: "2025", "2025-03" or "2025-01-01_2025-06-30". Never a name. */
export function periodSlug(period: ShareViewModel["period"]): string {
  const start = isoDate(period.start);
  const raw = period.kind === "year" ? start.slice(0, 4) : period.kind === "month" ? start.slice(0, 7) : `${start}_${isoDate(period.end)}`;
  const safe = raw.replace(/[^0-9_-]/g, "");
  return safe === "" ? "period" : safe;
}

export function pngFilename(vm: ShareViewModel, size: ShareSize): string {
  return `odw-wrapped-${periodSlug(vm.period)}-${size}.png`;
}

export function svgFilename(vm: ShareViewModel, size: ShareSize): string {
  return `odw-wrapped-${periodSlug(vm.period)}-${size}.svg`;
}

export function htmlFilename(vm: ShareViewModel): string {
  return `odw-wrapped-${periodSlug(vm.period)}.html`;
}

/** A PNG data URI: the exact prefix and nothing but base64 after it. Anything else never reaches the page. */
const PNG_DATA_URI = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export function isPngDataUri(uri: string): boolean {
  return PNG_DATA_URI.test(uri);
}

// Paper by default, Night when the reader's system is dark; both pairs pass WCAG AA for body text.
const PAGE_STYLE =
  "html,body{margin:0;background:#f4f1e8;color:#0f1a2b;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;line-height:1.5}" +
  "main{box-sizing:border-box;max-width:1240px;margin:0 auto;padding:24px 16px;display:grid;gap:24px}" +
  "img{display:block;width:100%;height:auto;max-height:calc(100vh - 48px);object-fit:contain}" +
  "h1{font-size:1.5rem;margin:0}h2{font-size:1rem;margin:0 0 8px}" +
  "dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0}dt{color:#3f4c5e}dd{margin:0;font-variant-numeric:tabular-nums}" +
  "ol,ul{margin:0;padding-left:1.25em}footer{color:#3f4c5e;font-size:.875rem}" +
  "@media (prefers-color-scheme:dark){html,body{background:#0d1726;color:#e7edf5}dt,footer{color:#a9b6c8}}" +
  "@media print{html,body{background:#fff;color:#000}img{max-height:none}}";

/** The card's figures as plain text, all from the share text set: KPIs, top repositories and languages. */
function statsList(vm: ShareViewModel): string[] {
  const out: string[] = [];
  out.push("<section>", "<h2>Figures</h2>", "<dl>");
  for (const k of vm.kpis) out.push(`<dt>${escapeXml(SHARE_KPI_LABELS[k.id])}</dt><dd>${escapeXml(shareFigureText(k.figure))}</dd>`);
  out.push("</dl>", "</section>");
  if (vm.topRepos.length > 0) {
    out.push("<section>", `<h2>${escapeXml(SHARE_STATIC.topRepos)}</h2>`, "<ol>");
    for (const r of vm.topRepos) out.push(`<li>${escapeXml(shareRepoNameText(r.name))}: ${escapeXml(shareFigureText(r.commits))}</li>`);
    out.push("</ol>", "</section>");
  }
  if (vm.languages.length > 0) {
    out.push("<section>", `<h2>${escapeXml(SHARE_STATIC.languages)}</h2>`, "<ul>");
    for (const l of vm.languages) out.push(`<li>${escapeXml(l.name)} ${escapeXml(shareLanguagePercentText(l))}</li>`);
    out.push("</ul>", "</section>");
  }
  return out;
}

/**
 * A self-contained HTML page: the card PNG (as a data URI) with its accessible label as alt text, and the figures as
 * a list. Throws when `pngDataUri` is not a plain base64 PNG data URI.
 */
export function buildStaticSharePage(vm: ShareViewModel, pngDataUri: string, size: ShareSize): string {
  if (!isPngDataUri(pngDataUri)) throw new Error("The card image is not a PNG data URI.");
  const { width, height } = SHARE_SIZES[size];
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeXml(sharePageTitle(vm))}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${escapeXml(sharePageTitle(vm))}</h1>`,
    `<img src="${pngDataUri}" width="${width}" height="${height}" alt="${escapeXml(cardAccessibleLabel(vm))}">`,
    ...statsList(vm),
    `<footer>${escapeXml(SHARE_STATIC.footer)}</footer>`,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** One embedded face of the card: a family the card names, a weight it draws, and a woff2 data URI. */
export interface CardFontFace {
  family: string;
  weight: 400 | 500 | 600;
  src: string;
}

const WOFF2_DATA_URI = /^data:font\/woff2;base64,[A-Za-z0-9+/]+={0,2}$/;
const FAMILY_NAME = /^[A-Za-z0-9 ]+$/;

/**
 * @font-face rules for the card's own faces. Only a plain family name and a base64 woff2 data URI get through, so the
 * rules can name nothing outside the file and cannot close the <style> element they go into.
 */
export function cardFontFaceCss(faces: readonly CardFontFace[]): string {
  return faces
    .filter((f) => FAMILY_NAME.test(f.family) && WOFF2_DATA_URI.test(f.src))
    .map((f) => `@font-face{font-family:'${f.family}';font-style:normal;font-weight:${f.weight};src:url(${f.src}) format('woff2')}`)
    .join("");
}

/**
 * The card SVG with its faces embedded, appended before </svg> (the ground stays the first node): the preview, the
 * downloaded SVG and the server PNG then draw in the same type. Empty or unsafe CSS leaves the SVG as it is.
 */
export function embedCardFonts(svg: string, css: string): string {
  if (css === "" || css.includes("<") || !svg.endsWith("</svg>")) return svg;
  return `${svg.slice(0, -"</svg>".length)}<defs><style>${css}</style></defs></svg>`;
}

/** The SVG card as a data URI for an <img> preview. The markup is percent-encoded, so no character can end the URI. */
export function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Reads a PNG blob as a base64 data URI. Browser only. */
export async function pngBlobToDataUri(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}

/** Saves `blob` as `filename` through a temporary hidden link. The object URL is revoked on a later tick. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.hidden = true;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
