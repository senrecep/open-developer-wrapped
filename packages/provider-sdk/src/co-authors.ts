// Co-author helpers shared by the adapters (contract 1.2.0, `CommitDTO.coAuthors`). Adapters that read the commit
// message parse its `Co-authored-by:` trailers here, so only the derived emails ever cross the adapter boundary in
// 'graph' mode; the message itself does not.
import { normalizeEmail } from '@odw/domain';
import type { CommitCoAuthorDTO, CommitDTO } from './dto.js';

/** Most co-author entries one commit carries (`CommitDTO.coAuthors`). */
export const MAX_CO_AUTHORS = 20;

const TRAILER_KEY = 'co-authored-by:';
/**
 * Longest trailer line (after trimming) that is parsed; longer lines are skipped. A real trailer is a name and an
 * email (at most 254 characters); the bound keeps the per-line work small whatever a commit message contains.
 */
export const MAX_CO_AUTHOR_LINE = 1000;

const isWhitespace = (ch: string): boolean => /\s/.test(ch);

/**
 * The first `<local@domain>` in `value`: the leftmost `<` followed by one or more characters that are neither `<`,
 * `>` nor whitespace, containing an `@` that is neither first nor last, and closed by `>` (the same match as
 * `/<([^<>\s]+@[^<>\s]+)>/`). One left-to-right scan: every character is read a bounded number of times, so the time is linear
 * in the input (SEC-P8-1: no backtracking regex runs on commit messages).
 */
function emailInAngles(value: string): string | null {
  let i = value.indexOf('<');
  while (i !== -1) {
    let j = i + 1;
    while (j < value.length) {
      const ch = value.charAt(j);
      if (ch === '<' || ch === '>' || isWhitespace(ch)) break;
      j++;
    }
    if (j < value.length && value.charAt(j) === '>') {
      const inner = value.slice(i + 1, j);
      // Some '@' with at least one character on each side.
      const at = inner.indexOf('@', 1);
      if (at !== -1 && at <= inner.length - 2) return inner;
    }
    i = j < value.length && value.charAt(j) === '<' ? j : value.indexOf('<', j + 1);
  }
  return null;
}

/**
 * The normalised email of one `Co-authored-by:` trailer line, or null when the line is not such a trailer (or names
 * no email in angle brackets). The line is trimmed, the key is case-insensitive, and lines longer than
 * {@link MAX_CO_AUTHOR_LINE} after trimming are skipped. Linear in the line length.
 */
export function coAuthorTrailerEmail(line: string): string | null {
  const t = line.trim();
  if (t.length > MAX_CO_AUTHOR_LINE || t.length < TRAILER_KEY.length) return null;
  if (t.slice(0, TRAILER_KEY.length).toLowerCase() !== TRAILER_KEY) return null;
  const email = emailInAngles(t.slice(TRAILER_KEY.length));
  return email === null ? null : normalizeEmail(email);
}

/**
 * Normalised (trimmed, lower-cased) emails of the `Co-authored-by:` trailers of a commit message, deduplicated in
 * order of appearance and capped at {@link MAX_CO_AUTHORS}. Same rules as the sync message parser: the subject line
 * is never a trailer, each line is trimmed before matching, the key is case-insensitive, and only an email inside
 * angle brackets counts (a trailer without one, or with an empty or malformed one, is dropped). See
 * {@link coAuthorTrailerEmail} for the per-line rules.
 */
export function parseCoAuthorTrailers(message: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of message.split(/\r\n|\n|\r/).slice(1)) {
    const email = coAuthorTrailerEmail(line);
    if (email === null || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
    if (out.length >= MAX_CO_AUTHORS) break;
  }
  return out;
}

/**
 * True when `entry` names the commit's primary author: the same provider account id, or the same normalised email.
 * The adapters drop such entries, and the contract checks reject a listing that still carries one.
 */
export function isPrimaryAuthorEntry(entry: CommitCoAuthorDTO, author: CommitDTO['author']): boolean {
  if (entry.externalUserId !== null && author.externalUserId !== undefined && entry.externalUserId === author.externalUserId) return true;
  if (entry.email !== null && author.email !== undefined && author.email.trim() !== '') {
    return normalizeEmail(entry.email) === normalizeEmail(author.email);
  }
  return false;
}

/**
 * The `coAuthors` value for a commit: entries without any identifier and entries naming the primary author are
 * dropped, emails are normalised, duplicates (same email and account id) removed in order, and the list capped at
 * {@link MAX_CO_AUTHORS}.
 */
export function toCoAuthors(entries: Iterable<CommitCoAuthorDTO>, author: CommitDTO['author']): CommitCoAuthorDTO[] {
  const out: CommitCoAuthorDTO[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const email = raw.email === null || raw.email.trim() === '' ? null : normalizeEmail(raw.email);
    const externalUserId = raw.externalUserId === null || raw.externalUserId === '' ? null : raw.externalUserId;
    if (email === null && externalUserId === null) continue;
    const entry: CommitCoAuthorDTO = { email, externalUserId };
    if (isPrimaryAuthorEntry(entry, author)) continue;
    const key = JSON.stringify([email, externalUserId]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= MAX_CO_AUTHORS) break;
  }
  return out;
}
