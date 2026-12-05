// Repository settings (P3 /api/repos): the repository list with its effective commit scope, exclusion and groups,
// and the writes behind it. Settings only change how the stored data is read; nothing here calls a provider.
import type { RepoScope } from '@odw/analytics';
import {
  analyticsSettings,
  readModel,
  repoSettingsRepo,
  type CanonicalRepositoryRecord,
  type CheckpointRecord,
  type DbExecutor,
  type ExclusionMode,
  type RepositoryGroupKind,
} from '@odw/db';

export interface RepoListItem {
  id: string;
  fullName: string;
  connectionId: string;
  providerId: string;
  accessState: 'accessible' | 'lost' | 'deleted';
  excluded: boolean;
  scope: RepoScope;
  scopeSource: 'default' | 'override';
  /** The commit walk of this repository is author-filtered (only the developer's commits were listed). */
  filtered: boolean;
  isFork: boolean | null;
  groupIds: string[];
  lastSyncedAt: string | null;
}

export interface RepoGroupView {
  id: string;
  name: string;
  kind: RepositoryGroupKind;
  /** Local repository ids of every repository whose canonical repository is a member. */
  repositoryIds: string[];
}

export interface ReposResponse {
  defaultScope: RepoScope;
  exclusionMode: ExclusionMode;
  repos: RepoListItem[];
  groups: RepoGroupView[];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function accessStateOf(s: string): RepoListItem['accessState'] {
  return s === 'lost' || s === 'deleted' ? s : 'accessible';
}

function isForkOf(c: CanonicalRepositoryRecord | undefined): boolean | null {
  return c !== undefined && c.isForkStatus === 'available' && c.isFork !== null ? c.isFork : null;
}

/** Everything the list is built from, read in one transaction. */
function snapshot(db: DbExecutor) {
  return db.transaction((tx) => ({
    settings: analyticsSettings.get(tx),
    repositories: readModel.repositories(tx),
    canonical: new Map(readModel.canonicalRepositories(tx).map((c) => [c.id, c])),
    connections: new Map(readModel.connections(tx).map((c) => [c.id, c])),
    groups: readModel.groups(tx),
    checkpoints: readModel.commitCheckpoints(tx),
  }));
}

type Snapshot = ReturnType<typeof snapshot>;

function build(s: Snapshot): ReposResponse {
  const checkpointByRepo = new Map<string, CheckpointRecord>();
  for (const cp of s.checkpoints) if (cp.repositoryId !== null && !checkpointByRepo.has(cp.repositoryId)) checkpointByRepo.set(cp.repositoryId, cp);

  const groupsByCanonical = new Map<string, string[]>();
  for (const m of s.groups.members) {
    const list = groupsByCanonical.get(m.canonicalRepositoryId) ?? [];
    list.push(m.groupId);
    groupsByCanonical.set(m.canonicalRepositoryId, list);
  }
  const reposByCanonical = new Map<string, string[]>();
  for (const r of s.repositories) {
    const list = reposByCanonical.get(r.canonicalRepositoryId) ?? [];
    list.push(r.id);
    reposByCanonical.set(r.canonicalRepositoryId, list);
  }

  const repos = s.repositories.map((r): RepoListItem => {
    const override = s.settings.repoScopeOverrides[r.id];
    const checkpoint = checkpointByRepo.get(r.id);
    return {
      id: r.id,
      fullName: r.fullName,
      connectionId: r.connectionId,
      providerId: s.connections.get(r.connectionId)?.provider ?? s.canonical.get(r.canonicalRepositoryId)?.provider ?? '',
      accessState: accessStateOf(r.accessState),
      excluded: r.excludedByUser,
      scope: override ?? s.settings.defaultScope,
      scopeSource: override !== undefined ? 'override' : 'default',
      filtered: checkpoint !== undefined && checkpoint.authorFilterHash !== null,
      isFork: isForkOf(s.canonical.get(r.canonicalRepositoryId)),
      groupIds: [...new Set(groupsByCanonical.get(r.canonicalRepositoryId) ?? [])].sort(),
      lastSyncedAt: checkpoint?.lastCompletedAt ?? null,
    };
  });

  const members = new Map<string, string[]>();
  for (const m of s.groups.members) {
    const list = members.get(m.groupId) ?? [];
    list.push(...(reposByCanonical.get(m.canonicalRepositoryId) ?? []));
    members.set(m.groupId, list);
  }
  const groups = s.groups.groups.map(
    (g): RepoGroupView => ({
      id: g.id,
      name: g.name,
      kind: g.kind as RepositoryGroupKind,
      repositoryIds: [...new Set(members.get(g.id) ?? [])].sort(cmp),
    }),
  );
  return { defaultScope: s.settings.defaultScope, exclusionMode: s.settings.exclusionMode, repos, groups };
}

export function listRepos(db: DbExecutor): ReposResponse {
  return build(snapshot(db));
}

/** One repository as listed; undefined when no repository has this id. */
export function getRepo(db: DbExecutor, id: string): RepoListItem | undefined {
  return listRepos(db).repos.find((r) => r.id === id);
}

export interface RepoPatch {
  /** A scope sets the override; null removes it (the repository follows the default again). */
  scope?: RepoScope | null;
  excluded?: boolean;
}

/** Applies the patch in one transaction; undefined (and nothing written) when no repository has this id. */
export function patchRepo(db: DbExecutor, id: string, patch: RepoPatch): RepoListItem | undefined {
  const found = db.transaction((tx) => {
    if (!readModel.repositories(tx).some((r) => r.id === id)) return false;
    if (patch.excluded !== undefined) repoSettingsRepo.setExcluded(tx, id, patch.excluded);
    if (patch.scope !== undefined) analyticsSettings.setRepoScopeOverride(tx, id, patch.scope);
    return true;
  });
  return found ? getRepo(db, id) : undefined;
}

export interface RepoSettingsPatch {
  defaultScope?: RepoScope;
  exclusionMode?: ExclusionMode;
}

export function updateRepoSettings(db: DbExecutor, patch: RepoSettingsPatch): ReposResponse {
  db.transaction((tx) => {
    if (patch.defaultScope !== undefined) analyticsSettings.setDefaultScope(tx, patch.defaultScope);
    if (patch.exclusionMode !== undefined) analyticsSettings.setExclusionMode(tx, patch.exclusionMode);
  });
  return listRepos(db);
}

/**
 * Creates a group over local repository ids and returns it as listed. Throws UnknownRepositoryError,
 * RangeError (< 2 distinct repositories) or GroupMembershipConflictError from the store.
 */
export function createRepoGroup(db: DbExecutor, g: { name: string; kind: RepositoryGroupKind; repositoryIds: readonly string[] }): RepoGroupView {
  const created = repoSettingsRepo.createGroup(db, g);
  const view = listRepos(db).groups.find((x) => x.id === created.id);
  if (view === undefined) throw new Error('created group not found');
  return view;
}

export function deleteRepoGroup(db: DbExecutor, id: string): boolean {
  return repoSettingsRepo.deleteGroup(db, id);
}

