// Commit message parsing (§11.4). The parser runs on every commit message; only the derived facts (length,
// conventional type, co-author emails) leave this module unless the user stores messages.
import { coAuthorTrailerEmail } from '@odw/provider-sdk';

export interface ParsedCommitMessage {
  /** Length in UTF-16 code units of the whole message. */
  length: number;
  /** Lowercased Conventional Commits type of the subject line (`feat`, `fix`, ...), or null. */
  conventionalType: string | null;
  /** Normalised emails of `Co-authored-by:` trailers, deduplicated, in order of appearance. */
  coAuthors: string[];
}

const CONVENTIONAL_RE = /^([A-Za-z][A-Za-z0-9-]{0,31})(?:\([^()\r\n]{0,64}\))?!?: \S/;

export function parseCommitMessage(m: string): ParsedCommitMessage {
  const lines = m.split(/\r\n|\n|\r/);
  const subject = lines[0] ?? '';
  const conv = CONVENTIONAL_RE.exec(subject);
  const coAuthors: string[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    // The shared linear-time trailer parser (SEC-P8-1); unlike the adapters' list, this one is not capped at 20.
    const email = coAuthorTrailerEmail(line);
    if (email === null || seen.has(email)) continue;
    seen.add(email);
    coAuthors.push(email);
  }
  return {
    length: m.length,
    conventionalType: conv?.[1] !== undefined ? conv[1].toLowerCase() : null,
    coAuthors,
  };
}
