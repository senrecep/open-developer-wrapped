// Embed snippets for a public page (README markdown, HTML, the bare image URL). Pure, so they are unit-tested in node.
// Every value is escaped for the syntax it lands in: a URL can never close the markdown link or the HTML attribute,
// and alt text can never open a tag.

/** The landscape card: the only size offered for embedding (link previews use it too). */
export const EMBED_WIDTH = 1200;
export const EMBED_HEIGHT = 630;
/** Link text of the markdown snippet and the image title an embed carries. */
export const EMBED_LABEL = "Open Developer Wrapped";

/** Escapes text for an HTML attribute value in double quotes (and for element text). */
export function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * A URL safe inside a markdown link destination: only http(s) URLs are kept (anything else becomes "#"), and the
 * characters that could end the destination or start markup (whitespace, parentheses, angle and square brackets,
 * backslash, backtick, quotes) are percent-encoded.
 */
export function markdownUrl(url: string): string {
  if (!/^https?:\/\//i.test(url)) return "#";
  return url.replace(/[\s()<>[\]\\`"']/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** An http(s) URL for an HTML attribute; anything else (javascript:, data:, relative) becomes "#". */
function htmlUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? escapeHtmlAttr(url) : "#";
}

/** Escapes markdown image alt / link text (brackets and backslashes). */
function markdownText(s: string): string {
  return s.replace(/[\\[\]]/g, (c) => `\\${c}`);
}

export interface EmbedTargets {
  /** Absolute URL of the public page. */
  pageUrl: string;
  /** Absolute URL of the landscape PNG. */
  imageUrl: string;
  /** Alt text of the image: who and which period, fixed template. */
  alt: string;
}

/** `[![Open Developer Wrapped](<png>)](<page>)` */
export function markdownSnippet(t: EmbedTargets): string {
  return `[![${markdownText(EMBED_LABEL)}](${markdownUrl(t.imageUrl)})](${markdownUrl(t.pageUrl)})`;
}

/** `<a href="<page>"><img src="<png>" width="1200" height="630" alt="..."></a>` */
export function htmlSnippet(t: EmbedTargets): string {
  return `<a href="${htmlUrl(t.pageUrl)}"><img src="${htmlUrl(t.imageUrl)}" width="${EMBED_WIDTH}" height="${EMBED_HEIGHT}" alt="${escapeHtmlAttr(t.alt)}"></a>`;
}

/** The bare image URL (http(s) only). */
export function imageUrlSnippet(t: EmbedTargets): string {
  return /^https?:\/\//i.test(t.imageUrl) ? t.imageUrl : "";
}

/** Alt text of an embedded card; the same template as the page's og:image:alt. */
export function embedAlt(name: string, period: string): string {
  return `Developer Wrapped card for ${name}, ${period}`;
}
