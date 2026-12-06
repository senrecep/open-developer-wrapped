import { SHARE_SIZES, type ShareSize, type ShareViewModel } from "@odw/reports/share";
import { periodSlug, sharePageTitle } from "./texts";
import { escapeXml } from "./svg";

// Export of the share card (report §11.5): a PNG drawn from the SVG in the browser, and a static HTML page that holds
// the SVG inline. Both are made locally from the card the owner sees; nothing is uploaded and the static page loads
// nothing (its own CSP forbids every fetch, and it has no script and no URL).

/** The static page's own policy: nothing may load, inline styles only for the page's small <style> block. */
export const STATIC_PAGE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export function pngFilename(vm: ShareViewModel, size: ShareSize): string {
  return `odw-wrapped-${periodSlug(vm.period)}-${size}.png`;
}

export function htmlFilename(vm: ShareViewModel): string {
  return `odw-wrapped-${periodSlug(vm.period)}.html`;
}

const PAGE_STYLE =
  "html,body{margin:0;background:#0b0e1c;color:#f4f6ff;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}" +
  "main{display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}" +
  "svg{display:block;width:100%;height:auto;max-width:min(100%,1200px);max-height:calc(100vh - 32px)}" +
  "@media print{html,body{background:#fff}main{min-height:0;padding:0}svg{max-height:none}}";

/** A self-contained HTML page showing the card. `svg` is the output of cardToSvg. */
export function buildStaticSharePage(vm: ShareViewModel, svg: string): string {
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
    `<main>${svg}</main>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** Draws `svg` on a canvas of the card size and returns it as a PNG. Browser only. */
export async function svgToPngBlob(svg: string, size: ShareSize): Promise<Blob> {
  const { width, height } = SHARE_SIZES[size];
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image(width, height);
    img.decoding = "async";
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is not available in this browser.");
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The image could not be encoded."))), "image/png");
    });
  } finally {
    URL.revokeObjectURL(url);
  }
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
