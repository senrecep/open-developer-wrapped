// Commit message parsing (§11.4). The parser runs on every commit message; only the derived facts (length,
// conventional type, co-author emails) leave this module unless the user stores messages.
import { normalizeEmail } from '@odw/domain';

export interface ParsedCommitMessage {
  /** Length in UTF-16 code units of the whole message. */
  length: number;
  /** Lowercased Conventional Commits type of the subject line (`feat`, `fix`, ...), or null. */
  conventionalType: string | null;
  /** Normalised emails of `Co-authored-by:` trailers, deduplicated, in order of appearance. */
  coAuthors: string[];
}

const CONVENTIONAL_RE = /^([A-Za-z][A-Za-z0-9-]{0,31})(?:\([^()\r\n]{0,64}\))?!?: \S/;
const CO_AUTHOR_RE = /^co-authored-by:[ \t]*(.*?)[ \t]*$/i;
const EMAIL_IN_ANGLES_RE = /<([^<>\s]+@[^<>\s]+)>/;

export function parseCommitMessage(m: string): ParsedCommitMessage {
  const lines = m.split(/\r\n|\n|\r/);
  const subject = lines[0] ?? '';
  const conv = CONVENTIONAL_RE.exec(subject);
  const coAuthors: string[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const t = CO_AUTHOR_RE.exec(line.trim());
    if (!t) continue;
    const e = EMAIL_IN_ANGLES_RE.exec(t[1] ?? '');
    if (!e || e[1] === undefined) continue;
    const email = normalizeEmail(e[1]);
    if (seen.has(email)) continue;
    seen.add(email);
    coAuthors.push(email);
  }
  return {
    length: m.length,
    conventionalType: conv?.[1] !== undefined ? conv[1].toLowerCase() : null,
    coAuthors,
  };
}
