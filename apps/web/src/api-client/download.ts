// Pure helpers for responses that carry a file or a wait time. No DOM, so they run in the node unit tests.

/** Retry-After (or Better Auth's X-Retry-After) in whole seconds; null when absent or not a plain integer. */
export function retryAfterSeconds(headers: Pick<Headers, "get">): number | null {
  // The server's login lockout sends Retry-After; Better Auth's own request limiter sends X-Retry-After.
  const raw = headers.get("retry-after") ?? headers.get("x-retry-after");
  return raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

/** A file name safe to hand to the download attribute: letters, digits, dot, dash and underscore, no leading dot. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The file name of a `Content-Disposition: attachment` header (RFC 6266 `filename*=` wins over `filename=`), or
 * `fallback` when the header is missing, unparsable or names something that is not a plain file name.
 */
export function attachmentFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  let name: string | null = null;
  const extended = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (extended?.[1]) {
    try {
      name = decodeURIComponent(extended[1].trim());
    } catch {
      name = null;
    }
  }
  if (name === null) {
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/.exec(header);
    name = plain ? (plain[1] ?? plain[2] ?? null) : null;
  }
  return name !== null && SAFE_NAME.test(name) && !name.includes("..") ? name : fallback;
}

/** `odw-export-YYYY-MM-DD.json` for the given day (local calendar date). */
export function exportFallbackFilename(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `odw-export-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
}
