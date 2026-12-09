// The audit log's closed vocabulary (plan §11): the actions it records, the target kinds, and per action the detail
// fields it may store. Anything else a caller passes is dropped before it reaches the database, so a token, an email
// address or free text can never land in `detail_json` by accident.
import { USER_ROLES } from '@odw/db';

export const AUDIT_ACTIONS = [
  'auth.login',
  'auth.logout',
  'admin.create',
  // Reserved for the plan §11 vocabulary: no code path changes a role yet (a self-host instance has only the owner),
  // so nothing writes it. The future role-change route must audit with it.
  'user.role_change',
  'connection.add',
  'connection.remove',
  'credential.needs_reauth',
  /** A public user's stored OAuth sign-in token deleted after 90 days unused (maintenance, P1.5-e). */
  'connection.token_revoked',
  'account.export',
  'account.delete_everything',
  'share.publish',
  'share.unpublish',
  'settings.change',
  /**
   * A public username lookup that reached the provider (ODW_PUBLIC_LOOKUP, cache misses only). The target is the
   * account's numeric provider id, filled in when the provider named one; the login itself is never stored.
   */
  'lookup.cold',
  /** An account blocked from the public lookup (`odw lookup block`): its cached data is deleted. */
  'lookup.block',
  'lookup.unblock',
  /** P2: a public user claims the lookup subject that is their own sign-in account (target: the subject's id). */
  'lookup.claim',
  'lookup.unclaim',
  /** P2: a claimed report fetched with the user's own read-only sign-in token (`started` before the provider call). */
  'lookup.refresh',
  /** P4: an own-token report generated in the background (`/me/report/:year/generate`, target: the user id). */
  'lookup.generate',
  /** P2: a claimed report published at `/u/<slug>`, or unpublished. */
  'lookup.publish',
  'lookup.unpublish',
  /** P2: the account holder opts their own account out of the public lookup, or lifts their own opt-out. */
  'lookup.self_block',
  'lookup.self_unblock',
  /** A public user deletes their own account (`/api/me/delete`); the owner's instance wipe is `account.delete_everything`. */
  'account.delete',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_TARGET_KINDS = ['user', 'connection', 'report', 'instance', 'lookup_subject'] as const;
export type AuditTargetKind = (typeof AUDIT_TARGET_KINDS)[number];

/** What `settings.change` names: one fixed word per settings endpoint, never the new value. */
export const AUDIT_SETTINGS = [
  'password',
  'sessions',
  'passkey_add',
  'passkey_delete',
  'timezone',
  'key_backup',
  'repo_settings',
  'opt_in',
] as const;
export type AuditSetting = (typeof AUDIT_SETTINGS)[number];

type Check = (v: unknown) => boolean;
const oneOf =
  (...values: readonly string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v);
/** Lower-case slugs only (provider and auth method ids): mixed-case or long strings, like tokens, never pass. */
const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const slug: Check = (v) => typeof v === 'string' && SLUG.test(v);
/** A report year (four digits, as the year path parameter): never free text. */
const year: Check = (v) => typeof v === 'string' && /^\d{4}$/.test(v);

/** Per action, the detail keys kept and the values each accepts. */
export const AUDIT_DETAIL_ALLOW_LIST: Readonly<Record<AuditAction, Readonly<Record<string, Check>>>> = {
  'auth.login': { method: oneOf('password', 'passkey', 'oauth') },
  'auth.logout': {},
  'admin.create': { via: oneOf('setup', 'cli') },
  'user.role_change': { role: oneOf(...USER_ROLES) },
  'connection.add': { provider: slug, authMethodId: slug },
  'connection.remove': { mode: oneOf('keep_data', 'delete_data') },
  'credential.needs_reauth': { reason: oneOf('refresh_revoked', 'refresh_failed') },
  'connection.token_revoked': { provider: slug },
  'account.export': {},
  'account.delete_everything': {},
  'share.publish': {},
  'share.unpublish': {},
  'settings.change': { setting: oneOf(...AUDIT_SETTINGS) },
  'lookup.cold': {},
  'lookup.block': { reason: oneOf('subject_request', 'operator'), provider: slug },
  'lookup.unblock': { provider: slug },
  'lookup.claim': {},
  'lookup.unclaim': {},
  'lookup.refresh': { year },
  'lookup.generate': { year },
  'lookup.publish': { year },
  'lookup.unpublish': { year },
  'lookup.self_block': {},
  'lookup.self_unblock': {},
  'account.delete': {},
};

/** The allow-listed part of `detail` for `action` as JSON text, or null when nothing is left. */
export function auditDetailJson(action: AuditAction, detail: Readonly<Record<string, unknown>> | undefined): string | null {
  if (detail === undefined) return null;
  const allowed = AUDIT_DETAIL_ALLOW_LIST[action];
  const kept: Record<string, unknown> = {};
  for (const [key, check] of Object.entries(allowed)) {
    if (Object.hasOwn(detail, key) && check(detail[key])) kept[key] = detail[key];
  }
  return Object.keys(kept).length > 0 ? JSON.stringify(kept) : null;
}

/** Ids ODW generates (UUIDs, prefixed ids): anything else, such as a raw route parameter, is not stored. */
const TARGET_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** `id` when it looks like an ODW id, else null. */
export function auditTargetId(id: string | null | undefined): string | null {
  return typeof id === 'string' && TARGET_ID.test(id) ? id : null;
}
