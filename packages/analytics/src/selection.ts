// Filters (providers, connections, repositories, groups), exclusions and repository lineages (§10.1, §10.2).
import type { ConnectionId, ProviderId, Repository } from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams, ConnectionInfo, RepoScope } from './types.js';

type Filters = Pick<AnalyticsParams, 'providerIds' | 'connectionIds' | 'repositoryIds' | 'repositoryGroupIds'>;

/** Connections that pass the provider and connection filters, in providerPriority order. */
export function selectedConnections(input: AnalyticsInput, params: Filters): ConnectionInfo[] {
  return input.connections
    .filter((c) => params.connectionIds === undefined || params.connectionIds.includes(c.connectionId))
    .filter((c) => params.providerIds === undefined || params.providerIds.includes(c.providerId))
    .sort((a, b) => a.providerPriority - b.providerPriority || (a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0));
}

export interface Lineage {
  id: string;
  label: string;
  repositoryIds: string[];
}

export interface Selection {
  connections: ConnectionInfo[];
  connectionIds: ReadonlySet<ConnectionId>;
  repo: (repositoryId: string) => Repository | undefined;
  /** Connection that owns a repository (repository row, else the observations' connection). */
  connectionOfRepo: (repositoryId: string) => ConnectionId | undefined;
  providerOfConnection: (connectionId: ConnectionId) => ProviderId | undefined;
  /** Passes every filter (excluded repositories still "pass"; exclusion is separate). */
  isSelected: (repositoryId: string) => boolean;
  isExcluded: (repositoryId: string) => boolean;
  scopeOf: (repositoryId: string) => RepoScope;
  isFork: (repositoryId: string) => boolean;
  lineageOf: (repositoryId: string) => Lineage;
  fullNameOf: (repositoryId: string) => string;
}

class UnionFind {
  private readonly parent = new Map<string, string>();
  find(x: string): string {
    let p = this.parent.get(x) ?? x;
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Smallest id becomes the root, so the lineage id does not depend on input order.
    if (ra < rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

export function buildSelection(input: AnalyticsInput, params: AnalyticsParams): Selection {
  const connections = selectedConnections(input, params);
  const connectionIds = new Set(connections.map((c) => c.connectionId));
  const providerByConn = new Map<string, ProviderId>(input.connections.map((c) => [c.connectionId, c.providerId]));
  const repos = new Map<string, Repository>(input.repositories.map((r) => [r.id, r]));
  const obsConn = new Map<string, ConnectionId>();
  for (const o of input.observations) if (!obsConn.has(o.repositoryId)) obsConn.set(o.repositoryId, o.connectionId);
  for (const p of input.pullRequests) if (!obsConn.has(p.repositoryId)) obsConn.set(p.repositoryId, p.connectionId);
  const excluded = new Set(input.excludedRepositoryIds);
  const canonicalOf = (id: string): string => repos.get(id)?.canonicalRepositoryId ?? id;

  const groupMembers = new Set<string>();
  if (params.repositoryGroupIds !== undefined) {
    for (const g of input.groups) if (params.repositoryGroupIds.includes(g.id)) for (const m of g.members) groupMembers.add(m);
  }

  // Lineages: connected components of confirmed mirror_set / lineage groups over canonical repository ids.
  const uf = new UnionFind();
  const groupName = new Map<string, string>();
  const lineageGroups = input.groups
    .filter((g) => g.kind === 'mirror_set' || g.kind === 'lineage')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const g of lineageGroups) {
    const [head, ...rest] = g.members;
    if (head === undefined) continue;
    for (const m of rest) uf.union(head, m);
  }
  for (const g of lineageGroups) {
    const head = g.members[0];
    if (head === undefined) continue;
    const root = uf.find(head);
    if (!groupName.has(root)) groupName.set(root, g.name);
  }
  const allRepoIds = new Set<string>([...repos.keys(), ...obsConn.keys()]);
  const membersByRoot = new Map<string, string[]>();
  for (const id of allRepoIds) {
    const root = uf.find(canonicalOf(id));
    const list = membersByRoot.get(root);
    if (list === undefined) membersByRoot.set(root, [id]);
    else list.push(id);
  }
  const fullNameOf = (id: string): string => repos.get(id)?.fullName ?? id;
  const lineageCache = new Map<string, Lineage>();
  const lineageOf = (repositoryId: string): Lineage => {
    const root = uf.find(canonicalOf(repositoryId));
    const cached = lineageCache.get(root);
    if (cached !== undefined) return cached;
    const members = [...(membersByRoot.get(root) ?? [repositoryId])].sort();
    const names = [...new Set(members.map(fullNameOf))].sort();
    const lineage: Lineage = { id: root, label: groupName.get(root) ?? names[0] ?? repositoryId, repositoryIds: members };
    lineageCache.set(root, lineage);
    return lineage;
  };

  const connectionOfRepo = (id: string): ConnectionId | undefined => repos.get(id)?.connectionId ?? obsConn.get(id);
  const isSelected = (id: string): boolean => {
    const conn = connectionOfRepo(id);
    if (conn === undefined || !connectionIds.has(conn)) return false;
    if (params.repositoryIds !== undefined && !params.repositoryIds.includes(id)) return false;
    if (params.repositoryGroupIds !== undefined && !groupMembers.has(canonicalOf(id))) return false;
    return true;
  };

  return {
    connections,
    connectionIds,
    repo: (id) => repos.get(id),
    connectionOfRepo,
    providerOfConnection: (id) => providerByConn.get(id),
    isSelected,
    isExcluded: (id) => excluded.has(id),
    scopeOf: (id) => params.repoScopeOverrides[id] ?? params.scope,
    isFork: (id) => {
      const f = repos.get(id)?.isFork;
      return f !== undefined && f.status === 'available' && f.value;
    },
    lineageOf,
    fullNameOf,
  };
}
