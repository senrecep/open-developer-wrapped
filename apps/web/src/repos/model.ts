import type { RepoGroup, RepoListItem, RepoPatch, ReposResponse, RepoSettingsPatch } from "../api-client";

// Optimistic updates for the repositories screen. Pure: each function returns a new ReposResponse and never mutates.

/** The list as it looks once `patch` is applied to repository `id` (a `scope: null` falls back to the default). */
export function applyRepoPatch(state: ReposResponse, id: string, patch: RepoPatch): ReposResponse {
  return {
    ...state,
    repos: state.repos.map((r) => {
      if (r.id !== id) return r;
      let next: RepoListItem = { ...r };
      if (patch.scope !== undefined) {
        next = patch.scope === null ? { ...next, scope: state.defaultScope, scopeSource: "default" } : { ...next, scope: patch.scope, scopeSource: "override" };
      }
      if (patch.excluded !== undefined) next = { ...next, excluded: patch.excluded };
      return next;
    }),
  };
}

/** Puts back the fields `patch` touched, taken from `before`, leaving any other concurrent change in place. */
export function revertRepoPatch(state: ReposResponse, before: RepoListItem, patch: RepoPatch): ReposResponse {
  return {
    ...state,
    repos: state.repos.map((r) => {
      if (r.id !== before.id) return r;
      let next: RepoListItem = { ...r };
      if (patch.scope !== undefined) next = { ...next, scope: before.scope, scopeSource: before.scopeSource };
      if (patch.excluded !== undefined) next = { ...next, excluded: before.excluded };
      return next;
    }),
  };
}

/** Replaces one repository with the server's answer. */
export function replaceRepo(state: ReposResponse, repo: RepoListItem): ReposResponse {
  return { ...state, repos: state.repos.map((r) => (r.id === repo.id ? repo : r)) };
}

/** Settings applied locally: a new default scope also moves every repository that follows the default. */
export function applySettings(state: ReposResponse, patch: RepoSettingsPatch): ReposResponse {
  let next: ReposResponse = { ...state };
  if (patch.exclusionMode !== undefined) next = { ...next, exclusionMode: patch.exclusionMode };
  if (patch.defaultScope !== undefined) {
    const scope = patch.defaultScope;
    next = { ...next, defaultScope: scope, repos: next.repos.map((r) => (r.scopeSource === "default" ? { ...r, scope } : r)) };
  }
  return next;
}

/** Adds a created group and records it on its member repositories. */
export function addGroup(state: ReposResponse, group: RepoGroup): ReposResponse {
  const members = new Set(group.repositoryIds);
  return {
    ...state,
    groups: [...state.groups.filter((g) => g.id !== group.id), group],
    repos: state.repos.map((r) => (members.has(r.id) && !r.groupIds.includes(group.id) ? { ...r, groupIds: [...r.groupIds, group.id] } : r)),
  };
}

/** Removes a group and its membership marks. */
export function removeGroup(state: ReposResponse, groupId: string): ReposResponse {
  return {
    ...state,
    groups: state.groups.filter((g) => g.id !== groupId),
    repos: state.repos.map((r) => (r.groupIds.includes(groupId) ? { ...r, groupIds: r.groupIds.filter((g) => g !== groupId) } : r)),
  };
}

/** A group can be created once it has a name and at least two distinct repositories. */
export function canCreateGroup(name: string, repositoryIds: readonly string[]): boolean {
  return name.trim().length > 0 && new Set(repositoryIds).size >= 2;
}
