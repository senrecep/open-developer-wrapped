import type { ConnectionId, DeveloperId, Sha, SensitiveFieldSettings, SensitiveText } from './types.js';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Full lowercase SHA-1 (40) or SHA-256 (64) hex; abbreviated or uppercase values are rejected. */
export function isSha(s: string): s is Sha {
  return SHA_RE.test(s);
}

/** Lowercases, then validates a full commit id; throws RangeError for abbreviated or non-hex values. */
export function toSha(s: string): Sha {
  const lower = s.toLowerCase();
  if (!isSha(lower)) throw new RangeError('invalid commit sha (full 40 or 64 hex digits required)');
  return lower;
}

export function asConnectionId(s: string): ConnectionId {
  if (s.length === 0) throw new RangeError('empty connection id');
  return s as ConnectionId;
}

export function asDeveloperId(s: string): DeveloperId {
  if (s.length === 0) throw new RangeError('empty developer id');
  return s as DeveloperId;
}

/** Email alias normal form (§8.1 IdentityAlias): trimmed and lowercased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** §11.4 defaults: commit messages are not collected; PR titles and repo descriptions are stored (never shared). */
export const DEFAULT_SENSITIVE_FIELD_SETTINGS: Readonly<SensitiveFieldSettings> = Object.freeze({
  commitMessage: 'not_collected',
  prTitle: 'store',
  repoDescription: 'store',
});

/** Applies a field setting to raw provider text. `null` (no text from the provider) is never stored. */
export function toSensitiveText(text: string | null, mode: SensitiveFieldSettings[keyof SensitiveFieldSettings]): SensitiveText {
  return mode === 'store' && text !== null ? { mode: 'stored', text } : { mode: 'not_collected' };
}
