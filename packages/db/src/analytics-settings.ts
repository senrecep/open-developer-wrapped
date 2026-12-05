// Typed access to the analytics settings kept in `app_settings` (P3: no migration, plain JSON values).
// The value unions mirror the analytics contract (§10.1); this package must not import @odw/analytics, so they are
// declared here and validated on every read. A stored value that is malformed falls back to the default rather than
// leaking an unknown scope into the read path.
import { SETTING_KEYS, settings, type JsonValue } from './repositories.js';
import type { DbExecutor } from './database.js';

/** Commit scope (§10.1): every collected branch, or the default branch only. */
export type AnalyticsScope = 'all_branches' | 'default_branch';
/** §10.1 rule 4: exclude every SHA seen in the repo, or only that repository's copy. */
export type ExclusionMode = 'sha_set' | 'this_copy_only';
/** §10.1 rule 5: per-repo ranking credit for a SHA present in a fork and its upstream. */
export type ForkCredit = 'upstream' | 'both';

export const ANALYTICS_SCOPES: readonly AnalyticsScope[] = Object.freeze(['all_branches', 'default_branch']);
export const EXCLUSION_MODES: readonly ExclusionMode[] = Object.freeze(['sha_set', 'this_copy_only']);
export const FORK_CREDITS: readonly ForkCredit[] = Object.freeze(['upstream', 'both']);

export function isAnalyticsScope(v: unknown): v is AnalyticsScope {
  return typeof v === 'string' && (ANALYTICS_SCOPES as readonly string[]).includes(v);
}

export function isExclusionMode(v: unknown): v is ExclusionMode {
  return typeof v === 'string' && (EXCLUSION_MODES as readonly string[]).includes(v);
}

export function isForkCredit(v: unknown): v is ForkCredit {
  return typeof v === 'string' && (FORK_CREDITS as readonly string[]).includes(v);
}

export interface AnalyticsSettings {
  defaultScope: AnalyticsScope;
  /** repositoryId → scope; only valid entries are returned. */
  repoScopeOverrides: Record<string, AnalyticsScope>;
  exclusionMode: ExclusionMode;
  forkCredit: ForkCredit;
}

/** §10.1 defaults: all branches, exclusion by SHA set, fork credit to the upstream. */
export const DEFAULT_ANALYTICS_SETTINGS: Readonly<AnalyticsSettings> = Object.freeze({
  defaultScope: 'all_branches',
  repoScopeOverrides: Object.freeze({}) as Record<string, AnalyticsScope>,
  exclusionMode: 'sha_set',
  forkCredit: 'upstream',
});

function readOverrides(db: DbExecutor): Record<string, AnalyticsScope> {
  const raw = settings.get(db, SETTING_KEYS.repoScopeOverrides);
  const out: Record<string, AnalyticsScope> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const id of Object.keys(raw).sort()) {
    const scope = raw[id];
    if (id.length > 0 && isAnalyticsScope(scope)) out[id] = scope;
  }
  return out;
}

export const analyticsSettings = {
  get(db: DbExecutor): AnalyticsSettings {
    const defaultScope = settings.get(db, SETTING_KEYS.defaultScope);
    const exclusionMode = settings.get(db, SETTING_KEYS.exclusionMode);
    const forkCredit = settings.get(db, SETTING_KEYS.forkCredit);
    return {
      defaultScope: isAnalyticsScope(defaultScope) ? defaultScope : DEFAULT_ANALYTICS_SETTINGS.defaultScope,
      repoScopeOverrides: readOverrides(db),
      exclusionMode: isExclusionMode(exclusionMode) ? exclusionMode : DEFAULT_ANALYTICS_SETTINGS.exclusionMode,
      forkCredit: isForkCredit(forkCredit) ? forkCredit : DEFAULT_ANALYTICS_SETTINGS.forkCredit,
    };
  },

  setDefaultScope(db: DbExecutor, scope: AnalyticsScope): void {
    if (!isAnalyticsScope(scope)) throw new TypeError('invalid analytics scope');
    settings.set(db, SETTING_KEYS.defaultScope, scope);
  },

  setExclusionMode(db: DbExecutor, mode: ExclusionMode): void {
    if (!isExclusionMode(mode)) throw new TypeError('invalid exclusion mode');
    settings.set(db, SETTING_KEYS.exclusionMode, mode);
  },

  setForkCredit(db: DbExecutor, credit: ForkCredit): void {
    if (!isForkCredit(credit)) throw new TypeError('invalid fork credit');
    settings.set(db, SETTING_KEYS.forkCredit, credit);
  },

  /**
   * Drops the overrides of the given repositories (a connection's `delete_data`); runs in the caller's transaction.
   * Overrides of other repositories are kept as stored. Returns how many keys were removed.
   */
  dropRepoScopeOverrides(db: DbExecutor, repositoryIds: readonly string[]): number {
    if (repositoryIds.length === 0) return 0;
    const next = readOverrides(db);
    let dropped = 0;
    for (const id of repositoryIds) {
      if (Object.hasOwn(next, id)) {
        delete next[id];
        dropped += 1;
      }
    }
    if (dropped === 0) return 0;
    if (Object.keys(next).length === 0) settings.delete(db, SETTING_KEYS.repoScopeOverrides);
    else settings.set(db, SETTING_KEYS.repoScopeOverrides, next as { [k: string]: JsonValue });
    return dropped;
  },

  /**
   * Sets (`scope`) or clears (`null`) one repository's override and returns the resulting overrides. Malformed
   * entries already stored are dropped on the way, so the stored map only ever holds valid scopes.
   */
  setRepoScopeOverride(db: DbExecutor, repositoryId: string, scope: AnalyticsScope | null): Record<string, AnalyticsScope> {
    if (repositoryId.length === 0) throw new TypeError('repositoryId must not be empty');
    if (scope !== null && !isAnalyticsScope(scope)) throw new TypeError('invalid analytics scope');
    return db.transaction((tx) => {
      const next = readOverrides(tx);
      if (scope === null) delete next[repositoryId];
      else next[repositoryId] = scope;
      if (Object.keys(next).length === 0) settings.delete(tx, SETTING_KEYS.repoScopeOverrides);
      else settings.set(tx, SETTING_KEYS.repoScopeOverrides, next as { [k: string]: JsonValue });
      return next;
    });
  },
};
