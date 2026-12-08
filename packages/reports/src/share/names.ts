// The only module that mints the share brands (RevealedName, LanguageName, ShareProviderKey). Every value that reaches
// a ShareViewModel string field passes through one of these functions, so a grep for them lists every place a name
// enters a share. Imports nothing but the share types.
import { LANGUAGE_NAME_PATTERN, SHARE_LANGUAGE_GROUP_LABELS, type LanguageName, type RevealedName, type ShareProviderKey } from './types.js';

const PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/** Marks a name the owner chose to show (public repository, revealed private repository, org, display name). */
export function revealName(s: string): RevealedName {
  return s as RevealedName;
}

/** A language name, or null when it does not look like one (LANGUAGE_NAME_PATTERN). */
export function toLanguageName(s: string): LanguageName | null {
  return LANGUAGE_NAME_PATTERN.test(s) ? (s as LanguageName) : null;
}

/** The fixed label of an aggregate language row ('Other languages', 'Unknown language'): a label, never a name. */
export function languageGroupName(kind: keyof typeof SHARE_LANGUAGE_GROUP_LABELS): LanguageName {
  return SHARE_LANGUAGE_GROUP_LABELS[kind] as LanguageName;
}

/** A provider id usable as a share key (lower-case slug), or null. */
export function toShareProviderKey(s: string): ShareProviderKey | null {
  return PROVIDER_KEY_PATTERN.test(s) ? (s as ShareProviderKey) : null;
}

/** Up to two upper-case initials: the first letter or digit of the first two words; '?' when there is none. */
export function initialsOf(displayName: string): RevealedName {
  const letters = displayName
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '')
    .slice(0, 2)
    .map((w) => (Array.from(w)[0] ?? '').toUpperCase())
    .join('');
  return revealName(letters === '' ? '?' : letters);
}
